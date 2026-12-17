import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

// Convert vm-realm objects/arrays into host-realm plain structures for assert/strict deepEqual
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadInBrowserSandbox() {
  const win = {};
  const sandbox = {
    window: win,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Set,
    Map,
  };
  const src = readUi("next-steps.js");
  vm.runInNewContext(src, sandbox, { filename: "src/ui/next-steps.js" });
  return { api: win.WorkbenchNextSteps, window: win, sandbox };
}

function loadInCjsSandbox() {
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Set,
    Map,
  };
  const src = readUi("next-steps.js");
  vm.runInNewContext(src, sandbox, { filename: "src/ui/next-steps.js" });
  return { api: mod.exports, sandbox };
}

// ==================== Module Exports Compatibility ====================

test("exports complete API on window.WorkbenchNextSteps, CommonJS module.exports, and Node globalThis import", async () => {
  const { api: browserApi } = loadInBrowserSandbox();
  assert.ok(browserApi && typeof browserApi === "object");
  assert.equal(typeof browserApi.extractFallbackNextStepsFromMarkdown, "function");
  assert.equal(typeof browserApi.normalizeClientNextSteps, "function");
  assert.equal(typeof browserApi.buildExecutionPayload, "function");
  assert.equal(typeof browserApi.renderNextStepsHtml, "function");

  const { api: cjsApi } = loadInCjsSandbox();
  assert.equal(typeof cjsApi.renderNextStepsHtml, "function");
  assert.equal(typeof cjsApi.buildExecutionPayload, "function");

  await import("../src/ui/next-steps.js");
  const nodeApi = globalThis.WorkbenchNextSteps;
  assert.ok(nodeApi && typeof nodeApi === "object");
  assert.equal(typeof nodeApi.extractFallbackNextStepsFromMarkdown, "function");
  assert.equal(typeof nodeApi.normalizeClientNextSteps, "function");
  assert.equal(typeof nodeApi.buildExecutionPayload, "function");
  assert.equal(typeof nodeApi.renderNextStepsHtml, "function");
});

// ==================== Conservative Fallback Markdown Extraction ====================

test("extractFallbackNextStepsFromMarkdown parses explicit Chinese and English next-steps sections", () => {
  const { api } = loadInBrowserSandbox();

  const mdZh = [
    "已完成接口开发，主要改动如下：",
    "- 更新路由处理逻辑",
    "- 补充参数校验",
    "",
    "### 下一步建议",
    "- **运行单测**：执行 `node --test test/next-steps-ui.test.mjs` 验证全部用例",
    "- @研发·界面 联调消息下方按钮样式",
    "- **@测试·回归**：在浅色和深色主题下验收",
    "- **run_checks：** 运行静态检查",
    "- 第五条会被截断上限过滤",
  ].join("\n");

  const stepsZh = plain(api.extractFallbackNextStepsFromMarkdown(mdZh));
  assert.equal(stepsZh.length, 4, "must cap extracted suggestions at 4");
  assert.deepEqual(stepsZh[0], {
    id: "ns_1",
    label: "运行单测",
    prompt: "运行单测：执行 `node --test test/next-steps-ui.test.mjs` 验证全部用例",
  });
  assert.deepEqual(stepsZh[1], {
    id: "ns_2",
    label: "联调消息下方按钮样式",
    prompt: "联调消息下方按钮样式",
    target: "研发·界面",
  });
  assert.deepEqual(stepsZh[2], {
    id: "ns_3",
    label: "在浅色和深色主题下验收",
    prompt: "在浅色和深色主题下验收",
    target: "测试·回归",
  });
  assert.deepEqual(stepsZh[3], {
    id: "ns_4",
    label: "run_checks",
    prompt: "run_checks：运行静态检查",
  });

  const mdEn = [
    "Migration completed cleanly.",
    "",
    "## Suggested Next Steps",
    "You can continue with:",
    "1. Run the smoke test suite",
    "2. Open https://agen.localhost to inspect layout",
    "",
    "Let me know if you want to run one of these.",
  ].join("\n");

  const stepsEn = plain(api.extractFallbackNextStepsFromMarkdown(mdEn));
  assert.equal(stepsEn.length, 2);
  assert.equal(stepsEn[0].label, "Run the smoke test suite");
  assert.equal(stepsEn[1].prompt, "Open https://agen.localhost to inspect layout");
  assert.ok(!stepsEn[1].label.endsWith("https"), "must not split URL scheme as label prefix");
});

test("extractFallbackNextStepsFromMarkdown handles bold lead-in, checklists, wrapped bold @target, completion filtering, and decorative symbols", () => {
  const { api } = loadInBrowserSandbox();

  const md = [
    "**下一步建议**：",
    "- [x] 已完成基础框架搭建（跳过）",
    "- ✅ 所有基础单测均已通过",
    "- [ ] → 补充端到端回归测试 ✓",
    "- **@研发·协议 联调契约**：核对 nextSteps 字段结构",
    "  - 子说明条目不应升级为顶层按钮",
    "- 👉 查看暗黑模式渲染效果",
    "",
    "```group-actions",
    '[{"type":"handoff","target":"主管理"}]',
    "```",
  ].join("\n");

  const steps = plain(api.extractFallbackNextStepsFromMarkdown(md));
  assert.equal(steps.length, 3);
  assert.equal(steps[0].label, "补充端到端回归测试");
  assert.equal(steps[0].prompt, "补充端到端回归测试");
  assert.equal(steps[1].target, "研发·协议");
  assert.equal(steps[1].label, "联调契约");
  assert.equal(steps[1].prompt, "联调契约：核对 nextSteps 字段结构");
  assert.equal(steps[2].label, "查看暗黑模式渲染效果");
});

test("extractFallbackNextStepsFromMarkdown stays strictly conservative against false positives", () => {
  const { api } = loadInBrowserSandbox();

  // 1. Regular bullet list with no next-steps heading
  const normalReport = [
    "改动清单：",
    "- 新增 src/ui/next-steps.js",
    "- 新增 src/ui/next-steps.css",
    "",
    "验证结果：",
    "1. 全部单测通过",
    "2. 无新增告警",
  ].join("\n");
  assert.deepEqual(plain(api.extractFallbackNextStepsFromMarkdown(normalReport)), []);

  // 2. Next-steps heading inside fenced code block
  const fencedExample = [
    "使用示例：",
    "```markdown",
    "### 下一步建议",
    "- 这只是代码块里的示例",
    "- 不应该提取成按钮",
    "```",
  ].join("\n");
  assert.deepEqual(plain(api.extractFallbackNextStepsFromMarkdown(fencedExample)), []);

  // 3. Mid-document section followed by another heading
  const midDocSection = [
    "## 下一步建议",
    "- 方案评审",
    "- 上线发布",
    "",
    "## 风险评估",
    "当前方案存在兼容性风险。",
  ].join("\n");
  assert.deepEqual(plain(api.extractFallbackNextStepsFromMarkdown(midDocSection)), []);

  // 4. Blockquoted text
  const quoted = ["> ### 下一步建议", "> - 引用文本里的条目"].join("\n");
  assert.deepEqual(plain(api.extractFallbackNextStepsFromMarkdown(quoted)), []);

  // 5. Noise placeholder items only
  const noiseOnly = ["### 下一步建议", "- 无", "- 暂无", "- None"].join("\n");
  assert.deepEqual(plain(api.extractFallbackNextStepsFromMarkdown(noiseOnly)), []);

  // 6. Pure completion summary items under heading
  const completedOnly = [
    "### 下一步建议",
    "- 已完成全部单元测试覆盖",
    "- Already merged and deployed to staging",
  ].join("\n");
  assert.deepEqual(plain(api.extractFallbackNextStepsFromMarkdown(completedOnly)), []);
});

// ==================== normalizeClientNextSteps ====================

test("normalizeClientNextSteps prioritizes item.nextSteps > item.meta.nextSteps > member non-error fallback", () => {
  const { api } = loadInBrowserSandbox();

  // Explicit item.nextSteps wins over meta & text
  const fromExplicit = plain(
    api.normalizeClientNextSteps({
      id: "m1",
      kind: "member",
      text: "### 下一步建议\n- 来自正文的条目",
      nextSteps: [
        { id: "s1", label: "→ 执行测试", prompt: "运行单测", target: "@研发·后端" },
        { id: "s1", label: "提交 MR", prompt: "推送并创建 MR" }, // duplicate id gets disambiguated
        { id: "s3", label: "重复项", prompt: "运行单测", target: "研发·后端" }, // duplicate prompt+target deduped
      ],
      meta: {
        nextSteps: [{ id: "meta1", label: "来自 meta" }],
      },
    }),
  );
  assert.equal(fromExplicit.length, 2);
  assert.deepEqual(fromExplicit[0], {
    id: "s1",
    label: "执行测试",
    prompt: "运行单测",
    target: "研发·后端",
  });
  assert.equal(fromExplicit[1].label, "提交 MR");
  assert.notEqual(fromExplicit[1].id, fromExplicit[0].id);

  // Fallback to item.meta.nextSteps when item.nextSteps is missing
  const fromMeta = plain(
    api.normalizeClientNextSteps({
      id: "m2",
      kind: "member",
      text: "普通正文",
      meta: {
        nextSteps: [
          { label: "第一步" },
          { label: "第二步", prompt: "执行第二步完整动作" },
        ],
      },
    }),
  );
  assert.equal(fromMeta.length, 2);
  assert.equal(fromMeta[0].id, "ns_1");
  assert.equal(fromMeta[0].prompt, "第一步");
  assert.equal(fromMeta[1].prompt, "执行第二步完整动作");

  // Fallback to markdown for normal member message
  const fromFallback = plain(
    api.normalizeClientNextSteps({
      id: "m3",
      kind: "member",
      text: "完成分析。\n\n### 下一步建议\n- 补写回归测试\n- 更新文档",
    }),
  );
  assert.equal(fromFallback.length, 2);
  assert.equal(fromFallback[0].label, "补写回归测试");

  // Error member message must NOT trigger fallback
  const fromError = plain(
    api.normalizeClientNextSteps({
      id: "m4",
      kind: "member",
      level: "error",
      text: "执行失败。\n\n### 下一步建议\n- 重新尝试",
    }),
  );
  assert.deepEqual(fromError, []);

  // Owner or system message must NOT trigger fallback
  const fromOwner = plain(
    api.normalizeClientNextSteps({
      id: "m5",
      kind: "owner",
      text: "### 下一步建议\n- 不要提取用户消息",
    }),
  );
  assert.deepEqual(fromOwner, []);
});

// ==================== buildExecutionPayload ====================

test("buildExecutionPayload routes matching online members by label/id, avoids duplicate @prefix, and degrades cleanly when offline", () => {
  const { api } = loadInBrowserSandbox();

  const members = [
    { id: "mem_mod", label: "主管理", role: "moderator" },
    { id: "mem_dev_ui", label: "研发·界面", role: "dev" },
    { id: "mem_qa_1", label: "QA-Smoke", role: "qa" },
    { id: "mem_gone", label: "已离线成员", role: "dev", online: false },
  ];

  // Match by label with leading @
  const res1 = plain(
    api.buildExecutionPayload(
      { label: "检查样式", prompt: "核对深浅色主题样式", target: "@研发·界面" },
      { members },
    ),
  );
  assert.deepEqual(res1, {
    text: "@研发·界面 核对深浅色主题样式",
    mentions: [{ memberId: "mem_dev_ui", label: "研发·界面", role: "dev" }],
  });

  // Match by id (case-insensitive) and fallback to label when prompt omitted
  const res2 = plain(
    api.buildExecutionPayload(
      { label: "执行冒烟回归", target: "MEM_QA_1" },
      { members },
    ),
  );
  assert.deepEqual(res2, {
    text: "@QA-Smoke 执行冒烟回归",
    mentions: [{ memberId: "mem_qa_1", label: "QA-Smoke", role: "qa" }],
  });

  // Match by label (case-insensitive) when text already starts with @label -> no duplicate @prefix
  const res3 = plain(
    api.buildExecutionPayload(
      { label: "执行冒烟", prompt: "@qa-smoke 运行回归用例", target: "qa-smoke" },
      { members },
    ),
  );
  assert.deepEqual(res3, {
    text: "@qa-smoke 运行回归用例",
    mentions: [{ memberId: "mem_qa_1", label: "QA-Smoke", role: "qa" }],
  });

  // Target not in online members (unknown or online: false) -> clean text + empty mentions
  const res4 = plain(
    api.buildExecutionPayload(
      { label: "推进下一步", prompt: "开始 Wave 2 接线", target: "不存在的成员" },
      { members },
    ),
  );
  assert.deepEqual(res4, {
    text: "开始 Wave 2 接线",
    mentions: [],
  });

  const res5 = plain(
    api.buildExecutionPayload(
      { label: "恢复任务", prompt: "继续处理", target: "已离线成员" },
      { members },
    ),
  );
  assert.deepEqual(res5, {
    text: "继续处理",
    mentions: [],
  });

  // No target -> clean text + empty mentions
  const res6 = plain(
    api.buildExecutionPayload({ label: "直接执行", prompt: "执行本地单测" }, { members }),
  );
  assert.deepEqual(res6, {
    text: "执行本地单测",
    mentions: [],
  });
});

// ==================== renderNextStepsHtml ====================

test("renderNextStepsHtml renders latest/history/compact classes, attributes, titles, targets, and running/executed states", () => {
  const { api } = loadInBrowserSandbox();

  const members = [
    { id: "mem_dev", label: "研发·后端", role: "dev" },
    { id: "mem_qa", label: "测试·回归", role: "qa" },
  ];
  const item = {
    id: "msg_42",
    kind: "member",
    nextSteps: [
      { id: "s1", label: "运行单测", prompt: "运行 node --test test/next-steps-ui.test.mjs", target: "mem_dev" },
      { id: "s2", label: "提交 MR", prompt: "提交 MR" },
      { id: "s3", label: "回归验证", prompt: "请做全链路验证", target: "测试·回归" },
    ],
  };

  // Empty item returns empty string
  assert.equal(api.renderNextStepsHtml({ item: { id: "m0", kind: "member", text: "无建议" } }), "");

  // Latest message with s1 running and s2 executed
  const htmlLatest = api.renderNextStepsHtml({
    chat: { id: "chat_1", members },
    item,
    isLatestMessage: true,
    runningKey: "msg_42:s1",
    executedKeys: new Set(["msg_42:s2"]),
  });

  assert.match(
    htmlLatest,
    /^<div class="gc-next-steps is-latest" data-next-steps-msg="msg_42" role="group" aria-label="下一步建议">/,
  );

  // s1: running -> has is-running, disabled, aria-busy, calm text status, no spinner, resolved @研发·后端 target, full prompt in title
  assert.match(htmlLatest, /class="gc-next-step-btn is-running" data-next-step-exec data-msg-id="msg_42" data-step-id="s1"/);
  assert.match(htmlLatest, /data-step-target="mem_dev"/);
  assert.match(htmlLatest, /disabled aria-busy="true"/);
  assert.match(htmlLatest, /<span class="gc-next-step-target">@研发·后端<\/span>/);
  assert.match(htmlLatest, /<span class="gc-next-step-status" aria-live="polite">执行中…<\/span>/);
  assert.match(
    htmlLatest,
    /title="运行 node --test test\/next-steps-ui\.test\.mjs\n点击直接执行，Shift\+点击填入输入框"/,
  );
  assert.doesNotMatch(htmlLatest, /spinner/i, "must not render any spinner markup");

  // s2: executed -> has is-executed, NOT disabled, NO checkmark symbol, prompt===label so title has only shortcut hint
  const s2BtnMatch = htmlLatest.match(/<button[^>]*data-step-id="s2"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(s2BtnMatch, "s2 button should exist");
  const s2Html = s2BtnMatch[0];
  assert.match(s2Html, /class="gc-next-step-btn is-executed"/);
  assert.doesNotMatch(s2Html, /\bdisabled\b/, "executed button must remain clickable");
  assert.doesNotMatch(s2Html, /[✓✔✅→]/, "executed button must not add decorative checkmark or arrow");
  assert.match(s2Html, /title="点击直接执行，Shift\+点击填入输入框"/);

  // s3: normal clickable button with target label
  const s3BtnMatch = htmlLatest.match(/<button[^>]*data-step-id="s3"[^>]*>[\s\S]*?<\/button>/);
  assert.ok(s3BtnMatch, "s3 button should exist");
  assert.match(s3BtnMatch[0], /<span class="gc-next-step-target">@测试·回归<\/span>/);

  // History + compact mode + array executedKeys + plain object executedKeys
  const htmlHistory = api.renderNextStepsHtml({
    item,
    members,
    isLatestMessage: false,
    compact: true,
    executedKeys: ["msg_42:s3"],
  });
  assert.match(htmlHistory, /^<div class="gc-next-steps is-history is-compact" data-next-steps-msg="msg_42"/);
  assert.match(htmlHistory, /class="gc-next-step-btn is-executed"[^>]*data-step-id="s3"/);

  const htmlObjExec = api.renderNextStepsHtml({
    item,
    members,
    isLatestMessage: false,
    executedKeys: { "msg_42:s2": true },
  });
  assert.match(htmlObjExec, /class="gc-next-step-btn is-executed"[^>]*data-step-id="s2"/);
});

test("renderNextStepsHtml escapes XSS payloads across all attributes and inner text", () => {
  const { api } = loadInBrowserSandbox();

  const xssItem = {
    id: 'msg_" onclick="alert(1)',
    kind: "member",
    nextSteps: [
      {
        id: 'step_"><img src=x onerror=alert(1)>',
        label: '<script>alert("xss")</script> & 校验',
        prompt: '执行 "rm -rf" & <svg onload=alert(2)>',
        target: '<b>evil</b>" onmouseover="x()',
      },
    ],
  };

  const html = api.renderNextStepsHtml({
    item: xssItem,
    isLatestMessage: true,
  });

  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img\s/i);
  assert.doesNotMatch(html, /<svg\s/i);
  assert.doesNotMatch(html, /<b>evil<\/b>/i);
  assert.doesNotMatch(html, /" onclick=/i);
  assert.doesNotMatch(html, /" onmouseover=/i);
  assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt; &amp; 校验/);
  assert.match(html, /&lt;b&gt;evil&lt;\/b&gt;&quot; onmouseover=&quot;x\(\)/);

  // Also verify custom esc callback is honored
  let escCalls = 0;
  const customEsc = (v) => {
    escCalls++;
    return api._internal.escapeHtml(v);
  };
  api.renderNextStepsHtml({ item: xssItem, esc: customEsc });
  assert.ok(escCalls >= 6, "custom esc function must be invoked for attributes and text");
});

test("readStepFromElement extracts normalized step data from button attributes", () => {
  const { api } = loadInBrowserSandbox();

  const attrs = new Map([
    ["data-msg-id", "msg_9"],
    ["data-step-id", "s_2"],
    ["data-step-label", "运行单测"],
    ["data-step-prompt", "运行 node --test test/next-steps-ui.test.mjs"],
    ["data-step-target", "@研发·界面"],
  ]);
  const fakeBtn = { getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null) };
  const parsed = plain(api.readStepFromElement(fakeBtn));
  assert.deepEqual(parsed, {
    msgId: "msg_9",
    id: "s_2",
    label: "运行单测",
    prompt: "运行 node --test test/next-steps-ui.test.mjs",
    target: "研发·界面",
    stepKey: "msg_9:s_2",
  });
});

// ==================== Calm Monochrome CSS Visual Guardrails ====================

test("next-steps.css adheres to Calm Monochrome visual redlines and dual-theme/responsive requirements", () => {
  const css = readUi("next-steps.css");

  // Required visual structure & theme tokens
  assert.match(css, /\.gc-next-steps\s*\{[\s\S]*flex-wrap:\s*wrap/);
  assert.match(css, /\.gc-next-steps\.is-latest\s+\.gc-next-step-btn/);
  assert.match(css, /\.gc-next-steps\.is-history\s+\.gc-next-step-btn/);
  assert.match(css, /\.gc-next-steps\.is-compact/);
  assert.match(css, /\.gc-next-step-btn\.is-running/);
  assert.match(css, /\.gc-next-step-btn\.is-executed/);
  assert.match(css, /html\.dark\s+\.gc-next-steps\.is-latest/);
  assert.match(css, /html\.dark\s+\.gc-next-steps\.is-history/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)/);

  // Visual redlines: strictly forbidden patterns
  assert.doesNotMatch(css, /border-left\s*:/i, "must never add colored left accent rail");
  assert.doesNotMatch(css, /@keyframes/i, "must not define spinner or pulse/glow animations");
  assert.doesNotMatch(css, /\banimation\s*:/i, "must not attach animations");
  assert.doesNotMatch(css, /\bdashed\b/i, "must not use dashed borders");
  assert.doesNotMatch(css, /var\(--(?:red|amber|green|blue|accent)\b/i, "must stay strictly monochrome");
});
