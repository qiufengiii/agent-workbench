import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SessionPoolManager,
  buildProfileKey,
  createProviderSessionFactories,
  resolveCanonicalProviderBin,
  runWithProvider,
} from "../src/provider-adapter.mjs";
import { AgentRunner } from "../src/agent-runner.mjs";

function makeTempDir(t, prefix = "provider-stream-wiring-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });
  return dir;
}

function writeExecutableScript(dir, name, body) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
  return filePath;
}

test("Agy adapter with SessionPoolManager caches custom model/effort profiles (<5ms warm hit) and streams textDelta + transcript response", async (t) => {
  const dir = makeTempDir(t, "agy-wiring-");
  const brainDir = path.join(dir, "brain");
  const convId = "agy-wired-conv-1";
  const logDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const transcriptPath = path.join(logDir, "transcript.jsonl");
  const spawnLogPath = path.join(dir, "agy-spawns.log");

  const fakeAgy = writeExecutableScript(
    dir,
    "fake-agy.mjs",
    `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, process.pid + ":" + process.argv.slice(2).join(" ") + "\\n");
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const convId = ${JSON.stringify(convId)};
const transcriptPath = ${JSON.stringify(transcriptPath)};
write({ event: "init", conversation_id: convId, model: "gemini-2.5-flash" });

let turn = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  turn += 1;
  const prompt = msg.message?.content || "";
  if (turn === 1) {
    // Emit inline text_delta + thinking_delta
    write({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", thinking_delta: "Plan ", text_delta: "Hello " } });
    write({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", thinking_delta: "done", text_delta: "Agy!" } });
    write({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "Hello Agy!", usage: { input_tokens: 400, output_tokens: 20 } } });
  } else {
    // Turn 2: no inline text on step_update, but partial PLANNER_RESPONSE written to transcript.jsonl
    fs.appendFileSync(transcriptPath, JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 5,
      content: "Transcript streamed: " + prompt,
      thinking: "Reading transcript",
      usage: { input_tokens: 600, output_tokens: 30 }
    }) + "\\n");
    write({ event: "step_update", step_update: { step_index: 5, step_type: "agent_response", state: "DONE" } });
    write({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "Transcript streamed: " + prompt, usage: { input_tokens: 600, output_tokens: 30 } } });
  }
});
`,
  );

  const pool = new SessionPoolManager({ maxWarmSessions: 4, maxTotalProcesses: 6, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));

  // Turn 1: custom model & effort now use SessionPoolManager instead of bypassing pool
  const p1Events = [];
  const r1 = await runWithProvider({
    provider: "agy",
    bin: fakeAgy,
    cwd: dir,
    model: "gemini-2.5-flash",
    effort: "high",
    prompt: "first",
    brainDirs: [brainDir],
    sessionPoolManager: pool,
    onProgress: (p) => p1Events.push(p),
  });

  assert.equal(r1.provider, "agy");
  assert.equal(r1.conversationId, convId);
  assert.equal(r1.response, "Hello Agy!");
  assert.equal(r1.hitType, "cold");
  assert.equal(r1.warmHit, false);
  assert.deepEqual(
    p1Events.map((p) => p.textDelta).filter(Boolean),
    ["Hello ", "Agy!"],
  );
  assert.equal(p1Events.at(-1).accumulatedText, "Hello Agy!");
  assert.equal(p1Events.at(-1).isFinalText, true);
  assert.equal(p1Events.at(-1).streamSeq, 2);

  // Turn 2: same (agy, convId, model+effort profile) hits warm pool in <5ms with ZERO new spawn!
  const p2Events = [];
  const r2 = await runWithProvider({
    provider: "agy",
    bin: fakeAgy,
    cwd: dir,
    model: "gemini-2.5-flash",
    effort: "high",
    resumeId: convId,
    prompt: "second",
    brainDirs: [brainDir],
    sessionPoolManager: pool,
    onProgress: (p) => p2Events.push(p),
  });

  assert.equal(r2.hitType, "warm");
  assert.equal(r2.warmHit, true);
  assert.ok(r2.acquireMs < 5, `expected agy warm acquireMs < 5ms, got ${r2.acquireMs}`);
  assert.equal(r2.response, "Transcript streamed: second");
  // Incremental transcript PLANNER_RESPONSE streamed into textDelta!
  assert.equal(p2Events.at(-1).textDelta, "Transcript streamed: second");
  assert.equal(p2Events.at(-1).accumulatedText, "Transcript streamed: second");

  const spawnLines = fs.readFileSync(spawnLogPath, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(spawnLines.length, 1, "agy custom model/effort profile must reuse single warm process across turns");
});

test("Claude adapter reuses persistent session via SessionPoolManager (<5ms warm hit) and gracefully falls back when CLI lacks stream-json input", async (t) => {
  const dir = makeTempDir(t, "claude-wiring-");
  const persistentScript = path.join(dir, "mock-claude-persistent.mjs");
  fs.writeFileSync(
    persistentScript,
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
write({ type: "system", subtype: "init", session_id: "cl-pool-1", model: "claude-sonnet-4-5" });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const text = "Reply:" + (msg.message?.content || "");
  write({ type: "stream_event", session_id: "cl-pool-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Reply:" } } });
  write({ type: "stream_event", session_id: "cl-pool-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: msg.message?.content || "" } } });
  write({ type: "assistant", session_id: "cl-pool-1", message: { id: "m_" + Date.now(), stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 300, output_tokens: 25 } } });
  write({ type: "result", subtype: "success", session_id: "cl-pool-1", result: text, usage: { input_tokens: 300, output_tokens: 25 } });
});
`,
    "utf8",
  );

  let persistentSpawns = 0;
  const persistentSpawnFn = (_bin, args, opts) => {
    persistentSpawns += 1;
    return spawn(process.execPath, [persistentScript, ...args], opts);
  };

  const pool = new SessionPoolManager({ maxWarmSessions: 4, maxTotalProcesses: 6, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));

  // Turn 1: cold spawn
  const t1Deltas = [];
  const r1 = await runWithProvider({
    provider: "claude",
    bin: "claude",
    cwd: dir,
    model: "claude-sonnet-4-5",
    prompt: "one",
    sessionPoolManager: pool,
    spawnFn: persistentSpawnFn,
    onProgress: (p) => {
      if (p.textDelta) t1Deltas.push(p.textDelta);
    },
  });
  assert.equal(r1.hitType, "cold");
  assert.equal(r1.warmHit, false);
  assert.equal(r1.conversationId, "cl-pool-1");
  assert.equal(r1.response, "Reply:one");
  assert.deepEqual(t1Deltas, ["Reply:", "one"]);
  assert.equal(persistentSpawns, 1);

  // Turn 2: warm hit in <5ms, ZERO new process spawn!
  const t2Deltas = [];
  const r2 = await runWithProvider({
    provider: "claude",
    bin: "claude",
    cwd: dir,
    model: "claude-sonnet-4-5",
    resumeId: "cl-pool-1",
    prompt: "two",
    sessionPoolManager: pool,
    spawnFn: persistentSpawnFn,
    onProgress: (p) => {
      if (p.textDelta) t2Deltas.push(p.textDelta);
    },
  });
  assert.equal(r2.hitType, "warm");
  assert.equal(r2.warmHit, true);
  assert.ok(r2.acquireMs < 5, `expected claude warm acquireMs < 5ms, got ${r2.acquireMs}`);
  assert.equal(r2.response, "Reply:two");
  assert.deepEqual(t2Deltas, ["Reply:", "two"]);
  assert.equal(persistentSpawns, 1);

  // Fallback test: older Claude CLI rejecting --input-format automatically downgrades to one-shot with partial streaming!
  const legacyScript = path.join(dir, "mock-claude-legacy.mjs");
  fs.writeFileSync(
    legacyScript,
    `
const argv = process.argv.slice(2);
if (argv.includes("--input-format")) {
  process.stderr.write("error: unknown option '--input-format'\\n");
  process.exit(2);
}
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  const hasPartial = argv.includes("--include-partial-messages");
  write({ type: "system", subtype: "init", session_id: "cl-legacy-1", model: "sonnet" });
  if (hasPartial) {
    write({ type: "stream_event", session_id: "cl-legacy-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Legacy " } } });
    write({ type: "stream_event", session_id: "cl-legacy-1", event: { type: "content_block_delta", delta: { type: "text_delta", text: prompt } } });
  }
  write({ type: "assistant", session_id: "cl-legacy-1", message: { id: "m_l1", stop_reason: "end_turn", content: [{ type: "text", text: "Legacy " + prompt }], usage: { input_tokens: 100, output_tokens: 15 } } });
  write({ type: "result", subtype: "success", session_id: "cl-legacy-1", result: "Legacy " + prompt, usage: { input_tokens: 100, output_tokens: 15 } });
});
`,
    "utf8",
  );

  const fallbackDeltas = [];
  const rFallback = await runWithProvider({
    provider: "claude",
    bin: "claude-legacy",
    cwd: dir,
    model: "sonnet",
    prompt: "ok",
    sessionPoolManager: pool,
    initReadyDelayMs: 200,
    spawnFn: (_bin, args, opts) => spawn(process.execPath, [legacyScript, ...args], opts),
    onProgress: (p) => {
      if (p.textDelta) fallbackDeltas.push(p.textDelta);
    },
  });
  assert.equal(rFallback.fallbackFromPersistent, true);
  assert.equal(rFallback.conversationId, "cl-legacy-1");
  assert.equal(rFallback.response, "Legacy ok");
  assert.deepEqual(fallbackDeltas, ["Legacy ", "ok"]);
});

test("Codex adapter reuses persistent app-server via SessionPoolManager (<5ms warm hit) and streams exec --json fallback deltas", async (t) => {
  const dir = makeTempDir(t, "codex-wiring-");
  const appServerScript = path.join(dir, "mock-codex-app.mjs");
  fs.writeFileSync(
    appServerScript,
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({ id: msg.id, result: { userAgent: "mock-codex/1.0" } });
  } else if (msg.method === "thread/start") {
    write({ id: msg.id, result: { thread: { id: "cx-thr-1" } } });
  } else if (msg.method === "turn/start") {
    const prompt = msg.params.input?.[0]?.text || "";
    const tid = msg.params.threadId;
    write({ id: msg.id, result: { turn: { id: "t1", status: "inProgress", items: [] } } });
    write({ method: "item/agentMessage/delta", params: { threadId: tid, turnId: "t1", itemId: "m1", delta: "CX:" } });
    write({ method: "item/agentMessage/delta", params: { threadId: tid, turnId: "t1", itemId: "m1", delta: prompt } });
    write({ method: "item/completed", params: { threadId: tid, turnId: "t1", item: { id: "m1", type: "agentMessage", text: "CX:" + prompt } } });
    write({ method: "turn/completed", params: { threadId: tid, turn: { id: "t1", status: "completed", items: [] } } });
  }
});
`,
    "utf8",
  );

  let appSpawns = 0;
  const appSpawnFn = (_bin, args, opts) => {
    appSpawns += 1;
    return spawn(process.execPath, [appServerScript, ...args], opts);
  };

  const pool = new SessionPoolManager({ maxWarmSessions: 4, maxTotalProcesses: 6, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));

  const c1Deltas = [];
  const r1 = await runWithProvider({
    provider: "codex",
    bin: "codex",
    cwd: dir,
    model: "gpt-5-codex",
    prompt: "alpha",
    sessionPoolManager: pool,
    spawnFn: appSpawnFn,
    onProgress: (p) => {
      if (p.textDelta) c1Deltas.push(p.textDelta);
    },
  });
  assert.equal(r1.hitType, "cold");
  assert.equal(r1.warmHit, false);
  assert.equal(r1.transport, "app-server");
  assert.equal(r1.conversationId, "cx-thr-1");
  assert.equal(r1.response, "CX:alpha");
  assert.deepEqual(c1Deltas, ["CX:", "alpha"]);
  assert.equal(appSpawns, 1);

  const c2Deltas = [];
  const r2 = await runWithProvider({
    provider: "codex",
    bin: "codex",
    cwd: dir,
    model: "gpt-5-codex",
    resumeId: "cx-thr-1",
    prompt: "beta",
    sessionPoolManager: pool,
    spawnFn: appSpawnFn,
    onProgress: (p) => {
      if (p.textDelta) c2Deltas.push(p.textDelta);
    },
  });
  assert.equal(r2.hitType, "warm");
  assert.equal(r2.warmHit, true);
  assert.ok(r2.acquireMs < 5, `expected codex warm acquireMs < 5ms, got ${r2.acquireMs}`);
  assert.equal(r2.response, "CX:beta");
  assert.deepEqual(c2Deltas, ["CX:", "beta"]);
  assert.equal(appSpawns, 1);

  // One-shot exec --json path (no pool) also emits incremental diff textDelta on item.updated!
  const execOnlyScript = path.join(dir, "mock-codex-exec.mjs");
  fs.writeFileSync(
    execOnlyScript,
    `
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  write({ type: "thread.started", thread_id: "cx-exec-9" });
  write({ type: "item.updated", item: { id: "i1", type: "agent_message", text: "Part1" } });
  write({ type: "item.updated", item: { id: "i1", type: "agent_message", text: "Part1+Part2" } });
  write({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "Part1+Part2:" + prompt } });
  write({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } });
});
`,
    "utf8",
  );
  const execDeltas = [];
  const rExec = await runWithProvider({
    provider: "codex",
    bin: "codex-exec",
    cwd: dir,
    model: "gpt-5",
    prompt: "done",
    spawnFn: (_bin, args, opts) => spawn(process.execPath, [execOnlyScript, ...args], opts),
    onProgress: (p) => {
      if (p.textDelta) execDeltas.push(p.textDelta);
    },
  });
  assert.equal(rExec.hitType, "cold");
  assert.equal(rExec.warmHit, false);
  assert.equal(rExec.response, "Part1+Part2:done");
  assert.deepEqual(execDeltas, ["Part1", "+Part2", ":done"]);
});

test("AgentRunner integrates with optional SessionPoolManager for prewarm standby/warm reuse and live streaming onProgress", async (t) => {
  const dir = makeTempDir(t, "runner-wiring-");
  const fakeAgy = writeExecutableScript(
    dir,
    "fake-agy-runner.mjs",
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const cid = "runner-conv-" + process.pid;
write({ event: "init", conversation_id: cid, model: "gemini-2.5-pro" });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const prompt = String(msg.message?.content || "");
  const tail = prompt.split("\\n").pop() || "";
  write({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "ACK:" } });
  write({ event: "step_update", step_update: { step_index: 1, step_type: "agent_response", state: "DONE", text_delta: tail } });
  write({ event: "result", result: { status: "SUCCESS", conversation_id: cid, response: "ACK:" + tail, usage: { input_tokens: 200, output_tokens: 15 } } });
});
`,
  );

  const pool = new SessionPoolManager({ maxWarmSessions: 4, maxTotalProcesses: 6, sweepIntervalMs: 0 });
  t.after(() => pool.shutdown({ immediate: true }));

  const runner = new AgentRunner({
    agyBin: fakeAgy,
    cwd: dir,
    stateFile: path.join(dir, "state.json"),
    sessionPoolManager: pool,
    useWarmPool: false,
    useSessionPoolManager: true,
    conversationRouting: { mode: "always-reuse" },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  t.after(() => runner.close());

  // Prewarm standby via AgentRunner.prewarm() -> SessionPoolManager
  await pool.hintWarmProfile(runner._buildMainPoolProfile(), {
    count: 1,
    waitForReady: true,
    sessionFactory: (opts) => runner._createMainAgySession(opts),
  });

  // Turn 1: hits standby in <5ms and streams textDelta through onProgress
  const p1 = [];
  const m1 = await runner.handleMessage(
    { sessionId: "chat-1", chatType: "dm", senderName: "Alice", text: "hello-1", cleanText: "hello-1" },
    { onProgress: (ev) => p1.push(ev) },
  );
  assert.equal(m1.replyText, "ACK:hello-1");
  assert.equal(m1.timing.warmHit, true);
  assert.equal(m1.timing.hitType, "standby");
  assert.ok(m1.timing.acquireMs < 5, `expected standby acquireMs < 5ms, got ${m1.timing.acquireMs}`);
  assert.deepEqual(p1.map((e) => e.textDelta).filter(Boolean), ["ACK:", "hello-1"]);

  // Turn 2: reuses the exact same warm session in <5ms!
  const p2 = [];
  const m2 = await runner.handleMessage(
    { sessionId: "chat-1", chatType: "dm", senderName: "Alice", text: "hello-2", cleanText: "hello-2" },
    { onProgress: (ev) => p2.push(ev) },
  );
  assert.equal(m2.replyText, "ACK:hello-2");
  assert.equal(m2.conversationId, m1.conversationId);
  assert.equal(m2.timing.warmHit, true);
  assert.equal(m2.timing.hitType, "warm");
  assert.ok(m2.timing.acquireMs < 5, `expected warm acquireMs < 5ms, got ${m2.timing.acquireMs}`);
  assert.deepEqual(p2.map((e) => e.textDelta).filter(Boolean), ["ACK:", "hello-2"]);

  const status = runner.getStatus();
  assert.ok(status.sessionPool);
  assert.equal(status.sessionPool.standbyHits, 1);
  assert.equal(status.sessionPool.warmHits, 1);
  assert.equal(status.sessionPool.hitRate, 1);
});

test("resolveCanonicalProviderBin aligns hintWarmWorkspace empty/bare bin with adapter profileKey and hits standby", async (t) => {
  const dir = makeTempDir(t, "canonical-bin-");
  const fakeBinDir = path.join(dir, "bin");
  fs.mkdirSync(fakeBinDir, { recursive: true });

  // Create executable stubs on an isolated PATH for agy, claude, codex
  const claudeBinPath = writeExecutableScript(
    fakeBinDir,
    "claude",
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
write({ type: "system", subtype: "init", session_id: "canon-cl-" + process.pid, model: "sonnet" });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const text = "CANON:" + (msg.message?.content || "");
  write({ type: "stream_event", session_id: "canon-cl-" + process.pid, event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  write({ type: "result", subtype: "success", session_id: "canon-cl-" + process.pid, result: text });
});
`,
  );
  const isolatedEnv = {
    PATH: `${fakeBinDir}${path.delimiter}${path.dirname(process.execPath)}`,
    HOME: dir,
  };

  // Empty bin, bare binary name, and full path MUST resolve identically!
  const binFromEmpty = resolveCanonicalProviderBin("claude", { bin: "", env: isolatedEnv });
  const binFromBare = resolveCanonicalProviderBin("claude", { bin: "claude", env: isolatedEnv });
  const binFromFull = resolveCanonicalProviderBin("claude", { bin: claudeBinPath, env: isolatedEnv });
  assert.equal(binFromEmpty, claudeBinPath);
  assert.equal(binFromBare, claudeBinPath);
  assert.equal(binFromFull, claudeBinPath);

  const hintProfile = {
    provider: "claude",
    cwd: dir,
    model: "sonnet",
    effort: "medium",
    permissionMode: "safe_auto",
    addDirs: [],
    bin: binFromEmpty,
    extraArgs: [],
  };
  const adapterProfile = {
    provider: "claude",
    cwd: dir,
    model: "sonnet",
    effort: "medium",
    permissionMode: "safe_auto",
    addDirs: [],
    bin: resolveCanonicalProviderBin("claude", { bin: "claude", env: isolatedEnv }),
    extraArgs: [],
  };
  assert.equal(buildProfileKey(hintProfile), buildProfileKey(adapterProfile));

  const factories = createProviderSessionFactories({ env: isolatedEnv });
  const pool = new SessionPoolManager({
    maxWarmSessions: 4,
    maxTotalProcesses: 6,
    sweepIntervalMs: 0,
    factories,
  });
  t.after(() => pool.shutdown({ immediate: true }));

  // Prewarm using hintWarmWorkspace-style canonical empty bin
  const hintRes = await pool.hintWarmProfile(hintProfile, { count: 1, waitForReady: true });
  assert.equal(hintRes.spawned, 1);

  // Run adapter with empty bin (just like providerRegistry.run) -> MUST hit standby in <5ms!
  const res = await runWithProvider({
    provider: "claude",
    cwd: dir,
    model: "sonnet",
    effort: "medium",
    permissionMode: "safe_auto",
    prompt: "hit-me",
    env: isolatedEnv,
    sessionPoolManager: pool,
  });
  assert.equal(res.hitType, "standby");
  assert.equal(res.warmHit, true);
  assert.ok(res.acquireMs < 5, `expected canonical standby hit <5ms, got ${res.acquireMs}`);
  assert.equal(res.response, "CANON:hit-me");
});

test("createProviderSessionFactories registers agy/claude/codex factories supporting hintWarmProfile, prewarmBurst, nested profile, and config overrides", async (t) => {
  const dir = makeTempDir(t, "three-engine-factories-");
  const customCodexHome = path.join(dir, "custom-codex-home");
  fs.mkdirSync(customCodexHome, { recursive: true });

  const agyMock = path.join(dir, "mock-agy.mjs");
  fs.writeFileSync(
    agyMock,
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const cid = "f-agy-" + process.pid;
write({ event: "init", conversation_id: cid, model: "gemini-2.5-pro" });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  write({ event: "result", result: { status: "SUCCESS", conversation_id: cid, response: "AGY:" + (msg.message?.content || "") } });
});
`,
    "utf8",
  );

  const claudeMock = path.join(dir, "mock-claude.mjs");
  fs.writeFileSync(
    claudeMock,
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const sid = "f-cl-" + process.pid;
write({ type: "system", subtype: "init", session_id: sid, model: "sonnet" });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  write({ type: "result", subtype: "success", session_id: sid, result: "CL:" + (msg.message?.content || "") });
});
`,
    "utf8",
  );

  const codexMock = path.join(dir, "mock-codex.mjs");
  fs.writeFileSync(
    codexMock,
    `
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({ id: msg.id, result: { userAgent: "mock-codex/1.0" } });
  } else if (msg.method === "thread/start") {
    write({ id: msg.id, result: { thread: { id: "f-cx-" + process.pid } } });
  } else if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const text = "CX:" + (msg.params.input?.[0]?.text || "") + "|home=" + (process.env.CODEX_HOME || "");
    write({ id: msg.id, result: { turn: { id: "t1", status: "inProgress", items: [] } } });
    write({ method: "item/agentMessage/delta", params: { threadId: tid, turnId: "t1", itemId: "m1", delta: text } });
    write({ method: "turn/completed", params: { threadId: tid, turn: { id: "t1", status: "completed", items: [] } } });
  }
});
`,
    "utf8",
  );

  const spawned = [];
  const dispatchSpawn = (bin, args, opts) => {
    const base = path.basename(String(bin || ""));
    const targetScript =
      base.includes("claude") ? claudeMock : base.includes("codex") ? codexMock : agyMock;
    const child = spawn(process.execPath, [targetScript, ...args], opts);
    spawned.push({ bin, args, env: opts?.env, child });
    return child;
  };

  const factories = createProviderSessionFactories({
    getRawConfig: () => ({
      agent: { agyBin: "/custom/bin/agy" },
      providers: {
        items: {
          claude: { enabled: true, binPath: "/custom/bin/claude" },
          codex: { enabled: true, binPath: "/custom/bin/codex", codexHome: customCodexHome },
        },
      },
    }),
    spawnFn: dispatchSpawn,
  });

  assert.equal(typeof factories.agy, "function");
  assert.equal(typeof factories.claude, "function");
  assert.equal(typeof factories.codex, "function");

  // Direct nested-profile invocation compatibility ({ provider, profile, resumeConversationId })
  const nestedAgy = factories.agy({
    provider: "agy",
    profile: { cwd: dir, model: "gemini-2.5-pro", addDirs: ["/tmp/extra-dir"] },
    resumeConversationId: "res-1",
  });
  t.after(() => nestedAgy.closeAndWait({ immediate: true }));
  await nestedAgy.readyPromise;
  assert.ok(nestedAgy.args.includes("--resume"));
  assert.ok(nestedAgy.args.includes("res-1"));
  assert.ok(nestedAgy.args.includes("--add-dir"));
  assert.ok(nestedAgy.args.includes("/tmp/extra-dir"));

  // Register all 3 factories into SessionPoolManager (fixes P0-5: no more no_provider_factory!)
  const pool = new SessionPoolManager({
    maxWarmSessions: 6,
    maxStandbyPerProfile: 2,
    maxTotalProcesses: 8,
    sweepIntervalMs: 0,
    factories,
  });
  t.after(() => pool.shutdown({ immediate: true }));

  const agyProfile = { provider: "agy", cwd: dir, model: "gemini-2.5-pro", bin: "/custom/bin/agy" };
  const claudeProfile = { provider: "claude", cwd: dir, model: "sonnet", bin: "/custom/bin/claude" };
  const codexProfile = { provider: "codex", cwd: dir, model: "gpt-5-codex", bin: "/custom/bin/codex" };

  // hintWarmProfile for agy & codex + prewarmBurst(2) for claude
  const [hAgy, bClaude, hCodex] = await Promise.all([
    pool.hintWarmProfile(agyProfile, { count: 1, waitForReady: true }),
    pool.prewarmBurst(claudeProfile, 2, { waitForReady: true }),
    pool.hintWarmProfile(codexProfile, { count: 1, waitForReady: true }),
  ]);

  assert.equal(hAgy.spawned, 1);
  assert.equal(bClaude.spawned, 2);
  assert.equal(hCodex.spawned, 1);

  // Acquire standby across all 3 engines and run turns!
  const aAgy = await pool.acquire({ provider: "agy", profile: agyProfile });
  const aCl1 = await pool.acquire({ provider: "claude", profile: claudeProfile });
  const aCl2 = await pool.acquire({ provider: "claude", profile: claudeProfile });
  const aCx = await pool.acquire({ provider: "codex", profile: codexProfile });

  assert.equal(aAgy.hitType, "standby");
  assert.equal(aCl1.hitType, "standby");
  assert.equal(aCl2.hitType, "standby");
  assert.equal(aCx.hitType, "standby");
  assert.notEqual(aCl1.session, aCl2.session);

  const [rAgy, rCl1, rCl2, rCx] = await Promise.all([
    aAgy.session.sendTurn("p-agy", 5000),
    aCl1.session.sendTurn("p-cl1", 5000),
    aCl2.session.sendTurn("p-cl2", 5000),
    aCx.session.sendTurn("p-cx", 5000),
  ]);

  assert.equal(rAgy.response, "AGY:p-agy");
  assert.equal(rCl1.response, "CL:p-cl1");
  assert.equal(rCl2.response, "CL:p-cl2");
  assert.equal(rCx.response, `CX:p-cx|home=${customCodexHome}`);

  // Verify shared pool is NOT closed when an AgentRunner referencing it closes
  const sharedRunner = new AgentRunner({
    cwd: dir,
    useWarmPool: false,
    sessionPoolManager: pool,
    stateFile: path.join(dir, "runner-shared.json"),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  assert.equal(sharedRunner.useSessionPoolManager, false, "useWarmPool: false must not auto-enable shared pool without explicit opt-in");
  sharedRunner.close();
  assert.equal(pool.getStats().closed, false, "AgentRunner.close() must never shut down an externally injected shared SessionPoolManager");

  await pool.shutdown({ immediate: true, waitMs: 2500 });
  assert.equal(pool.getStats().totalProcesses, 0);
});

test("Agy tool step_update pulls preceding PLANNER_RESPONSE thinking from transcript.jsonl in real time sorted by stepIndex", async (t) => {
  const dir = makeTempDir(t, "agy-midturn-think-");
  const brainDir = path.join(dir, "brain");
  const convId = "agy-midturn-conv-1";
  const logDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const transcriptPath = path.join(logDir, "transcript.jsonl");

  const fakeAgy = writeExecutableScript(
    dir,
    "fake-agy-midturn.mjs",
    `
import fs from "node:fs";
import readline from "node:readline";
const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const convId = ${JSON.stringify(convId)};
const transcriptPath = ${JSON.stringify(transcriptPath)};
write({ event: "init", conversation_id: convId, model: "gemini-2.5-pro" });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  // Write step 2 thinking before tool step 3 fires (no agent_response DONE yet!)
  fs.appendFileSync(transcriptPath, JSON.stringify({
    type: "PLANNER_RESPONSE",
    step_index: 2,
    thinking: "先读取配置并排查链路",
  }) + "\\n");
  write({ event: "step_update", step_update: { step_index: 3, step_type: "tool", state: "ACTIVE", tool_name: "read_file", tool_info: { parameters: { Path: "src/a.js" } } } });
  // Delay step 4 slightly so parent processes tool step 3 before step 4 is appended
  setTimeout(() => {
    fs.appendFileSync(transcriptPath, JSON.stringify({
      type: "PLANNER_RESPONSE",
      step_index: 4,
      thinking: "再检查前端折叠逻辑",
    }) + "\\n");
    write({ event: "step_update", step_update: { step_index: 5, step_type: "tool", state: "DONE", tool_name: "read_file", tool_info: { parameters: { Path: "src/b.js" }, output: "ok" } } });
    write({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "完成" } });
  }, 60);
});
`,
  );

  const progressEvents = [];
  const res = await runWithProvider({
    provider: "agy",
    bin: fakeAgy,
    cwd: dir,
    prompt: "check",
    brainDirs: [brainDir],
    onProgress: (p) => progressEvents.push(p),
  });
  assert.equal(res.response, "完成");
  assert.ok(progressEvents.length >= 2, "expected onProgress on both tool steps");

  // First tool step_update already includes preceding step 2 thinking sorted BEFORE step 3 tool!
  const firstWl = progressEvents[0].workLog || [];
  assert.deepEqual(
    firstWl.map((w) => [w.kind, w.stepIndex]),
    [["thinking", 2], ["tool", 3]],
    "step 2 thinking must be read on tool step 3 and ordered before tool step 3",
  );
  assert.equal(firstWl[0].text, "先读取配置并排查链路");

  // Second tool step_update includes both thinking entries interleaved chronologically
  const secondWl = progressEvents[1].workLog || [];
  assert.deepEqual(
    secondWl.map((w) => [w.kind, w.stepIndex]),
    [["thinking", 2], ["tool", 3], ["thinking", 4], ["tool", 5]],
    "multi-step thinking and tools must stay ordered by stepIndex before result event",
  );
  assert.equal(secondWl[2].text, "再检查前端折叠逻辑");
});

test("Codex exec path emits pure thinkingDelta and textDelta events even when parseCodexStreamEvent returns null", async (t) => {
  const dir = makeTempDir(t, "codex-pure-delta-");
  const execScript = path.join(dir, "mock-codex-pure-delta.mjs");
  fs.writeFileSync(
    execScript,
    `
process.stdin.setEncoding("utf8");
process.stdin.resume();
process.stdin.on("end", () => {
  const write = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  write({ type: "thread.started", thread_id: "cx-pure-1" });
  write({ method: "item/reasoning/textDelta", params: { delta: "先定位 " } });
  write({ method: "item/reasoning/textDelta", params: { delta: "先定位 " } });
  write({ method: "item/agentMessage/delta", params: { delta: "已修复" } });
  write({ type: "item.completed", item: { id: "i_final", type: "agent_message", text: "已修复完成" } });
  write({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } });
});
`,
    "utf8",
  );

  const thinkingDeltas = [];
  const textDeltas = [];
  const res = await runWithProvider({
    provider: "codex",
    bin: "codex-exec",
    cwd: dir,
    model: "gpt-5",
    prompt: "go",
    spawnFn: (_bin, args, opts) => spawn(process.execPath, [execScript, ...args], opts),
    onProgress: (p) => {
      if (p.thinkingDelta) thinkingDeltas.push(p.thinkingDelta);
      if (p.textDelta) textDeltas.push(p.textDelta);
    },
  });
  assert.equal(res.response, "已修复完成");
  assert.deepEqual(thinkingDeltas, ["先定位 ", "先定位 "], "pure params.delta reasoning chunks must emit immediately without snapshot dedupe");
  assert.ok(textDeltas.includes("已修复"), "pure agentMessage delta must emit immediately");
});
