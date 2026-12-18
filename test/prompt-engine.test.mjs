import test from "node:test";
import assert from "node:assert/strict";

import {
  CAPABILITY_PACKS,
  CAPABILITY_PACK_ORDER,
  buildPreviewPolicyLine,
  buildRoleL0Kernel,
  compileIncrementalCapabilityPrompt,
  compileRoleSystemPrompt,
  detectNeededCapabilities,
  estimateTokenCount,
} from "../src/collab/prompt-engine.mjs";
import { buildRoleSystemPrompt } from "../src/collab-chat-manager.mjs";

const BASE_CHAT = {
  id: "chat_test_1",
  title: "Token 优化与架构升级",
  defaultCwd: "/workspace/demo-repo",
  previewDomain: "demo-chat.localhost",
  members: [
    { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" },
    { id: "m_dev", role: "dev", label: "研发·核心", roleTag: "研发" },
    { id: "m_qa", role: "qa", label: "测试·回归", roleTag: "测试" },
  ],
};

test("estimateTokenCount is deterministic, monotonic, and handles CJK/ASCII/JSON", () => {
  assert.equal(estimateTokenCount(""), 0);
  assert.equal(estimateTokenCount(null), 0);
  assert.equal(estimateTokenCount(undefined), 0);

  const cnShort = estimateTokenCount("你好世界");
  const cnLong = estimateTokenCount("你好世界，这是一个用于评估中文提示词长度的测试句子。");
  assert.ok(cnShort > 0);
  assert.ok(cnLong > cnShort);
  assert.equal(estimateTokenCount("你好世界"), cnShort);

  const enCode = estimateTokenCount('{"type":"handoff","target":"dev","interrupt":false}');
  assert.ok(enCode >= 10 && enCode <= 40);

  const mixed = estimateTokenCount("请执行 `node --test test/prompt-engine.test.mjs` 验证改动。");
  assert.ok(mixed > 10);
});

test("CAPABILITY_PACKS exposes all 7 expected L1 capability packs", () => {
  assert.deepEqual(new Set(Object.values(CAPABILITY_PACKS)), new Set([
    "browser",
    "mr_review",
    "automation",
    "external_reply",
    "preview",
    "memory_tools",
    "worktree_mr",
  ]));
  assert.equal(CAPABILITY_PACK_ORDER.length, 7);
});

test("L0 core kernels stay strictly <= 700 chars for every role and omit heavy schemas", () => {
  const roles = [
    { id: "m1", role: "moderator", label: "主管理" },
    { id: "m2", role: "dev", label: "研发·后端" },
    { id: "m3", role: "qa", label: "测试·回归" },
    { id: "m4", role: "mr_review", engine: "agy", mrReviewMode: "peer_review", label: "MR评审" },
    { id: "m5", role: "mr_review", engine: "mr_gateway", mrReviewMode: "author_gateway", label: "MR网关" },
    { id: "m6", role: "custom", label: "架构顾问", roleTag: "架构师" },
  ];

  const maxLenChat = {
    ...BASE_CHAT,
    title: "超长协作群标题用于边界压力测试验证内核长度绝不突破七百字符上限的严格约束条件",
  };
  for (const member of roles) {
    const l0 = buildRoleL0Kernel(BASE_CHAT, member);
    const l0Max = buildRoleL0Kernel(maxLenChat, {
      ...member,
      label: `${member.label}·极长边界测试标签名验证`,
    });
    assert.ok(
      l0.length <= 700,
      `Role ${member.role}/${member.engine || "default"} L0 length ${l0.length} exceeded 700 chars`,
    );
    assert.ok(
      l0Max.length <= 700,
      `Role ${member.role}/${member.engine || "default"} worst-case L0 length ${l0Max.length} exceeded 700 chars`,
    );
    // Must keep capability index without dumping verbose browser/automation/MR details
    assert.match(l0, /按需能力/);
    assert.match(l0, /group-actions/);
    assert.equal(l0.includes("WORKBENCH_BROWSER_CTL"), false);
    assert.equal(l0.includes("create_automation"), false);
    assert.equal(l0.includes("prepare_mr_worktree"), false);
    assert.equal(l0.includes("mr_control"), false);
  }
});

test("detectNeededCapabilities performs zero-LLM accurate detection without false positives", () => {
  // 1. Plain Q&A and plain backend dev: zero L1 packs
  const plainMod = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "Node 22 原生 ESM 和 CommonJS 的主要差异是什么？",
  });
  assert.equal(plainMod.size, 0);

  const plainDev = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "给 src/utils/date.mjs 补一个格式化函数并写单元测试",
  });
  assert.equal(plainDev.size, 0);

  // 2. Browser + preview trigger
  const browserPacks = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "打开 https://demo-chat.localhost 排查 console 报错并截屏",
  });
  assert.equal(browserPacks.has(CAPABILITY_PACKS.BROWSER), true);
  assert.equal(browserPacks.has(CAPABILITY_PACKS.PREVIEW), true);
  assert.equal(browserPacks.has(CAPABILITY_PACKS.AUTOMATION), false);
  assert.equal(browserPacks.has(CAPABILITY_PACKS.MR_REVIEW), false);

  // 3. Active watches trigger browser pack even with terse prompt
  const watchPacks = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "继续",
    activeWatches: [{ id: "w_1", reason: "等待扫码登录" }],
  });
  assert.equal(watchPacks.has(CAPABILITY_PACKS.BROWSER), true);

  // 4. QA UI prompt triggers browser pack
  const qaUiPacks = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[2],
    triggerPrompt: "验收前端页面浅色和深色样式渲染",
  });
  assert.equal(qaUiPacks.has(CAPABILITY_PACKS.BROWSER), true);

  // 5. MR review + worktree_mr triggers
  const peerMrPacks = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: { id: "m_mr", role: "mr_review", engine: "agy", label: "MR评审", peerMr: { mrId: "42" } },
    triggerPrompt: "请开始代码评审",
  });
  assert.equal(peerMrPacks.has(CAPABILITY_PACKS.MR_REVIEW), true);
  assert.equal(peerMrPacks.has(CAPABILITY_PACKS.WORKTREE_MR), true);

  const mrUrlPacks = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "帮我评审 https://github.com/example/repo/pull/108",
  });
  assert.equal(mrUrlPacks.has(CAPABILITY_PACKS.MR_REVIEW), true);

  // 6. Automation trigger
  const autoPacks = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "每天早上 9 点提醒我检查定时构建结果",
  });
  assert.equal(autoPacks.has(CAPABILITY_PACKS.AUTOMATION), true);
  assert.equal(autoPacks.has(CAPABILITY_PACKS.BROWSER), false);

  // 7. External reply: triggers for moderator with linkedSession, NOT for plain dev
  const linkedChat = {
    ...BASE_CHAT,
    linkedSession: { sessionId: "ext_sess_1", sessionTitle: "研发群", autoReplyOnComplete: true },
  };
  const modLinked = detectNeededCapabilities({
    chat: linkedChat,
    member: BASE_CHAT.members[0],
    triggerPrompt: "汇报进度",
  });
  assert.equal(modLinked.has(CAPABILITY_PACKS.EXTERNAL_REPLY), true);

  const devLinked = detectNeededCapabilities({
    chat: linkedChat,
    member: BASE_CHAT.members[1],
    triggerPrompt: "修复单元测试断言错误",
  });
  assert.equal(devLinked.has(CAPABILITY_PACKS.EXTERNAL_REPLY), false);

  // 8. Memory tools trigger from retrievedMemories or prompt
  const memFromRetrieved = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "继续处理任务",
    retrievedMemories: [{ id: "mem_1", title: "并行开发流程" }],
  });
  assert.equal(memFromRetrieved.has(CAPABILITY_PACKS.MEMORY_TOOLS), true);

  const memFromPrompt = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "帮我查一下之前的历史对话，把这条避坑经验记住",
  });
  assert.equal(memFromPrompt.has(CAPABILITY_PACKS.MEMORY_TOOLS), true);
});

test("compileRoleSystemPrompt achieves major first-turn token savings against legacy buildRoleSystemPrompt", () => {
  const workspace = {
    name: "demo-workspace",
    folders: ["/workspace/demo-repo"],
    instructions: "遵循 ESM 规范，严禁引入外部依赖。",
  };

  for (const member of BASE_CHAT.members) {
    const legacyPrompt = buildRoleSystemPrompt(BASE_CHAT, member, { workspace, config: {} });
    const legacyTokensReal = estimateTokenCount(legacyPrompt);

    const compiled = compileRoleSystemPrompt({
      chat: BASE_CHAT,
      member,
      workspace,
      triggerPrompt: "请给 src/math.mjs 实现加法函数并补充单测",
      compactMode: true,
      legacyBaselinePrompt: legacyPrompt,
    });

    assert.deepEqual(compiled.neededPacks, []);
    assert.deepEqual(compiled.newlyInjectedPacks, []);
    assert.equal(compiled.legacyBaselineTokens, legacyTokensReal);
    assert.ok(
      compiled.savedPct >= 70,
      `Expected >=70% first-turn token reduction for ${member.role}, got ${compiled.savedPct}% (${compiled.estimatedTokens} vs ${legacyTokensReal})`,
    );
    assert.match(compiled.prompt, /遵循 ESM 规范/);

    // Also verify built-in baseline estimator (without passing legacyBaselinePrompt) tracks closely
    const compiledAutoBaseline = compileRoleSystemPrompt({
      chat: BASE_CHAT,
      member,
      workspace,
      triggerPrompt: "请给 src/math.mjs 实现加法函数并补充单测",
      compactMode: true,
    });
    assert.ok(compiledAutoBaseline.savedPct >= 70);
  }
});

test("compileRoleSystemPrompt respects workspace instructions, permissionMode, external/plugin rules, and dedups injectedPacks", () => {
  const pluginHost = {
    getCollabExtensions() {
      return [
        {
          buildPromptHints: () => '- 自定义插件动作：{"type":"custom_ping"}',
          buildRoleRules: () => "【插件角色规范】禁止泄露密钥。",
        },
        {
          buildPromptHints: () => {
            throw new Error("boom");
          },
        },
      ];
    },
  };

  const readonlyResult = compileRoleSystemPrompt({
    chat: { ...BASE_CHAT, permissionMode: "readonly" },
    member: {
      ...BASE_CHAT.members[1],
      specialty: "核心编译器",
      ownedPaths: ["src/collab/prompt-engine.mjs"],
      currentTask: "实现 L0/L1 分层编译",
    },
    workspace: { name: "ws-a", instructions: "只读分析优先" },
    pluginHost,
    triggerPrompt: "打开浏览器检查 https://demo-chat.localhost 报错",
    externalRoleRulesBlock: "【仓库规范】保持纯 ESM。",
    pluginRoleRulesBlock: "【附加插件规则】严格类型检查。",
    injectedPacks: [CAPABILITY_PACKS.PREVIEW],
  });

  // Preview was already injected -> must NOT appear in newlyInjectedPacks
  assert.equal(readonlyResult.neededPacks.includes(CAPABILITY_PACKS.BROWSER), true);
  assert.equal(readonlyResult.neededPacks.includes(CAPABILITY_PACKS.PREVIEW), true);
  assert.deepEqual(readonlyResult.newlyInjectedPacks, [CAPABILITY_PACKS.BROWSER]);

  assert.match(readonlyResult.prompt, /权限模式：readonly/);
  assert.match(readonlyResult.prompt, /核心编译器/);
  assert.match(readonlyResult.prompt, /只读分析优先/);
  assert.match(readonlyResult.prompt, /【仓库规范】保持纯 ESM/);
  assert.match(readonlyResult.prompt, /【附加插件规则】严格类型检查/);
  assert.match(readonlyResult.prompt, /【插件角色规范】禁止泄露密钥/);
  assert.match(readonlyResult.prompt, /custom_ping/);
  assert.match(readonlyResult.prompt, /WORKBENCH_BROWSER_CTL/);
  assert.equal(readonlyResult.prompt.includes("L1 能力包 · 隔离预览服务"), false);

  // safe_auto permission mode check
  const safeAutoResult = compileRoleSystemPrompt({
    chat: BASE_CHAT,
    member: { ...BASE_CHAT.members[1], permissionMode: "safe_auto" },
    triggerPrompt: "修一个工具函数",
  });
  assert.match(safeAutoResult.prompt, /权限模式：safe_auto/);

  // compactMode=false fallback injects all remaining packs
  const fullFallback = compileRoleSystemPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "你好",
    compactMode: false,
  });
  assert.equal(fullFallback.neededPacks.length, 7);
  assert.equal(fullFallback.newlyInjectedPacks.length, 7);
});

test("compileIncrementalCapabilityPrompt injects newly triggered L1 packs once on warm sessions", () => {
  const sessionInjected = new Set();

  // Turn 1: plain coding -> nothing injected
  const t1 = compileRoleSystemPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "重构 parser.mjs",
    injectedPacks: sessionInjected,
  });
  for (const p of t1.newlyInjectedPacks) sessionInjected.add(p);
  assert.equal(sessionInjected.size, 0);

  // Turn 2: plain follow-up -> empty incremental prompt
  const t2 = compileIncrementalCapabilityPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "再补两条边界用例",
    injectedPacks: sessionInjected,
  });
  assert.equal(t2.prompt, "");
  assert.deepEqual(t2.newlyInjectedPacks, []);

  // Turn 5: first time mentioning browser + automation
  const t5 = compileIncrementalCapabilityPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "打开浏览器截屏检查登录态，并设一个每天早上9点的定时任务",
    injectedPacks: sessionInjected,
    previewPolicyLine: buildPreviewPolicyLine(BASE_CHAT, null),
  });
  assert.ok(t5.newlyInjectedPacks.includes(CAPABILITY_PACKS.BROWSER));
  assert.ok(t5.newlyInjectedPacks.includes(CAPABILITY_PACKS.AUTOMATION));
  assert.match(t5.prompt, /按需补注能力协议/);
  assert.match(t5.prompt, /WORKBENCH_BROWSER_CTL/);
  assert.match(t5.prompt, /create_automation/);
  for (const p of t5.newlyInjectedPacks) sessionInjected.add(p);

  // Turn 6: mentioning browser & automation again -> NEVER re-injected
  const t6 = compileIncrementalCapabilityPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "再截屏一次，顺便确认定时任务配置",
    injectedPacks: sessionInjected,
  });
  assert.equal(t6.prompt, "");
  assert.deepEqual(t6.newlyInjectedPacks, []);

  // Turn 7: first time mentioning MR review -> only mr_review injected
  const t7 = compileIncrementalCapabilityPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "提交代码并准备 MR 评审",
    injectedPacks: sessionInjected,
  });
  assert.deepEqual(t7.newlyInjectedPacks, [CAPABILITY_PACKS.MR_REVIEW]);
  assert.match(t7.prompt, /mr_control/);
});
