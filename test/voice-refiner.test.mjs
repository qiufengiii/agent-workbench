import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_VOICE_CONFIG,
  VOICE_REFINE_JSON_SCHEMA,
  VOICE_REFINE_MODES,
  VoiceRefiner,
  buildVoiceRefineContext,
  buildVoiceRefinePrompt,
  execVoiceAgyCli,
  normalizeRefineMode,
  normalizeVoiceConfig,
  parseVoiceRefineOutput,
  refineVoiceTranscript,
  resolveVoiceRefineModel,
} from "../src/voice-refiner.mjs";
import { ChatStore } from "../src/chat-store.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "wb-voice-refiner-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SILENT_LOGGER = { log() {}, warn() {}, error() {} };

test("DEFAULT_VOICE_CONFIG and normalizeVoiceConfig enforce defaults, modes, and bounds", () => {
  assert.deepEqual(DEFAULT_VOICE_CONFIG, {
    refineEnabled: true,
    refineMode: "auto",
    model: "",
    timeout: "15s",
    processTimeoutMs: 20000,
    contextMessages: 8,
    cleanupConversations: true,
  });
  assert.deepEqual(VOICE_REFINE_MODES, ["auto", "fix", "prompt"]);

  assert.deepEqual(normalizeVoiceConfig(), DEFAULT_VOICE_CONFIG);
  assert.deepEqual(normalizeVoiceConfig(null), DEFAULT_VOICE_CONFIG);
  assert.deepEqual(normalizeVoiceConfig(["bad"]), DEFAULT_VOICE_CONFIG);

  const normalized = normalizeVoiceConfig({
    refineEnabled: false,
    refineMode: "PROMPT",
    model: "  claude-sonnet-4-5  ",
    timeout: 12,
    processTimeoutMs: 999999,
    contextMessages: 99,
    cleanupConversations: false,
  });
  assert.deepEqual(normalized, {
    refineEnabled: false,
    refineMode: "prompt",
    model: "claude-sonnet-4-5",
    timeout: "12s",
    processTimeoutMs: 120000,
    contextMessages: 30,
    cleanupConversations: false,
  });

  // Zero contextMessages is allowed; invalid mode and non-positive processTimeoutMs fall back safely
  const edge = normalizeVoiceConfig({
    refineMode: "unknown_mode",
    timeout: "   ",
    processTimeoutMs: 0,
    contextMessages: 0,
  });
  assert.equal(edge.refineMode, "auto");
  assert.equal(edge.timeout, "15s");
  assert.equal(edge.processTimeoutMs, 20000);
  assert.equal(edge.contextMessages, 0);
  assert.equal(normalizeRefineMode("fix"), "fix");
  assert.equal(normalizeRefineMode("invalid", "prompt"), "prompt");

  // config.example.json ships matching open-source-safe defaults
  const exampleCfgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "config.example.json");
  const exampleCfg = JSON.parse(fs.readFileSync(exampleCfgPath, "utf8"));
  assert.deepEqual(exampleCfg.voice, DEFAULT_VOICE_CONFIG);
  assert.equal(exampleCfg.voice.model, "");
});

test("buildVoiceRefineContext extracts chatStore history, filters noisy system messages, enforces budget, and clips drafts", () => {
  const dir = makeTempDir();
  try {
    const store = new ChatStore({ rootDir: dir, statePath: "state/chats.json", logger: SILENT_LOGGER });
    const now = Date.now();
    store.saveChat({
      id: "chat_voice_ctx_1",
      title: "修复语音重复输入与上下文智能修复",
      workspaceId: "ws_main",
      defaultCwd: "/workspace/agent-workbench",
      members: [
        { id: "m1", role: "moderator", label: "主管理" },
        { id: "m2", role: "dev", label: "语音后端研发" },
      ],
      timeline: [
        {
          id: "t1",
          ts: now - 9000,
          kind: "system",
          sender: { role: "system", label: "系统" },
          text: "已创建协作对话，默认工作目录 /workspace/agent-workbench",
        },
        {
          id: "t2",
          ts: now - 8000,
          kind: "system",
          sender: { role: "system", label: "Worktree" },
          text: "已自动派生独立 worktree: /tmp/wt",
        },
        {
          id: "t3",
          ts: now - 7000,
          kind: "member",
          subtype: "status",
          transient: true,
          sender: { role: "dev", label: "语音后端研发" },
          text: "正在思考...",
        },
        {
          id: "t4",
          ts: now - 6000,
          kind: "owner",
          sender: { role: "owner", label: "我" },
          text: "先看一下 src/voice-refiner.mjs 和 /api/voice/refine 怎么设计",
        },
        {
          id: "t5",
          ts: now - 5000,
          kind: "member",
          sender: { role: "dev", label: "语音后端研发" },
          text: "已确认复用 execAgyCli 并支持 AbortSignal。\n```group-actions\n[{\"type\":\"handoff\",\"target\":\"主管理\"}]\n```",
        },
        {
          id: "t6",
          ts: now - 4000,
          kind: "owner",
          sender: { role: "owner", label: "我" },
          text: "另外顺便检查一下 SpeechRecognition 重复写入的问题",
        },
      ],
    });

    const mockWorkspaceStore = {
      get(id) {
        return id === "ws_main" ? { id: "ws_main", name: "Agent Workbench" } : null;
      },
    };

    const longBefore = `${"前面很长的无关草稿内容 ".repeat(20)}现在正在编辑 voice-input.js：`;
    const longAfter = ` 后续还要验证 config.example.json${" 末尾很长的补充说明".repeat(20)}`;

    const ctx = buildVoiceRefineContext({
      chatId: "chat_voice_ctx_1",
      chatStore: store,
      workspaceStore: mockWorkspaceStore,
      beforeText: longBefore,
      afterText: longAfter,
      contextMessages: 8,
      maxDraftSnippetChars: 80,
    });

    assert.equal(ctx.chatTitle, "修复语音重复输入与上下文智能修复");
    assert.equal(ctx.workspaceName, "Agent Workbench");
    assert.equal(ctx.cwd, "/workspace/agent-workbench");
    assert.equal(ctx.messages.length, 3);
    assert.equal(ctx.contextUsed.hasChatContext, true);
    assert.equal(ctx.contextUsed.messageCount, 3);
    assert.equal(ctx.contextUsed.hasDraftContext, true);
    assert.equal(ctx.contextUsed.workspaceName, "Agent Workbench");

    // Noisy system messages and group-actions blocks stripped
    const joined = ctx.messages.map((m) => m.formatted).join("\n");
    assert.ok(!joined.includes("已创建协作对话"));
    assert.ok(!joined.includes("已自动派生独立"));
    assert.ok(!joined.includes("正在思考"));
    assert.ok(!joined.includes("group-actions"));
    assert.ok(joined.includes("src/voice-refiner.mjs"));
    assert.ok(joined.includes("AbortSignal"));
    assert.ok(joined.includes("SpeechRecognition"));

    // Chronological order preserved (t4 before t6)
    assert.ok(ctx.messages[0].text.includes("src/voice-refiner.mjs"));
    assert.ok(ctx.messages[2].text.includes("SpeechRecognition"));

    // Draft before takes tail, after takes head
    assert.ok(ctx.beforeSnippet.startsWith("…"));
    assert.ok(ctx.beforeSnippet.endsWith("voice-input.js："));
    assert.ok(ctx.beforeSnippet.length <= 80);
    assert.ok(ctx.afterSnippet.startsWith("后续还要验证 config.example.json"));
    assert.ok(ctx.afterSnippet.endsWith("…"));
    assert.ok(ctx.afterSnippet.length <= 80);

    // Terms extracted from workspace, cwd, members, files, routes, identifiers
    assert.ok(ctx.terms.includes("Agent Workbench"));
    assert.ok(ctx.terms.includes("voice-input.js"));
    assert.ok(ctx.terms.includes("src/voice-refiner.mjs"));
    assert.ok(ctx.terms.includes("/api/voice/refine"));
    assert.ok(ctx.terms.includes("AbortSignal"));

    // Budget enforcement: small maxContextChars keeps only newest fitting message(s)
    const tightCtx = buildVoiceRefineContext({
      chatId: "chat_voice_ctx_1",
      chatStore: store,
      contextMessages: 8,
      maxContextChars: 120,
      maxMessageChars: 60,
    });
    assert.ok(tightCtx.messages.length >= 1 && tightCtx.messages.length <= 2);
    assert.ok(tightCtx.messages.at(-1).text.includes("SpeechRecognition"));

    // Invalid / nonexistent chatId degrades safely without throwing
    const missingCtx = buildVoiceRefineContext({
      chatId: "../etc/passwd",
      chatStore: store,
    });
    assert.equal(missingCtx.contextUsed.hasChatContext, false);
    assert.equal(missingCtx.contextUsed.messageCount, 0);
    assert.equal(missingCtx.contextUsed.hasDraftContext, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildVoiceRefinePrompt builds distinct prompts for auto, fix, and prompt modes with strict guardrails", () => {
  const ctx = buildVoiceRefineContext({
    chat: {
      id: "c1",
      title: "语音输入优化",
      defaultCwd: "/workspace/demo-app",
      timeline: [
        { id: "m1", kind: "owner", sender: { role: "owner", label: "我" }, text: "修复麦克风重复往输入框填写的问题" },
      ],
    },
    workspaceName: "Demo App",
    beforeText: "请帮我：",
    afterText: "，然后跑单测",
  });

  const rawText = "就是那个语音老是放里面填写两遍上下的话我的提示也修一下";
  const autoPrompt = buildVoiceRefinePrompt({ rawText, mode: "auto", context: ctx, lang: "zh-CN" });
  const fixPrompt = buildVoiceRefinePrompt({ rawText, mode: "fix", context: ctx });
  const promptModePrompt = buildVoiceRefinePrompt({ rawText, mode: "prompt", context: ctx });

  assert.match(autoPrompt, /当前模式：auto/);
  assert.match(autoPrompt, /放里面填写/);
  assert.match(autoPrompt, /严禁回答用户问题/);
  assert.match(autoPrompt, /"changed":\s*false|`changed` 设为 `false`/);
  assert.match(autoPrompt, /<asr_raw_text>\n就是那个语音老是放里面填写两遍上下的话我的提示也修一下\n<\/asr_raw_text>/);
  assert.match(autoPrompt, /Demo App/);
  assert.match(autoPrompt, /光标前文末尾：请帮我：/);
  assert.match(autoPrompt, /光标后文开头：，然后跑单测/);
  assert.match(autoPrompt, /zh-CN/);

  assert.match(fixPrompt, /当前模式：fix/);
  assert.match(fixPrompt, /高保真/);
  assert.match(fixPrompt, /尽量贴近原话|贴近用户原话/);

  assert.match(promptModePrompt, /当前模式：prompt/);
  assert.match(promptModePrompt, /结构化/);
  assert.match(promptModePrompt, /严禁回答用户问题/);

  // Schema is valid JSON with required fields
  const schema = JSON.parse(VOICE_REFINE_JSON_SCHEMA);
  assert.deepEqual(schema.required, ["refinedText", "changed"]);
});

test("parseVoiceRefineOutput handles JSON, fenced JSON, plain text, unchanged detection, and rejects broken JSON", () => {
  // 1. Direct JSON string
  const r1 = parseVoiceRefineOutput('{"refinedText":"请帮我修复语音重复往输入框填写的问题。","changed":true}', "请帮我修复语音重复放里面填写的问题");
  assert.equal(r1.refinedText, "请帮我修复语音重复往输入框填写的问题。");
  assert.equal(r1.changed, true);
  assert.equal(r1.format, "json");

  // 2. Fenced JSON with extra prose
  const r2 = parseVoiceRefineOutput(
    '结果如下：\n```json\n{"refinedText": "帮我检查 /api/voice/refine 路由", "changed": true}\n```',
    "帮我检查 api voice refine 路由",
  );
  assert.equal(r2.refinedText, "帮我检查 /api/voice/refine 路由");
  assert.equal(r2.changed, true);
  assert.equal(r2.format, "json");

  // 3. Unchanged text normalizes changed=false even if LLM mistakenly sets changed=true
  const r3 = parseVoiceRefineOutput('{"refinedText":"请帮我检查登录接口。","changed":true}', "请帮我检查登录接口。");
  assert.equal(r3.refinedText, "请帮我检查登录接口。");
  assert.equal(r3.changed, false);

  // 4. Plain-text fallback
  const r4 = parseVoiceRefineOutput("请帮我修复输入框重复写入的 Bug。", "请帮我修复输入框重复写入的bug");
  assert.equal(r4.refinedText, "请帮我修复输入框重复写入的 Bug。");
  assert.equal(r4.changed, true);
  assert.equal(r4.format, "text");

  // 5. Plain-text wrapped in <voice_raw> or code fence
  const r5 = parseVoiceRefineOutput("<voice_raw>修复语音去重逻辑</voice_raw>", "修复语音去重逻级");
  assert.equal(r5.refinedText, "修复语音去重逻辑");
  assert.equal(r5.changed, true);

  // 6. Broken/truncated JSON must throw rather than leaking raw JSON into the input box
  assert.throws(() => parseVoiceRefineOutput('{"refinedText":"未闭合的文本', "原文"), /Malformed JSON/);
  assert.throws(() => parseVoiceRefineOutput('{"changed":true}', "原文"), /missing refinedText/);
  assert.throws(() => parseVoiceRefineOutput("   ", "原文"), /Empty/);
});

test("VoiceRefiner resolves fallback models, executes CLI with flags, cleans up temp conversations, and degrades gracefully", async () => {
  // Model fallback priority without hardcoded private model IDs
  assert.equal(
    resolveVoiceRefineModel({
      voiceConfig: { model: "" },
      triageConfig: { model: "" },
      routingConfig: { routerModel: "fast-router-model" },
      memoryConfig: { distillModel: "distill-model" },
      agentConfig: { model: "main-model" },
    }),
    "fast-router-model",
  );
  assert.equal(
    resolveVoiceRefineModel({
      voiceConfig: { model: "explicit-voice-model" },
      routingConfig: { routerModel: "fast-router-model" },
    }),
    "explicit-voice-model",
  );
  assert.equal(resolveVoiceRefineModel({ voiceConfig: { model: "" } }), "");

  // CLI execution + conversation cleanup
  const recordedCalls = [];
  const refiner = new VoiceRefiner({
    config: {
      refineEnabled: true,
      refineMode: "auto",
      model: "",
      timeout: "12s",
      processTimeoutMs: 5000,
      cleanupConversations: true,
    },
    routingConfig: { routerModel: "claude-sonnet-4-5" },
    execAgy: async (args) => {
      recordedCalls.push(args);
      if (args[0] === "conversations" && args[1] === "clean") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          conversation_id: "conv_voice_tmp_123",
          status: "SUCCESS",
          response: JSON.stringify({
            refinedText: "请修复麦克风语音重复往输入框填写的问题。",
            changed: true,
          }),
        }),
        stderr: "",
      };
    },
    logger: SILENT_LOGGER,
  });

  const okRes = await refiner.refine({ rawText: "请修复麦克风语音重复放里面填写的问题" });
  // Give async fire-and-forget cleanup microtask a tick
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(okRes.ok, true);
  assert.equal(okRes.fallback, false);
  assert.equal(okRes.reason, "");
  assert.equal(okRes.changed, true);
  assert.equal(okRes.refinedText, "请修复麦克风语音重复往输入框填写的问题。");
  assert.equal(okRes.model, "claude-sonnet-4-5");
  assert.equal(okRes.mode, "auto");
  assert.ok(typeof okRes.durationMs === "number" && okRes.durationMs >= 0);

  // Verify CLI flags
  const mainCall = recordedCalls[0];
  assert.equal(mainCall[0], "-p");
  assert.ok(mainCall.includes("--output-format"));
  assert.equal(mainCall[mainCall.indexOf("--output-format") + 1], "json");
  assert.ok(mainCall.includes("--disable-slash-commands"));
  assert.ok(mainCall.includes("--json-schema"));
  assert.equal(mainCall[mainCall.indexOf("--print-timeout") + 1], "12s");
  assert.equal(mainCall[mainCall.indexOf("--model") + 1], "claude-sonnet-4-5");

  // Verify conversation cleanup invoked
  const cleanCall = recordedCalls.find((a) => a[0] === "conversations");
  assert.deepEqual(cleanCall, ["conversations", "clean", "--yes", "conv_voice_tmp_123"]);

  // Disabled degradation (skips LLM unless force=true)
  refiner.applyConfig({ refineEnabled: false, cleanupConversations: false });
  const callsBeforeDisabled = recordedCalls.length;
  const disabledRes = await refiner.refine({ rawText: "保持原文不动" });
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.fallback, true);
  assert.equal(disabledRes.reason, "disabled");
  assert.equal(disabledRes.changed, false);
  assert.equal(disabledRes.refinedText, "保持原文不动");
  assert.equal(recordedCalls.length, callsBeforeDisabled);

  // force: true overrides disabled
  const forcedRes = await refiner.refine({ rawText: "请修复麦克风语音重复放里面填写的问题", force: true });
  assert.equal(forcedRes.ok, true);
  assert.equal(forcedRes.fallback, false);
  assert.equal(forcedRes.changed, true);
  // cleanupConversations: false prevented additional clean call
  const cleanCallsAfter = recordedCalls.filter((a) => a[0] === "conversations");
  assert.equal(cleanCallsAfter.length, 1);
});

test("VoiceRefiner gracefully degrades on timeout, CLI error, and parse error without throwing", async () => {
  // 1. Timeout degradation
  const timeoutRes = await refineVoiceTranscript(
    { rawText: "超时时不能丢字" },
    {
      timeoutMs: 80,
      execAgy: async (_args, { signal }) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => resolve({ code: 0, stdout: "{}" }), 2000);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new Error("aborted by timeout"));
          });
        }),
      logger: SILENT_LOGGER,
    },
  );
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutRes.fallback, true);
  assert.equal(timeoutRes.reason, "timeout");
  assert.equal(timeoutRes.refinedText, "超时时不能丢字");
  assert.equal(timeoutRes.changed, false);
  assert.match(timeoutRes.error, /timed out/i);

  // 2. CLI non-zero exit error degradation
  const cliErrRes = await refineVoiceTranscript(
    { rawText: "CLI报错也不能丢字" },
    {
      execAgy: async () => ({ code: 1, stdout: "", stderr: "cli crashed" }),
      logger: SILENT_LOGGER,
    },
  );
  assert.equal(cliErrRes.ok, true);
  assert.equal(cliErrRes.fallback, true);
  assert.equal(cliErrRes.reason, "error");
  assert.equal(cliErrRes.refinedText, "CLI报错也不能丢字");
  assert.match(cliErrRes.error, /cli crashed/);

  // 3. Outer agy TIMEOUT status degradation
  const outerTimeoutRes = await refineVoiceTranscript(
    { rawText: "外层超时降级" },
    {
      execAgy: async () => ({
        code: 0,
        stdout: JSON.stringify({ status: "TIMEOUT", error: "print timed out" }),
        stderr: "",
      }),
      logger: SILENT_LOGGER,
    },
  );
  assert.equal(outerTimeoutRes.ok, true);
  assert.equal(outerTimeoutRes.fallback, true);
  assert.equal(outerTimeoutRes.reason, "timeout");
  assert.equal(outerTimeoutRes.refinedText, "外层超时降级");

  // 4. Malformed JSON response degradation
  const parseErrRes = await refineVoiceTranscript(
    { rawText: "解析失败降级" },
    {
      execAgy: async () => ({
        code: 0,
        stdout: JSON.stringify({ status: "SUCCESS", response: '{"refinedText":"broken' }),
        stderr: "",
      }),
      logger: SILENT_LOGGER,
    },
  );
  assert.equal(parseErrRes.ok, true);
  assert.equal(parseErrRes.fallback, true);
  assert.equal(parseErrRes.reason, "error");
  assert.equal(parseErrRes.refinedText, "解析失败降级");
});

test("execVoiceAgyCli and VoiceRefiner terminate spawned subprocess promptly on AbortSignal", async () => {
  // 1. Pre-aborted signal never invokes CLI
  let invoked = false;
  const preAc = new AbortController();
  preAc.abort("cancelled before start");
  const preRes = await refineVoiceTranscript(
    { rawText: "预先取消" },
    {
      signal: preAc.signal,
      execAgy: async () => {
        invoked = true;
        return { code: 0, stdout: "" };
      },
      logger: SILENT_LOGGER,
    },
  );
  assert.equal(invoked, false);
  assert.equal(preRes.ok, true);
  assert.equal(preRes.fallback, true);
  assert.equal(preRes.reason, "aborted");
  assert.equal(preRes.refinedText, "预先取消");

  // 2. Real subprocess spawned via execVoiceAgyCli is terminated promptly on abort
  const ac = new AbortController();
  const started = Date.now();
  setTimeout(() => ac.abort("stop subprocess"), 80);
  await assert.rejects(
    execVoiceAgyCli(["-e", "setTimeout(() => {}, 30000)"], {
      agyBin: process.execPath,
      cwd: os.tmpdir(),
      timeoutMs: 10000,
      signal: ac.signal,
    }),
    (err) => err?.aborted === true,
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `expected abort within 1500ms, took ${elapsed}ms`);
});

test("Admin server /api/config reads & persists config.voice and POST /api/voice/refine handles validation, context, fallback, and client abort", async () => {
  const dir = makeTempDir();
  const configPath = path.join(dir, "config.json");
  // Simulate legacy config file WITHOUT a `voice` section
  const legacyConfig = {
    allowAllSessions: false,
    dryRun: true,
    stateFile: path.join(dir, "state", "sessions.json"),
    auditLogPath: path.join(dir, "state", "audit.jsonl"),
    agent: { model: "claude-sonnet-4-5" },
  };
  fs.writeFileSync(configPath, JSON.stringify(legacyConfig, null, 2), "utf8");

  const llmCalls = [];
  let llmMode = "ok";
  let abortObservedPromise = null;
  let resolveAbortObserved = null;

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    port: 0,
    initialConfig: legacyConfig,
    autoStartBridge: false,
    takeOverStandalone: false,
    disableLocalPlugins: true,
    disableAutomationAutoStart: true,
    runVoiceRefineLlm: async (prompt, meta) => {
      llmCalls.push({ prompt, meta });
      if (llmMode === "timeout") {
        const err = new Error("voice refine timed out after 1500ms");
        err.timedOut = true;
        throw err;
      }
      if (llmMode === "error") {
        throw new Error("simulated backend failure");
      }
      if (llmMode === "hang_for_client_abort") {
        return new Promise((_resolve, reject) => {
          meta.signal?.addEventListener("abort", () => {
            resolveAbortObserved?.(true);
            const err = new Error("client disconnected");
            err.aborted = true;
            reject(err);
          });
        });
      }
      if (llmMode === "plain_text") {
        return "请结合上下文修复语音重复输入问题。";
      }
      return {
        refinedText: "请结合上下文修复麦克风语音重复往输入框填写的问题，并补充单测。",
        changed: true,
      };
    },
  });

  const { host, port } = await admin.start();
  const base = `http://${host}:${port}`;

  try {
    // 1. Legacy config exposes normalized voice defaults via GET /api/config
    const get1 = await (await fetch(`${base}/api/config`)).json();
    assert.equal(get1.ok, true);
    assert.deepEqual(get1.config.voice, DEFAULT_VOICE_CONFIG);

    // 2. Seed a workspace & collaboration chat for context enrichment
    const wsRes = await (
      await fetch(`${base}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Voice Lab", folders: [dir] }),
      })
    ).json();
    assert.equal(wsRes.ok, true);
    const workspaceId = wsRes.workspace.id;

    const chat = admin.collabChats.createChat({
      title: "排查麦克风重复写入",
      workspaceId,
      defaultCwd: dir,
    });
    const rawChat = admin.collabChats.getRawChat(chat.id);
    rawChat.timeline.push({
      id: "msg_user_1",
      ts: Date.now(),
      kind: "owner",
      sender: { role: "owner", label: "我" },
      text: "定位到 voice-input.js 在 native 桥接下重复写入输入框",
    });

    // 3. Validation: empty / whitespace rawText returns 400
    const bad1 = await fetch(`${base}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawText: "   \n\t  " }),
    });
    assert.equal(bad1.status, 400);
    assert.deepEqual(await bad1.json(), { ok: false, error: "rawText is required" });

    // 4. Successful refine with chat context + draft context
    const resOk = await fetch(`${base}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rawText: "请结合上下文修复麦克风语音重复放里面填写的问题并补充单测",
        mode: "auto",
        chatId: chat.id,
        beforeText: "目标：",
        afterText: "（优先走开发版验证）",
      }),
    });
    assert.equal(resOk.status, 200);
    const okJson = await resOk.json();
    assert.equal(okJson.ok, true);
    assert.equal(okJson.fallback, false);
    assert.equal(okJson.reason, "");
    assert.equal(okJson.changed, true);
    assert.equal(okJson.mode, "auto");
    assert.equal(okJson.model, "claude-sonnet-4-5");
    assert.equal(okJson.refinedText, "请结合上下文修复麦克风语音重复往输入框填写的问题，并补充单测。");
    assert.deepEqual(okJson.contextUsed, {
      hasChatContext: true,
      messageCount: 1,
      hasDraftContext: true,
      workspaceName: "Voice Lab",
    });
    assert.ok(llmCalls[0].prompt.includes("voice-input.js"));
    assert.ok(llmCalls[0].prompt.includes("Voice Lab"));
    assert.ok(llmCalls[0].prompt.includes("目标："));

    // 5. Plain-text LLM output parses cleanly
    llmMode = "plain_text";
    const resPlain = await (
      await fetch(`${base}/api/voice/refine`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rawText: "请结合上下文修复语音重复输入问题", mode: "fix" }),
      })
    ).json();
    assert.equal(resPlain.ok, true);
    assert.equal(resPlain.fallback, false);
    assert.equal(resPlain.mode, "fix");
    assert.equal(resPlain.refinedText, "请结合上下文修复语音重复输入问题。");

    // 6. PUT /api/config updates voice settings (including clamping low processTimeoutMs)
    const put1 = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...get1.config,
          voice: {
            refineEnabled: false,
            refineMode: "prompt",
            model: "custom-fast-model",
            timeout: "8s",
            processTimeoutMs: 90,
            contextMessages: 5,
            cleanupConversations: false,
          },
        }),
      })
    ).json();
    assert.equal(put1.ok, true);
    assert.deepEqual(put1.config.voice, {
      refineEnabled: false,
      refineMode: "prompt",
      model: "custom-fast-model",
      timeout: "8s",
      processTimeoutMs: 1000,
      contextMessages: 5,
      cleanupConversations: false,
    });

    // Subsequent PUT /api/config without `voice` preserves existing voice config
    const cfgWithoutVoice = { ...put1.config };
    delete cfgWithoutVoice.voice;
    const put2 = await (
      await fetch(`${base}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cfgWithoutVoice),
      })
    ).json();
    assert.equal(put2.ok, true);
    assert.equal(put2.config.voice.refineEnabled, false);
    assert.equal(put2.config.voice.model, "custom-fast-model");

    // Verify persisted on disk
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(persisted.voice.refineEnabled, false);
    assert.equal(persisted.voice.refineMode, "prompt");

    // 7. Disabled config returns fallback=true, reason="disabled" without invoking LLM
    const countBeforeDisabled = llmCalls.length;
    const resDisabled = await (
      await fetch(`${base}/api/voice/refine`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rawText: "关闭时不应该调用模型" }),
      })
    ).json();
    assert.equal(resDisabled.ok, true);
    assert.equal(resDisabled.fallback, true);
    assert.equal(resDisabled.reason, "disabled");
    assert.equal(resDisabled.changed, false);
    assert.equal(resDisabled.refinedText, "关闭时不应该调用模型");
    assert.equal(resDisabled.mode, "prompt");
    assert.equal(llmCalls.length, countBeforeDisabled);

    // 8. force: true bypasses disabled and handles timeout degradation (HTTP 200, never 500)
    llmMode = "timeout";
    const resTimeout = await fetch(`${base}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawText: "超时降级原文", force: true }),
    });
    assert.equal(resTimeout.status, 200);
    const timeoutJson = await resTimeout.json();
    assert.equal(timeoutJson.ok, true);
    assert.equal(timeoutJson.fallback, true);
    assert.equal(timeoutJson.reason, "timeout");
    assert.equal(timeoutJson.refinedText, "超时降级原文");

    // 9. Error degradation (HTTP 200, never 500)
    llmMode = "error";
    const resErr = await fetch(`${base}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawText: "异常降级原文", force: true }),
    });
    assert.equal(resErr.status, 200);
    const errJson = await resErr.json();
    assert.equal(errJson.ok, true);
    assert.equal(errJson.fallback, true);
    assert.equal(errJson.reason, "error");
    assert.equal(errJson.refinedText, "异常降级原文");
    assert.match(errJson.error, /simulated backend failure/);

    // 10. Client disconnect cancels in-flight refine via AbortController
    // Raise processTimeoutMs so timeout doesn't beat client abort
    await fetch(`${base}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...put2.config,
        voice: { ...put2.config.voice, refineEnabled: true, processTimeoutMs: 10000 },
      }),
    });
    llmMode = "hang_for_client_abort";
    abortObservedPromise = new Promise((resolve) => {
      resolveAbortObserved = resolve;
    });

    const clientAc = new AbortController();
    const pendingFetch = fetch(`${base}/api/voice/refine`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawText: "客户端中途取消请求" }),
      signal: clientAc.signal,
    }).catch(() => null);

    setTimeout(() => clientAc.abort(), 80);
    const abortObserved = await Promise.race([
      abortObservedPromise,
      new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    await pendingFetch;
    assert.equal(abortObserved, true, "server must abort in-flight voice refine when HTTP client disconnects");
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
