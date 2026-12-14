import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { WorkspaceStore, WORKSPACE_PERMISSION_MODES } from "../src/workspace-store.mjs";

function makeTempDir(prefix = "workbench-ws-ext-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

test("WorkspaceStore supports extended project instructions and default config fields with persistence", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const repoDir = path.join(tmpDir, "repo-a");
  fs.mkdirSync(repoDir, { recursive: true });
  const stateDir = path.join(tmpDir, "state");

  const store = new WorkspaceStore({ stateDir, logger: makeSilentLogger() });
  assert.deepEqual(WORKSPACE_PERMISSION_MODES, ["readonly", "safe_auto", "full_auto"]);

  const created = store.create({
    name: "核心服务端",
    folders: [repoDir],
    color: "#2563eb",
    instructions: "所有接口变更需附带定向单测。\r\n禁止修改正式端口配置。",
    defaultModel: "gemini-3-pro",
    defaultEffort: "high",
    defaultPermissionMode: "safe_auto",
    defaultPreviewCommand: "node scripts/dev.mjs --port {{port}}",
    envVars: {
      NODE_ENV: "development",
      FEATURE_FLAG_X: "true",
    },
  });

  assert.equal(created.instructions, "所有接口变更需附带定向单测。\n禁止修改正式端口配置。");
  assert.equal(created.defaultModel, "gemini-3-pro");
  assert.equal(created.defaultEffort, "high");
  assert.equal(created.defaultPermissionMode, "safe_auto");
  assert.equal(created.defaultPreviewCommand, "node scripts/dev.mjs --port {{port}}");
  assert.deepEqual(created.envVars, { NODE_ENV: "development", FEATURE_FLAG_X: "true" });

  // Mutating serialized envVars must not mutate internal store state
  created.envVars.INJECTED = "bad";
  assert.equal(store.get(created.id).envVars.INJECTED, undefined);

  // Reload in fresh instance
  const reloaded = new WorkspaceStore({ stateDir, logger: makeSilentLogger() });
  const loaded = reloaded.get(created.id);
  assert.equal(loaded.instructions, "所有接口变更需附带定向单测。\n禁止修改正式端口配置。");
  assert.equal(loaded.defaultModel, "gemini-3-pro");
  assert.equal(loaded.defaultEffort, "high");
  assert.equal(loaded.defaultPermissionMode, "safe_auto");
  assert.equal(loaded.defaultPreviewCommand, "node scripts/dev.mjs --port {{port}}");
  assert.deepEqual(loaded.envVars, { NODE_ENV: "development", FEATURE_FLAG_X: "true" });

  // Partial update preserves unspecified extended fields
  const updated = reloaded.update(created.id, {
    defaultPermissionMode: "full_auto",
    envVars: { API_BASE: "http://127.0.0.1:8080" },
  });
  assert.equal(updated.defaultPermissionMode, "full_auto");
  assert.equal(updated.defaultModel, "gemini-3-pro");
  assert.equal(updated.instructions, "所有接口变更需附带定向单测。\n禁止修改正式端口配置。");
  assert.deepEqual(updated.envVars, { API_BASE: "http://127.0.0.1:8080" });

  // Clearing optional fields back to empty
  const cleared = reloaded.update(created.id, {
    instructions: "",
    defaultPermissionMode: "",
    envVars: {},
  });
  assert.equal(cleared.instructions, "");
  assert.equal(cleared.defaultPermissionMode, "");
  assert.deepEqual(cleared.envVars, {});
});

test("WorkspaceStore validates new fields atomically and loads legacy workspaces.json backward-compatibly", (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const legacyPath = path.join(stateDir, "workspaces.json");

  // Write legacy v1 file without any of the 6 new fields
  fs.writeFileSync(
    legacyPath,
    JSON.stringify(
      {
        version: 1,
        updatedAt: 1700000000000,
        workspaces: [
          {
            id: "ws_legacy_001",
            name: "旧版工作区",
            folders: [tmpDir],
            color: "#10b981",
            createdAt: 1700000000000,
            updatedAt: 1700000000000,
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const store = new WorkspaceStore({ stateDir, logger: makeSilentLogger() });
  const ws = store.get("ws_legacy_001");
  assert.ok(ws);
  assert.equal(ws.name, "旧版工作区");
  assert.equal(ws.instructions, "");
  assert.equal(ws.defaultModel, "");
  assert.equal(ws.defaultEffort, "");
  assert.equal(ws.defaultPermissionMode, "");
  assert.equal(ws.defaultPreviewCommand, "");
  assert.deepEqual(ws.envVars, {});

  // Validation rejects invalid permission mode & invalid envVars without partial mutation
  assert.throws(
    () => store.update(ws.id, { name: "不应生效的名称", defaultPermissionMode: "sudo_all" }),
    (err) => err.statusCode === 400,
  );
  assert.equal(store.get(ws.id).name, "旧版工作区");

  assert.throws(
    () => store.update(ws.id, { envVars: ["not", "an", "object"] }),
    (err) => err.statusCode === 400,
  );
  assert.throws(
    () => store.update(ws.id, { envVars: { "123BAD": "val" } }),
    (err) => err.statusCode === 400,
  );

  // Valid update on legacy workspace persists cleanly
  const upgraded = store.update(ws.id, {
    instructions: "遵循原有代码风格",
    defaultPermissionMode: "readonly",
    envVars: { TZ: "Asia/Shanghai" },
  });
  assert.equal(upgraded.defaultPermissionMode, "readonly");
  assert.deepEqual(upgraded.envVars, { TZ: "Asia/Shanghai" });
});
