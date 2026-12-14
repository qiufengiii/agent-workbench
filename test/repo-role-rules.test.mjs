import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  collectEffectiveRepoRoleRules,
  extractManagedWorktreeDir,
  extractRepoIdentityFromMr,
  matchesManagedWorktreeDir,
  resolveRepoRoleRules,
  resolveTargetRepoContext,
} from "../src/repo-role-rules.mjs";
import { buildRoleSystemPrompt } from "../src/collab-chat-manager.mjs";
import { createPluginHost } from "../src/plugin-host.mjs";

function makeTempDir(prefix = "workbench-repo-rules-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSilentLogger() {
  return {
    log() {},
    info() {},
    warn() {},
    error() {},
    debug() {},
  };
}

function createSampleSkillTree(rootDir, skillName = "acme-dev-skills") {
  const skillDir = path.join(rootDir, ".codex", "skills", skillName);
  const refsDir = path.join(skillDir, "references");
  fs.mkdirSync(refsDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Acme Dev Skills\n", "utf8");
  for (const name of [
    "development-workflow.md",
    "author-workflow.md",
    "reviewer-workflow.md",
    "review-standards.md",
    "review-and-convergence.md",
    "code-review-checklist.md",
  ]) {
    fs.writeFileSync(path.join(refsDir, name), `# ${name}\n`, "utf8");
  }
  return skillDir;
}

function buildSampleConfigRule(skillDir = "~/.codex/skills/acme-dev-skills", overrides = {}) {
  return {
    id: "acme-service-rules",
    name: "acme-dev-skills",
    repos: ["acme-service"],
    skillDir,
    skillDirEnv: "ACME_DEV_SKILLS_DIR",
    roles: {
      dev: {
        entry: "SKILL.md",
        refs: [
          "references/development-workflow.md",
          "references/author-workflow.md",
          "references/code-review-checklist.md",
        ],
      },
      qa: {
        entry: "SKILL.md",
        refs: [
          "references/development-workflow.md",
          "references/code-review-checklist.md",
          "references/review-standards.md",
        ],
      },
      mr_review: {
        peer_review: {
          entry: "SKILL.md",
          refs: [
            "references/reviewer-workflow.md",
            "references/review-standards.md",
            "references/review-and-convergence.md",
            "references/code-review-checklist.md",
          ],
        },
        author_gateway: {
          entry: "SKILL.md",
          refs: ["references/author-workflow.md", "references/review-and-convergence.md"],
        },
      },
    },
    ...overrides,
  };
}

test("config.repoRoleRules injects external Skill pointers for dev, qa, and mr_review (peer_review + author_gateway) in core rules section", () => {
  const tmpHome = makeTempDir("workbench-home-");
  try {
    const skillDir = createSampleSkillTree(tmpHome);
    const config = { repoRoleRules: [buildSampleConfigRule()] };
    const chat = {
      id: "chat_acme_1",
      title: "Acme Service Task",
      defaultCwd: "/Users/demo/acme-service",
    };

    // 1. dev role
    const devPrompt = buildRoleSystemPrompt(
      chat,
      { id: "m_dev", role: "dev", label: "研发" },
      { config, homeDir: tmpHome, env: {} },
    );
    assert.match(devPrompt, /【外部仓库规则指针（最高优先级 · 实时读取）】/);
    assert.ok(devPrompt.includes(path.join(skillDir, "SKILL.md")));
    assert.ok(devPrompt.includes(path.join(skillDir, "references/development-workflow.md")));
    assert.ok(devPrompt.includes(path.join(skillDir, "references/author-workflow.md")));
    assert.ok(devPrompt.includes(path.join(skillDir, "references/code-review-checklist.md")));
    assert.ok(!devPrompt.includes(path.join(skillDir, "references/reviewer-workflow.md")));
    assert.ok(
      devPrompt.indexOf("【外部仓库规则指针") < devPrompt.indexOf("【群内协作动作协议】"),
      "role rule pointer must be injected near core rules, not inside the protocol block",
    );

    // 2. qa role
    const qaPrompt = buildRoleSystemPrompt(
      chat,
      { id: "m_qa", role: "qa", label: "测试" },
      { config, homeDir: tmpHome, env: {} },
    );
    assert.ok(qaPrompt.includes(path.join(skillDir, "references/review-standards.md")));
    assert.ok(qaPrompt.includes(path.join(skillDir, "references/code-review-checklist.md")));
    assert.ok(!qaPrompt.includes(path.join(skillDir, "references/author-workflow.md")));
    assert.ok(qaPrompt.indexOf("【外部仓库规则指针") < qaPrompt.indexOf("【群内协作动作协议】"));

    // 3. mr_review peer_review omits generic conflicting criteria and points to reviewer refs
    const peerPrompt = buildRoleSystemPrompt(
      chat,
      {
        id: "m_peer",
        role: "mr_review",
        engine: "agy",
        mrReviewMode: "peer_review",
        label: "MR评审",
        peerMr: { repoName: "acme-service", mrId: "42", title: "Fix race" },
      },
      { config, homeDir: tmpHome, env: {} },
    );
    assert.equal(peerPrompt.split("【外部仓库规则指针（最高优先级 · 实时读取）】").length - 1, 1);
    assert.ok(peerPrompt.includes(path.join(skillDir, "references/reviewer-workflow.md")));
    assert.ok(peerPrompt.includes(path.join(skillDir, "references/review-and-convergence.md")));
    assert.ok(peerPrompt.includes("【Workbench 只读评审工具与执行闭环】"));
    assert.ok(
      !peerPrompt.includes("【独立只读代码评审协议（通用 PR/MR 审查）】"),
      "must not inject conflicting generic hardcoded review criteria when external rule pointer matches",
    );

    // 4. mr_review author_gateway points to author_gateway refs
    const gatewayPrompt = buildRoleSystemPrompt(
      chat,
      {
        id: "m_gw",
        role: "mr_review",
        engine: "mr_gateway",
        mrReviewMode: "author_gateway",
        label: "MR评审",
        mr: { repoName: "acme-service", mrId: "77", title: "Add feature" },
      },
      { config, homeDir: tmpHome, env: {} },
    );
    assert.equal(gatewayPrompt.split("【外部仓库规则指针（最高优先级 · 实时读取）】").length - 1, 1);
    assert.ok(gatewayPrompt.includes(path.join(skillDir, "SKILL.md")));
    assert.ok(gatewayPrompt.includes(path.join(skillDir, "references/author-workflow.md")));
    assert.ok(gatewayPrompt.includes(path.join(skillDir, "references/review-and-convergence.md")));
    assert.ok(!gatewayPrompt.includes(path.join(skillDir, "references/reviewer-workflow.md")));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("gracefully degrades silently when skillDir does not exist locally or blocks path traversal", () => {
  const tmpHome = makeTempDir("workbench-missing-skill-");
  const outsideFile = path.join(tmpHome, "secret.md");
  fs.writeFileSync(outsideFile, "TOP SECRET", "utf8");

  try {
    const config = { repoRoleRules: [buildSampleConfigRule("~/.codex/skills/non-existent-skill")] };
    const chat = { id: "chat_missing", title: "Missing Skill", defaultCwd: "/Users/demo/acme-service" };

    // Missing skillDir -> silent fallback to default prompt, no error
    const devPrompt = buildRoleSystemPrompt(
      chat,
      { id: "m_dev", role: "dev", label: "研发" },
      { config, homeDir: tmpHome, env: {} },
    );
    assert.ok(!devPrompt.includes("【外部仓库规则指针"));

    const peerPrompt = buildRoleSystemPrompt(
      chat,
      {
        id: "m_peer",
        role: "mr_review",
        engine: "agy",
        label: "MR评审",
        peerMr: { repoName: "acme-service", mrId: "10" },
      },
      { config, homeDir: tmpHome, env: {} },
    );
    assert.ok(!peerPrompt.includes("【外部仓库规则指针"));
    assert.ok(peerPrompt.includes("【独立只读代码评审协议（通用 PR/MR 审查）】"));

    // Existing skillDir with traversal path -> strictly ignored
    const validSkillDir = path.join(tmpHome, "safe-skill");
    fs.mkdirSync(validSkillDir, { recursive: true });
    const traversalCfg = {
      repoRoleRules: [
        {
          id: "traversal-test",
          repos: ["acme-service"],
          skillDir: validSkillDir,
          roles: { dev: { entry: "../secret.md", refs: ["../../secret.md"] } },
        },
      ],
    };
    const res = resolveRepoRoleRules({
      role: "dev",
      chat,
      config: traversalCfg,
      homeDir: tmpHome,
      env: {},
    });
    assert.equal(res.matched, false);
    assert.equal(res.promptText, "");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("config.repoRoleRules overrides or disables plugin rules by id, and supports env var override", async () => {
  const tmpRoot = makeTempDir("workbench-override-");
  const codeDir = path.join(tmpRoot, "code");
  const pluginsDir = path.join(codeDir, "plugins");
  const defaultSkillDir = createSampleSkillTree(path.join(tmpRoot, "home-default"), "default-skill");
  const customSkillDir = createSampleSkillTree(path.join(tmpRoot, "home-custom"), "custom-skill");
  const envSkillDir = createSampleSkillTree(path.join(tmpRoot, "home-env"), "env-skill");

  try {
    const pluginDir = path.join(pluginsDir, "acme-collab");
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        id: "acme-collab",
        name: "Acme Collab",
        version: "1.0.0",
        entry: "index.mjs",
        defaultEnabled: true,
      }),
    );
    fs.writeFileSync(
      path.join(pluginDir, "index.mjs"),
      `
export function register(api) {
  api.registerCollabExtension({
    id: "acme-ext",
    repoRoleRules: [
      {
        id: "acme-rule",
        name: "plugin-default-rules",
        repos: ["acme-service"],
        skillDir: ${JSON.stringify(defaultSkillDir)},
        skillDirEnv: "ACME_SKILL_OVERRIDE",
        roles: {
          dev: { entry: "SKILL.md", refs: ["references/development-workflow.md"] },
          qa: { entry: "SKILL.md", refs: ["references/review-standards.md"] },
        },
      },
    ],
    buildRoleRules({ role, workspace }) {
      if (role === "dev" && workspace?.name === "RuleWorkspace") {
        return "【插件补充角色纪律】遵守工作区 RuleWorkspace 的自定义约定。";
      }
      return "";
    },
  });
}
`,
    );

    const host = createPluginHost({
      codeDir,
      dataDir: path.join(tmpRoot, "data"),
      disableLocalPlugins: true,
      logger: createSilentLogger(),
    });
    await host.loadAll();

    const chat = { id: "c1", title: "Override Test", defaultCwd: "/Users/demo/acme-service" };
    const workspace = { name: "RuleWorkspace", folders: ["/Users/demo/acme-service"] };

    // 1. Plugin default applies + buildRoleRules receives workspace
    const p1 = buildRoleSystemPrompt(
      chat,
      { id: "m1", role: "dev", label: "研发" },
      { workspace, pluginHost: host, config: {}, env: {} },
    );
    assert.ok(p1.includes(path.join(defaultSkillDir, "SKILL.md")));
    assert.ok(p1.includes("【插件补充角色纪律】遵守工作区 RuleWorkspace 的自定义约定。"));
    assert.ok(p1.indexOf("【插件补充角色纪律】") < p1.indexOf("【群内协作动作协议】"));

    // 2. Config overrides skillDir by id while keeping plugin repos & roles
    const p2 = buildRoleSystemPrompt(
      chat,
      { id: "m1", role: "dev", label: "研发" },
      {
        workspace,
        pluginHost: host,
        config: {
          repoRoleRules: [{ id: "acme-rule", skillDir: customSkillDir }],
        },
        env: {},
      },
    );
    assert.ok(p2.includes(path.join(customSkillDir, "SKILL.md")));
    assert.ok(!p2.includes(defaultSkillDir));

    // 3. Env var overrides skillDir when set
    const p3 = buildRoleSystemPrompt(
      chat,
      { id: "m1", role: "dev", label: "研发" },
      {
        workspace,
        pluginHost: host,
        config: {
          repoRoleRules: [{ id: "acme-rule", skillDir: customSkillDir }],
        },
        env: { ACME_SKILL_OVERRIDE: envSkillDir },
      },
    );
    assert.ok(p3.includes(path.join(envSkillDir, "SKILL.md")));

    // 4. Config disables plugin rule via enabled: false
    const p4 = buildRoleSystemPrompt(
      chat,
      { id: "m1", role: "dev", label: "研发" },
      {
        workspace,
        pluginHost: host,
        config: {
          repoRoleRules: [{ id: "acme-rule", enabled: false }],
        },
        env: {},
      },
    );
    assert.ok(!p4.includes("【外部仓库规则指针"));
    assert.ok(!p4.includes(defaultSkillDir));

    // 5. Priority ordering among distinct rules
    const ordered = collectEffectiveRepoRoleRules({
      pluginHost: host,
      config: {
        repoRoleRules: [
          {
            id: "high-prio",
            priority: 50,
            repos: ["acme-service"],
            skillDir: customSkillDir,
            roles: { dev: { entry: "SKILL.md" } },
          },
        ],
      },
    });
    assert.equal(ordered[0].id, "high-prio");
    assert.equal(ordered[1].id, "acme-rule");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("repository matcher handles subdirectories, managed/linked worktrees, multi-folder workspaces, and MR priority precisely", () => {
  const tmpRoot = makeTempDir("workbench-match-");
  try {
    const skillDir = createSampleSkillTree(tmpRoot);
    const config = { repoRoleRules: [buildSampleConfigRule(skillDir)] };

    // Create real on-disk repo + linked git worktree + mock managed worktree nested inside a different git repo
    const realHostRepo = path.join(tmpRoot, "workbench-host");
    fs.mkdirSync(path.join(realHostRepo, ".git"), { recursive: true });
    const mockManagedWtInsideHost = path.join(realHostRepo, "state", "worktrees", "acme-service-mr-505", "apps", "api");
    fs.mkdirSync(mockManagedWtInsideHost, { recursive: true });

    const realAcmeRepo = path.join(tmpRoot, "acme-service");
    fs.mkdirSync(path.join(realAcmeRepo, ".git", "worktrees", "wt1"), { recursive: true });
    const realLinkedWt = path.join(tmpRoot, "custom-wt-dir");
    fs.mkdirSync(path.join(realLinkedWt, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(realLinkedWt, ".git"),
      `gitdir: ${path.join(realAcmeRepo, ".git", "worktrees", "wt1")}\n`,
      "utf8",
    );

    const resolve = (opts) => resolveRepoRoleRules({ role: "dev", config, homeDir: tmpRoot, env: {}, ...opts });

    // Direct repo & nested subdirectory
    assert.equal(resolve({ chat: { defaultCwd: "/Users/demo/acme-service" } }).matched, true);
    assert.equal(resolve({ chat: { defaultCwd: "/Users/demo/acme-service/apps/server/src" } }).matched, true);

    // Managed worktrees (synthetic & nested inside another real git repo!)
    assert.equal(
      resolve({ member: { role: "dev", cwd: "/Users/demo/workbench/state/worktrees/acme-service-mr-505" } }).matched,
      true,
    );
    assert.equal(
      resolve({ member: { role: "dev", cwd: "/Users/demo/workbench/state/worktrees/acme-service-peer-mr-12/packages/core" } }).matched,
      true,
    );
    assert.equal(
      resolve({ member: { role: "dev", cwd: "/Users/demo/workbench/state/worktrees/acme-service-962805_242" } }).matched,
      true,
    );
    assert.equal(
      resolve({ member: { role: "dev", cwd: "/Users/demo/workbench/state/worktrees/org_acme-service-mr-9" } }).matched,
      true,
    );
    assert.equal(resolve({ member: { role: "dev", cwd: mockManagedWtInsideHost } }).matched, true);

    // Real on-disk linked git worktree at arbitrary directory name
    assert.equal(resolve({ member: { role: "dev", cwd: path.join(realLinkedWt, "src") } }).matched, true);

    // Sibling repos & lookalike worktree names MUST NOT match
    assert.equal(
      resolve({ member: { role: "dev", cwd: "/Users/demo/workbench/state/worktrees/acme-service-extra-mr-5" } }).matched,
      false,
    );
    assert.equal(
      resolve({ member: { role: "dev", cwd: "/Users/demo/workbench/state/worktrees/acme-web-962805_242" } }).matched,
      false,
    );
    assert.equal(resolve({ chat: { defaultCwd: "/Users/demo/acme-web" } }).matched, false);
    assert.equal(resolve({ chat: { defaultCwd: "/Users/demo/acme-service-backup" } }).matched, false);

    // Multi-folder workspace MUST NOT leak match to sibling folders or empty defaultCwd
    const multiWs = {
      name: "Acme Suite",
      folders: ["/Users/demo/acme-service", "/Users/demo/acme-web", "/Users/demo/acme-cli"],
    };
    assert.equal(resolve({ chat: { defaultCwd: "/Users/demo/acme-web" }, workspace: multiWs }).matched, false);
    assert.equal(resolve({ chat: { defaultCwd: "" }, workspace: multiWs }).matched, false);

    // Single-folder workspace fallback DOES match when chat.defaultCwd & member.cwd are empty
    const singleWs = { name: "Acme Service", folders: ["/Users/demo/acme-service"] };
    assert.equal(resolve({ chat: { defaultCwd: "" }, workspace: singleWs }).matched, true);

    // MR target takes strict precedence over chat.defaultCwd / member.cwd
    assert.equal(
      resolve({
        role: "mr_review",
        reviewMode: "peer_review",
        chat: { defaultCwd: "/Users/demo/workbench-app" },
        member: {
          role: "mr_review",
          engine: "agy",
          cwd: "/Users/demo/workbench-app",
          peerMr: { repoName: "acme-service", mrId: "101" },
        },
      }).matched,
      true,
    );
    assert.equal(
      resolve({
        role: "mr_review",
        reviewMode: "peer_review",
        chat: { defaultCwd: "/Users/demo/workbench-app" },
        member: {
          role: "mr_review",
          engine: "agy",
          peerMr: { mrUrl: "https://gitlab.example.test/org/acme-service/-/merge_requests/101" },
        },
      }).matched,
      true,
    );
    assert.equal(
      resolve({
        role: "mr_review",
        reviewMode: "peer_review",
        chat: { defaultCwd: "/Users/demo/acme-service" },
        member: {
          role: "mr_review",
          engine: "agy",
          cwd: "/Users/demo/acme-service",
          peerMr: { repoName: "acme-web", mrId: "202" },
        },
      }).matched,
      false,
    );
    assert.equal(
      resolve({
        role: "mr_review",
        reviewMode: "author_gateway",
        chat: { defaultCwd: "/Users/demo/acme-service" },
        member: {
          role: "mr_review",
          engine: "mr_gateway",
          mr: { repoName: "acme-web", mrId: "303" },
        },
      }).matched,
      false,
    );

    // Helper unit assertions
    assert.equal(extractManagedWorktreeDir("/a/b/state/worktrees/acme-service-mr-1/src"), "acme-service-mr-1");
    assert.equal(matchesManagedWorktreeDir("acme-service-805_242-399_269", "acme-service"), true);
    assert.equal(matchesManagedWorktreeDir("acme-service-web-805_242", "acme-service"), false);
    assert.deepEqual(
      extractRepoIdentityFromMr({ url: "https://github.com/org/acme-service/pull/88" }),
      { repoPath: "org/acme-service", repoName: "acme-service" },
    );
    assert.equal(
      resolveTargetRepoContext({
        chat: { defaultCwd: "" },
        workspace: multiWs,
      }).source,
      "none",
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
