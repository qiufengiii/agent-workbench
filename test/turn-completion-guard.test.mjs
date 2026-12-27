import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_VERIFY_MAX_ATTEMPTS,
  automationCreationIntent,
  claimsAutomationCreated,
  createVerificationState,
  hasUnclosedCodeFence,
  inspectTurnCompletion,
} from "../src/turn-completion-guard.mjs";
import {
  CORE_GROUP_ACTION_TYPES,
  UNKNOWN_GROUP_ACTION_CODE,
  buildUnknownActionResult,
  collectKnownGroupActionTypes,
  collectPluginGroupActionTypes,
  detectUnknownGroupActions,
  findExecutablePluginGroupAction,
  formatRoleValidActionsGuide,
  isKnownGroupActionType,
  suggestValidGroupActions,
} from "../src/collab/group-action-catalog.mjs";
import { NEXT_STEPS_ACTION_TYPES } from "../src/next-steps.mjs";
import { CollabChatManager, extractGroupActionsFromText } from "../src/collab-chat-manager.mjs";

function makeTempDir(prefix = "workbench-guard-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSilentLogger() {
  return { log() {}, warn() {}, error() {} };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

test("extractGroupActionsFromText handles nested triple backticks inside JSON strings and reports parseErrors explicitly", () => {
  // 1. Nested ```js and nested ```group-actions inside JSON string fields must NOT truncate the block!
  const payload = [
    {
      type: "handoff",
      target: "研发·后端",
      message:
        '请按以下格式输出代码：\n```js\nconst a = 1;\n```\n以及动作块：\n```group-actions\n[{"type":"handoff","target":"主管理"}]\n```\n完成后回报。',
    },
    {
      type: "register_resource",
      kind: "doc",
      title: "契约说明",
      summary: "含 ```json``` 的说明",
    },
  ];
  const rawWithNested = `已整理任务并交接给研发·后端。\n\`\`\`group-actions\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
  const parsed = extractGroupActionsFromText(rawWithNested);

  assert.equal(parsed.parseErrors.length, 0);
  assert.equal(parsed.hadActionFence, true);
  assert.equal(parsed.cleanText, "已整理任务并交接给研发·后端。");
  assert.equal(parsed.actions.length, 2);
  assert.equal(parsed.actions[0].type, "handoff");
  assert.equal(parsed.actions[0].target, "研发·后端");
  assert.match(parsed.actions[0].message, /```js/);
  assert.match(parsed.actions[0].message, /```group-actions/);
  assert.equal(parsed.actions[1].type, "register_resource");

  // 2. Corrupted JSON inside group-actions MUST report parseErrors instead of silently returning []
  const broken = '已派发任务给研发。\n```group-actions\n[{"type":"invite_role", "role":"dev", BROKEN}]\n```';
  const brokenRes = extractGroupActionsFromText(broken);
  assert.equal(brokenRes.hadActionFence, true);
  assert.equal(brokenRes.actions.length, 0);
  assert.ok(brokenRes.parseErrors.length >= 1, "expected parseErrors for corrupted JSON");
  assert.match(brokenRes.parseErrors[0], /解析失败/);

  // 3. Unclosed group-actions fence (stream truncated mid-JSON) reports parseErrors
  const truncated = '马上派发。\n```group-actions\n[{"type":"handoff","target":"研发","message":"未闭合';
  const truncRes = extractGroupActionsFromText(truncated);
  assert.equal(truncRes.hadActionFence, true);
  assert.equal(truncRes.actions.length, 0);
  assert.ok(truncRes.parseErrors.length >= 1);
  assert.match(truncRes.parseErrors[0], /未闭合|解析失败/);

  // 4. Empty group-actions fence reports parseErrors
  const emptyBlock = "测试\n```group-actions\n   \n```";
  const emptyRes = extractGroupActionsFromText(emptyBlock);
  assert.ok(emptyRes.parseErrors.length >= 1);
});

test("inspectTurnCompletion validates Check A (empty/stream/truncation), Check B (update_steps), Check C (actions & silent missed dispatch) and user abort", () => {
  // 0. User manual abort -> ok=true, retryable=false
  const aborted = inspectTurnCompletion({
    member: { role: "dev" },
    error: Object.assign(new Error("手动中止"), { aborted: true }),
    abortedByUser: true,
  });
  assert.equal(aborted.ok, true);
  assert.equal(aborted.retryable, false);

  // Check A: empty response
  const empty = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "",
    rawResponse: "",
    parsedActions: [],
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.retryable, true);
  assert.match(empty.issues[0], /为空/);

  // Check A: timedOut / streamError (retryable) vs ENOENT spawnError (non-retryable)
  const timedOut = inspectTurnCompletion({
    member: { role: "dev" },
    error: Object.assign(new Error("turn timed out"), { timedOut: true }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.retryable, true);

  const spawnErr = inspectTurnCompletion({
    member: { role: "dev" },
    error: Object.assign(new Error("Failed to spawn agy: ENOENT"), { spawnError: true, causeCode: "ENOENT" }),
  });
  assert.equal(spawnErr.ok, false);
  assert.equal(spawnErr.retryable, false);

  // Check A: CommonMark-aware unclosed code fence detection
  assert.equal(hasUnclosedCodeFence("正常回复，提到行内 ```group-actions``` 格式。"), false);
  assert.equal(hasUnclosedCodeFence("```js\nconst x = 1;\n```"), false);
  assert.equal(hasUnclosedCodeFence("开始写代码：\n```js\nconst x = 1;"), true);

  const unclosed = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "结果如下：\n```json\n{\"a\": 1",
  });
  assert.equal(unclosed.ok, false);
  assert.equal(unclosed.retryable, true);
  assert.match(unclosed.issues[0], /未闭合代码块/);

  // Check B: unfinished update_steps caught unless explicitly blocked/waiting
  const unfinished = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "我修改了第一部分。",
    progress: {
      source: "steps",
      totalSteps: 3,
      steps: [
        { title: "阅读代码", status: "done" },
        { title: "修改逻辑", status: "active" },
        { title: "运行单测", status: "pending" },
      ],
    },
  });
  assert.equal(unfinished.ok, false);
  assert.equal(unfinished.retryable, true);
  assert.match(unfinished.issues[0], /步骤清单尚未闭环/);
  assert.match(unfinished.repairPrompt, /修改逻辑/);

  const blockedWaiting = inspectTurnCompletion({
    member: { role: "mr_review" },
    cleanText: "已在右侧打开代码评审页面，受阻于登录态过期，请先完成 SSO 登录并确认后通知我继续。",
    progress: {
      source: "steps",
      totalSteps: 3,
      steps: [
        { title: "拉取 Diff", status: "done" },
        { title: "核准 MR", status: "active" },
        { title: "回复群里", status: "pending" },
      ],
    },
  });
  assert.equal(blockedWaiting.ok, true);

  // Check C: parseErrors & failed critical actions vs guardrail-paused action
  const withParseErr = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "已安排处理。",
    parseErrors: ["group-actions JSON 解析失败: Unexpected token"],
  });
  assert.equal(withParseErr.ok, false);
  assert.equal(withParseErr.retryable, true);

  const withFailedAction = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "已交接处理。",
    parsedActions: [{ type: "handoff", target: "研发·不存在" }],
    actionResults: [{ type: "handoff", ok: false, summary: "群内找不到目标角色: 研发·不存在" }],
  });
  assert.equal(withFailedAction.ok, false);
  assert.equal(withFailedAction.retryable, true);

  const guardrailPaused = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "交接给研发。",
    parsedActions: [{ type: "handoff", target: "研发" }],
    actionResults: [{ type: "handoff", ok: false, guardrailPaused: true, label: "接力已达上限 (2)", summary: "已暂停" }],
  });
  assert.equal(guardrailPaused.ok, true);

  // Check C: Moderator silent missed dispatch
  const missed = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "已拉入 @研发·后端 并派发工作区接口开发任务，马上开始执行！",
    parsedActions: [],
    actionResults: [],
    chatMembers: [
      { id: "m1", role: "moderator" },
      { id: "m2", role: "dev" },
    ],
    busyMemberIds: new Set(),
  });
  assert.equal(missed.ok, false);
  assert.equal(missed.retryable, true);
  assert.match(missed.issues[0], /静默漏派/);

  // Not flagged when target dev is already busy
  const targetAlreadyBusy = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "前面已派发给 @研发·后端，目前正在执行中。",
    parsedActions: [],
    actionResults: [],
    chatMembers: [
      { id: "m1", role: "moderator" },
      { id: "m2", role: "dev" },
    ],
    busyMemberIds: new Set(["m2"]),
  });
  assert.equal(targetAlreadyBusy.ok, true);

  // Verification state helper defaults
  const v = createVerificationState();
  assert.equal(v.status, "idle");
  assert.equal(v.maxAttempts, DEFAULT_VERIFY_MAX_ATTEMPTS);
});

test("CollabChatManager auto-retries broken actions / missed dispatch / unfinished steps and enforces maxAttempts=2 circuit breaker with moderator escalation", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const modPrompts = [];
  const devPrompts = [];
  let modCalls = 0;
  let devCalls = 0;
  let devUnfinishedCalls = 0;
  let devAlwaysBrokenCalls = 0;
  let initialDevStarted = false;
  let releaseInitialDev = null;

  const sessionFactory = (opts) => {
    let alive = true;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${opts.role}`,
      async sendTurn(prompt, _timeout, { onProgress } = {}) {
        const trigger = prompt.split("=== 系统完工自检续跑指令").pop();
        if (opts.role === "moderator") {
          modPrompts.push(prompt);
          modCalls++;
          // Scenario 1: Moderator silent missed dispatch on 1st try, succeeds with invite_role on 2nd try
          if (prompt.includes("触发主管理漏派测试") && !prompt.includes("系统完工自检续跑指令")) {
            return { conversation_id: "conv_mod", response: "已拉入 @研发 并分配任务开始开发！", workLog: [] };
          }
          if (prompt.includes("触发主管理漏派测试") && prompt.includes("系统完工自检续跑指令")) {
            return {
              conversation_id: "conv_mod",
              response: '已拉入研发开始开发。\n```group-actions\n[{"type":"invite_role","role":"dev","initialMessage":"实现自检修复"}]\n```',
              workLog: [],
            };
          }
          // Scenario 4: Moderator receives escalation when dev exhausts retries
          if (prompt.includes("系统完工自检升级")) {
            return { conversation_id: "conv_mod", response: "主管理已收到研发自检未闭环升级通知，将接管处理。", workLog: [] };
          }
          return { conversation_id: "conv_mod", response: "收到。", workLog: [] };
        }

        if (opts.role === "dev") {
          devPrompts.push(prompt);
          devCalls++;
          // Scenario 2: Unfinished update_steps on attempt 0 -> completes all steps on retry 1
          if (prompt.includes("触发步骤未闭环测试")) {
            devUnfinishedCalls++;
            if (devUnfinishedCalls === 1) {
              const steps = [
                { title: "阅读代码", status: "done" },
                { title: "修改逻辑", status: "in_progress" },
                { title: "运行单测", status: "pending" },
              ];
              onProgress?.({ summary: "更新步骤", planSteps: steps, workLog: [] });
              return { conversation_id: "conv_dev", response: "先改了一半。", workLog: [], planSteps: steps };
            }
            const doneSteps = [
              { title: "阅读代码", status: "done" },
              { title: "修改逻辑", status: "done" },
              { title: "运行单测", status: "done" },
            ];
            onProgress?.({ summary: "更新步骤", planSteps: doneSteps, workLog: [] });
            return { conversation_id: "conv_dev", response: "已补齐剩余步骤并全部通过单测。", workLog: [], planSteps: doneSteps };
          }

          // Scenario 3: Always outputs corrupted group-actions JSON -> hits maxAttempts=2 circuit breaker & escalates to moderator
          if (prompt.includes("触发连续熔断测试") || (devAlwaysBrokenCalls > 0 && trigger.includes("系统完工自检未通过"))) {
            devAlwaysBrokenCalls++;
            return {
              conversation_id: "conv_dev",
              response: '尝试交接。\n```group-actions\n[{"type":"handoff", BROKEN\n```',
              workLog: [],
            };
          }

          if (prompt.includes("实现自检修复") && !initialDevStarted) {
            initialDevStarted = true;
            await new Promise((resolve) => {
              releaseInitialDev = resolve;
            });
          }

          return { conversation_id: "conv_dev", response: "研发已完成任务。", workLog: [] };
        }

        return { conversation_id: `conv_${opts.role}`, response: "收到", workLog: [] };
      },
      async abortTurn() {
        alive = false;
      },
      close() {
        alive = false;
      },
      async closeAndWait() {
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    config: { verifyMaxAttempts: 2, zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr.stop();
  });

  const chat = mgr.createChat({ title: "自检守卫测试" });

  // 1. Moderator silent missed dispatch -> auto-retried once -> invites dev & passes, then auto-reflows on dev completion!
  await mgr.sendOwnerMessage(chat.id, "触发主管理漏派测试");
  await waitFor(() => initialDevStarted);
  const afterMod = mgr.getChat(chat.id);
  const modMember = afterMod.members.find((m) => m.role === "moderator");
  assert.equal(modCalls, 2, "1 initial missed-dispatch turn + 1 auto-retry turn");
  assert.equal(modPrompts.some((p) => p.includes("系统完工自检续跑指令")), true);
  assert.equal(modMember.runtime.verification.status, "passed");
  assert.equal(modMember.runtime.verification.attempts, 1);
  assert.equal(modMember.runtime.verification.maxAttempts, 2);
  // Dirty missed-dispatch bubble was NOT posted to timeline!
  assert.equal(
    afterMod.timeline.filter((e) => e.sender?.role === "moderator" && e.text.includes("并分配任务开始开发")).length,
    0,
  );
  // System prompts contain 完工自检纪律
  assert.match(modPrompts[0], /完工自检纪律/);
  assert.match(devPrompts[0], /完工自检纪律/);

  // Release dev so Scenario A auto-reflow wakes moderator once with dev completion summary
  releaseInitialDev?.();
  await waitFor(() => {
    const latest = mgr.getChat(chat.id);
    const mod = latest.members.find((m) => m.role === "moderator");
    return (
      modCalls === 3 &&
      !mod?.runtime?.busy &&
      latest.timeline.some((e) => e.text.includes("研发已完成任务"))
    );
  });
  assert.equal(modCalls, 3, "dev completion must auto-reflow to moderator exactly once");
  assert.match(modPrompts[2], /协作派发汇总/);
  assert.match(modPrompts[2], /研发已完成任务/);
  const modAfterReflow = mgr.getChat(chat.id).members.find((m) => m.role === "moderator");
  assert.equal(modAfterReflow.runtime.verification.status, "passed");
  assert.equal(modAfterReflow.runtime.verification.attempts, 0);

  // 2. Dev unfinished update_steps -> auto-retried once -> passes cleanly!
  await mgr.sendOwnerMessage(chat.id, "@研发 触发步骤未闭环测试");
  const afterSteps = mgr.getChat(chat.id);
  const devMember = afterSteps.members.find((m) => m.role === "dev");
  assert.equal(devUnfinishedCalls, 2);
  assert.equal(devMember.runtime.verification.status, "passed");
  assert.equal(devMember.runtime.verification.attempts, 1);
  assert.match(devMember.runtime.verification.summary, /3\/3 步完成/);
  assert.equal(
    afterSteps.timeline.some((e) => e.text.includes("先改了一半")),
    false,
    "dirty half-done bubble should not be posted before retry succeeds",
  );

  // 3. Dev permanently broken -> retries exactly maxAttempts=2 (total 3 calls), sets failed, warns timeline, and escalates to moderator!
  const modCallsBeforeEsc = modCalls;
  await mgr.sendOwnerMessage(chat.id, "@研发 触发连续熔断测试");
  await waitFor(() => modCalls > modCallsBeforeEsc && mgr.getChat(chat.id).timeline.some((e) => e.text.includes("已收到研发自检未闭环升级通知")));

  assert.equal(devAlwaysBrokenCalls, 3, "1 initial + 2 retries = 3 total attempts");
  const afterCircuit = mgr.getChat(chat.id);
  const failedDev = afterCircuit.members.find((m) => m.role === "dev");
  assert.equal(failedDev.runtime.verification.status, "failed");
  assert.equal(failedDev.runtime.verification.attempts, 2);
  assert.match(failedDev.runtime.verification.summary, /连续 2 次未闭环.*升级主管理/);
  assert.ok(afterCircuit.timeline.some((e) => e.meta?.eventType === "turn_verification_failed"));
});

test("Manual abortMemberTurn never triggers auto-retry or moderator escalation", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  let devTurns = 0;
  let modTurns = 0;
  let onDevStarted = null;
  const devStarted = new Promise((resolve) => {
    onDevStarted = resolve;
  });

  const sessionFactory = (opts) => {
    let alive = true;
    let rejectPending = null;
    return {
      get alive() {
        return alive;
      },
      conversationId: `conv_${opts.role}`,
      async sendTurn() {
        if (opts.role === "moderator") {
          modTurns++;
          return { conversation_id: "conv_mod", response: "mod ok", workLog: [] };
        }
        devTurns++;
        return await new Promise((_resolve, reject) => {
          rejectPending = reject;
          onDevStarted?.();
        });
      },
      async abortTurn(reason) {
        alive = false;
        if (rejectPending) {
          const err = new Error(reason || "人工中止");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rejectPending(err);
          rejectPending = null;
        }
      },
      close() {
        alive = false;
      },
      async closeAndWait() {
        alive = false;
      },
    };
  };

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    config: { verifyMaxAttempts: 2, zombieSweepIntervalMs: 0 },
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr.stop();
  });

  const chat = mgr.createChat({ title: "人工中止不续跑", initialRoles: ["dev"] });
  const dev = chat.members.find((m) => m.role === "dev");

  const p = mgr.sendOwnerMessage(chat.id, "@研发 长时间运行");
  await devStarted;
  await mgr.abortMemberTurn(chat.id, dev.id, "主人手动取消");
  await p;
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(devTurns, 1, "aborted turn must NOT auto-retry");
  assert.equal(modTurns, 0, "aborted turn must NOT escalate to moderator");
  const latestDev = mgr.getChat(chat.id).members.find((m) => m.id === dev.id);
  assert.equal(latestDev.runtime.busy, false);
  assert.equal(latestDev.runtime.verification.status, "idle");
});

test("Zombie busy watchdog detects stuck busy members (missing drain loop or dead session), resets state, and escalates to moderator", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const modPrompts = [];
  const sessionFactory = (opts) => ({
    alive: true,
    hasPendingTurn: false,
    conversationId: `conv_${opts.role}`,
    async sendTurn(prompt) {
      if (opts.role === "moderator") modPrompts.push(prompt);
      return { conversation_id: `conv_${opts.role}`, response: "主管理已接管处理僵尸卡死角色。", workLog: [] };
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    config: { zombieSweepIntervalMs: 0, zombieGraceMs: 100 },
    logger: makeSilentLogger(),
  });
  t.after(async () => {
    await mgr.stop();
  });

  const chat = mgr.createChat({ title: "僵尸卡死恢复测试", initialRoles: ["dev", "qa"] });
  const dev = chat.members.find((m) => m.role === "dev");
  const qa = chat.members.find((m) => m.role === "qa");

  // Simulate zombie Case 1: dev stuck busy=true with NO active _draining loop
  const devRt = mgr._getRuntime(chat.id, dev.id);
  devRt.busy = true;
  devRt.inTurn = true;
  devRt.startedAt = Date.now() - 20_000;
  devRt.lastProgressAt = Date.now() - 20_000;
  mgr.getRawChat(chat.id).members.find((m) => m.id === dev.id).status = "running";

  // Simulate zombie Case 2: qa has dead session (alive=false) while inTurn=true & draining flag stuck
  const qaKey = mgr._runtimeKey(chat.id, qa.id);
  const qaRt = mgr._getRuntime(chat.id, qa.id);
  qaRt.busy = true;
  qaRt.inTurn = true;
  qaRt.startedAt = Date.now() - 20_000;
  qaRt.lastProgressAt = Date.now() - 20_000;
  mgr._draining.add(qaKey);
  let deadSessionClosed = false;
  mgr._sessions.set(qaKey, {
    alive: false,
    hasPendingTurn: false,
    close() {
      deadSessionClosed = true;
    },
    async closeAndWait() {},
  });

  const recovered = mgr.sweepZombieBusyMembers({ now: Date.now(), zombieGraceMs: 100 });
  mgr._draining.delete(qaKey);

  assert.equal(recovered.length, 2);
  assert.equal(deadSessionClosed, true);

  const after = mgr.getChat(chat.id);
  const afterDev = after.members.find((m) => m.id === dev.id);
  const afterQa = after.members.find((m) => m.id === qa.id);
  assert.equal(afterDev.runtime.busy, false);
  assert.equal(afterDev.runtime.verification.status, "failed");
  assert.match(afterDev.runtime.verification.summary, /僵尸运行态/);
  assert.equal(afterQa.runtime.busy, false);
  assert.equal(afterQa.runtime.verification.status, "failed");

  // Moderator should be notified to intervene
  await waitFor(() => modPrompts.some((p) => p.includes("僵尸运行态")));
  assert.ok(after.timeline.some((e) => e.meta?.eventType === "zombie_busy_recovered"));
});

test("inspectTurnCompletion handles clause-level negation, strips code/quotes before prose checks, and avoids retrying non-retryable meta errors", () => {
  // 1. Clause-level negation: negating one role does NOT suppress missed-dispatch detection for another dispatched role
  const mixedNegation = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "本次无需拉入测试，已派发给 @研发·后端 处理接口修复！",
    parsedActions: [],
    actionResults: [],
    chatMembers: [
      { id: "m1", role: "moderator" },
      { id: "m2", role: "dev" },
    ],
    busyMemberIds: new Set(),
  });
  assert.equal(mixedNegation.ok, false);
  assert.equal(mixedNegation.retryable, true);
  assert.match(mixedNegation.issues[0], /静默漏派/);

  // 2. Pure negated dispatch in the same clause must NOT trigger false positive
  const pureNegation = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "目前暂未派发给 @研发·后端 处理，等待补充复现步骤后再安排。",
    parsedActions: [],
    actionResults: [],
    chatMembers: [
      { id: "m1", role: "moderator" },
      { id: "m2", role: "dev" },
    ],
    busyMemberIds: new Set(),
  });
  assert.equal(pureNegation.ok, true);

  // 3. Quoted / fenced error logs containing "受阻" or "无法继续" must NOT falsely excuse unfinished update_steps
  const quotedBlockedLog = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "查到日志片段如下：\n> 历史报错：任务受阻，无法继续执行\n```log\n等待人工确认\n```\n我先改了第一步。",
    progress: {
      source: "steps",
      totalSteps: 2,
      steps: [
        { title: "查日志", status: "done" },
        { title: "修复并验证", status: "active" },
      ],
    },
  });
  assert.equal(quotedBlockedLog.ok, false);
  assert.equal(quotedBlockedLog.retryable, true);
  assert.match(quotedBlockedLog.issues[0], /步骤清单尚未闭环/);

  // 4. Non-retryable meta error (e.g. unauthorized / invalid api key) must NOT schedule futile retries
  const nonRetryableMeta = inspectTurnCompletion({
    member: { role: "dev" },
    turnResult: {
      response: "partial",
      error: "HTTP 401 unauthorized: invalid api key",
      _meta: { status: "ERROR", stopReason: "", timedOut: false, stderrTail: "" },
    },
    cleanText: "partial",
  });
  assert.equal(nonRetryableMeta.ok, false);
  assert.equal(nonRetryableMeta.retryable, false);
  assert.equal(nonRetryableMeta.repairPrompt, "");
});

test("automationCreationIntent blocks colloquial vetoes while preserving contrastive positive creation requests (Defect A)", () => {
  const forbiddenCases = [
    "不要给我创建任何定时任务",
    "别替我建任何定时任务",
    "先不要在 App 里给我新建定时任务",
    "不要顺便去给我设置定时任务",
    "禁止私自给我添加任何自动化任务",
    "请勿擅自就帮我建个定时任务",
    "不要在当前对话里给我新建定时任务",
    "不需要你给我创建定时任务",
    "不要把这个定时任务保存到 App 里",
    "不要再提醒我了",
    "不用给我安排定时执行",
    "只需要查看定时任务列表",
    "不要重复创建定时任务",
    "不需要定时任务，现在直接执行",
  ];
  for (const text of forbiddenCases) {
    assert.equal(
      automationCreationIntent(text),
      "forbidden",
      `Expected "${text}" to be forbidden`,
    );
  }

  const requestedCases = [
    "不要用会话计时器，帮我创建一个每天 9 点的定时任务",
    "不要用会话计时器帮我创建一个每天 9 点的定时任务",
    "不要设置会话定时器，帮我创建一个每天 9 点的定时任务",
    "不要创建重复任务，帮我创建一个每天 9 点的定时任务",
    "帮我创建一个每天 9 点的定时任务，不要创建重复任务",
    "帮我创建一个每天 9 点的定时任务，不要重复给我创建",
    "不要建两个定时任务，帮我建一个每天 9 点的定时任务",
    "帮我创建一个每天 9 点检查构建是否失败的定时任务",
    "帮我创建一个排查未完成任务的定时任务",
    "分别创建两个定时任务：明天 9 点和后天 9 点",
    "要不帮我创建一个每天 9 点的定时任务",
    "帮我创建一个定时任务，不要定时任务发通知",
  ];
  for (const text of requestedCases) {
    assert.equal(
      automationCreationIntent(text),
      "requested",
      `Expected "${text}" to be requested`,
    );
  }

  const neutralCases = [
    "明天上午 9 点吧",
    "查看一下之前创建的定时任务",
    "排查一下定时任务为什么没有触发",
    "要不要帮我创建一个定时任务？",
    "识别创建定时任务时的日志",
  ];
  for (const text of neutralCases) {
    assert.equal(
      automationCreationIntent(text),
      "",
      `Expected "${text}" to be neutral ("")`,
    );
  }
});

test("claimsAutomationCreated and inspectTurnCompletion catch false success with business failure/unfinished/question words without false positives (Defect B)", () => {
  const falseSuccessClaims = [
    "已为您创建每天 9 点检查构建是否失败的定时任务。",
    "已创建「排查未完成任务」定时任务",
    "已为你创建“检查没有响应的接口”定时任务",
    "已成功添加每天检测服务是否无法访问的定时提醒",
    "已设置每天 8 点排查准备发布分支是否失败的定时任务",
    "已为您创建失败时自动告警的定时任务",
    "定时任务「排查构建失败」已创建成功",
    "检查构建是否失败的定时任务已为您创建好",
    "已为您把「检查构建是否失败」添加到定时任务",
    "已创建定时任务：每天 9 点检查构建是否失败",
    "已创建",
  ];
  for (const prose of falseSuccessClaims) {
    assert.equal(
      claimsAutomationCreated(prose),
      true,
      `Expected "${prose}" to be detected as claiming creation`,
    );
    const check = inspectTurnCompletion({
      member: { role: "moderator" },
      ownerText: "帮我创建一个每天 9 点检查构建是否失败的定时任务",
      cleanText: prose,
      parsedActions: [],
      actionResults: [],
    });
    assert.equal(check.ok, false, `Expected missedAutomation failure for "${prose}"`);
    assert.equal(check.missedAutomation, true, `Expected missedAutomation=true for "${prose}"`);
    assert.equal(check.retryable, true);
    assert.match(check.repairPrompt, /create_automation/);
  }

  const nonClaims = [
    "未能创建定时任务，请补充执行时间。",
    "没有创建定时任务。",
    "创建定时任务失败：权限不足。",
    "保存定时任务失败，请稍后重试。",
    "无法创建定时任务，当前处于只读模式。",
    "不能创建定时任务。",
    "准备为您创建每天 9 点检查构建是否失败的定时任务，请确认时间。",
    "是否需要为您创建每天 9 点检查构建是否失败的定时任务？",
    "定时任务尚未创建完成。",
    "定时任务没有创建成功。",
    "已为您创建定时任务失败。",
    "已创建定时任务但保存失败。",
    "已创建「排查未完成任务」定时任务，但保存失败。",
    "已创建「排查未完成任务」定时任务（保存失败）",
    "请确认定时任务是否已创建。",
    "检查构建是否失败的定时任务是否已创建。",
    "已尝试创建定时任务，但创建失败。",
    "已收到，准备为您创建每天 9 点检查构建是否失败的定时任务。",
    "已为您创建定时任务了吗？",
    "之前已创建过这个定时任务。",
    "已保存您的偏好设置。",
  ];
  for (const prose of nonClaims) {
    assert.equal(
      claimsAutomationCreated(prose),
      false,
      `Expected "${prose}" NOT to be flagged as claiming creation`,
    );
    const check = inspectTurnCompletion({
      member: { role: "moderator" },
      ownerText: "帮我创建一个每天 9 点检查构建是否失败的定时任务",
      cleanText: prose,
      parsedActions: [],
      actionResults: [],
    });
    assert.equal(check.ok, true, `Expected no false positive for "${prose}"`);
  }

  // Failed create_automation marks turn failed; partial success disables auto-retry to avoid duplicate replay
  const partialFail = inspectTurnCompletion({
    member: { role: "moderator" },
    ownerText: "帮我创建两个定时任务",
    cleanText: "已处理",
    parsedActions: [
      { type: "create_automation", name: "t1" },
      { type: "create_automation", name: "t2" },
    ],
    actionResults: [
      { type: "create_automation", ok: true, label: "已创建定时任务「t1」", summary: "auto_1" },
      { type: "create_automation", ok: false, label: "创建定时任务「t2」失败", summary: "runAt 无效" },
    ],
  });
  assert.equal(partialFail.ok, false);
  assert.equal(partialFail.retryable, false);
  assert.match(partialFail.issues[0], /创建定时任务失败/);
});

test("inspectTurnCompletion catches high-confidence lazy deferral for execution roles with zero false positives", () => {
  // Positive cases: dev / qa / custom pushing their own coding or test work onto the user
  const positiveCases = [
    { role: "dev", text: "已修改入口文件，其余文件请自行修改。" },
    { role: "dev", text: "核心函数已写完，剩余部分请自行补全。" },
    { role: "dev", text: "请自行运行测试验证。" },
    { role: "qa", text: "已补充主路径用例，剩余测试用例请自行补充。" },
    { role: "qa", text: "代码改动已核对无硬编码密钥泄漏，请自行跑一遍单测。" },
    { role: "custom", text: "示例架构已完成，其余代码略，请自行补全。" },
    { role: "dev", text: "我只改了主分支逻辑，剩下的文件请你手动改一下。" },
    { role: "dev", text: "请自行运行 `node --test` 验证。" },
    { role: "dev", text: "主模块已调整好，后续部分交由你自行处理。" },
    { role: "dev", text: "修复已写入，请自行修改其他文件。" },
    // Bypass regressions caught by adversarial QA
    { role: "dev", text: "已排查 `readonly` 开关配置，其余文件请自行修改。" },
    { role: "dev", text: "页面里「权限不足」文案已修正，其余文件请自行修改。" },
    { role: "dev", text: "日志里的「登录态过期」与「等待用户确认」枚举已整理，剩余部分请自行补全。" },
    { role: "dev", text: "已修复无法连接超时 bug；其余文件请自行修改。" },
    { role: "dev", text: "注意不要在只读模式下运行，其余文件请自行修改。" },
    { role: "dev", text: "无权限泄漏，请自行跑一遍单测。" },
    { role: "dev", text: "本次没有改动数据库、没有涉及权限、也没有改动登录逻辑，其余文件请自行修改。" },
    { role: "dev", text: "如果主流程没问题，其余文件请自行修改。" },
    { role: "dev", text: "I've fixed the main handler, 其余文件请自行修改, that's all." },
    { role: "dev", text: "上线前需人工执行 DDL，其余文件请自行修改。" },
  ];

  for (const item of positiveCases) {
    const res = inspectTurnCompletion({
      member: { role: item.role },
      cleanText: item.text,
      parsedActions: [],
      actionResults: [],
    });
    assert.equal(res.ok, false, `Expected lazy deferral caught for [${item.role}] "${item.text}"`);
    assert.equal(res.retryable, true, `Expected retryable=true for [${item.role}] "${item.text}"`);
    assert.equal(res.lazyDeferral, true, `Expected lazyDeferral=true for [${item.role}] "${item.text}"`);
    assert.match(res.issues[0], /偷懒甩手/);
    assert.match(res.repairPrompt, /偷懒甩手/);
    assert.match(res.repairPrompt, /严禁留 TODO\/占位\/省略/);
    assert.match(res.repairPrompt, /核验与诚实红线/);
  }

  // Also ensure repairPrompt hardening applies to non-lazy retries (e.g., unfinished steps / parse error)
  const unfinishedRepair = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "我先改了一部分。",
    progress: {
      source: "steps",
      totalSteps: 2,
      steps: [
        { title: "改代码", status: "done" },
        { title: "跑测试", status: "active" },
      ],
    },
  });
  assert.match(unfinishedRepair.repairPrompt, /基于真实工具核验并完整落地/);
  assert.match(unfinishedRepair.repairPrompt, /虚报未运行校验已通过/);

  // Negative cases: zero false positives!
  const negativeCases = [
    // Normal questions
    { role: "dev", text: "我已列出重构方案，是否由我直接改完，还是其余文件请自行修改？" },
    { role: "dev", text: "请确认是否需要我继续修改剩余文件？" },
    // External blockers (permission, credentials, QR/SSO, sandbox, network)
    { role: "dev", text: "由于缺少测试环境凭据，无法连库，配置后请自行运行测试验证。" },
    { role: "dev", text: "当前沙箱无权限访问生产库，请自行在有权限环境执行测试验证。" },
    { role: "dev", text: "遇到扫码登录卡点，请自行登录后点击确认继续。" },
    { role: "qa", text: "受限于沙箱限制和缺少真机环境，真机部分请自行运行测试验证。" },
    { role: "dev", text: "接口返回未授权，请先提供 API Key 凭据后再验证。" },
    // Pending user confirmation for release/merge
    { role: "dev", text: "MR 评审已通过且上线前无 DDL，待你确认合并后我再执行合入；如需上线后复核请自行运行测试。" },
    { role: "dev", text: "已完成改动并跑通全部单测。合并前请先确认改动清单，上线后再行发布。" },
    // Readonly mode in prose
    { role: "dev", text: "当前处于只读模式，无法写入文件，其余文件请自行修改。" },
    { role: "custom", text: "readonly mode 下不能修改代码，请自行运行测试验证。" },
    // Fenced code blocks, blockquotes, inline code, and quoted examples
    { role: "dev", text: "修复完成并验证通过。\n```md\n其余文件请自行修改\n请自行运行测试验证\n```" },
    { role: "dev", text: "日志说明如下：\n> 旧回复：剩余部分请自行补全\n现已完成全部修改与测试。" },
    { role: "dev", text: "已新增检测逻辑，可拦截 `其余文件请自行修改` 与「请自行运行测试验证」等表述。" },
    // Meta framing & negation
    { role: "dev", text: "例如：请自行运行测试验证，这类措辞会被护栏拦截。" },
    { role: "dev", text: "已全部完成，无需你自行修改其余文件。" },
    { role: "dev", text: "本轮严格遵守规范，没有要求你自行补全剩余代码。" },
    // Conditional / optional user customization or post-deploy advice
    { role: "dev", text: "已实现默认阈值并跑通单测；如需调整超时配置，请自行修改配置文件。" },
    { role: "dev", text: "如果后续需要本地复现，请自行运行 `npm test` 验证。" },
    { role: "qa", text: "上线后如需额外抽检，请自行运行回归测试。" },
    // Non-execution roles (moderator / mr_review / code_review)
    { role: "moderator", text: "请自行运行测试验证，其余文件请自行修改。" },
    { role: "mr_review", text: "建议作者补充剩余用例，请自行运行测试验证。" },
    { role: "code_review", text: "其余文件请自行修改。" },
    // Bare "其余同上" in doc explanation (no self-deferral)
    { role: "dev", text: "已更新全部 4 个接口返回值，fieldA 改为毫秒时间戳，其余字段同上。" },
    // Clean handoff to peer role
    { role: "dev", text: "已完成接口代码与自测，其余问题已交由 @测试·回归 验证。" },
    // Completed self-reports caught by adversarial QA (must NEVER trigger lazy deferral)
    { role: "dev", text: "我已改好其余文件，自己验证通过了。" },
    { role: "dev", text: "已同步处理剩余文件，手动运行了 12 条单测全绿。" },
    { role: "dev", text: "其余部分自己改好了，已全绿。" },
    { role: "qa", text: "已补充其余测试用例，自己验证全部通过。" },
    // Negations / corrections of prior turns
    { role: "dev", text: "没有将剩余文件交由你自行修改。" },
    { role: "dev", text: "不存在其余文件自行修改。" },
    { role: "dev", text: "未留其余文件由你手动补全。" },
    { role: "dev", text: "此前说其余部分请自行补全，现已由我全部补完。" },
    { role: "dev", text: "上一轮我误说了请自行运行测试验证，实际已实跑通过。" },
    // Optional local reproduction & pre-release manual DDL
    { role: "dev", text: "需要本地复现时，请自行运行测试验证。" },
    { role: "dev", text: "拉取最新代码后，请自行运行测试验证。" },
    { role: "dev", text: "当你想在本地复现时，请自行运行测试验证。" },
    { role: "dev", text: "上线前请手动执行 DDL 迁移脚本，代码改动与单测已全部完成。" },
    { role: "dev", text: "代码改动和单测已全部通过。上线前需人工执行 DDL，请自行执行上述修改。" },
    { role: "dev", text: "MR 评审已通过，上线前需人工执行 DDL（migrations/001.sql），执行完后请自行运行回归测试。" },
    { role: "dev", text: "上线前请先人工执行 DDL，随后请自行运行回归测试。" },
    { role: "qa", text: "受限于沙箱限制，无法测试无权限场景，请自行运行测试验证。" },
  ];

  for (const item of negativeCases) {
    const res = inspectTurnCompletion({
      member: { role: item.role },
      cleanText: item.text,
      parsedActions: [],
      actionResults: [],
    });
    assert.equal(
      res.ok,
      true,
      `Unexpected false positive for [${item.role}] "${item.text}": ${JSON.stringify(res.issues)}`,
    );
  }

  // Readonly mode via structured permissionMode / member.permissionMode / chatPermissionMode (chatPermissionMode=readonly wins)
  for (const extraOpts of [
    { permissionMode: "readonly" },
    { chatPermissionMode: "readonly" },
    { permissionMode: "full_auto", chatPermissionMode: "readonly", member: { role: "dev", permissionMode: "full_auto" } },
    { member: { role: "dev", permissionMode: "readonly" } },
  ]) {
    const roRes = inspectTurnCompletion({
      member: extraOpts.member || { role: "dev" },
      permissionMode: extraOpts.permissionMode || "",
      chatPermissionMode: extraOpts.chatPermissionMode || "",
      cleanText: "其余文件请自行修改。",
      parsedActions: [],
      actionResults: [],
    });
    assert.equal(roRes.ok, true, `Expected readonly mode to skip lazy deferral: ${JSON.stringify(extraOpts)}`);
  }

  // Plan mode (via mode override or member.mode) skips lazy deferral even if permissionMode is full_auto
  for (const planOpts of [
    { mode: "plan", permissionMode: "full_auto" },
    { member: { role: "dev", mode: "plan" }, permissionMode: "safe_auto" },
  ]) {
    const planRes = inspectTurnCompletion({
      member: planOpts.member || { role: "dev" },
      mode: planOpts.mode || "",
      permissionMode: planOpts.permissionMode || "",
      cleanText: "以下是改造规划方案，供审阅；其余文件请自行修改。",
      parsedActions: [],
      actionResults: [],
    });
    assert.equal(planRes.ok, true, `Expected plan mode to skip lazy deferral: ${JSON.stringify(planOpts)}`);
  }

  // Valid handoff / ask_user_question / browser_watch skips lazy deferral
  for (const actType of ["handoff", "ask_user_question", "browser_watch", "invite_role", "allocate_roles"]) {
    const actRes = inspectTurnCompletion({
      member: { role: "dev" },
      cleanText: "其余文件请自行修改。",
      parsedActions: [{ type: actType }],
      actionResults: [{ type: actType, ok: true }],
    });
    assert.equal(actRes.ok, true, `Expected valid ${actType} to skip lazy deferral`);
  }
});

test("group-action-catalog stays aligned with CollabChatManager._executeGroupAction cases, enforces exact vs next-steps matching, and validates plugin actions", () => {
  const managerSrc = fs.readFileSync(
    path.join(process.cwd(), "src/collab-chat-manager.mjs"),
    "utf8",
  );
  const startIdx = managerSrc.indexOf("async _executeGroupAction(");
  const endIdx = managerSrc.indexOf("// MARK: - MR Gateway Bidirectional Integration", startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "Expected to locate _executeGroupAction body");
  const execBody = managerSrc.slice(startIdx, endIdx);
  const switchCases = [...execBody.matchAll(/^\s*case "([^"]+)":/gm)].map((m) => m[1]);
  assert.ok(switchCases.length >= 25, "Expected all _executeGroupAction switch cases");

  const expectedTypes = new Set([...switchCases, ...NEXT_STEPS_ACTION_TYPES]);
  assert.deepEqual([...CORE_GROUP_ACTION_TYPES].sort(), [...expectedTypes].sort());

  // Exact matching for core actions and aliases; lowercased matching only for NEXT_STEPS_ACTION_TYPES
  for (const alias of ["ask_user_question", "askUserQuestion", "ask_question", "handoff", "allocate_roles"]) {
    assert.equal(isKnownGroupActionType(alias, CORE_GROUP_ACTION_TYPES), true, `Expected ${alias} known`);
  }
  for (const wrongCase of ["ASK_USER_QUESTION", "Handoff", "ALLOCATE_ROLES", ""]) {
    assert.equal(isKnownGroupActionType(wrongCase, CORE_GROUP_ACTION_TYPES), false, `Expected ${wrongCase} unknown`);
  }
  for (const nextStepVariant of ["suggest_next_steps", "SUGGEST_NEXT_STEPS", "Next_Steps"]) {
    assert.equal(isKnownGroupActionType(nextStepVariant, CORE_GROUP_ACTION_TYPES), true);
  }

  // Dynamic plugin host collection only includes entries with callable execute/handler
  const mockPluginHost = {
    getCollabExtensions() {
      return [
        {
          id: "ext-test",
          groupActions: [
            { type: "custom_exec_action", execute: async () => ({ ok: true }) },
            { type: "custom_handler_action", handler: async () => ({ ok: true }) },
            { type: "missing_fn_action" },
            { type: "  ", execute: async () => ({ ok: true }) },
          ],
        },
      ];
    },
  };
  const pluginTypes = collectPluginGroupActionTypes(mockPluginHost);
  assert.deepEqual(pluginTypes, ["custom_exec_action", "custom_handler_action"]);
  const knownTypes = collectKnownGroupActionTypes(mockPluginHost);
  assert.equal(isKnownGroupActionType("custom_exec_action", knownTypes), true);
  assert.equal(isKnownGroupActionType("custom_handler_action", knownTypes), true);
  assert.equal(isKnownGroupActionType("missing_fn_action", knownTypes), false);

  // Alias & fuzzy suggestions strictly respect role permissions
  assert.deepEqual(suggestValidGroupActions("dispatch_parallel", { role: "moderator" }), [
    "allocate_roles",
    "invite_role",
    "handoff",
  ]);
  assert.deepEqual(suggestValidGroupActions("parallel_dispatch", { role: "moderator" }), [
    "allocate_roles",
    "invite_role",
    "handoff",
  ]);
  assert.deepEqual(suggestValidGroupActions("assign_roles", { role: "moderator" }), [
    "allocate_roles",
    "invite_role",
    "handoff",
  ]);
  assert.deepEqual(suggestValidGroupActions("dispatch", { role: "moderator" }), [
    "handoff",
    "allocate_roles",
    "invite_role",
  ]);
  assert.deepEqual(suggestValidGroupActions("delegate", { role: "moderator" }), [
    "handoff",
    "allocate_roles",
    "invite_role",
  ]);
  assert.deepEqual(suggestValidGroupActions("add_role", { role: "moderator" }), [
    "invite_role",
    "allocate_roles",
    "handoff",
  ]);
  assert.deepEqual(suggestValidGroupActions("remove_role", { role: "moderator" }), [
    "dismiss_role",
    "abort_member",
    "handoff",
  ]);
  assert.deepEqual(suggestValidGroupActions("ask_user_questions", { role: "dev" }), ["ask_user_question"]);
  assert.deepEqual(suggestValidGroupActions("suggest_next_step", { role: "qa" }), ["suggest_next_steps"]);
  assert.ok(suggestValidGroupActions("hand_off", { role: "dev" }).includes("handoff"));
  assert.ok(
    suggestValidGroupActions("custom_exec_act", {
      role: "dev",
      pluginActionTypes: ["custom_exec_action"],
    }).includes("custom_exec_action"),
  );
  assert.equal(suggestValidGroupActions("completely_unrelated_xyz", { role: "moderator" }).length, 0);
  assert.ok(!suggestValidGroupActions("remove_worker", { role: "moderator" }).includes("prepare_mr_worktree"));
  assert.ok(!suggestValidGroupActions("ext_valid", { role: "dev", pluginActionTypes: ["ext_valid"] }).includes("ext_valid"));

  // Strict string check parity between collectPluginGroupActionTypes and findExecutablePluginGroupAction
  const nonStringPluginHost = {
    getCollabExtensions() {
      return [
        {
          id: "non-str-ext",
          groupActions: [
            { type: { toString: () => "spoofed_action" }, execute: async () => ({ ok: true }) },
            { type: 12345, handler: async () => ({ ok: true }) },
            { type: "strict_valid", execute: async () => ({ ok: true }) },
          ],
        },
      ];
    },
  };
  assert.deepEqual(collectPluginGroupActionTypes(nonStringPluginHost), ["strict_valid"]);
  assert.equal(findExecutablePluginGroupAction(nonStringPluginHost, "spoofed_action"), null);
  assert.equal(findExecutablePluginGroupAction(nonStringPluginHost, "12345"), null);
  assert.equal(typeof findExecutablePluginGroupAction(nonStringPluginHost, "strict_valid"), "function");

  for (const nonModRole of ["dev", "qa", "mr_review", "custom"]) {
    const sug = suggestValidGroupActions("dispatch_parallel", { role: nonModRole });
    assert.ok(!sug.includes("allocate_roles"), `${nonModRole} must not be suggested allocate_roles`);
    assert.ok(!sug.includes("dismiss_role"), `${nonModRole} must not be suggested dismiss_role`);
    assert.ok(!sug.includes("update_role"), `${nonModRole} must not be suggested update_role`);
    const remSug = suggestValidGroupActions("remove_role", { role: nonModRole });
    assert.ok(!remSug.includes("dismiss_role"), `${nonModRole} must not be suggested dismiss_role`);
    const guide = formatRoleValidActionsGuide({ role: nonModRole, pluginActionTypes: ["custom_exec_action"] });
    assert.ok(!guide.includes("allocate_roles"), `${nonModRole} guide must not list allocate_roles`);
    assert.ok(!guide.includes("dismiss_role"), `${nonModRole} guide must not list dismiss_role`);
    assert.ok(!guide.includes("update_role"), `${nonModRole} guide must not list update_role`);
    assert.ok(guide.includes("custom_exec_action"), `${nonModRole} guide should include dynamic plugin action`);
  }

  const modGuide = formatRoleValidActionsGuide({ role: "moderator", pluginActionTypes: ["custom_exec_action"] });
  for (const act of ["allocate_roles", "handoff", "invite_role", "dismiss_role", "update_role", "abort_member", "update_chat", "register_resource", "ask_user_question", "suggest_next_steps", "custom_exec_action"]) {
    assert.ok(modGuide.includes(act), `moderator guide missing ${act}`);
  }
  assert.ok(modGuide.includes('"kind":"doc|test|browser|evidence|artifact"'), "register_resource snippet must use real protocol kinds");
  assert.ok(modGuide.includes('"options":[{"label":"选项A","description":"说明"}]'), "ask_user_question snippet must show object option format");
  const peerMrGuide = formatRoleValidActionsGuide({ role: "mr_review", member: { role: "mr_review", engine: "agy" } });
  assert.ok(peerMrGuide.includes("send_external_reply"));
  assert.ok(!peerMrGuide.includes("allocate_roles"));

  const unknownRes = buildUnknownActionResult("dispatch_parallel", { role: "moderator" });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.unknownAction, true);
  assert.equal(unknownRes.errorCode, UNKNOWN_GROUP_ACTION_CODE);
  assert.deepEqual(unknownRes.suggestedTypes, ["allocate_roles", "invite_role", "handoff"]);
  assert.equal(unknownRes.label, "未知动作: dispatch_parallel");
  assert.match(unknownRes.summary, /未执行（非法动作名 dispatch_parallel.*allocate_roles/);
});

test("inspectTurnCompletion catches unknown group-actions in Stage 1 and Stage 2, allows plugin actions, guards role guides, and prevents side-effect replay", () => {
  // Stage 1: unknown action dispatch_parallel caught before execution
  const s1 = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "我已准备并行推进。",
    parsedActions: [{ type: "dispatch_parallel", workers: [] }],
    actionResults: [],
  });
  assert.equal(s1.ok, false);
  assert.equal(s1.retryable, true);
  assert.equal(s1.unknownActions.length, 1);
  assert.equal(s1.unknownActions[0].type, "dispatch_parallel");
  assert.match(s1.issues[0], /dispatch_parallel/);
  assert.match(s1.repairPrompt, /dispatch_parallel/);
  assert.match(s1.repairPrompt, /allocate_roles/);
  assert.match(s1.repairPrompt, /handoff/);
  assert.match(s1.repairPrompt, /当前角色（主管理）合法 group-actions 动作/);

  // Stage 1: empty action type caught cleanly
  const s1EmptyType = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "处理完成。",
    parsedActions: [{ type: "  " }],
    actionResults: [],
  });
  assert.equal(s1EmptyType.ok, false);
  assert.equal(s1EmptyType.retryable, true);
  assert.ok(!s1EmptyType.repairPrompt.includes("allocate_roles"));

  // Stage 2: catches explicit unknownAction flag, legacy label prefix, and unrecognized failed type
  for (const resultItem of [
    { type: "dispatch_parallel", ok: false, unknownAction: true, label: "失败", summary: "未知", suggestedTypes: ["allocate_roles"] },
    { type: "dispatch_parallel", ok: false, label: "未知动作: dispatch_parallel", summary: "已忽略" },
    { type: "legacy_hallucinated_act", ok: false, label: "旧格式报错", summary: "无法识别" },
  ]) {
    const s2 = inspectTurnCompletion({
      member: { role: "qa" },
      cleanText: "已汇报。",
      parsedActions: [{ type: resultItem.type }],
      actionResults: [resultItem],
    });
    assert.equal(s2.ok, false, `Stage 2 should fail for ${JSON.stringify(resultItem)}`);
    assert.equal(s2.retryable, true);
    assert.equal(s2.unknownActions.length, 1);
    assert.ok(!s2.repairPrompt.includes("allocate_roles"), `qa repairPrompt must never leak allocate_roles for ${JSON.stringify(resultItem)}`);
    assert.match(s2.repairPrompt, /当前角色（测试）合法 group-actions 动作/);
    assert.ok(!s2.repairPrompt.includes("dismiss_role"));
  }

  // Known plugin action returning { ok: false, label: "未知动作: 远端返回错误" } must NOT be misclassified as unknown
  const validExtKnown = new Set([...CORE_GROUP_ACTION_TYPES, "ext_valid"]);
  assert.deepEqual(
    detectUnknownGroupActions({
      actionResults: [{ type: "ext_valid", ok: false, label: "未知动作: 远端返回错误", summary: "remote 400" }],
      knownActionTypes: validExtKnown,
      role: "dev",
      pluginActionTypes: ["ext_valid"],
    }),
    [],
  );
  const s2ValidPluginErr = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "插件远端调用返回错误。",
    parsedActions: [{ type: "ext_valid" }],
    actionResults: [{ type: "ext_valid", ok: false, label: "未知动作: 远端返回错误", summary: "remote 400" }],
    knownActionTypes: validExtKnown,
    pluginActionTypes: ["ext_valid"],
  });
  assert.equal(s2ValidPluginErr.ok, true, "Known plugin action error with '未知动作:' label must not trigger unknown-action retry");

  // Explicit r.suggestedTypes must filter out unauthorized actions and self-suggestions
  const filteredRes = detectUnknownGroupActions({
    actionResults: [{ type: "ext_bad", ok: false, unknownAction: true, suggestedTypes: ["allocate_roles", "dismiss_role", "ext_bad", "handoff"] }],
    knownActionTypes: CORE_GROUP_ACTION_TYPES,
    role: "dev",
  });
  assert.deepEqual(filteredRes[0].suggestedTypes, ["handoff"]);

  // Dynamic plugin action recognized via knownActionTypes does NOT trigger false retry
  const pluginKnown = new Set([...CORE_GROUP_ACTION_TYPES, "custom_plugin_op"]);
  const s1PluginOk = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "已调用自定义扩展动作。",
    parsedActions: [{ type: "custom_plugin_op" }],
    actionResults: [],
    knownActionTypes: pluginKnown,
    pluginActionTypes: ["custom_plugin_op"],
  });
  assert.equal(s1PluginOk.ok, true);

  const s1PluginMiss = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "已调用自定义扩展动作。",
    parsedActions: [{ type: "custom_plugin_op" }],
    actionResults: [],
  });
  assert.equal(s1PluginMiss.ok, false);
  assert.equal(s1PluginMiss.retryable, true);

  // Side-effect replay protection: create_automation / send_external_reply already succeeded -> ok=false, retryable=false
  for (const sideEffectType of ["create_automation", "send_external_reply"]) {
    const mixed = inspectTurnCompletion({
      member: { role: "moderator" },
      cleanText: "已处理。",
      parsedActions: [{ type: sideEffectType }, { type: "dispatch_parallel" }],
      actionResults: [
        { type: sideEffectType, ok: true, label: "已执行", summary: "ok" },
        buildUnknownActionResult("dispatch_parallel", { role: "moderator" }),
      ],
    });
    assert.equal(mixed.ok, false, `Expected failure for mixed ${sideEffectType} + unknown action`);
    assert.equal(mixed.retryable, false, `Must not replay ${sideEffectType} after it already succeeded`);
    assert.equal(mixed.unknownActions.length, 1);
  }

  // HANDOFF_OR_WAIT_ACTION_TYPES alignment: legal ask_question exempts unfinished update_steps; illegal ask_user_questions is rejected
  const unfinishedProgress = {
    source: "steps",
    totalSteps: 2,
    steps: [
      { title: "阅读代码", status: "done" },
      { title: "等待确认后改码", status: "pending" },
    ],
  };
  const askAliasOk = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "需要确认方案细节。",
    progress: unfinishedProgress,
    parsedActions: [{ type: "ask_question", questions: [{ question: "确认吗？", options: [{ label: "是", description: "继续" }] }] }],
    actionResults: [],
  });
  assert.equal(askAliasOk.ok, true, "ask_question must exempt unfinished steps in Check B");

  const askIllegalPlural = inspectTurnCompletion({
    member: { role: "dev" },
    cleanText: "需要确认方案细节。",
    progress: unfinishedProgress,
    parsedActions: [{ type: "ask_user_questions", questions: [] }],
    actionResults: [],
  });
  assert.equal(askIllegalPlural.ok, false, "ask_user_questions must be rejected as unknown action");
  assert.equal(askIllegalPlural.unknownActions.length, 1);
  assert.equal(askIllegalPlural.unknownActions[0].type, "ask_user_questions");
  assert.ok(askIllegalPlural.issues.some((x) => /步骤清单尚未闭环/.test(x)), "ask_user_questions must not exempt unfinished steps in Check B");
});

test("inspectTurnCompletion missedDispatch catches long-label dispatch verbs and custom member labels with zero false positives", () => {
  const members = [
    { id: "m1", role: "moderator", label: "主管理" },
    { id: "m2", role: "dev", label: "研发·服务端对比页埋点反噪与SSR同步" },
    { id: "m3", role: "custom", label: "接口核查专家" },
  ];

  const positives = [
    "先由 @研发·服务端对比页埋点反噪与SSR同步 同步修正该处长度断言并验证服务端全量单测全绿。",
    "现由 @研发·前端 更新按钮文案。",
    "直接由 @测试·回归 复测并核对边界。",
    "立即由 @研发·后端 补齐参数校验。",
    "下面由 @研发·接口层 跟进并解决超时。",
    "接下来由 @测试·全链路 跑通验收。",
    "先交由 @研发·核心服务 调整配置并收口。",
    "交给 @研发·发布 核查合入。",
    "先安排 @研发·后端 接手并发布。",
    "先由 @接口核查专家 核查参数并修正。",
    // QA P2-2 strong / delegation claims that must NEVER be swallowed by task-object words or prior list proposals
    "已派发给 @研发 处理不由前端负责的接口。",
    "已派发给 @研发 修复未通知用户的问题。",
    "已派发 @研发 执行本修复方案。",
    "已拉入 @研发 修复「如何排查 OOM」的问题。",
    "已派发给 @研发 排查是否兼容低版本。",
    "已派发给 @研发 处理建议的改动。",
    "接下来先由 @研发 排查推荐方案中的并发竞争。",
    "方案：\n1. 改 A\n2. 改 B\n已派发 @研发·后端 开始实现。",
    "如需回滚请告诉我，目前先由 @研发 修复根因。",
    // QA round-2 regression: attributive 已<动词>...的 inside task objects must NOT suppress dispatch claims
    "已派发 @研发 复测已修复的 bug。",
    "已派发 @研发 核查已合入的变更。",
    "已派发 @研发 排查已发布的版本。",
    "已派发 @研发 修复已完成一半的逻辑。",
    "先交由 @研发 复测已修复的 bug。",
  ];

  for (const text of positives) {
    const res = inspectTurnCompletion({
      member: { role: "moderator" },
      cleanText: text,
      parsedActions: [],
      actionResults: [],
      chatMembers: members,
      busyMemberIds: new Set(),
    });
    assert.equal(res.ok, false, `Expected missedDispatch for "${text}"`);
    assert.equal(res.retryable, true);
    assert.match(res.issues[0], /静默漏派/);
  }

  const negatives = [
    "暂未交由 @研发·后端 修正。",
    "无需交给 @研发·后端 跟进。",
    "不要转交 @研发·后端 复审。",
    "不用由 @研发·后端 调整。",
    "没有把任务交给 @研发·后端 处理。",
    "建议先由 @研发·后端 同步修正该处长度断言。",
    "方案：先由 @研发·后端 修改接口，再由 @测试·回归 复测。",
    "改造方案如下：\n先由 @研发·后端 修改接口。",
    "拟先由 @研发·后端 补齐单测。",
    "计划先由 @研发·后端 调整配置。",
    "准备先交由 @研发·后端 处理。",
    "打算交给 @研发·后端 跟进。",
    "可以先由 @研发·后端 核查日志。",
    "如果主流程没问题，先由 @研发·后端 修正。",
    "若需兼容旧格式，先由 @研发·后端 补充。",
    "如需上线前复核，交给 @测试·回归 复测。",
    "待确认后，先由 @研发·后端 修正。",
    "确认后先由 @研发·后端 修改。",
    "请确认是否先由 @研发·后端 修改。",
    "要不要先由 @研发·后端 修正？",
    "接下来由 @研发·后端 修正吗？",
    "受阻于登录态过期，先由 @研发·后端 等待用户确认。",
    // Bare 由 / past-tense completed reports (must NEVER trigger false positives)
    "由于研发·前端已完成登录页修复",
    "本次接口路由修改已由 @研发·后端 完成",
    "原模块由 @研发·后端 实现，现已收口",
    "交由 @研发·后端 负责的模块已验证通过",
    "交由 @研发·后端 负责的部分已完成",
    // QA P2-1 cross-clause past-tense completion reports
    "交由 @研发 负责的部分，已验证通过。",
    "直接由 @研发 负责修复，现已验证通过。",
    "已经交由 @研发 处理的部分全部通过了。",
    "如果确认没问题，先由 @研发 推进修复。",
    // Delegation phrase without any role/member mention in the same sentence
    "先安排好环境。",
    "已与 @研发·后端 对齐。先安排跑通。",
  ];

  for (const text of negatives) {
    const res = inspectTurnCompletion({
      member: { role: "moderator" },
      cleanText: text,
      parsedActions: [],
      actionResults: [],
      chatMembers: members,
      busyMemberIds: new Set(),
    });
    assert.equal(res.ok, true, `Unexpected missedDispatch false positive for "${text}": ${JSON.stringify(res.issues)}`);
  }

  // Pure discussion delegation turns carrying ask_user_question or suggest_next_steps never false-positive
  for (const discussionAction of [
    { type: "ask_user_question", questions: [{ question: "是否立即开始？", options: [{ label: "开始", description: "立即执行" }, { label: "先等等", description: "暂缓" }] }] },
    { type: "suggest_next_steps", items: [{ label: "开始修正", prompt: "启动修正" }] },
  ]) {
    const res = inspectTurnCompletion({
      member: { role: "moderator" },
      cleanText: "先由 @研发·服务端对比页埋点反噪与SSR同步 同步修正该处长度断言。",
      parsedActions: [discussionAction],
      actionResults: [],
      chatMembers: members,
      busyMemberIds: new Set(),
    });
    assert.equal(res.ok, true, `Expected discussion turn with ${discussionAction.type} to pass`);
  }

  // Strong dispatch claims MUST NOT be exempted by suggest_next_steps; ask_user_question (ok) still exempts
  const strongWithNextSteps = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "已拉入 @研发·后端 并派发任务。",
    parsedActions: [{ type: "suggest_next_steps", items: [{ label: "查看进度", prompt: "检查状态" }] }],
    actionResults: [],
    chatMembers: members,
    busyMemberIds: new Set(),
  });
  assert.equal(strongWithNextSteps.ok, false, "suggest_next_steps must not exempt strong missed dispatch claim");
  assert.equal(strongWithNextSteps.retryable, true);
  assert.match(strongWithNextSteps.issues[0], /静默漏派/);

  const strongWithAskOk = inspectTurnCompletion({
    member: { role: "moderator" },
    cleanText: "已拉入 @研发·后端 并派发任务。",
    parsedActions: [{ type: "ask_user_question", questions: [{ question: "确认继续？", options: [{ label: "确认", description: "继续" }] }] }],
    actionResults: [],
    chatMembers: members,
    busyMemberIds: new Set(),
  });
  assert.equal(strongWithAskOk.ok, true, "ask_user_question (not failed) exempts missedDispatch");
});

test("CollabChatManager intercepts unknown dispatch_parallel in Stage 1, retries to allocate_roles, trips circuit breaker cleanly, and allows dynamic plugin actions", async (t) => {
  const tmpDir = makeTempDir("workbench-unknown-action-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const warnings = [];
  const logger = {
    log() {},
    warn(msg) { warnings.push(String(msg)); },
    error() {},
  };

  let pluginExecCount = 0;
  let pluginHandlerCount = 0;
  const pluginHost = {
    getCollabExtensions() {
      return [
        {
          id: "test-ext",
          groupActions: [
            {
              type: "ext_ping_exec",
              async execute() {
                pluginExecCount += 1;
                return { ok: true, label: "扩展 ping 已执行", summary: "exec ok" };
              },
            },
            {
              type: "ext_ping_handler",
              async handler() {
                pluginHandlerCount += 1;
                return { ok: true, label: "扩展 handler 已执行", summary: "handler ok" };
              },
            },
            {
              type: "ext_no_fn",
            },
          ],
        },
      ];
    },
  };

  const modPrompts = [];
  let retryScenarioCalls = 0;
  let breakerCalls = 0;
  let pluginBrokenCalls = 0;
  let devStarted = false;
  let releaseDev = null;

  const sessionFactory = (opts) => ({
    alive: true,
    conversationId: `conv_${opts.role}`,
    async sendTurn(prompt) {
      if (opts.role === "dev") {
        devStarted = true;
        await new Promise((resolve) => {
          releaseDev = resolve;
        });
        return { conversation_id: "conv_dev", response: "研发已收到批次任务并完成修正。", workLog: [] };
      }
      modPrompts.push(prompt);
      if (prompt.includes("场景一：误发并行动作")) {
        retryScenarioCalls += 1;
        if (retryScenarioCalls === 1) {
          return {
            conversation_id: "conv_mod",
            response: '准备并行派发。\n```group-actions\n[{"type":"dispatch_parallel","workers":[{"role":"dev","task":"修复"}]}]\n```',
            workLog: [],
          };
        }
        return {
          conversation_id: "conv_mod",
          response: '改用合法 allocate_roles 派发。\n```group-actions\n[{"type":"allocate_roles","planTitle":"修复测试","workers":[{"role":"dev","label":"研发·修复","ownedPaths":["src/a.mjs"],"task":"修复并跑测"}]}]\n```',
          workLog: [],
        };
      }
      if (prompt.includes("场景二：持续输出未知动作")) {
        breakerCalls += 1;
        return {
          conversation_id: "conv_mod",
          response: '尝试并行派发。\n```group-actions\n[{"type":"dispatch_parallel","workers":[]}]\n```',
          workLog: [],
        };
      }
      if (prompt.includes("场景三：调用合法插件动作")) {
        return {
          conversation_id: "conv_mod",
          response: '执行扩展动作。\n```group-actions\n[{"type":"ext_ping_exec"},{"type":"ext_ping_handler"}]\n```',
          workLog: [],
        };
      }
      if (prompt.includes("场景四：调用无实现插件动作")) {
        pluginBrokenCalls += 1;
        return {
          conversation_id: "conv_mod",
          response: '尝试无效插件动作。\n```group-actions\n[{"type":"ext_no_fn"}]\n```',
          workLog: [],
        };
      }
      return { conversation_id: "conv_mod", response: "收到。", workLog: [] };
    },
    async abortTurn() {},
    close() {},
    async closeAndWait() {},
  });

  const mgr = new CollabChatManager({
    rootDir: tmpDir,
    sessionFactory,
    pluginHost,
    config: { verifyMaxAttempts: 2, zombieSweepIntervalMs: 0 },
    logger,
  });
  t.after(async () => {
    await mgr.stop();
  });

  // Scenario 1: Stage 1 catches dispatch_parallel -> retries -> allocate_roles succeeds & wakes dev
  const chat1 = mgr.createChat({ title: "未知动作自动纠偏" });
  await mgr.sendOwnerMessage(chat1.id, "场景一：误发并行动作");
  await waitFor(() => devStarted);
  assert.equal(retryScenarioCalls, 2);
  const retryPrompt = modPrompts.find((p) => p.includes("系统完工自检续跑指令") && p.includes("场景一"));
  assert.ok(retryPrompt, "Expected Stage 1 repair prompt");
  assert.match(retryPrompt, /dispatch_parallel/);
  assert.match(retryPrompt, /allocate_roles/);
  assert.match(retryPrompt, /handoff/);
  const c1After = mgr.getChat(chat1.id);
  const c1Mod = c1After.members.find((m) => m.role === "moderator");
  assert.equal(c1Mod.runtime.verification.status, "passed");
  assert.equal(c1Mod.runtime.verification.attempts, 1);
  assert.equal(
    c1After.timeline.some((e) => e.sender?.role === "moderator" && e.text.includes("准备并行派发")),
    false,
    "intercepted Stage 1 turn must not pollute timeline",
  );
  releaseDev?.();

  // Scenario 2: Always emits dispatch_parallel -> trips maxVerifyAttempts=2 circuit breaker (3 calls total)
  const chat2 = mgr.createChat({ title: "未知动作熔断" });
  await mgr.sendOwnerMessage(chat2.id, "场景二：持续输出未知动作");
  assert.equal(breakerCalls, 3, "1 initial + 2 retries = 3 total attempts");
  const c2After = mgr.getChat(chat2.id);
  const c2Mod = c2After.members.find((m) => m.role === "moderator");
  assert.equal(c2Mod.runtime.verification.status, "failed");
  assert.equal(c2Mod.runtime.verification.attempts, 2);
  const failedMsg = c2After.timeline.find((e) => e.sender?.role === "moderator" && Array.isArray(e.actions) && e.actions.length > 0);
  assert.ok(failedMsg, "Expected final persisted moderator message with failed action strip");
  assert.equal(failedMsg.actions[0].ok, false);
  assert.equal(failedMsg.actions[0].unknownAction, true);
  assert.equal(failedMsg.actions[0].errorCode, UNKNOWN_GROUP_ACTION_CODE);
  assert.deepEqual(failedMsg.actions[0].suggestedTypes, ["allocate_roles", "invite_role", "handoff"]);
  assert.match(failedMsg.actions[0].label, /未知动作: dispatch_parallel/);
  assert.match(failedMsg.actions[0].summary, /未执行（非法动作名 dispatch_parallel/);
  assert.ok(c2After.timeline.some((e) => e.meta?.eventType === "turn_verification_failed"));
  assert.ok(warnings.some((w) => w.includes("unknown group-action") && w.includes("dispatch_parallel")));

  // Scenario 3: Executable plugin actions pass cleanly without false retry
  const chat3 = mgr.createChat({ title: "动态插件动作通过" });
  await mgr.sendOwnerMessage(chat3.id, "场景三：调用合法插件动作");
  assert.equal(pluginExecCount, 1);
  assert.equal(pluginHandlerCount, 1);
  const c3Mod = mgr.getChat(chat3.id).members.find((m) => m.role === "moderator");
  assert.equal(c3Mod.runtime.verification.status, "passed");
  assert.equal(c3Mod.runtime.verification.attempts, 0);

  // Scenario 4: Plugin entry without execute/handler is rejected as unknown action
  const chat4 = mgr.createChat({ title: "无实现插件动作拦截" });
  await mgr.sendOwnerMessage(chat4.id, "场景四：调用无实现插件动作");
  assert.equal(pluginBrokenCalls, 3);
  const c4Mod = mgr.getChat(chat4.id).members.find((m) => m.role === "moderator");
  assert.equal(c4Mod.runtime.verification.status, "failed");
});
