import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_ASK_USER_OPTIONS,
  MAX_ASK_USER_QUESTIONS,
  extractAskUserQuestionFromTool,
  formatAskUserAnswerText,
  normalizeAskUserAnswers,
  normalizeAskUserQuestionPayload,
} from "../src/ask-user-question.mjs";
import { AgyStreamSession, buildToolWorkLogEntry } from "../src/agy-pool.mjs";
import { CollabChatManager, buildRoleSystemPrompt } from "../src/collab-chat-manager.mjs";
import { createAdminServer } from "../src/admin-server.mjs";

function makeTempDir(prefix = "ask-user-question-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function createControllableSessionFactory(onTurn) {
  let seq = 0;
  return ({ role, memberId }) => {
    let alive = true;
    let currentReject = null;
    const convId = `conv_${memberId}_${++seq}`;
    return {
      get alive() {
        return alive;
      },
      conversationId: convId,
      sendTurn(prompt) {
        return new Promise((resolve, reject) => {
          currentReject = reject;
          Promise.resolve(
            onTurn({
              role,
              memberId,
              prompt,
              conversationId: convId,
              resolve: (val) => {
                currentReject = null;
                resolve(
                  typeof val === "string"
                    ? { conversation_id: convId, response: val, workLog: [] }
                    : { conversation_id: convId, workLog: [], ...val },
                );
              },
              reject: (err) => {
                currentReject = null;
                reject(err);
              },
            }),
          ).catch((err) => {
            currentReject = null;
            reject(err);
          });
        });
      },
      async abortTurn(reason) {
        alive = false;
        const rej = currentReject;
        currentReject = null;
        if (rej) {
          const err = new Error(reason || "aborted");
          err.aborted = true;
          err.code = "TURN_ABORTED";
          rej(err);
        }
      },
      close() {
        alive = false;
      },
      async closeAndWait() {
        this.close();
      },
    };
  };
}

test("normalizeAskUserQuestionPayload supports multi-question, single shorthand, recommended parsing, numbering cleanup, and safe limits", () => {
  // Single-question shorthand with mixed option formats
  const single = normalizeAskUserQuestionPayload(
    {
      title: "存储方案确认",
      context: "需要确定本地持久化方式",
      question: "请选择默认存储引擎",
      is_multi_select: true,
      options: [
        "1. (Recommended) SQLite 单文件",
        "（推荐）JSON 原子写入",
        "3、1.5x 倍速模式",
        { id: "pg", label: "(Recommended) PostgreSQL", description: "适合多节点", recommended: false },
      ],
    },
    { chatId: "chat_1", memberId: "mem_1", memberLabel: "主管理", memberRole: "moderator", source: "group_action" },
  );

  assert.ok(single);
  assert.match(single.id, /^auq_\d+_[0-9a-f]+$/);
  assert.equal(single.chatId, "chat_1");
  assert.equal(single.memberId, "mem_1");
  assert.equal(single.memberLabel, "主管理");
  assert.equal(single.memberRole, "moderator");
  assert.equal(single.status, "pending");
  assert.equal(single.source, "group_action");
  assert.equal(single.questions.length, 1);

  const q0 = single.questions[0];
  assert.equal(q0.id, "q_1");
  assert.equal(q0.multiSelect, true);
  assert.equal(q0.allowOther, true);
  assert.equal(q0.options.length, 4);
  assert.deepEqual(q0.options[0], {
    id: "opt_1",
    label: "SQLite 单文件",
    description: "",
    recommended: true,
  });
  assert.deepEqual(q0.options[1], {
    id: "opt_2",
    label: "JSON 原子写入",
    description: "",
    recommended: true,
  });
  // Decimal "1.5x" must not be stripped after stripping "3、"
  assert.equal(q0.options[2].label, "1.5x 倍速模式");
  assert.equal(q0.options[2].recommended, false);
  // Explicit recommended: false overrides "(Recommended)" prefix while still cleaning label
  assert.deepEqual(q0.options[3], {
    id: "pg",
    label: "PostgreSQL",
    description: "适合多节点",
    recommended: false,
  });

  // Free-text question with allowOther=false is coerced to allowOther=true when options is empty
  const freeText = normalizeAskUserQuestionPayload({
    question: "请提供目标域名",
    options: [],
    allowOther: false,
  });
  assert.equal(freeText.questions[0].allowOther, true);
  assert.deepEqual(freeText.questions[0].options, []);

  // Safe limits: <= 6 questions and <= 10 options
  const huge = normalizeAskUserQuestionPayload({
    questions: Array.from({ length: 12 }, (_, qi) => ({
      header: `题${qi + 1}`,
      question: `问题 ${qi + 1}`,
      options: Array.from({ length: 15 }, (__, oi) => `选项 ${oi + 1}`),
    })),
  });
  assert.equal(huge.questions.length, MAX_ASK_USER_QUESTIONS);
  assert.equal(huge.questions[0].options.length, MAX_ASK_USER_OPTIONS);

  // Invalid payloads return null
  assert.equal(normalizeAskUserQuestionPayload({}), null);
  assert.equal(normalizeAskUserQuestionPayload({ questions: [{ question: "   " }] }), null);
});

test("extractAskUserQuestionFromTool recognizes prefixed/camelCase tool names and stringified params", () => {
  const params = {
    questions: JSON.stringify([
      {
        question: "是否启用暗色模式？",
        options: ["(Recommended) 跟随系统", "始终浅色"],
        is_multi_select: false,
      },
    ]),
  };

  for (const name of ["ask_question", "ask_user_question", "askUserQuestion", "default_api:ask_question"]) {
    const parsed = extractAskUserQuestionFromTool(name, params);
    assert.ok(parsed, `should parse tool ${name}`);
    assert.equal(parsed.source, "native_tool");
    assert.equal(parsed.questions.length, 1);
    assert.equal(parsed.questions[0].options[0].recommended, true);
    assert.equal(parsed.questions[0].options[0].label, "跟随系统");
  }

  assert.equal(extractAskUserQuestionFromTool("read_file", params), null);
  assert.equal(extractAskUserQuestionFromTool("update_steps", params), null);
});

test("normalizeAskUserAnswers & formatAskUserAnswerText validate options/otherText and format responses", () => {
  const prompt = normalizeAskUserQuestionPayload(
    {
      id: "auq_100_abc",
      title: "发布确认",
      questions: [
        {
          id: "q_env",
          header: "环境",
          question: "部署到哪个环境？",
          multiSelect: false,
          allowOther: false,
          options: [
            { id: "staging", label: "Staging" },
            { id: "prod", label: "Production" },
          ],
        },
        {
          id: "q_checks",
          header: "校验项",
          question: "需要运行哪些检查？",
          multiSelect: true,
          allowOther: true,
          options: ["单测", "类型检查", "构建检查"],
        },
      ],
    },
    { chatId: "chat_1", memberId: "mem_mod", memberLabel: "主管理", memberRole: "moderator" },
  );

  // Valid multi-question submission
  const resp = normalizeAskUserAnswers(prompt, {
    answers: [
      { questionId: "q_env", selectedOptionIds: ["staging"] },
      { questionId: "q_checks", selectedLabels: ["单测", "构建检查"], otherText: "顺便跑一下冒烟脚本" },
    ],
    note: "今晚前完成",
  });
  assert.deepEqual(resp, {
    questionPromptId: "auq_100_abc",
    title: "发布确认",
    memberId: "mem_mod",
    memberLabel: "主管理",
    items: [
      {
        questionId: "q_env",
        header: "环境",
        question: "部署到哪个环境？",
        multiSelect: false,
        selectedLabels: ["Staging"],
        otherText: "",
      },
      {
        questionId: "q_checks",
        header: "校验项",
        question: "需要运行哪些检查？",
        multiSelect: true,
        selectedLabels: ["单测", "构建检查"],
        otherText: "顺便跑一下冒烟脚本",
      },
    ],
    note: "今晚前完成",
  });

  const text = formatAskUserAnswerText(prompt, resp);
  assert.match(text, /发布确认/);
  assert.match(text, /\[环境\] 部署到哪个环境？：Staging/);
  assert.match(text, /单测、构建检查；自定义补充：顺便跑一下冒烟脚本/);
  assert.match(text, /补充说明：今晚前完成/);

  // Map-keyed answers format also works
  const mapResp = normalizeAskUserAnswers(prompt, {
    answers: {
      q_env: { selectedLabels: ["Production"] },
      q_checks: { otherText: "仅手工验收" },
    },
  });
  assert.deepEqual(mapResp.items[0].selectedLabels, ["Production"]);
  assert.equal(mapResp.items[1].otherText, "仅手工验收");

  // Validation failures return statusCode 400
  assert.throws(
    () =>
      normalizeAskUserAnswers(prompt, {
        answers: [
          { questionId: "q_env", selectedOptionIds: ["staging", "prod"] },
          { questionId: "q_checks", selectedLabels: ["单测"] },
        ],
      }),
    (err) => err.statusCode === 400 && /仅支持单选/.test(err.message),
  );

  assert.throws(
    () =>
      normalizeAskUserAnswers(prompt, {
        answers: [
          { questionId: "q_env", otherText: "dev" },
          { questionId: "q_checks", selectedLabels: ["单测"] },
        ],
      }),
    (err) => err.statusCode === 400 && /不允许自定义输入/.test(err.message),
  );

  assert.throws(
    () =>
      normalizeAskUserAnswers(prompt, {
        answers: [
          { questionId: "q_env", selectedOptionIds: ["unknown_opt"] },
          { questionId: "q_checks", selectedLabels: ["单测"] },
        ],
      }),
    (err) => err.statusCode === 400 && /无效选项/.test(err.message),
  );

  assert.throws(
    () =>
      normalizeAskUserAnswers(prompt, {
        answers: [{ questionId: "q_env", selectedOptionIds: ["staging"] }],
      }),
    (err) => err.statusCode === 400 && /请先选择或填写/.test(err.message),
  );
});

test("agy-pool buildToolWorkLogEntry & AgyStreamSession capture unanswered native ask_question calls and ignore answered ones", async () => {
  const workEntry = buildToolWorkLogEntry({
    stepIndex: 3,
    toolName: "default_api:ask_question",
    parameters: {
      questions: [
        { question: "选择 UI 主题风格", options: ["(Recommended) 极简", "高对比"] },
        { question: "是否支持快捷键？", options: ["是", "否"] },
      ],
    },
    output: "Cannot prompt user in non-interactive mode",
    state: "DONE",
  });
  assert.equal(workEntry.verb, "Ask");
  assert.equal(workEntry.target, "选择 UI 主题风格 (2 题)");

  const dir = makeTempDir("agy-stream-auq-");
  const mockBin = path.join(dir, "mock-agy.mjs");
  fs.writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "conv_mock_auq" }) + "\\n");
let turnNo = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  turnNo++;
  if (turnNo === 1) {
    // Turn 1: native ask_question rejected in non-interactive mode
    process.stdout.write(JSON.stringify({
      event: "step_update",
      conversation_id: "conv_mock_auq",
      step_update: {
        step_index: 1,
        step_type: "tool",
        state: "ACTIVE",
        tool_name: "default_api:ask_question",
        tool_info: {
          name: "default_api:ask_question",
          parameters: {
            questions: [
              { question: "确认发布节奏", options: ["(Recommended) 立即灰度", "明日全量"], is_multi_select: false }
            ]
          },
          output: ""
        }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "step_update",
      conversation_id: "conv_mock_auq",
      step_update: {
        step_index: 1,
        step_type: "tool",
        state: "ERROR",
        tool_name: "default_api:ask_question",
        tool_info: {
          name: "default_api:ask_question",
          parameters: {},
          output: "Cannot prompt user in non-interactive headless session"
        }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", conversation_id: "conv_mock_auq", response: "请确认发布节奏后我继续执行。" }
    }) + "\\n");
  } else {
    // Turn 2: native ask_question actually answered interactively
    process.stdout.write(JSON.stringify({
      event: "step_update",
      conversation_id: "conv_mock_auq",
      step_update: {
        step_index: 2,
        step_type: "tool",
        state: "DONE",
        tool_name: "ask_question",
        tool_info: {
          name: "ask_question",
          parameters: {
            questions: [{ question: "已交互回答的问题", options: ["A", "B"] }]
          },
          output: "User selected: A"
        }
      }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", conversation_id: "conv_mock_auq", response: "收到，已按 A 执行。" }
    }) + "\\n");
  }
});
`,
    { mode: 0o755 },
  );

  const session = new AgyStreamSession({
    agyBin: mockBin,
    cwd: dir,
    extraArgs: [],
  });

  try {
    const res1 = await session.sendTurn("hello turn 1", 5000);
    assert.equal(Array.isArray(res1.pendingAskUserQuestions), true);
    assert.equal(res1.pendingAskUserQuestions.length, 1);
    const captured = res1.pendingAskUserQuestions[0];
    assert.equal(captured.toolName, "default_api:ask_question");
    assert.equal(captured.rejected, true);
    assert.equal(captured.answered, false);
    assert.match(captured.output, /non-interactive/i);
    assert.equal(captured.payload.questions[0].question, "确认发布节奏");
    assert.equal(captured.payload.questions[0].options[0].label, "立即灰度");
    assert.equal(captured.payload.questions[0].options[0].recommended, true);
    assert.equal(res1.workLog[0].verb, "Ask");

    const res2 = await session.sendTurn("hello turn 2", 5000);
    assert.deepEqual(res2.pendingAskUserQuestions, []);
  } finally {
    await session.closeAndWait({ immediate: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CollabChatManager supports group-actions aliases, native tool promotion, persistence, answer routing/fallback, dismiss, and owner supersede", async () => {
  const dir = makeTempDir("collab-auq-");
  const turns = [];
  const emittedEvents = [];

  const sessionFactory = createControllableSessionFactory(({ role, memberId, prompt, resolve }) => {
    turns.push({ role, memberId, prompt, resolve });
  });

  const mgr = new CollabChatManager({
    rootDir: dir,
    sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });
  mgr.onEvent((ev) => emittedEvents.push(ev));

  try {
    const chat = mgr.createChat({ title: "询问组件后端单测", defaultCwd: dir, initialRoles: ["dev", "qa"] });
    const mod = chat.members.find((m) => m.role === "moderator");
    const dev = chat.members.find((m) => m.role === "dev");
    const qa = chat.members.find((m) => m.role === "qa");

    // Verify system prompt includes ask_user_question guidance
    const sysPrompt = buildRoleSystemPrompt(mgr.getRawChat(chat.id), mod);
    assert.match(sysPrompt, /ask_user_question/);
    assert.match(sysPrompt, /克制/);

    // 1. Trigger dev turn that responds with `askUserQuestion` alias in group-actions (and also includes a native tool call -> must NOT duplicate)
    const p1 = mgr.sendOwnerMessage(chat.id, "@研发 帮忙实现新功能");
    await waitFor(() => turns.length === 1);
    turns[0].resolve({
      response: [
        "开始前请确认数据库选型：",
        "```group-actions",
        JSON.stringify([
          {
            type: "askUserQuestion",
            title: "数据库选型",
            context: "影响 schema 迁移策略",
            questions: [
              {
                header: "DB",
                question: "优先使用哪种数据库？",
                options: ["(Recommended) PostgreSQL", "MySQL"],
              },
            ],
          },
        ]),
        "```",
      ].join("\n"),
      pendingAskUserQuestions: [
        {
          toolName: "ask_question",
          rejected: true,
          answered: false,
          payload: normalizeAskUserQuestionPayload({
            question: "重复的原生询问不应再次创建",
            options: ["A", "B"],
          }),
        },
      ],
    });
    await p1;

    const afterGroupAction = mgr.getChat(chat.id);
    assert.equal(afterGroupAction.pendingQuestions.length, 1);
    const q1 = afterGroupAction.pendingQuestions[0];
    assert.equal(q1.source, "group_action");
    assert.equal(q1.memberId, dev.id);
    assert.equal(q1.memberLabel, dev.label);
    assert.equal(q1.memberRole, "dev");
    assert.equal(q1.title, "数据库选型");
    assert.equal(q1.questions[0].options[0].label, "PostgreSQL");
    assert.equal(q1.questions[0].options[0].recommended, true);
    assert.ok(emittedEvents.some((e) => e.type === "chat_updated" && e.chat?.pendingQuestions?.length === 1));

    // 2. Native tool auto-promotion when turn has NO ask_user_question group action (even with empty response text!)
    const p2 = mgr.sendOwnerMessage(chat.id, "@测试 检查测试范围");
    await waitFor(() => turns.length === 2);
    turns[1].resolve({
      response: "",
      pendingAskUserQuestions: [
        {
          toolName: "default_api:ask_question",
          rejected: true,
          answered: false,
          output: "Cannot prompt user in non-interactive mode",
          payload: normalizeAskUserQuestionPayload({
            title: "回归范围",
            question: "需要覆盖移动端验收吗？",
            options: ["(Recommended) 覆盖移动端", "仅桌面端"],
          }),
        },
      ],
    });
    await p2;

    const afterNative = mgr.getChat(chat.id);
    assert.equal(afterNative.pendingQuestions.length, 2);
    const qNative = afterNative.pendingQuestions[1];
    assert.equal(qNative.source, "native_tool");
    assert.equal(qNative.memberId, qa.id);
    assert.equal(qNative.memberLabel, qa.label);
    assert.equal(qNative.title, "回归范围");

    // 3. Persistence across restart: reload a fresh CollabChatManager from the same rootDir
    await mgr.stop();
    const mgr2 = new CollabChatManager({
      rootDir: dir,
      sessionFactory,
      logger: { log() {}, warn() {}, error() {} },
    });

    try {
      const reloaded = mgr2.getChat(chat.id);
      assert.equal(reloaded.pendingQuestions.length, 2);
      assert.equal(reloaded.pendingQuestions[0].id, q1.id);
      assert.equal(reloaded.pendingQuestions[1].id, qNative.id);

      // 4. Answer q1 -> routes back to original asking member (dev), appends owner message with meta.askUserQuestionResponse
      const answerPromise = mgr2.answerUserQuestion(chat.id, q1.id, {
        answers: [{ questionId: q1.questions[0].id, selectedLabels: ["PostgreSQL"] }],
        note: "加上索引迁移",
      });
      await waitFor(() => turns.length === 3);
      assert.equal(turns[2].memberId, dev.id);
      assert.match(turns[2].prompt, /PostgreSQL/);
      assert.match(turns[2].prompt, /加上索引迁移/);
      turns[2].resolve("收到，已按 PostgreSQL 实现。");
      const ansRes = await answerPromise;

      assert.equal(ansRes.routedTarget.memberId, dev.id);
      assert.equal(ansRes.routedTarget.fallback, false);
      assert.equal(ansRes.chat.pendingQuestions.length, 1);
      assert.equal(ansRes.chat.pendingQuestions[0].id, qNative.id);
      assert.deepEqual(ansRes.ownerEntry.meta.askUserQuestionResponse, {
        questionPromptId: q1.id,
        title: "数据库选型",
        memberId: dev.id,
        memberLabel: dev.label,
        items: [
          {
            questionId: q1.questions[0].id,
            header: "DB",
            question: "优先使用哪种数据库？",
            multiSelect: false,
            selectedLabels: ["PostgreSQL"],
            otherText: "",
          },
        ],
        note: "加上索引迁移",
      });

      // Double-answering an already answered question returns 409
      await assert.rejects(
        () => mgr2.answerUserQuestion(chat.id, q1.id, { selectedLabels: ["MySQL"] }),
        (err) => err.statusCode === 409,
      );

      // 5. Remove qa member, then answer qNative -> must fall back to moderator!
      await mgr2.removeMember(chat.id, qa.id, { reason: "测试移除回落" });
      const fallbackPromise = mgr2.answerUserQuestion(chat.id, qNative.id, {
        selectedOptionIds: [qNative.questions[0].options[0].id],
      });
      await waitFor(() => turns.length === 4);
      assert.equal(turns[3].memberId, mod.id);
      assert.match(turns[3].prompt, /覆盖移动端/);
      turns[3].resolve("主管理已接手并安排移动端回归。");
      const fbRes = await fallbackPromise;
      assert.equal(fbRes.routedTarget.memberId, mod.id);
      assert.equal(fbRes.routedTarget.fallback, true);
      assert.equal(fbRes.chat.pendingQuestions.length, 0);

      // 6. Owner message auto-supersede: create pending questions for dev & mod; owner sends direct message to dev -> only dev's is superseded
      const createdDev = mgr2.createUserQuestion(
        chat.id,
        { question: "dev 的待确认问题", options: ["方案1", "方案2"] },
        { memberId: dev.id },
      );
      const createdMod = mgr2.createUserQuestion(
        chat.id,
        { question: "主管理的待确认问题", options: ["继续", "暂停"] },
        { memberId: mod.id },
      );
      assert.equal(mgr2.getChat(chat.id).pendingQuestions.length, 2);

      const supersedeTurn = mgr2.sendOwnerMessage(chat.id, "@研发 直接用方案1，不用问了");
      await waitFor(() => turns.length === 5);
      turns[4].resolve("明白，直接执行方案1。");
      await supersedeTurn;

      const afterSupersede = mgr2.getChat(chat.id);
      assert.equal(afterSupersede.pendingQuestions.length, 1);
      assert.equal(afterSupersede.pendingQuestions[0].id, createdMod.question.id);
      const rawHistory = mgr2.getRawChat(chat.id).questionHistory;
      const supersededEntry = rawHistory.find((h) => h.id === createdDev.question.id);
      assert.equal(supersededEntry?.status, "superseded");

      // 7. Dismiss remaining pending question
      const disRes = mgr2.dismissUserQuestion(chat.id, createdMod.question.id, { reason: "暂不需要" });
      assert.equal(disRes.dismissed, true);
      assert.equal(disRes.question.status, "dismissed");
      assert.equal(disRes.chat.pendingQuestions.length, 0);

      // 8. `ask_question` alias + unfinished planSteps does NOT trigger spurious completion-guard retry
      const pAlias = mgr2.sendOwnerMessage(chat.id, "@研发 检查发布前配置");
      await waitFor(() => turns.length === 6);
      turns[5].resolve({
        response: [
          "已整理选项如下：",
          "```group-actions",
          JSON.stringify([
            {
              type: "ask_question",
              question: "是否同步更新灰度配置？",
              options: ["(Recommended) 同步更新", "暂不更新"],
            },
          ]),
          "```",
        ].join("\n"),
        planSteps: [
          { title: "检查现状", status: "done" },
          { title: "按用户确认执行更新", status: "pending" },
        ],
      });
      await pAlias;
      assert.equal(turns.length, 6, "should not auto-retry turn when waiting on ask_question");
      const afterAlias = mgr2.getChat(chat.id);
      assert.equal(afterAlias.pendingQuestions.length, 1);
      assert.equal(afterAlias.pendingQuestions[0].source, "group_action");
      assert.equal(afterAlias.pendingQuestions[0].questions[0].question, "是否同步更新灰度配置？");
    } finally {
      await mgr2.stop();
    }
  } finally {
    await mgr.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Admin HTTP API supports create/answer(async & sync)/dismiss user questions and registers versioned UI assets", async () => {
  // Verify VERSIONED_UI_ASSETS registers ask-user-question.css and ask-user-question.js
  const adminSrc = fs.readFileSync(path.resolve("src/admin-server.mjs"), "utf8");
  assert.match(adminSrc, /name:\s*"ask-user-question\.css"/);
  assert.match(adminSrc, /name:\s*"ask-user-question\.js"/);

  const dir = makeTempDir("collab-auq-http-");
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({ allowAllSessions: true }, null, 2));

  const turns = [];
  const sessionFactory = createControllableSessionFactory(({ role, memberId, prompt, resolve }) => {
    turns.push({ role, memberId, prompt, resolve });
  });

  const admin = createAdminServer({
    rootDir: dir,
    configPath,
    host: "127.0.0.1",
    port: 0,
    autoStartBridge: false,
    takeOverStandalone: false,
    chatSessionFactory: sessionFactory,
    logger: { log() {}, warn() {}, error() {} },
  });

  try {
    await admin.start();
    const port = admin.server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const createChatResp = await fetch(`${base}/api/chats`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "HTTP询问接口单测", defaultCwd: dir, initialRoles: ["dev"] }),
    });
    assert.equal(createChatResp.status, 201);
    const { chat } = await createChatResp.json();
    const dev = chat.members.find((m) => m.role === "dev");

    // 404 on unknown chat
    const badChat = await fetch(`${base}/api/chats/not_a_chat/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "test", options: ["a"] }),
    });
    assert.equal(badChat.status, 404);

    // 400 on invalid question payload
    const badPayload = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questions: [] }),
    });
    assert.equal(badPayload.status, 400);

    // 1. Create question via HTTP
    const qCreateResp = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        memberId: dev.id,
        title: "API 设计",
        context: "需要确认返回码",
        questions: [
          {
            id: "q_code",
            header: "状态码",
            question: "创建接口返回哪个 HTTP 状态码？",
            options: ["(Recommended) 201 Created", "200 OK"],
          },
        ],
      }),
    });
    assert.equal(qCreateResp.status, 201);
    const qCreated = await qCreateResp.json();
    assert.equal(qCreated.ok, true);
    assert.equal(qCreated.question.source, "api");
    assert.equal(qCreated.question.memberId, dev.id);
    assert.equal(qCreated.chat.pendingQuestions.length, 1);

    // 400 on invalid answer via HTTP
    const badAns = await fetch(
      `${base}/api/chats/${encodeURIComponent(chat.id)}/questions/${encodeURIComponent(qCreated.question.id)}/answer`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          answers: [{ questionId: "q_code", selectedOptionIds: ["nope"] }],
        }),
      },
    );
    assert.equal(badAns.status, 400);

    // 2. Answer with async: true -> returns 200 { ok: true, queued: true, question, chat } immediately while member turn is pending
    const ansResp = await fetch(
      `${base}/api/chats/${encodeURIComponent(chat.id)}/questions/${encodeURIComponent(qCreated.question.id)}/answer`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          async: true,
          answers: [
            {
              questionId: "q_code",
              selectedOptionIds: ["opt_1"],
              selectedLabels: ["201 Created"],
              otherText: "",
            },
          ],
          note: "遵循 REST 约定",
        }),
      },
    );
    assert.equal(ansResp.status, 200);
    const ansData = await ansResp.json();
    assert.equal(ansData.ok, true);
    assert.equal(ansData.queued, true);
    assert.equal(ansData.question.id, qCreated.question.id);
    assert.equal(ansData.question.status, "answered");
    assert.equal(ansData.chat.pendingQuestions.length, 0);
    const ownerMsg = ansData.chat.timeline.find((m) => m.meta?.askUserQuestionResponse?.questionPromptId === qCreated.question.id);
    assert.ok(ownerMsg);
    assert.deepEqual(ownerMsg.meta.askUserQuestionResponse.items[0].selectedLabels, ["201 Created"]);

    await waitFor(() => turns.length === 1);
    assert.equal(turns[0].memberId, dev.id);
    assert.match(turns[0].prompt, /201 Created/);
    turns[0].resolve("已按 201 Created 完成实现。");

    // Wait for member turn to settle
    await waitFor(async () => {
      const latest = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}`).then((r) => r.json());
      return latest.chat.members.find((m) => m.id === dev.id).runtime.busy === false;
    });

    // 3. Create another question and dismiss via HTTP
    const q2Resp = await fetch(`${base}/api/chats/${encodeURIComponent(chat.id)}/questions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "是否需要生成文档？", options: ["需要", "暂不需要"] }),
    });
    assert.equal(q2Resp.status, 201);
    const q2Data = await q2Resp.json();

    const dismissResp = await fetch(
      `${base}/api/chats/${encodeURIComponent(chat.id)}/questions/${encodeURIComponent(q2Data.question.id)}/dismiss`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "用户取消" }),
      },
    );
    assert.equal(dismissResp.status, 200);
    const dismissData = await dismissResp.json();
    assert.equal(dismissData.ok, true);
    assert.equal(dismissData.dismissed, true);
    assert.equal(dismissData.question.status, "dismissed");
    assert.equal(dismissData.chat.pendingQuestions.length, 0);

    // Dismissing unknown question -> 404; dismissing already dismissed -> 409
    const dismiss404 = await fetch(
      `${base}/api/chats/${encodeURIComponent(chat.id)}/questions/auq_missing/dismiss`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    assert.equal(dismiss404.status, 404);

    const dismiss409 = await fetch(
      `${base}/api/chats/${encodeURIComponent(chat.id)}/questions/${encodeURIComponent(q2Data.question.id)}/dismiss`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    assert.equal(dismiss409.status, 409);
  } finally {
    await admin.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
