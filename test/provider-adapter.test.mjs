import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PROVIDER_PRESETS,
  ProviderRegistry,
  applyPluginModelPresets,
  buildClaudeCliArgs,
  buildCodexCliArgs,
  detectAvailableProviders,
  registerModelPresets,
  runWithProvider,
} from "../src/provider-adapter.mjs";
import { createPluginHost } from "../src/plugin-host.mjs";

function makeTempDir(prefix = "workbench-provider-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExecutableScript(dir, name, body) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  return filePath;
}

test("PROVIDER_PRESETS uses only public standard models and ProviderRegistry registers built-in adapters", () => {
  const registry = new ProviderRegistry();
  assert.equal(registry.getDefaultId(), "agy");
  assert.equal(registry.has("agy"), true);
  assert.equal(registry.has("claude"), true);
  assert.equal(registry.has("codex"), true);

  const list = registry.list();
  assert.equal(list.length, 3);
  assert.ok(list.every((p) => Array.isArray(p.models) && p.models.length > 0));

  const agyPreset = PROVIDER_PRESETS.agy;
  assert.equal(agyPreset.defaultModel, "gemini-2.5-pro");
  assert.ok(agyPreset.models.some((m) => m.id === "gemini-2.5-pro"));
  assert.ok(agyPreset.models.some((m) => m.id === "gemini-2.5-flash"));
  assert.ok(agyPreset.models.some((m) => m.id === "claude-sonnet-4-5"));
  assert.ok(agyPreset.models.some((m) => m.id === "claude-opus-4-1"));
  assert.ok(agyPreset.models.some((m) => m.id === "gpt-5"));

  registry.register("custom_cli", {
    name: "Custom CLI",
    binary: "custom-cli",
    defaultModel: "custom-v1",
    async run({ prompt }) {
      return { provider: "custom_cli", conversationId: "c1", response: `echo:${prompt}`, workLog: [], usage: {} };
    },
  });
  assert.equal(registry.has("custom_cli"), true);
});

test("registerModelPresets and applyPluginModelPresets extend provider models dynamically at runtime", async () => {
  const registry = new ProviderRegistry();

  // Direct registration appends new models and updates existing ones without duplicates
  const res1 = registerModelPresets(
    "agy",
    [
      { id: "org-custom-pro", label: "Org Custom Pro", provider: "Custom", contextWindowMax: 512_000 },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro (Override)", provider: "Google", contextWindowMax: 1_000_000 },
    ],
    { registry },
  );
  assert.equal(res1.ok, true);
  assert.equal(res1.added, 1);
  assert.equal(res1.updated, 1);

  const agyAfter1 = registry.get("agy");
  assert.equal(agyAfter1.models.find((m) => m.id === "org-custom-pro")?.contextWindowMax, 512_000);
  assert.equal(agyAfter1.models.find((m) => m.id === "gemini-2.5-pro")?.label, "Gemini 2.5 Pro (Override)");

  // Unknown provider fails gracefully
  const unknownRes = registerModelPresets("nonexistent", [{ id: "x" }], { registry });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.added, 0);

  // PluginHost integration via applyPluginModelPresets
  const tmpDir = makeTempDir("workbench-preset-plugin-");
  const pluginDir = path.join(tmpDir, "plugins", "extra-models");
  try {
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, "plugin.json"),
      JSON.stringify({
        id: "extra-models",
        name: "Extra Models",
        version: "1.0.0",
        entry: "index.mjs",
        capabilities: ["models"],
        defaultEnabled: true,
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(pluginDir, "index.mjs"),
      `
export function register(api) {
  api.registerModelPresets({
    providerId: "agy",
    prepend: true,
    defaultModel: "plugin-flagship-1",
    models: [
      { id: "plugin-flagship-1", label: "Plugin Flagship 1", provider: "PluginVendor", contextWindowMax: 1_000_000 },
    ],
  });
}
`,
      "utf8",
    );

    const host = createPluginHost({
      codeDir: tmpDir,
      dataDir: path.join(tmpDir, "data"),
      disableLocalPlugins: true,
      logger: { info() {}, warn() {}, error() {}, debug() {}, log() {} },
    });
    await host.loadAll();

    const summary = applyPluginModelPresets(host, { registry });
    assert.equal(summary.applied, 1);
    assert.equal(summary.modelsAdded, 1);
    assert.deepEqual(summary.providers, ["agy"]);

    const agyAfterPlugin = registry.get("agy");
    assert.equal(agyAfterPlugin.defaultModel, "plugin-flagship-1");
    assert.equal(agyAfterPlugin.models[0].id, "plugin-flagship-1");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI arg builders map resume, model, effort, cwd, and permissionMode accurately", () => {
  const claudeArgs = buildClaudeCliArgs({
    model: "claude-sonnet-4-5",
    effort: "high",
    permissionMode: "readonly",
    resumeId: "sess-123",
  });
  assert.deepEqual(claudeArgs, [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--resume",
    "sess-123",
    "--model",
    "claude-sonnet-4-5",
    "--effort",
    "high",
    "--permission-mode",
    "plan",
  ]);

  const codexNewArgs = buildCodexCliArgs({
    cwd: "/tmp/repo",
    model: "gpt-5-codex",
    effort: "high",
    permissionMode: "safe_auto",
  });
  assert.deepEqual(codexNewArgs, [
    "exec",
    "--json",
    "-C",
    "/tmp/repo",
    "--model",
    "gpt-5-codex",
    "--sandbox",
    "workspace-write",
    "-c",
    'model_reasoning_effort="high"',
    "-",
  ]);

  const codexResumeArgs = buildCodexCliArgs({
    cwd: "/tmp/repo",
    model: "gpt-5-codex",
    permissionMode: "full_auto",
    resumeId: "thread-99",
  });
  assert.deepEqual(codexResumeArgs, [
    "exec",
    "resume",
    "--json",
    "--model",
    "gpt-5-codex",
    "--dangerously-bypass-approvals-and-sandbox",
    "thread-99",
    "-",
  ]);
});

test("detectAvailableProviders probes CLI path, version, and model presets cleanly", async () => {
  const foundPaths = {
    agy: "/opt/bin/agy",
    claude: "/opt/bin/claude",
    codex: "",
  };
  const versions = {
    "/opt/bin/agy": "1.5.30\n",
    "/opt/bin/claude": "2.1.330 (Claude Code)\n",
  };

  const results = await detectAvailableProviders({
    whichFn: async (bin) => foundPaths[bin] || "",
    execFileFn: async (binPath) => ({ stdout: versions[binPath] || "", stderr: "" }),
  });

  const byId = new Map(results.map((r) => [r.id, r]));
  assert.equal(byId.get("agy").available, true);
  assert.equal(byId.get("agy").binaryPath, "/opt/bin/agy");
  assert.equal(byId.get("agy").version, "1.5.30");
  assert.ok(byId.get("agy").models.length >= 4);

  assert.equal(byId.get("claude").available, true);
  assert.equal(byId.get("claude").version, "2.1.330 (Claude Code)");

  assert.equal(byId.get("codex").available, false);
  assert.equal(byId.get("codex").binaryPath, "");
  assert.match(byId.get("codex").error, /not found/i);
});

test("runWithProvider executes claude adapter, parses stream-json events, tool calls, and token usage", async () => {
  const dir = makeTempDir();
  const capturedPath = path.join(dir, "claude-captured.json");
  const fakeClaude = writeExecutableScript(
    dir,
    "fake-claude.mjs",
    `
import fs from "node:fs";
let stdinData = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdinData += c));
process.stdin.on("end", () => {
  fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2), prompt: stdinData }));
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sess-42", model: "claude-sonnet-4-5" }));
  console.log(JSON.stringify({
    type: "assistant",
    session_id: "claude-sess-42",
    message: {
      model: "claude-sonnet-4-5",
      usage: { input_tokens: 1500, cache_read_input_tokens: 8000, output_tokens: 120 },
      content: [
        { type: "thinking", thinking: "Inspecting package.json first" },
        { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls -la" } },
      ],
    },
  }));
  console.log(JSON.stringify({
    type: "user",
    session_id: "claude-sess-42",
    message: {
      content: [{ type: "tool_result", tool_use_id: "tu_1", content: "package.json\\nsrc\\n", is_error: false }],
    },
  }));
  console.log(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "claude-sess-42",
    duration_ms: 1820,
    result: "Claude task finished cleanly.",
    usage: { input_tokens: 1800, cache_read_input_tokens: 9200, output_tokens: 340 },
  }));
});
`,
  );

  try {
    const progress = [];
    const res = await runWithProvider({
      provider: "claude",
      bin: fakeClaude,
      prompt: "Check project files",
      cwd: dir,
      model: "claude-sonnet-4-5",
      permissionMode: "safe_auto",
      resumeId: "claude-prev-1",
      onProgress: (p) => progress.push(p),
    });

    assert.equal(res.provider, "claude");
    assert.equal(res.conversationId, "claude-sess-42");
    assert.equal(res.response, "Claude task finished cleanly.");
    assert.equal(res.usage.inputTokens, 1800);
    assert.equal(res.usage.cachedTokens, 9200);
    assert.equal(res.usage.outputTokens, 340);
    assert.equal(res.usage.contextWindowMax, 200_000);
    assert.equal(res.usage.durationMs, 1820);

    assert.ok(progress.length >= 2);
    assert.ok(res.workLog.some((w) => w.kind === "thinking" && w.text.includes("Inspecting")));
    assert.ok(res.workLog.some((w) => w.kind === "tool" && w.toolName === "run_command" && w.state === "done"));

    const captured = JSON.parse(fs.readFileSync(capturedPath, "utf8"));
    assert.equal(captured.prompt, "Check project files");
    assert.ok(captured.argv.includes("--output-format"));
    assert.ok(captured.argv.includes("stream-json"));
    assert.ok(captured.argv.includes("--verbose"));
    assert.ok(captured.argv.includes("--resume"));
    assert.ok(captured.argv.includes("claude-prev-1"));
    assert.ok(captured.argv.includes("--permission-mode"));
    assert.ok(captured.argv.includes("acceptEdits"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runWithProvider executes codex adapter, parses JSONL items, usage, and supports AbortSignal", async () => {
  const dir = makeTempDir();
  const capturedPath = path.join(dir, "codex-captured.json");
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
  if (stdinData.includes("HANG_FOREVER")) {
    console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-hang-1" }));
    setInterval(() => {}, 10_000);
    return;
  }
  console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-thread-7" }));
  console.log(JSON.stringify({ type: "turn.started" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "r1", type: "reasoning", text: "Planning patch" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "c1", type: "command_execution", command: "npm test", aggregated_output: "all pass", exit_code: 0, status: "completed" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "f1", type: "file_change", changes: [{ path: "src/app.mjs", kind: "update" }], status: "completed" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Codex fix verified." } }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 24000, cached_input_tokens: 16000, output_tokens: 950, reasoning_tokens: 400 } }));
});
`,
  );

  try {
    const progress = [];
    const res = await runWithProvider({
      provider: "codex",
      bin: fakeCodex,
      prompt: "Fix bug in app",
      cwd: dir,
      model: "gpt-5-codex",
      permissionMode: "readonly",
      onProgress: (p) => progress.push(p),
    });

    assert.equal(res.provider, "codex");
    assert.equal(res.conversationId, "codex-thread-7");
    assert.equal(res.response, "Codex fix verified.");
    assert.equal(res.usage.inputTokens, 24_000);
    assert.equal(res.usage.cachedTokens, 16_000);
    assert.equal(res.usage.outputTokens, 950);
    assert.equal(res.usage.thinkingTokens, 400);
    assert.equal(res.usage.contextWindowMax, 272_000);
    assert.ok(progress.length >= 3);
    assert.ok(res.workLog.some((w) => w.kind === "tool" && w.toolName === "run_command" && w.exitCode === 0));
    assert.ok(res.workLog.some((w) => w.kind === "tool" && w.toolName === "edit_file"));

    const captured = JSON.parse(fs.readFileSync(capturedPath, "utf8"));
    assert.ok(captured.argv.includes("exec"));
    assert.ok(captured.argv.includes("--json"));
    assert.ok(captured.argv.includes("-C"));
    assert.ok(captured.argv.includes("--sandbox"));
    assert.ok(captured.argv.includes("read-only"));

    // AbortSignal cancels an in-flight provider turn cleanly
    const ac = new AbortController();
    setTimeout(() => ac.abort("user cancelled"), 80);
    await assert.rejects(
      () =>
        runWithProvider({
          provider: "codex",
          bin: fakeCodex,
          prompt: "HANG_FOREVER",
          cwd: dir,
          signal: ac.signal,
        }),
      (err) => err.aborted === true && err.code === "TURN_ABORTED",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runWithProvider delegates agy turns to an injected AgySessionPool when available", async () => {
  const calls = [];
  const mockPool = {
    async runMainTurn(params) {
      calls.push(params);
      return {
        warmHit: true,
        result: {
          conversation_id: "agy-pool-88",
          response: "delegated via pool",
          workLog: [],
          usage: {
            inputTokens: 3000,
            outputTokens: 200,
            cachedTokens: 1000,
            thinkingTokens: 0,
            totalTokens: 3200,
            contextWindowMax: 1_000_000,
            contextUsagePct: 0.3,
            durationMs: 310,
          },
        },
      };
    },
  };

  const res = await runWithProvider({
    provider: "agy",
    prompt: "hello pool",
    resumeId: "agy-prev-1",
    permissionMode: "safe_auto",
    pool: mockPool,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].resumeConversationId, "agy-prev-1");
  assert.equal(calls[0].permissionMode, "safe_auto");
  assert.equal(res.provider, "agy");
  assert.equal(res.warmHit, true);
  assert.equal(res.conversationId, "agy-pool-88");
  assert.equal(res.response, "delegated via pool");
  assert.equal(res.usage.totalTokens, 3200);
});
