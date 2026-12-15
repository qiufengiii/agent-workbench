import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PROVIDER_PRESETS,
  ProviderRegistry,
  VALID_EFFORT_LEVELS,
  buildCodexCliArgs,
  createCodexStreamState,
  discoverLocalCodexModels,
  normalizeEffort,
  normalizeModelEntry,
  parseCodexCatalogJson,
  parseCodexConfigToml,
  parseCodexStreamEvent,
  runWithProvider,
} from "../src/provider-adapter.mjs";
import { CollabChatManager } from "../src/collab-chat-manager.mjs";
import { createAdminServer, parseAgyModelsOutput } from "../src/admin-server.mjs";
import { WorkspaceStore } from "../src/workspace-store.mjs";
import { resolveContextWindowMax } from "../src/agy-pool.mjs";

function makeTempDir(prefix = "wb-codex-models-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutableScript(dir, name, body) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  return filePath;
}

async function reqJson(base, urlPath, { method = "GET", body = null } = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

test("normalizeEffort supports all 9 Codex/CLI effort levels and parseCodexConfigToml parses sections, quotes, comments, and multi-line arrays", () => {
  for (const level of VALID_EFFORT_LEVELS) {
    assert.equal(normalizeEffort(level.toUpperCase()), level);
  }
  assert.deepEqual(VALID_EFFORT_LEVELS, [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
  assert.equal(normalizeEffort("bogus"), "");

  const toml = `
# Top-level Codex configuration
model = "custom/gpt-5-demo" # active default model
model_reasoning_effort = "xhigh"
model_context_window = 500_000
model_catalog_json = "~/custom-codex/catalog.json"
model_provider = 'demo-gateway'

[model_providers.demo]
model = "should-not-override-top-level"
base_url = "https://example.com/v1#fragment"

[desktop]
enabled-reasoning-efforts = [
  "ultra",
  "high",
  "low",
  "none",
  "minimal",
  "medium",
  "xhigh",
  "max",
  "persistent",
  "invalid-level"
]
`;
  const parsed = parseCodexConfigToml(toml);
  assert.equal(parsed.model, "custom/gpt-5-demo");
  assert.equal(parsed.modelReasoningEffort, "xhigh");
  assert.equal(parsed.modelContextWindow, 500_000);
  assert.equal(parsed.modelCatalogJson, "~/custom-codex/catalog.json");
  assert.equal(parsed.modelProvider, "demo-gateway");
  // Sorted in canonical order and invalid values dropped
  assert.deepEqual(parsed.enabledReasoningEfforts, [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
});

test("discoverLocalCodexModels merges model_catalog_json + models_cache.json, filters hidden models & efforts, pins default model first, and handles fallbacks", (t) => {
  const root = makeTempDir("wb-codex-disc-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeHome = path.join(root, "home");
  const codexHome = path.join(fakeHome, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });

  // Direct parseCodexCatalogJson handles raw arrays, hidden filtering, and priority ordering
  const parsedCatalog = parseCodexCatalogJson([
    { slug: "m-low-prio", priority: 10, visibility: "list" },
    { slug: "m-hidden", priority: 1, visibility: "hide" },
    { slug: "m-high-prio", priority: 2, visibility: "list" },
  ]);
  assert.deepEqual(
    parsedCatalog.map((m) => m.id),
    ["m-high-prio", "m-low-prio"],
  );

  // 1) Empty codex home -> safe fallback to PROVIDER_PRESETS.codex.models
  const emptyRes = discoverLocalCodexModels({ codexHome, homeDir: fakeHome });
  assert.equal(emptyRes.configSource, "preset");
  assert.equal(emptyRes.defaultModel, PROVIDER_PRESETS.codex.defaultModel);
  assert.equal(emptyRes.models.length, PROVIDER_PRESETS.codex.models.length);
  assert.equal(emptyRes.models[0].isDefault, true);
  assert.equal(emptyRes.models[0].cliProvider, "codex");
  assert.equal(emptyRes.models[0].effortMode, "flag");

  // 2) Full config.toml + ~/model_catalog_json + models_cache.json
  const catalogFile = path.join(fakeHome, "my-catalog.json");
  fs.writeFileSync(
    catalogFile,
    JSON.stringify({
      models: [
        {
          slug: "demo/model-b",
          display_name: "Demo Model B",
          description: "Secondary demo model",
          visibility: "list",
          priority: 2,
          default_reasoning_level: "max",
          supported_reasoning_levels: [
            { effort: "ultra", description: "Max delegation" },
            { effort: "low", description: "Fast" },
            { effort: "max", description: "Deep" },
            { effort: "high", description: "Balanced" },
          ],
          context_window: 400_000,
        },
        {
          slug: "demo/model-hidden",
          display_name: "Hidden Model",
          visibility: "hide",
          priority: 0,
        },
        {
          slug: "demo/model-a",
          display_name: "Demo Model A",
          description: "",
          visibility: "list",
          priority: 1,
          default_reasoning_level: "medium",
          supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"],
          context_window: 0,
        },
      ],
    }),
    "utf8",
  );

  fs.writeFileSync(
    path.join(codexHome, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "demo/model-a",
          display_name: "Cache Name Should Not Override",
          description: "Enriched description from cache",
          visibility: "list",
          priority: 5,
          context_window: 640_000,
        },
        {
          slug: "gpt-5.2-codex",
          display_name: "GPT-5.2 Codex",
          description: "Cached extra model",
          visibility: "list",
          priority: 1,
          default_reasoning_level: "high",
          supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }, { effort: "high" }],
          context_window: 320_000,
        },
        {
          slug: "internal-hidden-cache",
          visibility: "hide",
        },
      ],
    }),
    "utf8",
  );

  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'model = "demo/model-b"',
      'model_reasoning_effort = "high"',
      "model_context_window = 500000",
      'model_catalog_json = "~/my-catalog.json"',
      "[desktop]",
      'enabled-reasoning-efforts = ["high", "low", "medium", "xhigh"]',
    ].join("\n"),
    "utf8",
  );

  const fullRes = discoverLocalCodexModels({
    env: { CODEX_HOME: codexHome, HOME: fakeHome },
    homeDir: fakeHome,
  });

  assert.equal(fullRes.configSource, "model_catalog_json+models_cache");
  assert.equal(fullRes.defaultModel, "demo/model-b");
  assert.equal(fullRes.defaultEffort, "high");
  assert.equal(fullRes.configContextWindow, 500_000);
  // Hidden models must be excluded
  assert.equal(fullRes.models.some((m) => m.id === "demo/model-hidden"), false);
  assert.equal(fullRes.models.some((m) => m.id === "internal-hidden-cache"), false);
  // Order: active config model pinned first, then primary catalog by priority, then cache additions
  assert.deepEqual(
    fullRes.models.map((m) => m.id),
    ["demo/model-b", "demo/model-a", "gpt-5.2-codex"],
  );

  // Check unified ModelEntry contract on every item
  const [mB, mA, mCache] = fullRes.models;
  assert.equal(mB.isDefault, true);
  assert.equal(mA.isDefault, false);
  assert.equal(mCache.isDefault, false);
  assert.equal(mB.baseId, "demo/model-b");
  assert.equal(mB.baseLabel, "Demo Model B");
  assert.equal(mB.effort, "");
  assert.equal(mB.effortMode, "flag");
  assert.equal(mB.cliProvider, "codex");
  assert.equal(mB.contextWindowMax, 400_000);
  // Filtered by enabled-reasoning-efforts and sorted canonically (max & ultra filtered out)
  assert.deepEqual(mB.supportedEfforts, ["low", "high"]);
  assert.equal(mB.defaultEffort, "high");

  // Enriched from models_cache.json when missing in catalog
  assert.equal(mA.label, "Demo Model A");
  assert.equal(mA.description, "Enriched description from cache");
  assert.equal(mA.contextWindowMax, 640_000);
  assert.deepEqual(mA.supportedEfforts, ["low", "medium", "high", "xhigh"]);

  assert.equal(mCache.contextWindowMax, 320_000);
  assert.equal(mCache.defaultEffort, "high");

  // 3) config.toml model NOT present in catalog is auto-prepended at index 0 with isDefault: true
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'model = "demo/unlisted-custom"',
      'model_reasoning_effort = "persistent"',
      "model_context_window = 750000",
      'model_catalog_json = "~/missing-file.json"',
    ].join("\n"),
    "utf8",
  );
  const fallbackCacheRes = discoverLocalCodexModels({ codexHome, homeDir: fakeHome });
  assert.equal(fallbackCacheRes.configSource, "models_cache");
  assert.equal(fallbackCacheRes.models[0].id, "demo/unlisted-custom");
  assert.equal(fallbackCacheRes.models[0].isDefault, true);
  assert.equal(fallbackCacheRes.models[0].defaultEffort, "persistent");
  assert.equal(fallbackCacheRes.models[0].contextWindowMax, 750_000);
  assert.ok(fallbackCacheRes.models[0].supportedEfforts.includes("persistent"));
  assert.ok(fallbackCacheRes.models.some((m) => m.id === "gpt-5.2-codex"));
});

test("ProviderRegistry detectOne/detectAll refreshes dynamic Codex models on forceRefresh", async (t) => {
  const root = makeTempDir("wb-codex-detect-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const codexHome = path.join(root, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    'model = "demo/v1"\nmodel_reasoning_effort = "medium"\n',
    "utf8",
  );

  const registry = new ProviderRegistry();
  const res1 = await registry.detectOne("codex", {
    codexHome,
    whichFn: async () => "/opt/bin/codex",
    execFileFn: async () => ({ stdout: "codex-cli 0.177.4\n", stderr: "" }),
  });
  assert.equal(res1.available, true);
  assert.equal(res1.defaultModel, "demo/v1");
  assert.equal(res1.defaultEffort, "medium");
  assert.equal(res1.configSource, "config.toml");
  assert.equal(res1.models[0].id, "demo/v1");

  // Update config.toml on disk and verify forceRefresh picks it up
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    'model = "demo/v2"\nmodel_reasoning_effort = "ultra"\n',
    "utf8",
  );
  const all2 = await registry.detectAll({
    providers: ["codex"],
    codexHome,
    forceRefresh: true,
    whichFn: async () => "/opt/bin/codex",
    execFileFn: async () => ({ stdout: "codex-cli 0.177.4\n", stderr: "" }),
  });
  assert.equal(all2[0].defaultModel, "demo/v2");
  assert.equal(all2[0].defaultEffort, "ultra");
  assert.equal(all2[0].models[0].id, "demo/v2");
  assert.equal(all2[0].models[0].isDefault, true);
});

test("buildCodexCliArgs & parseCodexStreamEvent handle extended efforts, resume sandbox/order, reconnect errors, and custom contextWindowMax", async (t) => {
  // New session with effort=none, skipGitRepoCheck=true
  const noneArgs = buildCodexCliArgs({
    cwd: "/tmp/project",
    model: "demo/gpt-5",
    effort: "none",
    permissionMode: "readonly",
    skipGitRepoCheck: true,
  });
  assert.deepEqual(noneArgs, [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-C",
    "/tmp/project",
    "--model",
    "demo/gpt-5",
    "--sandbox",
    "read-only",
    "-c",
    'approval_policy="never"',
    "-c",
    'model_reasoning_effort="none"',
    "-",
  ]);

  // New session with full_auto bypasses interactive approvals and sandbox
  const fullAutoNewArgs = buildCodexCliArgs({
    cwd: "/tmp/project",
    model: "demo/gpt-5",
    effort: "high",
    permissionMode: "full_auto",
    skipGitRepoCheck: true,
  });
  assert.deepEqual(fullAutoNewArgs, [
    "exec",
    "--json",
    "--skip-git-repo-check",
    "-C",
    "/tmp/project",
    "--model",
    "demo/gpt-5",
    "--dangerously-bypass-approvals-and-sandbox",
    "-c",
    'model_reasoning_effort="high"',
    "-",
  ]);

  // Resume session with effort=ultra and readonly sandbox_mode
  const resumeReadonlyArgs = buildCodexCliArgs({
    cwd: "/tmp/project",
    model: "demo/gpt-5",
    effort: "ultra",
    permissionMode: "readonly",
    resumeId: "thread-abc",
  });
  assert.deepEqual(resumeReadonlyArgs, [
    "exec",
    "resume",
    "--json",
    "--model",
    "demo/gpt-5",
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'model_reasoning_effort="ultra"',
    "thread-abc",
    "-",
  ]);
  assert.equal(resumeReadonlyArgs.includes("-C"), false);

  // Stream event parsing: array reasoning summary, incremental delta, transient reconnect error cleared on turn.completed
  const state = createCodexStreamState("demo/gpt-5", { contextWindowMax: 500_000 });
  parseCodexStreamEvent({ type: "thread.started", thread_id: "thr_1" }, state);
  parseCodexStreamEvent({ type: "error", message: "Reconnecting... 1/5" }, state);
  assert.equal(state.error, "Reconnecting... 1/5");

  const rProg = parseCodexStreamEvent(
    {
      type: "item.completed",
      item: { id: "r1", type: "reasoning", summary: [{ text: "Step A" }, { text: "Step B" }] },
    },
    state,
  );
  assert.ok(rProg.workLog.some((w) => w.kind === "thinking" && w.text.includes("Step A") && !w.text.includes("[object Object]")));

  parseCodexStreamEvent({ type: "item.updated", item: { id: "m1", type: "agent_message", delta: "Hello " } }, state);
  parseCodexStreamEvent({ type: "item.updated", item: { id: "m1", type: "agent_message", delta: "Codex!" } }, state);
  assert.equal(state.textByItemId.get("m1"), "Hello Codex!");

  parseCodexStreamEvent(
    { type: "turn.completed", usage: { input_tokens: 50_000, cached_input_tokens: 10_000, output_tokens: 2_000 } },
    state,
  );
  // Transient reconnect error is cleared once turn.completed arrives
  assert.equal(state.error, "");

  // End-to-end fake codex run with CODEX_HOME config_window=500000 and transient error before completion
  const dir = makeTempDir("wb-codex-run-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const codexHome = path.join(dir, ".codex");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    'model = "demo/custom-500k"\nmodel_context_window = 500000\n',
    "utf8",
  );
  const capturedPath = path.join(dir, "captured.json");
  const fakeCodex = writeExecutableScript(
    dir,
    "fake-codex.mjs",
    `
import fs from "node:fs";
let stdinData = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdinData += c));
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2), prompt: stdinData }));
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_500k" }));
  console.log(JSON.stringify({ type: "error", message: "Reconnecting... 1/3" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Recovered cleanly." } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100000, output_tokens: 5000 } }));
});
`,
  );

  const res = await runWithProvider({
    provider: "codex",
    bin: fakeCodex,
    prompt: "Run check",
    cwd: dir,
    model: "demo/custom-500k",
    effort: "persistent",
    permissionMode: "safe_auto",
    env: { CODEX_HOME: codexHome },
  });
  assert.equal(res.response, "Recovered cleanly.");
  assert.equal(res.usage.contextWindowMax, 500_000);
  assert.equal(res.usage.contextUsagePct, 21);
  const captured = JSON.parse(fs.readFileSync(capturedPath, "utf8"));
  assert.ok(captured.argv.includes("--skip-git-repo-check"));
  assert.ok(captured.argv.includes("--model"));
  assert.equal(captured.argv[captured.argv.indexOf("--model") + 1], "demo/custom-500k");
  assert.ok(captured.argv.includes('model_reasoning_effort="persistent"'));
});

test("Admin API /api/models & /api/providers aggregate and filter agy/codex/claude models, and chat APIs forward provider/model/effort/mode", async (t) => {
  const dir = makeTempDir("wb-codex-api-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ admin: { port: 0, host: "127.0.0.1" } }, null, 2));

  let refreshCount = 0;
  const mockProviders = [
    {
      id: "agy",
      name: "Antigravity (agy)",
      available: true,
      version: "1.5.0",
      defaultModel: "gemini-2.5-pro",
      defaultEffort: "",
      configSource: "preset",
      models: PROVIDER_PRESETS.agy.models,
    },
    {
      id: "codex",
      name: "Codex CLI",
      available: true,
      version: "0.177.4",
      defaultModel: "demo/gpt-5-codex",
      defaultEffort: "xhigh",
      configSource: "model_catalog_json",
      configContextWindow: 500_000,
      models: [
        normalizeModelEntry(
          {
            id: "demo/gpt-5-codex",
            label: "Demo GPT-5 Codex",
            defaultEffort: "xhigh",
            supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
            contextWindowMax: 500_000,
            isDefault: true,
            description: "Local discovered model",
          },
          { cliProvider: "codex" },
        ),
        normalizeModelEntry(
          {
            id: "gpt-5",
            label: "GPT-5 (Codex)",
            defaultEffort: "medium",
            supportedEfforts: ["low", "medium", "high"],
            contextWindowMax: 272_000,
          },
          { cliProvider: "codex" },
        ),
      ],
    },
    {
      id: "claude",
      name: "Claude Code",
      available: true,
      version: "2.1.0",
      defaultModel: "sonnet",
      defaultEffort: "",
      configSource: "preset",
      models: PROVIDER_PRESETS.claude.models,
    },
  ];

  const registry = new ProviderRegistry();
  registry.register("codex", {
    ...PROVIDER_PRESETS.codex,
    defaultModel: "demo/gpt-5-codex",
    defaultEffort: "xhigh",
    models: mockProviders[1].models,
    async run() {
      return { provider: "codex", conversationId: "c1", response: "ok", workLog: [], usage: {} };
    },
  });

  const collabChats = new CollabChatManager({
    rootDir: dir,
    providerRegistry: registry,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => collabChats.stop());

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    collabChats,
    fetchAgyModels: async () => [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "Google" },
      { id: "gemini-2.5-pro-high", label: "Gemini 2.5 Pro (High)", provider: "Google" },
      { id: "gpt-5", label: "GPT-5 (agy)", provider: "OpenAI" },
    ],
    detectAvailableProviders: async ({ forceRefresh } = {}) => {
      if (forceRefresh) refreshCount++;
      return mockProviders;
    },
    logger: { log() {}, warn() {}, error() {}, info() {} },
  });

  const { host, port } = await admin.start();
  t.after(() => admin.stop());
  const base = `http://${host}:${port}`;

  // 1) GET /api/providers & ?refresh=1
  const pRes = await reqJson(base, "/api/providers?refresh=1");
  assert.equal(pRes.status, 200);
  assert.equal(pRes.json.ok, true);
  assert.equal(pRes.json.defaultProvider, "agy");
  assert.equal(refreshCount, 1);
  const agyProv = pRes.json.providers.find((p) => p.id === "agy");
  const codexProv = pRes.json.providers.find((p) => p.id === "codex");
  assert.equal(agyProv.connected, true);
  assert.equal(agyProv.isDefault, true);
  assert.equal(codexProv.available, true);
  assert.equal(codexProv.connected, false);
  assert.equal(codexProv.enabled, false);
  assert.equal(codexProv.isDefault, false);
  assert.equal(codexProv.defaultModel, "demo/gpt-5-codex");
  assert.equal(codexProv.defaultEffort, "xhigh");
  assert.equal(codexProv.modelCount, 2);
  assert.equal(codexProv.models.length, 2);

  // 2a) Before connecting codex/claude: GET /api/models (default all) includes only connected agy models,
  // while explicit ?provider=codex still returns detected codex models for preview
  const mBefore = await reqJson(base, "/api/models");
  assert.equal(mBefore.status, 200);
  assert.equal(mBefore.json.ok, true);
  assert.equal(mBefore.json.defaultProvider, "agy");
  assert.ok(mBefore.json.models.every((m) => m.cliProvider === "agy"));
  const mCodexPreview = await reqJson(base, "/api/models?provider=codex&refresh=1");
  assert.equal(mCodexPreview.status, 200);
  assert.equal(refreshCount, 2);
  assert.equal(mCodexPreview.json.models.length, 2);
  assert.ok(mCodexPreview.json.models.every((m) => m.cliProvider === "codex"));

  // 2b) Connect codex & claude -> GET /api/models (default all) aggregates agy + codex + claude without id collision
  const connCodex = await reqJson(base, "/api/providers/codex/connect", { method: "POST", body: {} });
  assert.equal(connCodex.status, 200);
  assert.equal(connCodex.json.provider.connected, true);
  const connClaude = await reqJson(base, "/api/providers/claude/connect", { method: "POST", body: {} });
  assert.equal(connClaude.status, 200);
  assert.equal(connClaude.json.provider.connected, true);

  const mAll = await reqJson(base, "/api/models");
  assert.equal(mAll.status, 200);
  assert.equal(mAll.json.ok, true);
  assert.ok(Array.isArray(mAll.json.providers));
  const agyPlain = mAll.json.models.find((m) => m.cliProvider === "agy" && m.id === "gemini-2.5-pro");
  const agySuffix = mAll.json.models.find((m) => m.cliProvider === "agy" && m.id === "gemini-2.5-pro-high");
  const agyGpt5 = mAll.json.models.find((m) => m.cliProvider === "agy" && m.id === "gpt-5");
  const codexGpt5 = mAll.json.models.find((m) => m.cliProvider === "codex" && m.id === "gpt-5");
  const codexDefault = mAll.json.models.find((m) => m.cliProvider === "codex" && m.id === "demo/gpt-5-codex");
  const claudeSonnet = mAll.json.models.find((m) => m.cliProvider === "claude" && m.id === "sonnet");

  assert.equal(agyPlain.effortMode, "flag");
  assert.equal(agySuffix.effortMode, "suffix");
  assert.equal(agySuffix.baseId, "gemini-2.5-pro");
  assert.equal(agySuffix.effort, "high");
  assert.ok(agyGpt5 && codexGpt5, "Same model id across agy and codex must both be preserved");
  assert.equal(codexDefault.effortMode, "flag");
  assert.equal(codexDefault.isDefault, true);
  assert.equal(codexDefault.defaultEffort, "xhigh");
  assert.equal(codexDefault.contextWindowMax, 500_000);
  assert.deepEqual(codexDefault.supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.ok(claudeSonnet);

  // 3) GET /api/models?provider=codex&refresh=1 filters strictly to codex and forwards refresh
  const refreshBefore = refreshCount;
  const mCodex = await reqJson(base, "/api/models?provider=codex&refresh=1");
  assert.equal(mCodex.status, 200);
  assert.equal(refreshCount, refreshBefore + 1);
  assert.ok(mCodex.json.models.length === 2);
  assert.ok(mCodex.json.models.every((m) => m.cliProvider === "codex"));

  // 4) GET /api/models?provider=agy filters strictly to agy
  const mAgy = await reqJson(base, "/api/models?provider=agy");
  assert.equal(mAgy.status, 200);
  assert.ok(mAgy.json.models.length === 3);
  assert.ok(mAgy.json.models.every((m) => m.cliProvider === "agy"));

  // 5) POST /api/chats with provider=codex applies to chat, moderator, and default initialRoles while preserving explicit override
  const chatRes = await reqJson(base, "/api/chats", {
    method: "POST",
    body: {
      title: "Codex 后端会话测试",
      defaultCwd: dir,
      provider: "codex",
      moderatorModel: "demo/gpt-5-codex",
      moderatorEffort: "ultra",
      moderatorMode: "plan",
      initialRoles: ["dev", { role: "qa", provider: "agy", model: "gemini-2.5-pro" }],
    },
  });
  assert.equal(chatRes.status, 201);
  const created = chatRes.json.chat;
  assert.equal(created.provider, "codex");
  const mod = created.members.find((m) => m.role === "moderator");
  const dev = created.members.find((m) => m.role === "dev");
  const qa = created.members.find((m) => m.role === "qa");
  assert.equal(mod.provider, "codex");
  assert.equal(mod.model, "demo/gpt-5-codex");
  assert.equal(mod.effort, "ultra");
  assert.equal(mod.mode, "plan");
  assert.equal(dev.provider, "codex");
  assert.equal(dev.effectiveModel, "demo/gpt-5-codex");
  assert.equal(qa.provider, "agy");
  assert.equal(qa.model, "gemini-2.5-pro");

  // 6) PATCH /api/chats/:id/members/:memberId forwards provider/model/effort/mode cleanly
  const patchRes = await reqJson(base, `/api/chats/${created.id}/members/${qa.id}`, {
    method: "PATCH",
    body: { provider: "codex", effort: "minimal", mode: "accept-edits" },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.member.provider, "codex");
  // Model omitted while switching agy -> codex -> falls back to codex defaultModel
  assert.equal(patchRes.json.member.model, "demo/gpt-5-codex");
  assert.equal(patchRes.json.member.effort, "minimal");
  assert.equal(patchRes.json.member.mode, "accept-edits");
});

test("CollabChatManager preserves Codex efforts, falls back model on provider switch, computes catalog contextWindowMax, and never appends effort suffix to Codex model", async (t) => {
  const root = makeTempDir("wb-codex-collab-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const wsFolder = path.join(root, "repo");
  fs.mkdirSync(wsFolder, { recursive: true });
  const workspaceStore = new WorkspaceStore({ rootDir: root });
  const ws = workspaceStore.create({
    name: "Mixed WS",
    folders: [wsFolder],
    defaultModel: "gemini-2.5-pro",
    defaultEffort: "high",
  });

  const closedSessions = [];
  const sessionFactory = (opts) => ({
    opts,
    alive: true,
    conversationId: "agy_conv_1",
    async sendTurn() {
      return { conversation_id: "agy_conv_1", response: "agy done" };
    },
    close() {
      this.alive = false;
      closedSessions.push(this);
    },
    async closeAndWait() {
      this.alive = false;
      closedSessions.push(this);
    },
  });

  const codexRuns = [];
  const registry = new ProviderRegistry();
  registry.register("codex", {
    ...PROVIDER_PRESETS.codex,
    defaultModel: "demo/codex-500k",
    defaultEffort: "xhigh",
    configContextWindow: 500_000,
    models: [
      normalizeModelEntry(
        {
          id: "demo/codex-500k",
          label: "Demo Codex 500K",
          defaultEffort: "xhigh",
          supportedEfforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
          contextWindowMax: 500_000,
          isDefault: true,
        },
        { cliProvider: "codex" },
      ),
      normalizeModelEntry(
        {
          id: "demo/codex-400k",
          label: "Demo Codex 400K",
          defaultEffort: "high",
          supportedEfforts: ["low", "medium", "high"],
          contextWindowMax: 400_000,
        },
        { cliProvider: "codex" },
      ),
    ],
    async run(opts) {
      codexRuns.push(opts);
      return {
        provider: "codex",
        conversationId: opts.resumeId || "codex_thr_1",
        response: "codex ok",
        workLog: [],
        // Intentionally omit contextWindowMax to verify CollabChatManager resolves it from provider catalog
        usage: { inputTokens: 80_000, outputTokens: 20_000 },
      };
    },
  });

  const mgr = new CollabChatManager({
    rootDir: root,
    workspaceStore,
    providerRegistry: registry,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => mgr.stop());

  // 1) createChat with provider="codex" in a workspace with agy defaults does NOT leak agy defaultModel into codex
  const codexChat = mgr.createChat({
    title: "Codex Chat",
    workspaceId: ws.id,
    provider: "codex",
    effort: "persistent",
    permissionMode: "safe_auto",
    initialRoles: ["dev"],
  });
  const mod = codexChat.members.find((m) => m.role === "moderator");
  const dev = codexChat.members.find((m) => m.role === "dev");
  assert.equal(codexChat.provider, "codex");
  assert.equal(mod.provider, "codex");
  assert.equal(mod.model, "");
  assert.equal(mod.effectiveModel, "demo/codex-500k");
  assert.equal(mod.effort, "persistent");
  assert.equal(dev.provider, "codex");
  assert.equal(dev.effectiveModel, "demo/codex-500k");

  // 2) Running codex turn passes raw model (no suffix), effort, permissionMode, cwd, resumeId, and resolves 500k context window
  await mgr.sendOwnerMessage(codexChat.id, "First codex turn");
  assert.equal(codexRuns.length, 1);
  assert.equal(codexRuns[0].model, "demo/codex-500k");
  assert.equal(codexRuns[0].effort, "persistent");
  assert.equal(codexRuns[0].permissionMode, "safe_auto");
  assert.equal(codexRuns[0].cwd, wsFolder);
  assert.equal(codexRuns[0].resumeId, "");
  assert.equal(codexRuns[0].contextWindowMax, 500_000);
  assert.equal(codexRuns[0].idleTimeoutMs, 15 * 60 * 1000);

  const afterTurn1 = mgr.formatChat(codexChat.id);
  const modAfter1 = afterTurn1.members.find((m) => m.id === mod.id);
  assert.equal(modAfter1.conversationId, "codex_thr_1");
  assert.equal(modAfter1.lastUsage.contextWindowMax, 500_000);
  assert.equal(modAfter1.lastUsage.contextUsagePct, 16);

  // Second turn forwards resumeId
  await mgr.sendOwnerMessage(codexChat.id, "Second codex turn");
  assert.equal(codexRuns.length, 2);
  assert.equal(codexRuns[1].resumeId, "codex_thr_1");

  // 3) Switching codex -> agy without explicit model resets conversationId and falls back to agy defaultModel
  const switchedToAgy = mgr.updateMember(codexChat.id, mod.id, { provider: "agy" });
  assert.equal(switchedToAgy.member.provider, "agy");
  assert.equal(switchedToAgy.member.conversationId, "");
  assert.equal(switchedToAgy.member.model, "gemini-2.5-pro");
  assert.equal(switchedToAgy.member.effort, "");

  // Run an agy turn so a warm session is held
  await mgr.sendOwnerMessage(codexChat.id, "Run on agy");
  assert.equal(closedSessions.length, 0);

  // 4) Switching agy -> codex WITH explicit model + effort closes warm agy session and adopts them
  const switchedBack = mgr.updateMember(codexChat.id, mod.id, {
    provider: "codex",
    model: "demo/codex-400k",
    effort: "none",
  });
  assert.equal(closedSessions.length, 1, "Previous warm agy session must be closed on provider switch");
  assert.equal(switchedBack.member.provider, "codex");
  assert.equal(switchedBack.member.conversationId, "");
  assert.equal(switchedBack.member.model, "demo/codex-400k");
  assert.equal(switchedBack.member.effort, "none");

  // Running turn with demo/codex-400k resolves 400k contextWindowMax
  await mgr.sendOwnerMessage(codexChat.id, "Run 400k model");
  assert.equal(codexRuns.length, 3);
  assert.equal(codexRuns[2].model, "demo/codex-400k");
  assert.equal(codexRuns[2].effort, "none");
  assert.equal(codexRuns[2].contextWindowMax, 400_000);
  const modAfter400k = mgr.formatChat(codexChat.id).members.find((m) => m.id === mod.id);
  assert.equal(modAfter400k.lastUsage.contextWindowMax, 400_000);

  // 5) resolveContextWindowMax supports explicit override and slash-prefixed o3/o4 models
  assert.equal(resolveContextWindowMax("custom/unknown-model", 512_000), 512_000);
  assert.equal(resolveContextWindowMax("custom/unknown-model", { contextWindowMax: 450_000 }), 450_000);
  assert.equal(resolveContextWindowMax("proxy/o3-mini"), 272_000);
});

test("Settings CLI auto-detect, one-click connect/disconnect/default APIs, PUT /api/config providers preservation, and real custom binPath/codexHome probe", async (t) => {
  const dir = makeTempDir("wb-codex-connect-api-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ admin: { port: 0, host: "127.0.0.1" } }, null, 2));

  // Prepare an isolated custom codexHome + custom fake codex executable
  const customCodexHome = path.join(dir, "custom-codex-home");
  fs.mkdirSync(customCodexHome, { recursive: true });
  const customCatalogPath = path.join(customCodexHome, "custom-catalog.json");
  fs.writeFileSync(
    customCatalogPath,
    JSON.stringify({
      models: [
        {
          slug: "demo/local-codex-pro",
          display_name: "Demo Local Codex Pro",
          visibility: "list",
          priority: 1,
          default_reasoning_level: "high",
          supported_reasoning_levels: ["low", "medium", "high", "xhigh"],
          context_window: 420_000,
        },
        {
          slug: "demo/local-codex-fast",
          display_name: "Demo Local Codex Fast",
          visibility: "list",
          priority: 2,
          default_reasoning_level: "low",
          supported_reasoning_levels: ["low", "medium"],
          context_window: 256_000,
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(customCodexHome, "config.toml"),
    [
      'model = "demo/local-codex-pro"',
      'model_reasoning_effort = "xhigh"',
      `model_catalog_json = ${JSON.stringify(customCatalogPath)}`,
    ].join("\n"),
    "utf8",
  );

  const fakeCodexBin = writeExecutableScript(
    dir,
    "fake-codex-cli",
    'console.log("codex-cli 0.199.0-test");\n',
  );
  const missingBin = path.join(dir, "nonexistent-codex-cli");

  const registry = new ProviderRegistry();
  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    fetchAgyModels: async () => [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", provider: "Google" }],
    detectAvailableProviders: async (opts = {}) =>
      registry.detectAll({
        ...opts,
        whichFn: async (bin) => {
          if (bin === "agy") return "/opt/bin/agy";
          if (bin === fakeCodexBin) return fakeCodexBin;
          if (bin === "codex" || bin === "claude" || bin === missingBin) return "";
          return "";
        },
        execFileFn: async (binPath) => {
          if (binPath === "/opt/bin/agy") return { stdout: "1.6.0\n", stderr: "" };
          if (binPath === fakeCodexBin) return { stdout: "codex-cli 0.199.0-test\n", stderr: "" };
          throw new Error("not runnable");
        },
      }),
    logger: { log() {}, warn() {}, error() {}, info() {} },
  });

  const { host, port } = await admin.start();
  t.after(() => admin.stop());
  const base = `http://${host}:${port}`;

  // 1) Initial GET /api/providers: agy connected + default; codex/claude unavailable & disconnected
  const initRes = await reqJson(base, "/api/providers");
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.defaultProvider, "agy");
  const initAgy = initRes.json.providers.find((p) => p.id === "agy");
  const initCodex = initRes.json.providers.find((p) => p.id === "codex");
  assert.equal(initAgy.connected, true);
  assert.equal(initAgy.isDefault, true);
  assert.equal(initCodex.available, false);
  assert.equal(initCodex.connected, false);

  // 2) POST /api/providers/detect with custom binPath & codexHome probes without persisting
  const detectRes = await reqJson(base, "/api/providers/detect", {
    method: "POST",
    body: { providerId: "codex", binPath: fakeCodexBin, codexHome: customCodexHome },
  });
  assert.equal(detectRes.status, 200);
  const probedCodex = detectRes.json.providers.find((p) => p.id === "codex");
  assert.equal(probedCodex.available, true);
  assert.equal(probedCodex.connected, false);
  assert.equal(probedCodex.binaryPath, fakeCodexBin);
  assert.equal(probedCodex.binPath, fakeCodexBin);
  assert.equal(probedCodex.codexHome, customCodexHome);
  assert.equal(probedCodex.version, "codex-cli 0.199.0-test");
  assert.equal(probedCodex.defaultModel, "demo/local-codex-pro");
  assert.equal(probedCodex.defaultEffort, "xhigh");
  assert.equal(probedCodex.modelCount, 2);
  assert.equal(probedCodex.catalogPath, customCatalogPath);
  assert.equal(probedCodex.configSource, "model_catalog_json");
  // Ensure detect did NOT persist to config.json
  const diskAfterDetect = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(diskAfterDetect.providers, undefined);

  // 3) POST /api/providers/codex/connect with unavailable binary returns HTTP 400 + Chinese error + provider view
  const badConnect = await reqJson(base, "/api/providers/codex/connect", {
    method: "POST",
    body: { binPath: missingBin, codexHome: customCodexHome },
  });
  assert.equal(badConnect.status, 400);
  assert.equal(badConnect.json.ok, false);
  assert.match(badConnect.json.error, /未能检测到可用/);
  assert.equal(badConnect.json.provider.available, false);

  // 4) POST /api/providers/codex/default before connecting returns HTTP 400
  const badDefault = await reqJson(base, "/api/providers/codex/default", { method: "POST", body: {} });
  assert.equal(badDefault.status, 400);
  assert.match(badDefault.json.error, /尚未接入/);

  // 5) POST /api/providers/codex/connect with valid custom binPath & codexHome + setAsDefault=true succeeds and persists
  const okConnect = await reqJson(base, "/api/providers/codex/connect", {
    method: "POST",
    body: {
      binPath: fakeCodexBin,
      codexHome: customCodexHome,
      defaultModel: "demo/local-codex-fast",
      defaultEffort: "medium",
      setAsDefault: true,
    },
  });
  assert.equal(okConnect.status, 200);
  assert.equal(okConnect.json.ok, true);
  assert.equal(okConnect.json.defaultProvider, "codex");
  assert.equal(okConnect.json.provider.connected, true);
  assert.equal(okConnect.json.provider.enabled, true);
  assert.equal(okConnect.json.provider.isDefault, true);
  assert.equal(okConnect.json.provider.defaultModel, "demo/local-codex-fast");
  assert.equal(okConnect.json.provider.defaultEffort, "medium");
  assert.ok(okConnect.json.provider.connectedAt > 0);
  assert.ok(okConnect.json.models.some((m) => m.cliProvider === "codex" && m.id === "demo/local-codex-pro"));
  assert.ok(okConnect.json.models.some((m) => m.cliProvider === "agy" && m.id === "gemini-2.5-pro"));
  assert.equal(okConnect.json.config.providers.defaultProvider, "codex");
  assert.equal(okConnect.json.config.providers.items.codex.enabled, true);
  assert.equal(okConnect.json.config.providers.items.codex.binPath, fakeCodexBin);
  assert.equal(okConnect.json.config.providers.items.codex.codexHome, customCodexHome);

  // Verify persisted to config.json on disk
  const diskAfterConnect = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(diskAfterConnect.providers.defaultProvider, "codex");
  assert.equal(diskAfterConnect.providers.items.codex.enabled, true);

  // 6) PUT /api/config without providers field must preserve existing rawConfig.providers
  const putCfgRes = await reqJson(base, "/api/config", {
    method: "PUT",
    body: {
      config: {
        admin: { port: 0, host: "127.0.0.1" },
        collab: { moderatorModel: "gemini-2.5-pro" },
      },
    },
  });
  assert.equal(putCfgRes.status, 200);
  assert.equal(putCfgRes.json.config.providers.defaultProvider, "codex");
  assert.equal(putCfgRes.json.config.providers.items.codex.enabled, true);
  assert.equal(putCfgRes.json.config.providers.items.codex.codexHome, customCodexHome);

  // 7) POST /api/providers/agy/default switches default back to agy
  const defAgy = await reqJson(base, "/api/providers/agy/default", { method: "POST", body: {} });
  assert.equal(defAgy.status, 200);
  assert.equal(defAgy.json.defaultProvider, "agy");
  assert.equal(defAgy.json.providers.find((p) => p.id === "agy").isDefault, true);
  assert.equal(defAgy.json.providers.find((p) => p.id === "codex").isDefault, false);

  // Switch default back to codex so we can verify disconnect rolls defaultProvider back to agy
  const defCodex = await reqJson(base, "/api/providers/codex/default", { method: "POST", body: {} });
  assert.equal(defCodex.status, 200);
  assert.equal(defCodex.json.defaultProvider, "codex");

  // 8) POST /api/providers/agy/disconnect is rejected with HTTP 400
  const badDisconnect = await reqJson(base, "/api/providers/agy/disconnect", { method: "POST", body: {} });
  assert.equal(badDisconnect.status, 400);
  assert.match(badDisconnect.json.error, /不可停用/);

  // 9) POST /api/providers/codex/disconnect disables codex, rolls defaultProvider back to agy, and removes codex from /api/models(all)
  const okDisconnect = await reqJson(base, "/api/providers/codex/disconnect", { method: "POST", body: {} });
  assert.equal(okDisconnect.status, 200);
  assert.equal(okDisconnect.json.defaultProvider, "agy");
  assert.equal(okDisconnect.json.provider.connected, false);
  assert.equal(okDisconnect.json.provider.enabled, false);
  assert.ok(okDisconnect.json.models.every((m) => m.cliProvider !== "codex"));

  const mAfterDisconnect = await reqJson(base, "/api/models");
  assert.equal(mAfterDisconnect.status, 200);
  assert.equal(mAfterDisconnect.json.defaultProvider, "agy");
  assert.ok(mAfterDisconnect.json.models.every((m) => m.cliProvider === "agy"));
});

test("CollabChatManager passes configured binPath/codexHome at runtime, falls back to configured defaultProvider, and never blocks existing codex members when disconnected", async (t) => {
  const root = makeTempDir("wb-codex-runtime-pass-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const customCodexHome = path.join(root, "my-codex-home");
  fs.mkdirSync(customCodexHome, { recursive: true });
  const customBinPath = path.join(root, "bin", "custom-codex");

  const runCalls = [];
  const registry = new ProviderRegistry();
  registry.register("codex", {
    ...PROVIDER_PRESETS.codex,
    defaultModel: "demo/codex-fallback",
    async run(opts) {
      runCalls.push(opts);
      return {
        provider: "codex",
        conversationId: "codex_rt_1",
        response: "runtime ok",
        workLog: [],
        usage: { inputTokens: 1000, outputTokens: 200 },
      };
    },
  });

  const liveRawConfig = {
    providers: {
      defaultProvider: "codex",
      items: {
        agy: { enabled: true, binPath: "" },
        codex: {
          enabled: true,
          binPath: customBinPath,
          codexHome: customCodexHome,
          defaultModel: "demo/codex-configured",
          defaultEffort: "xhigh",
          connectedAt: Date.now(),
        },
      },
    },
  };

  const mgr = new CollabChatManager({
    rootDir: root,
    providerRegistry: registry,
    getRawConfig: () => liveRawConfig,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => mgr.stop());

  // 1) createChat without explicit provider falls back to configured defaultProvider ("codex")
  const chat = mgr.createChat({ title: "默认引擎回退", defaultCwd: root });
  assert.equal(chat.provider, "codex");
  const mod = chat.members.find((m) => m.role === "moderator");
  assert.equal(mod.provider, "codex");
  assert.equal(mod.effectiveModel, "demo/codex-configured");

  // 2) Turn execution passes binPath and env.CODEX_HOME cleanly to providerRegistry.run
  await mgr.sendOwnerMessage(chat.id, "请用自定义 codex 路径执行");
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].bin, customBinPath);
  assert.equal(runCalls[0].env.CODEX_HOME, customCodexHome);
  assert.equal(runCalls[0].model, "demo/codex-configured");

  // 3) After disconnecting codex in config, new chats without explicit provider fall back to agy,
  //    while existing explicit codex members STILL execute without being blocked
  liveRawConfig.providers.items.codex.enabled = false;
  liveRawConfig.providers.defaultProvider = "agy";

  const newChat = mgr.createChat({ title: "停用后新建对话", defaultCwd: root });
  assert.equal(newChat.provider, "agy");
  assert.equal(newChat.members.find((m) => m.role === "moderator").provider, "agy");

  await mgr.sendOwnerMessage(chat.id, "停用后已有 codex 成员仍应可执行");
  assert.equal(runCalls.length, 2);
  assert.equal(runCalls[1].bin, customBinPath);
  assert.equal(runCalls[1].env.CODEX_HOME, customCodexHome);
});

test("parseAgyModelsOutput supports single-tab, multi-tab, and multi-space delimited non-TTY agy models stdout", () => {
  const stdout = [
    "Fetching available models...",
    "gemini-3-pro-high\tGemini 3 Pro (High)",
    "gemini-3-pro-low\t\tGemini 3 Pro (Low)",
    "claude-sonnet-4-5   Claude Sonnet 4.5",
    "\x1b[32mgpt-5-medium\tGPT-5 (Medium)\x1b[0m",
    "gemini-3-pro-high\tDuplicate Should Be Ignored",
    "",
  ].join("\n");

  const parsed = parseAgyModelsOutput(stdout);
  assert.deepEqual(
    parsed.map((m) => m.id),
    ["gemini-3-pro-high", "gemini-3-pro-low", "claude-sonnet-4-5", "gpt-5-medium"],
  );
  const high = parsed.find((m) => m.id === "gemini-3-pro-high");
  const plain = parsed.find((m) => m.id === "claude-sonnet-4-5");
  const gptMed = parsed.find((m) => m.id === "gpt-5-medium");

  assert.equal(high.label, "Gemini 3 Pro (High)");
  assert.equal(high.baseId, "gemini-3-pro");
  assert.equal(high.effort, "high");
  assert.equal(high.effortMode, "suffix");
  assert.equal(high.cliProvider, "agy");

  assert.equal(plain.label, "Claude Sonnet 4.5");
  assert.equal(plain.effortMode, "flag");
  assert.equal(plain.cliProvider, "agy");

  assert.equal(gptMed.label, "GPT-5 (Medium)");
  assert.equal(gptMed.baseId, "gpt-5");
  assert.equal(gptMed.effort, "medium");
  assert.equal(gptMed.effortMode, "suffix");
});

test("Regression: /api/providers, /api/providers/detect, /api/providers/:id/default preserve live dynamic agy models and codexHome reconnect refreshes stale defaultModel", async (t) => {
  const dir = makeTempDir("wb-codex-qa-reg-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ admin: { port: 0, host: "127.0.0.1" } }, null, 2));

  // Two distinct codexHome directories with non-overlapping models
  const codexHomeA = path.join(dir, "codex-home-a");
  const codexHomeB = path.join(dir, "codex-home-b");
  fs.mkdirSync(codexHomeA, { recursive: true });
  fs.mkdirSync(codexHomeB, { recursive: true });

  const catalogA = path.join(codexHomeA, "models-a.json");
  fs.writeFileSync(
    catalogA,
    JSON.stringify({
      models: [
        {
          slug: "demo/home-a-primary",
          display_name: "Home A Primary",
          visibility: "list",
          priority: 1,
          default_reasoning_level: "low",
          supported_reasoning_levels: ["low", "medium"],
          context_window: 300_000,
        },
        {
          slug: "demo/home-a-alt",
          display_name: "Home A Alt",
          visibility: "list",
          priority: 2,
          default_reasoning_level: "medium",
          supported_reasoning_levels: ["low", "medium"],
          context_window: 300_000,
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexHomeA, "config.toml"),
    `model = "demo/home-a-primary"\nmodel_reasoning_effort = "low"\nmodel_catalog_json = ${JSON.stringify(catalogA)}\n`,
    "utf8",
  );

  const catalogB = path.join(codexHomeB, "models-b.json");
  fs.writeFileSync(
    catalogB,
    JSON.stringify({
      models: [
        {
          slug: "demo/home-b-flagship",
          display_name: "Home B Flagship",
          visibility: "list",
          priority: 1,
          default_reasoning_level: "xhigh",
          supported_reasoning_levels: ["medium", "high", "xhigh", "max"],
          context_window: 640_000,
        },
      ],
    }),
    "utf8",
  );
  fs.writeFileSync(
    path.join(codexHomeB, "config.toml"),
    `model = "demo/home-b-flagship"\nmodel_reasoning_effort = "xhigh"\nmodel_catalog_json = ${JSON.stringify(catalogB)}\n`,
    "utf8",
  );

  const fakeCodexBin = writeExecutableScript(dir, "fake-codex", 'console.log("codex-cli 0.199.1");\n');

  // Dynamic live agy models (distinct from the 5 static fallback presets)
  const liveDynamicAgyModels = [
    { id: "gemini-3-pro-high", label: "Gemini 3 Pro (High)", provider: "Google" },
    { id: "gemini-3-pro-medium", label: "Gemini 3 Pro (Medium)", provider: "Google" },
    { id: "gemini-3-pro-low", label: "Gemini 3 Pro (Low)", provider: "Google" },
    { id: "gemini-3-flash-high", label: "Gemini 3 Flash (High)", provider: "Google" },
    { id: "claude-sonnet-4-6-high", label: "Claude Sonnet 4.6 (High)", provider: "Anthropic" },
    { id: "claude-opus-4-6-high", label: "Claude Opus 4.6 (High)", provider: "Anthropic" },
    { id: "gpt-5.2-pro", label: "GPT-5.2 Pro", provider: "OpenAI" },
  ];

  const registry = new ProviderRegistry();
  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    fetchAgyModels: async () => liveDynamicAgyModels,
    detectAvailableProviders: async (opts = {}) =>
      registry.detectAll({
        ...opts,
        whichFn: async (bin) => {
          if (bin === "agy") return "/opt/bin/agy";
          if (bin === fakeCodexBin || bin === "codex") return fakeCodexBin;
          return "";
        },
        execFileFn: async (binPath) => {
          if (binPath === "/opt/bin/agy") return { stdout: "1.6.1\n", stderr: "" };
          if (binPath === fakeCodexBin) return { stdout: "codex-cli 0.199.1\n", stderr: "" };
          throw new Error("not found");
        },
      }),
    logger: { log() {}, warn() {}, error() {}, info() {} },
  });

  const { host, port } = await admin.start();
  t.after(() => admin.stop());
  const base = `http://${host}:${port}`;

  const assertLiveAgyView = (providers, label) => {
    const agy = providers.find((p) => p.id === "agy");
    assert.ok(agy, `${label}: agy provider missing`);
    assert.equal(agy.modelCount, liveDynamicAgyModels.length, `${label}: agy modelCount should match live dynamic models`);
    assert.deepEqual(
      agy.models.map((m) => m.id),
      liveDynamicAgyModels.map((m) => m.id),
      `${label}: agy models must not degrade to 5 static fallback presets`,
    );
  };

  // 1) GET /api/providers returns real dynamic agy models
  const provGet = await reqJson(base, "/api/providers");
  assert.equal(provGet.status, 200);
  assertLiveAgyView(provGet.json.providers, "GET /api/providers");

  // 2) POST /api/providers/detect preserves real dynamic agy models
  const provDetect = await reqJson(base, "/api/providers/detect", {
    method: "POST",
    body: { providerId: "codex", binPath: fakeCodexBin, codexHome: codexHomeA },
  });
  assert.equal(provDetect.status, 200);
  assertLiveAgyView(provDetect.json.providers, "POST /api/providers/detect");

  // 3) Connect codex with codexHomeA (explicitly selecting demo/home-a-alt)
  const connA = await reqJson(base, "/api/providers/codex/connect", {
    method: "POST",
    body: {
      binPath: fakeCodexBin,
      codexHome: codexHomeA,
      defaultModel: "demo/home-a-alt",
      defaultEffort: "medium",
    },
  });
  assert.equal(connA.status, 200);
  assert.equal(connA.json.provider.defaultModel, "demo/home-a-alt");
  assert.equal(connA.json.provider.defaultEffort, "medium");
  assertLiveAgyView(connA.json.providers, "POST /api/providers/codex/connect (home A)");

  // 4) POST /api/providers/codex/default preserves real dynamic agy models
  const setDef = await reqJson(base, "/api/providers/codex/default", { method: "POST", body: {} });
  assert.equal(setDef.status, 200);
  assert.equal(setDef.json.defaultProvider, "codex");
  assertLiveAgyView(setDef.json.providers, "POST /api/providers/codex/default");

  // 5) Probing codexHomeB via /detect previews home B's defaultModel (not stale home-a-alt)
  const detectB = await reqJson(base, "/api/providers/detect", {
    method: "POST",
    body: { providerId: "codex", binPath: fakeCodexBin, codexHome: codexHomeB },
  });
  assert.equal(detectB.status, 200);
  const probedB = detectB.json.providers.find((p) => p.id === "codex");
  assert.equal(probedB.defaultModel, "demo/home-b-flagship");
  assert.equal(probedB.defaultEffort, "xhigh");

  // 6) Reconnecting codex with codexHomeB without explicit defaultModel clears stale home-a-alt and uses home B's defaultModel/defaultEffort
  const connB = await reqJson(base, "/api/providers/codex/connect", {
    method: "POST",
    body: { binPath: fakeCodexBin, codexHome: codexHomeB },
  });
  assert.equal(connB.status, 200);
  assert.equal(connB.json.provider.codexHome, codexHomeB);
  assert.equal(connB.json.provider.defaultModel, "demo/home-b-flagship");
  assert.equal(connB.json.provider.defaultEffort, "xhigh");
  assert.equal(connB.json.config.providers.items.codex.defaultModel, "demo/home-b-flagship");
  assert.equal(connB.json.config.providers.items.codex.defaultEffort, "xhigh");
  assertLiveAgyView(connB.json.providers, "POST /api/providers/codex/connect (home B)");

  const diskCfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(diskCfg.providers.items.codex.codexHome, codexHomeB);
  assert.equal(diskCfg.providers.items.codex.defaultModel, "demo/home-b-flagship");
  assert.equal(diskCfg.providers.items.codex.defaultEffort, "xhigh");
});

test("Codex commentary phase is recorded into workLog/progress summary and isolated from final_answer (with commentary-only fallback)", async (t) => {
  // 1) Unit-level parseCodexStreamEvent checks (streaming commentary delta without repeated phase + final_answer)
  const state = createCodexStreamState("demo/gpt-5");
  const startProg = parseCodexStreamEvent(
    { type: "item.started", item: { id: "c_stream", type: "agent_message", phase: "commentary", text: "" } },
    state,
  );
  assert.equal(startProg.summary, "正在分析进展...");
  assert.equal(state.textByItemId.has("c_stream"), false);
  assert.equal(state.commentaryByItemId.has("c_stream"), true);

  const deltaProg = parseCodexStreamEvent(
    { type: "item.updated", item: { id: "c_stream", type: "agent_message", delta: "先检查 provider-adapter.mjs 的超时处理" } },
    state,
  );
  assert.equal(deltaProg.summary, "先检查 provider-adapter.mjs 的超时处理");
  assert.equal(state.textByItemId.has("c_stream"), false);
  assert.ok(deltaProg.workLog.some((w) => w.id === "commentary_c_stream" && w.kind === "thinking" && w.state === "running"));

  const longCommentary =
    "这是一段超过九十六个字符的详细阶段性说明，用于验证进度条 summary 会自动精简截断为带省略号的短文本，而不会展示空洞的已完成阶段回复文案，同时完整的分析说明依然会保留在工作日志 workLog 里，方便前端界面实时展示与问题排查追踪每一步的真实执行脉络。";
  const doneProg = parseCodexStreamEvent(
    { type: "item.completed", item: { id: "c_stream", type: "agent_message", phase: "commentary", text: longCommentary } },
    state,
  );
  assert.notEqual(doneProg.summary, "已完成阶段回复");
  assert.ok(doneProg.summary.endsWith("…"));
  assert.ok(doneProg.summary.length <= 96);
  const commentaryEntry = doneProg.workLog.find((w) => w.id === "commentary_c_stream");
  assert.equal(commentaryEntry?.kind, "thinking");
  assert.equal(commentaryEntry?.state, "done");
  assert.equal(commentaryEntry?.text, longCommentary);

  const finalProg = parseCodexStreamEvent(
    { type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "最终修复方案已落地。" } },
    state,
  );
  assert.equal(finalProg.summary, "已完成阶段回复");
  assert.equal(state.textByItemId.get("f1"), "最终修复方案已落地。");

  // 2) End-to-end mock Codex subprocess: commentary + final_answer vs commentary-only fallback
  const dir = makeTempDir("wb-codex-commentary-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeCodex = writeExecutableScript(
    dir,
    "fake-codex-commentary.mjs",
    `
let stdinData = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdinData += c));
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thr_comm" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "agent_message", phase: "commentary", text: "我会先检查代码并运行单测。" } }));
  if (!stdinData.includes("COMMENTARY_ONLY")) {
    console.log(JSON.stringify({ type: "item.completed", item: { id: "cmd1", type: "command_execution", command: "node --test", aggregated_output: "ok", exit_code: 0, status: "completed" } }));
    console.log(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "agent_message", phase: "final_answer", text: "已完成 4 项修复并通过回归验证。" } }));
  }
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1500, output_tokens: 200 } }));
});
`,
  );

  const progressWithFinal = [];
  const resWithFinal = await runWithProvider({
    provider: "codex",
    bin: fakeCodex,
    prompt: "NORMAL_WITH_FINAL",
    cwd: dir,
    onProgress: (p) => progressWithFinal.push(p),
  });
  assert.equal(resWithFinal.response, "已完成 4 项修复并通过回归验证。");
  assert.equal(resWithFinal.response.includes("我会先检查代码"), false);
  assert.ok(resWithFinal.workLog.some((w) => w.id === "commentary_c1" && w.kind === "thinking" && w.text.includes("我会先检查代码")));
  assert.ok(progressWithFinal.some((p) => p.summary === "我会先检查代码并运行单测。"));

  const resCommentaryOnly = await runWithProvider({
    provider: "codex",
    bin: fakeCodex,
    prompt: "COMMENTARY_ONLY",
    cwd: dir,
  });
  assert.equal(resCommentaryOnly.response, "我会先检查代码并运行单测。");
  assert.ok(resCommentaryOnly.workLog.some((w) => w.id === "commentary_c1" && w.kind === "thinking"));
});

test("CollabChatManager forwards configured idleTimeoutMs to external provider turns", async (t) => {
  const root = makeTempDir("wb-codex-idle-cfg-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const capturedRuns = [];
  const registry = new ProviderRegistry();
  registry.register("codex", {
    ...PROVIDER_PRESETS.codex,
    async run(opts) {
      capturedRuns.push(opts);
      return {
        provider: "codex",
        conversationId: "thr_idle_cfg",
        response: "ok",
        workLog: [],
        usage: { inputTokens: 100, outputTokens: 20 },
      };
    },
  });

  const mgr = new CollabChatManager({
    rootDir: root,
    providerRegistry: registry,
    logger: { log() {}, warn() {}, error() {} },
  });
  t.after(() => mgr.stop());

  mgr.applyConfig({
    turnTimeoutMs: 0,
    idleTimeoutMs: 42_000,
  });

  const chat = mgr.createChat({
    title: "Idle Timeout Forwarding",
    defaultCwd: root,
    provider: "codex",
  });
  await mgr.sendOwnerMessage(chat.id, "Verify idleTimeoutMs passthrough");

  assert.equal(capturedRuns.length, 1);
  assert.equal(capturedRuns[0].timeoutMs, 0);
  assert.equal(capturedRuns[0].idleTimeoutMs, 42_000);
});
