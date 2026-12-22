import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_MARKDOWN_ITEM_LEN,
  MAX_NEXT_STEPS,
  MAX_NEXT_STEP_LABEL_LEN,
  MAX_NEXT_STEP_PROMPT_LEN,
  NEXT_STEPS_ACTION_PROMPT,
  NEXT_STEPS_ACTION_TYPES,
  NEXT_STEPS_GUIDANCE_PROMPT,
  extractNextStepsFromActions,
  extractNextStepsFromMarkdown,
  normalizeNextSteps,
  resolveMessageNextSteps,
} from "../src/next-steps.mjs";

test("exported constants and prompt templates follow contract", () => {
  assert.ok(NEXT_STEPS_ACTION_TYPES instanceof Set);
  assert.equal(NEXT_STEPS_ACTION_TYPES.has("suggest_next_steps"), true);
  assert.equal(NEXT_STEPS_ACTION_TYPES.has("next_steps"), true);
  assert.equal(NEXT_STEPS_ACTION_TYPES.size, 2);

  // Action prompt must be a single line suitable for group-actions protocol list
  assert.equal(typeof NEXT_STEPS_ACTION_PROMPT, "string");
  assert.equal(NEXT_STEPS_ACTION_PROMPT.includes("\n"), false);
  assert.match(NEXT_STEPS_ACTION_PROMPT, /"type":"suggest_next_steps"/);
  assert.match(NEXT_STEPS_ACTION_PROMPT, /"items":\[\{"label":"\.\.\.","prompt":"\.\.\.","target":"可选角色名"\}\]/);

  // Guidance prompt guides 1~3 actionable suggestions and omit conditions
  assert.equal(typeof NEXT_STEPS_GUIDANCE_PROMPT, "string");
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /1~3/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /ask_user_question/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /handoff/);
});

test("NEXT_STEPS_GUIDANCE_PROMPT restricts buttons to discussion or end-to-end completion and forbids mid-task pausing", () => {
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /纯问答、评估或方案讨论/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /一键落地启动指令/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /整项任务端到端彻底收口后/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /执行中途严禁借按钮停顿/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /严禁.*suggest_next_steps.*停下来让用户一步步点下一步/);
  assert.match(NEXT_STEPS_GUIDANCE_PROMPT, /allocate_roles/);
});

test("normalizeNextSteps supports plain strings, alias fields, backfill, and target cleanup", () => {
  const items = normalizeNextSteps([
    "运行单元测试",
    { title: "提交代码", command: "将当前改动提交到分支并推送", target: "@研发·协议" },
    { label: "走查深色模式", text: "在开发版 :18766 中核对浅色和深色主题", target: "  @@研发·界面  " },
    { prompt: "生成本轮改动汇总报告", target: "＠主管理" },
  ]);

  assert.equal(items.length, 4);
  assert.deepEqual(items[0], {
    id: "ns_1",
    label: "运行单元测试",
    prompt: "运行单元测试",
  });
  assert.equal("target" in items[0], false);

  assert.deepEqual(items[1], {
    id: "ns_2",
    label: "提交代码",
    prompt: "将当前改动提交到分支并推送",
    target: "研发·协议",
  });

  assert.deepEqual(items[2], {
    id: "ns_3",
    label: "走查深色模式",
    prompt: "在开发版 :18766 中核对浅色和深色主题",
    target: "研发·界面",
  });

  assert.deepEqual(items[3], {
    id: "ns_4",
    label: "生成本轮改动汇总报告",
    prompt: "生成本轮改动汇总报告",
    target: "主管理",
  });
});

test("normalizeNextSteps cleans decorative symbols without corrupting meaningful tokens", () => {
  const items = normalizeNextSteps([
    { label: "1. → **运行单元测试** ✓", prompt: "运行 `node --test test/next-steps.test.mjs`" },
    { label: "（2）=> 升级到 1.5x 倍速模式。", target: " @ " },
    "• [ ] 检查 A.js 与 C++ 内存排查 (A -> B 迁移) 🚀",
    { label: "① 查看 [接口文档](https://example.com/api)：" },
  ]);

  assert.equal(items.length, 4);
  assert.equal(items[0].label, "运行单元测试");
  // Explicit JSON prompt keeps inline backticks intact
  assert.equal(items[0].prompt, "运行 `node --test test/next-steps.test.mjs`");

  assert.equal(items[1].label, "升级到 1.5x 倍速模式");
  assert.equal(items[1].prompt, "升级到 1.5x 倍速模式");
  assert.equal("target" in items[1], false);

  assert.equal(items[2].label, "检查 A.js 与 C++ 内存排查 (A -> B 迁移)");
  assert.equal(items[2].prompt, "检查 A.js 与 C++ 内存排查 (A -> B 迁移)");

  assert.equal(items[3].label, "查看 接口文档");
  assert.equal(items[3].prompt, "查看 接口文档");
});

test("normalizeNextSteps preserves versioned prefixes like 3.x and snake_case identifiers", () => {
  const items = normalizeNextSteps([
    { label: "3.x 兼容迁移", prompt: "检查 3.x 兼容迁移与 snake_case_key 映射" },
    { label: "检查 my_next_step_handler", prompt: "检查 my_next_step_handler" },
  ]);

  assert.equal(items.length, 2);
  assert.equal(items[0].label, "3.x 兼容迁移");
  assert.equal(items[1].label, "检查 my_next_step_handler");
});

test("normalizeNextSteps enforces label 36-char smooth truncation, single-line flattening, and prompt 500-char cap", () => {
  const exact36 = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六";
  assert.equal(Array.from(exact36).length, MAX_NEXT_STEP_LABEL_LEN);

  const longCn = "请帮我检查后端协议解析与前端按钮组件在浅色和深色主题下的全部边界交互并输出验收报告";
  const longEn = "Run comprehensive integration test suite across backend protocol and frontend components";
  const longPrompt = `${"执行全面回归测试并校验边界条件，".repeat(45)}最终汇报结果`;

  const items = normalizeNextSteps([
    longCn,
    { label: longEn, prompt: longPrompt },
    { label: exact36, prompt: "精确 36 字不应被截断" },
    { label: "多行\n按钮\t文案", prompt: "第一行指令\r\n\r\n\r\n第二行指令" },
  ]);

  assert.equal(items.length, 4);
  // Long string input truncates label to <=36 while keeping full cleaned string as prompt
  assert.ok(Array.from(items[0].label).length <= MAX_NEXT_STEP_LABEL_LEN);
  assert.ok(items[0].label.endsWith("…"));
  assert.equal(items[0].prompt, longCn);

  // English label smoothly truncates on word boundary (not chopping mid-word)
  assert.ok(Array.from(items[1].label).length <= MAX_NEXT_STEP_LABEL_LEN);
  assert.ok(items[1].label.endsWith("…"));
  assert.equal(items[1].label, "Run comprehensive integration test…");

  // Prompt capped at 500 chars with smooth ellipsis
  assert.ok(Array.from(items[1].prompt).length <= MAX_NEXT_STEP_PROMPT_LEN);
  assert.ok(items[1].prompt.endsWith("…"));

  // Exact 36-char label stays untruncated
  assert.equal(items[2].label, exact36);

  // Multi-line label flattened to single line; prompt normalizes CRLF and excess blank lines
  assert.equal(items[3].label, "多行 按钮 文案");
  assert.equal(items[3].prompt, "第一行指令\n\n第二行指令");
});

test("normalizeNextSteps filters invalid inputs, deduplicates case-insensitively, and enforces max 4 items", () => {
  assert.deepEqual(normalizeNextSteps(null), []);
  assert.deepEqual(normalizeNextSteps(undefined), []);
  assert.deepEqual(normalizeNextSteps(123), []);
  assert.deepEqual(normalizeNextSteps({ label: "单对象不是数组" }), []);
  assert.deepEqual(normalizeNextSteps("普通字符串不是数组"), []);
  assert.deepEqual(normalizeNextSteps(["运行单测"], { maxItems: 0 }), []);
  assert.deepEqual(normalizeNextSteps(["运行单测"], { maxItems: -3 }), []);

  const items = normalizeNextSteps([
    null,
    undefined,
    42,
    true,
    ["nested"],
    {},
    "",
    "   ",
    "---",
    "→ ✓ • ...",
    "🚀 ✅",
    { label: "   ", prompt: "   " },
    { label: "→ ✓", prompt: "运行单测" }, // label stripped -> backfills from prompt
    { label: "Run Unit Tests", prompt: "run  npm test" },
    { label: "run unit tests", prompt: "another prompt with duplicate label" },
    { label: "Different Label", prompt: "RUN NPM TEST" }, // duplicate prompt
    { label: "检查类型", prompt: "执行增量 typecheck" },
    { label: "打包开发版", prompt: "构建开发版并验证" },
    { label: "第五条应被截断", prompt: "超过默认 4 条上限" },
  ]);

  assert.equal(items.length, MAX_NEXT_STEPS);
  assert.deepEqual(
    items.map((x) => x.id),
    ["ns_1", "ns_2", "ns_3", "ns_4"],
  );
  assert.deepEqual(
    items.map((x) => x.label),
    ["运行单测", "Run Unit Tests", "检查类型", "打包开发版"],
  );

  // maxItems respects lower limit and clamps above hard ceiling (4)
  const limited = normalizeNextSteps(["步骤一", "步骤二", "步骤三"], { maxItems: 2 });
  assert.equal(limited.length, 2);

  const clamped = normalizeNextSteps(["一", "二", "三", "四", "五", "六"], { maxItems: 10 });
  assert.equal(clamped.length, MAX_NEXT_STEPS);
});

test("normalizeNextSteps preserves valid unique IDs and is idempotent", () => {
  const first = normalizeNextSteps([
    { id: "run_tests", label: "跑单测", prompt: "执行全部单元测试" },
    { id: "run_tests", label: "发起评审", prompt: "提交并通知评审" }, // duplicate id -> auto reassigned
    { id: "bad id with spaces!", label: "部署预览", prompt: "部署到隔离预览端口" },
  ]);

  assert.deepEqual(
    first.map((x) => x.id),
    ["run_tests", "ns_2", "ns_3"],
  );

  const second = normalizeNextSteps(first);
  assert.deepEqual(second, first);
});

test("extractNextStepsFromActions extracts suggest_next_steps and next_steps and strips them from remainingActions", () => {
  const originalActions = [
    { type: "handoff", target: "研发·界面", message: "请联调按钮组件" },
    {
      type: "suggest_next_steps",
      items: [
        { label: "跑通后端单测", prompt: "运行 node --test test/next-steps.test.mjs", target: "@研发·协议" },
        "检查 UI 主题适配",
      ],
    },
    { type: "register_resource", kind: "doc", title: "协议说明" },
    {
      type: "NEXT_STEPS",
      suggestions: [
        { label: "检查 UI 主题适配", prompt: "重复项应去重" },
        { title: "发起 Wave 2 接线", command: "将协议与 UI 接入枢纽文件" },
      ],
    },
  ];

  const snapshotBefore = JSON.stringify(originalActions);
  const res = extractNextStepsFromActions(originalActions);

  assert.equal(JSON.stringify(originalActions), snapshotBefore);
  assert.equal(res.hasSuggestionAction, true);
  assert.equal(res.remainingActions.length, 2);
  assert.deepEqual(
    res.remainingActions.map((a) => a.type),
    ["handoff", "register_resource"],
  );
  assert.equal(res.nextSteps.length, 3);
  assert.deepEqual(res.nextSteps[0], {
    id: "ns_1",
    label: "跑通后端单测",
    prompt: "运行 node --test test/next-steps.test.mjs",
    target: "研发·协议",
  });
  assert.equal(res.nextSteps[1].label, "检查 UI 主题适配");
  assert.equal(res.nextSteps[2].label, "发起 Wave 2 接线");
});

test("extractNextStepsFromActions handles steps alias, JSON-stringified items, empty suggestion action, and invalid input", () => {
  assert.deepEqual(extractNextStepsFromActions(null), {
    nextSteps: [],
    remainingActions: [],
    hasSuggestionAction: false,
  });

  const withStepsAlias = extractNextStepsFromActions([
    { type: "next_steps", steps: [{ label: "验证单测", prompt: "跑单测" }] },
  ]);
  assert.equal(withStepsAlias.hasSuggestionAction, true);
  assert.equal(withStepsAlias.remainingActions.length, 0);
  assert.equal(withStepsAlias.nextSteps.length, 1);

  const withJsonStringItems = extractNextStepsFromActions([
    { type: "suggest_next_steps", items: JSON.stringify(["执行 lint", "提交分支"]) },
  ]);
  assert.equal(withJsonStringItems.hasSuggestionAction, true);
  assert.equal(withJsonStringItems.nextSteps.length, 2);

  const withEmptySuggestion = extractNextStepsFromActions([
    { type: "suggest_next_steps", items: [] },
    { type: "handoff", target: "测试", message: "开始验收" },
  ]);
  assert.equal(withEmptySuggestion.hasSuggestionAction, true);
  assert.deepEqual(withEmptySuggestion.nextSteps, []);
  assert.equal(withEmptySuggestion.remainingActions.length, 1);
  assert.equal(withEmptySuggestion.remainingActions[0].type, "handoff");

  const withoutSuggestion = extractNextStepsFromActions([
    { type: "handoff", target: "主管理", message: "已完成" },
  ]);
  assert.equal(withoutSuggestion.hasSuggestionAction, false);
  assert.deepEqual(withoutSuggestion.nextSteps, []);
  assert.equal(withoutSuggestion.remainingActions.length, 1);
});

test("extractNextStepsFromMarkdown ignores fenced code blocks and ordinary lists", () => {
  // 1. Fake heading inside backtick and tilde fenced code blocks
  const insideCode = [
    "以下是一段 Markdown 示例：",
    "```markdown",
    "## 下一步建议",
    "- 代码块里的假建议 1",
    "- 代码块里的假建议 2",
    "```",
    "~~~md",
    "Next steps:",
    "- Fake step inside tilde fence",
    "~~~",
    "````markdown",
    "```",
    "## 推荐下一步",
    "- 嵌套四反引号代码块内的假建议",
    "```",
    "````",
    "```",
    "## 下一步建议",
    "- 未闭合代码块中的假建议",
  ].join("\n");
  assert.deepEqual(extractNextStepsFromMarkdown(insideCode), []);

  // 2. Normal lists without explicit next-steps heading
  const regularReport = [
    "## 核心实现",
    "- 新增 `src/next-steps.mjs` 解析协议",
    "- 新增 `test/next-steps.test.mjs` 单元测试",
    "",
    "## 变更文件",
    "1. src/next-steps.mjs",
    "2. test/next-steps.test.mjs",
  ].join("\n");
  assert.deepEqual(extractNextStepsFromMarkdown(regularReport), []);

  // 3. Topic heading or prose sentence mentioning 下一步建议 must NOT trigger
  const topicHeadingAndProse = [
    "## 下一步建议协议设计",
    "- 支持 normalizeNextSteps",
    "- 支持 extractNextStepsFromActions",
    "",
    "我已经完成了下一步建议模块的实现，改动文件包括：",
    "- src/next-steps.mjs",
    "- test/next-steps.test.mjs",
  ].join("\n");
  assert.deepEqual(extractNextStepsFromMarkdown(topicHeadingAndProse), []);

  // 4. Heading followed by prose or code block (not immediately followed by list)
  const detachedList = [
    "## 下一步建议",
    "当前需求仍在讨论中，暂不需要立即行动。",
    "",
    "附本次调研清单：",
    "- 参考文件 A",
    "- 参考文件 B",
  ].join("\n");
  assert.deepEqual(extractNextStepsFromMarkdown(detachedList), []);

  const headingThenCodeThenList = [
    "## 下一步建议",
    "```bash",
    "node --test",
    "```",
    "- 这不是紧随标题的建议列表",
  ].join("\n");
  assert.deepEqual(extractNextStepsFromMarkdown(headingThenCodeThenList), []);

  // 5. Blockquoted heading should not trigger
  const quoted = [
    "> ## 下一步建议",
    "> - 引用中的条目",
  ].join("\n");
  assert.deepEqual(extractNextStepsFromMarkdown(quoted), []);
});

test("extractNextStepsFromMarkdown accurately extracts explicit Chinese and English next-steps sections with bold prefix splitting", () => {
  const cnMarkdown = [
    "已定位根因并整理好修复方案。",
    "",
    "## 下一步建议",
    "- **运行后端单测**：执行 `node --test test/next-steps.test.mjs` 验证协议边界",
    "- **接入枢纽文件：**在 Wave 2 中将 next-steps 接入 collab-chat-manager.mjs",
    "  - 这是嵌套子项，不应拆成独立按钮",
    "- **走查 UI 主题**（推荐）：在浅色与深色模式下确认按钮间距",
    "- **方案 A** 和 **方案 B** 压测对比",
  ].join("\n");

  const cnSteps = extractNextStepsFromMarkdown(cnMarkdown);
  assert.equal(cnSteps.length, 4);
  assert.deepEqual(cnSteps[0], {
    id: "ns_1",
    label: "运行后端单测",
    prompt: "运行后端单测：执行 node --test test/next-steps.test.mjs 验证协议边界",
  });
  assert.deepEqual(cnSteps[1], {
    id: "ns_2",
    label: "接入枢纽文件",
    prompt: "接入枢纽文件：在 Wave 2 中将 next-steps 接入 collab-chat-manager.mjs",
  });
  assert.deepEqual(cnSteps[2], {
    id: "ns_3",
    label: "走查 UI 主题",
    prompt: "走查 UI 主题（推荐）：在浅色与深色模式下确认按钮间距",
  });
  // No separator after **方案 A** -> keep full sentence, don't mistakenly split "方案 A"
  assert.deepEqual(cnSteps[3], {
    id: "ns_4",
    label: "方案 A 和 方案 B 压测对比",
    prompt: "方案 A 和 方案 B 压测对比",
  });

  const enMarkdown = [
    "### Suggested next steps:",
    "1. **Run test suite**: Execute `node --test test/next-steps.test.mjs`",
    "2. **Open PR** - Create a pull request and invite reviewers",
    "3. Inspect dark mode contrast on desktop",
  ].join("\n");

  const enSteps = extractNextStepsFromMarkdown(enMarkdown);
  assert.equal(enSteps.length, 3);
  assert.deepEqual(enSteps[0], {
    id: "ns_1",
    label: "Run test suite",
    prompt: "Run test suite: Execute node --test test/next-steps.test.mjs",
  });
  assert.deepEqual(enSteps[1], {
    id: "ns_2",
    label: "Open PR",
    prompt: "Open PR - Create a pull request and invite reviewers",
  });
  assert.deepEqual(enSteps[2], {
    id: "ns_3",
    label: "Inspect dark mode contrast on…",
    prompt: "Inspect dark mode contrast on desktop",
  });
});

test("extractNextStepsFromMarkdown supports various explicit lead-in styles and ordered Chinese lists", () => {
  const variants = [
    ["**建议下一步**：\n1、补齐边界测试\n2、发起代码评审", ["补齐边界测试", "发起代码评审"]],
    ["【推荐下一步】\n（1）重启开发版验证\n（2）检查控制台报错", ["重启开发版验证", "检查控制台报错"]],
    ["后续建议：\n* [ ] 更新接口文档\n* [ ] 同步前端调用方", ["更新接口文档", "同步前端调用方"]],
    ["接下来可以：\n- 切到开发版 :18766 回归测试", ["切到开发版 :18766 回归测试"]],
    ["### 3. 下一步建议（可选）\n你可以直接执行以下操作：\n- 运行全量单测", ["运行全量单测"]],
    ["Next steps:\n- Deploy to preview", ["Deploy to preview"]],
  ];

  for (const [md, expectedLabels] of variants) {
    const steps = extractNextStepsFromMarkdown(md);
    assert.deepEqual(
      steps.map((s) => s.label),
      expectedLabels,
      `Failed for variant: ${md}`,
    );
  }
});

test("extractNextStepsFromMarkdown skips >180-char long paragraphs and pure completion-state statements while keeping actionable items", () => {
  const over180 = `执行全量回归测试并逐项核对以下详细检查清单：${"补充详细边界说明与长段落分析内容".repeat(12)}`;
  assert.ok(Array.from(over180).length > MAX_MARKDOWN_ITEM_LEN);

  const md = [
    "## 下一步建议",
    "- [x] 已跑通基础单元测试",
    "- 已完成 src/next-steps.mjs 协议实现",
    "- 单元测试已全部通过",
    "- **边界检查**：已全部修复",
    "- 类型检查已通过",
    "- 状态确认已完成",
    "- Completed backend implementation",
    "- Unit tests have all passed",
    `- ${over180}`,
    "- 基于已完成的协议模块，接入 collab-chat-manager",
    "- **运行单元测试**：执行 `node --test test/next-steps.test.mjs` 确认全部通过",
    "- 检查已修复的边界用例并补充回归测试",
    "- Verify the fixed edge cases and open MR",
  ].join("\n");

  const steps = extractNextStepsFromMarkdown(md);
  assert.equal(steps.length, 4);
  assert.deepEqual(
    steps.map((s) => s.prompt),
    [
      "基于已完成的协议模块，接入 collab-chat-manager",
      "运行单元测试：执行 node --test test/next-steps.test.mjs 确认全部通过",
      "检查已修复的边界用例并补充回归测试",
      "Verify the fixed edge cases and open MR",
    ],
  );
});

test("resolveMessageNextSteps enforces precedence: explicitNextSteps > actions > markdown fallback", () => {
  const md = "## 下一步建议\n- 来自 Markdown 的建议";
  const actions = [
    {
      type: "suggest_next_steps",
      items: [{ label: "来自 Action 的建议", prompt: "执行 Action 建议" }],
    },
  ];
  const explicit = [{ label: "来自显式参数的建议", prompt: "执行显式建议", target: "@测试" }];

  // 1. explicitNextSteps wins over actions and markdown
  const fromExplicit = resolveMessageNextSteps({
    explicitNextSteps: explicit,
    actions,
    text: md,
  });
  assert.equal(fromExplicit.length, 1);
  assert.equal(fromExplicit[0].label, "来自显式参数的建议");
  assert.equal(fromExplicit[0].target, "测试");

  // 2. actions wins over markdown when explicitNextSteps is empty/omitted
  const fromActions = resolveMessageNextSteps({
    explicitNextSteps: [],
    actions,
    text: md,
  });
  assert.equal(fromActions.length, 1);
  assert.equal(fromActions[0].label, "来自 Action 的建议");

  // 3. markdown fallback used when explicitNextSteps and actions produce no items
  const fromMarkdown = resolveMessageNextSteps({
    actions: [{ type: "handoff", target: "测试", message: "请验证" }],
    text: md,
  });
  assert.equal(fromMarkdown.length, 1);
  assert.equal(fromMarkdown[0].label, "来自 Markdown 的建议");

  // 4. respects maxItems and handles empty call safely
  assert.deepEqual(resolveMessageNextSteps(), []);
  const capped = resolveMessageNextSteps({
    text: "## 下一步建议\n- 操作一\n- 操作二\n- 操作三",
    maxItems: 2,
  });
  assert.equal(capped.length, 2);
});
