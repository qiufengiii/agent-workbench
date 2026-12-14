import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { ExtensionsManager } from "../src/extensions-manager.mjs";

function makeTempDir(prefix = "workbench-ext-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

test("ExtensionsManager scans global and project Skills, Rules, MCP (with secret redaction), Hooks, and Templates", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const homeDir = path.join(tmpDir, "home");
  const stateDir = path.join(tmpDir, "state");
  const projectDir = path.join(tmpDir, "repo-demo");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  // 1. Skills (global + codex + project + warning + broken symlink)
  writeFile(
    path.join(homeDir, ".gemini", "config", "skills", "deploy-check", "SKILL.md"),
    `---\nname: deploy-check\ndescription: "部署前自动检查清单"\n---\n\n# Deploy Check\nSteps here.\n`,
  );
  writeFile(
    path.join(homeDir, ".codex", "skills", "empty-desc", "SKILL.md"),
    `# Only Heading\n`,
  );
  writeFile(
    path.join(projectDir, ".agents", "skills", "repo-lint", "SKILL.md"),
    `---\nname: repo-lint\ndescription: 项目自定义 Lint 技能\n---\n\nRun lint.\n`,
  );
  fs.symlinkSync(
    path.join(tmpDir, "nonexistent-target"),
    path.join(homeDir, ".agents", "skills", "broken-link-skill").replace(/\/[^/]+$/, (m) => {
      fs.mkdirSync(path.join(homeDir, ".agents", "skills"), { recursive: true });
      return m;
    }),
  );

  // 2. Rules (global + project)
  writeFile(
    path.join(homeDir, ".gemini", "config", "rules", "safety.md"),
    `---\ntrigger: always_on\ndescription: 全局安全规则\n---\n\n# Safety\nAlways verify.\n`,
  );
  writeFile(path.join(projectDir, "AGENTS.md"), `# Repo Agents\nKeep zero deps.\n`);
  writeFile(path.join(projectDir, "CLAUDE.md"), `# Claude Guide\nFollow conventions.\n`);
  writeFile(path.join(projectDir, "rules", "style.md"), `# Style Rules\n2-space indent.\n`);

  // 3. MCP Config with sensitive secrets
  const mcpPath = path.join(homeDir, ".gemini", "antigravity-cli", "mcp_config.json");
  const rawSecretToken = ["sk", "SUPERSECRETTOKEN1234567890"].join("-");
  const rawAuthHeader = "Bearer topsecret_bearer_token_999";
  const rawUrlSecret = "my_secret_query_token_xyz";
  const rawArgSecret = "arg_secret_key_8888";
  writeFile(
    mcpPath,
    JSON.stringify(
      {
        mcpServers: {
          "demo-mcp": {
            command: process.execPath,
            args: ["server.mjs", `--api-key=${rawArgSecret}`, "--port", "3000"],
            env: {
              API_TOKEN: rawSecretToken,
              NODE_ENV: "production",
            },
            headers: {
              Authorization: rawAuthHeader,
            },
            url: `https://mcp.example.com/sse?token=${rawUrlSecret}&mode=fast`,
          },
          "disabled-mcp": {
            command: "/nonexistent/binary/path",
            disabled: true,
          },
        },
      },
      null,
      2,
    ),
  );

  // 4. Hooks in settings.json
  writeFile(
    path.join(homeDir, ".gemini", "config", "settings.json"),
    JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: "node check-cmd.mjs", timeout: 5000 }],
            },
          ],
          SessionStart: [{ type: "command", command: "node snapshot.mjs" }],
        },
      },
      null,
      2,
    ),
  );

  const mgr = new ExtensionsManager({ stateDir, homeDir, logger: makeSilentLogger() });
  const all = mgr.listAll({ cwd: projectDir });

  // Verify Skills
  assert.equal(all.skills.length, 4);
  const deploySkill = all.skills.find((s) => s.name === "deploy-check");
  assert.equal(deploySkill.scope, "global");
  assert.equal(deploySkill.health, "healthy");
  const repoSkill = all.skills.find((s) => s.name === "repo-lint");
  assert.equal(repoSkill.scope, "project");
  const warnSkill = all.skills.find((s) => s.name === "Only Heading");
  assert.equal(warnSkill.health, "warning");
  const brokenSkill = all.skills.find((s) => s.name === "broken-link-skill");
  assert.equal(brokenSkill.health, "error");

  // Verify Rules
  assert.equal(all.rules.length, 4);
  assert.ok(all.rules.some((r) => r.name === "AGENTS.md" && r.scope === "project"));
  assert.ok(all.rules.some((r) => r.name === "CLAUDE.md" && r.scope === "project"));
  assert.ok(all.rules.some((r) => r.name === "style.md" && r.scope === "project"));
  assert.ok(all.rules.some((r) => r.name === "safety.md" && r.trigger === "always_on"));

  // Verify MCP & strict secret redaction
  const serializedAll = JSON.stringify(all);
  assert.equal(serializedAll.includes(rawSecretToken), false, "API_TOKEN secret leaked");
  assert.equal(serializedAll.includes(rawAuthHeader), false, "Authorization header leaked");
  assert.equal(serializedAll.includes(rawUrlSecret), false, "URL token query secret leaked");
  assert.equal(serializedAll.includes(rawArgSecret), false, "CLI arg secret leaked");

  const demoMcp = all.mcpServers.find((m) => m.name === "demo-mcp");
  assert.equal(demoMcp.enabled, true);
  assert.equal(demoMcp.env.NODE_ENV, "production");
  assert.notEqual(demoMcp.env.API_TOKEN, rawSecretToken);
  assert.match(demoMcp.env.API_TOKEN, /\*\*\*/);
  assert.match(demoMcp.url, /token=\*\*\*/);
  assert.match(demoMcp.args[1], /^--api-key=.*\*\*\*/);

  const disabledMcp = all.mcpServers.find((m) => m.name === "disabled-mcp");
  assert.equal(disabledMcp.enabled, false);
  assert.equal(disabledMcp.health, "disabled");

  // Verify Hooks
  assert.equal(all.hooks.length, 2);
  assert.ok(all.hooks.some((h) => h.event === "PreToolUse" && h.matcher === "run_command" && h.timeout === 5000));
  assert.ok(all.hooks.some((h) => h.event === "SessionStart" && h.command === "node snapshot.mjs"));

  // Verify MCP toggle preserves raw secrets on disk
  const toggledOff = mgr.toggleMcpServer("demo-mcp", false);
  assert.equal(toggledOff.enabled, false);
  assert.equal(toggledOff.health, "disabled");
  const diskAfterToggle = JSON.parse(fs.readFileSync(mcpPath, "utf8"));
  assert.equal(diskAfterToggle.mcpServers["demo-mcp"].disabled, true);
  assert.equal(diskAfterToggle.mcpServers["demo-mcp"].env.API_TOKEN, rawSecretToken); // real secret preserved!

  const toggledOn = mgr.toggleMcpServer("demo-mcp", true);
  assert.equal(toggledOn.enabled, true);
  assert.throws(() => mgr.toggleMcpServer("unknown-mcp", true), (e) => e.statusCode === 404);

  // Verify readFileSafe redacts MCP config and blocks direct writeFileSafe to MCP config
  const mcpRead = mgr.readFileSafe(mcpPath);
  assert.equal(mcpRead.redacted, true);
  assert.equal(mcpRead.writable, false);
  assert.equal(mcpRead.content.includes(rawSecretToken), false);
  assert.throws(() => mgr.writeFileSafe(mcpPath, "{}"), (e) => e.statusCode === 403);
});

test("ExtensionsManager readFileSafe and writeFileSafe enforce strict sandboxing and block symlink/traversal escapes", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const homeDir = path.join(tmpDir, "home");
  const stateDir = path.join(tmpDir, "state");
  const projectDir = path.join(tmpDir, "project");
  const outsideSecret = path.join(tmpDir, "outside-secret.md");
  writeFile(outsideSecret, "TOP SECRET OUTSIDE");
  writeFile(path.join(homeDir, ".ssh", "id_rsa"), "PRIVATE KEY");
  writeFile(path.join(projectDir, "package.json"), '{"name":"demo"}');
  writeFile(path.join(projectDir, "AGENTS.md"), "# Initial Rules\n");

  const skillFile = path.join(homeDir, ".gemini", "config", "skills", "my-skill", "SKILL.md");
  writeFile(skillFile, "# My Skill\nInitial\n");

  // Malicious symlink placed inside allowed skills folder pointing outside
  const evilSymlinkDir = path.join(homeDir, ".gemini", "config", "skills", "evil-link");
  fs.mkdirSync(evilSymlinkDir, { recursive: true });
  const evilSymlinkFile = path.join(evilSymlinkDir, "SKILL.md");
  fs.symlinkSync(outsideSecret, evilSymlinkFile);

  const mgr = new ExtensionsManager({ stateDir, homeDir, logger: makeSilentLogger() });
  mgr.listAll({ cwd: projectDir });

  // Allowed reads & writes
  const readSkill = mgr.readFileSafe(skillFile);
  assert.equal(readSkill.writable, true);
  assert.match(readSkill.content, /Initial/);

  mgr.writeFileSafe(skillFile, "# My Skill\nUpdated content\n");
  assert.equal(mgr.readFileSafe(skillFile).content, "# My Skill\nUpdated content\n");

  mgr.writeFileSafe(path.join(projectDir, "AGENTS.md"), "# Updated Repo Rules\n");
  assert.equal(mgr.readFileSafe(path.join(projectDir, "AGENTS.md")).content, "# Updated Repo Rules\n");

  // Forbidden reads & writes (403)
  const forbiddenPaths = [
    "/etc/passwd",
    path.join(homeDir, ".ssh", "id_rsa"),
    path.join(projectDir, "package.json"),
    path.join(projectDir, "src", "index.js"),
    path.join(homeDir, ".gemini", "config", "skills", "..", "..", "..", "outside-secret.md"),
    outsideSecret,
    evilSymlinkFile,
  ];
  for (const badPath of forbiddenPaths) {
    assert.throws(() => mgr.readFileSafe(badPath), (e) => e.statusCode === 403, `readFileSafe should block ${badPath}`);
    assert.throws(
      () => mgr.writeFileSafe(badPath, "pwned"),
      (e) => e.statusCode === 403,
      `writeFileSafe should block ${badPath}`,
    );
  }
  // Confirm outside file untouched
  assert.equal(fs.readFileSync(outsideSecret, "utf8"), "TOP SECRET OUTSIDE");
});

test("ExtensionsManager custom Slash prompt templates CRUD and persistence", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateDir = path.join(tmpDir, "state");
  const homeDir = path.join(tmpDir, "home");
  const mgr = new ExtensionsManager({ stateDir, homeDir, logger: makeSilentLogger() });
  assert.deepEqual(mgr.listTemplates(), []);

  // Validation
  assert.throws(() => mgr.saveTemplate({ cmd: "", prompt: "hello" }), (e) => e.statusCode === 400);
  assert.throws(() => mgr.saveTemplate({ cmd: "/bad cmd!", prompt: "hello" }), (e) => e.statusCode === 400);
  assert.throws(() => mgr.saveTemplate({ cmd: "/valid", prompt: "" }), (e) => e.statusCode === 400);

  // Create (auto-prefixes `/`)
  const created = mgr.saveTemplate({
    cmd: "review-pr",
    title: "PR 深度评审",
    desc: "检查逻辑、并发与回归风险",
    prompt: "请从状态机、边界条件与回归测试三个维度评审当前 MR。",
    scope: "global",
  });
  assert.equal(created.cmd, "/review-pr");
  assert.match(created.id, /^tpl_\d+_[a-f0-9]+$/);
  assert.equal(mgr.listTemplates().length, 1);

  // Duplicate cmd rejected with 409
  assert.throws(
    () => mgr.saveTemplate({ cmd: "/review-pr", prompt: "duplicate" }),
    (e) => e.statusCode === 409,
  );

  // Update existing template
  const updated = mgr.saveTemplate({
    id: created.id,
    cmd: "/review-pr",
    title: "PR 深度评审 v2",
    desc: "更新说明",
    prompt: "新版评审指令",
    scope: "workspace",
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.title, "PR 深度评审 v2");
  assert.equal(updated.scope, "workspace");

  // Reload from disk in fresh instance
  const reloaded = new ExtensionsManager({ stateDir, homeDir, logger: makeSilentLogger() });
  const loadedList = reloaded.listTemplates();
  assert.equal(loadedList.length, 1);
  assert.equal(loadedList[0].title, "PR 深度评审 v2");
  assert.equal(loadedList[0].prompt, "新版评审指令");

  // Delete
  reloaded.deleteTemplate(created.id);
  assert.deepEqual(reloaded.listTemplates(), []);
  assert.throws(() => reloaded.deleteTemplate("tpl_missing"), (e) => e.statusCode === 404);
});

test("window.WorkbenchExtensionsPanel exposes required API contract (init, renderInto, refresh)", () => {
  const src = fs.readFileSync(path.resolve("src/ui/extensions-panel.js"), "utf8");
  const sandbox = { window: {}, console, setTimeout, clearTimeout, Date, Number, Math, String, Array, Object, Set, Map, RegExp, Error, Promise, URLSearchParams };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: "extensions-panel.js" });

  const panel = sandbox.window.WorkbenchExtensionsPanel;
  assert.equal(typeof panel.init, "function");
  assert.equal(typeof panel.renderInto, "function");
  assert.equal(typeof panel.refresh, "function");
});
