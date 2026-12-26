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

test("CAPABILITY_PACKS exposes all 8 expected L1 capability packs", () => {
  assert.deepEqual(new Set(Object.values(CAPABILITY_PACKS)), new Set([
    "browser",
    "locked_use",
    "mr_review",
    "automation",
    "external_reply",
    "preview",
    "memory_tools",
    "worktree_mr",
  ]));
  assert.equal(CAPABILITY_PACK_ORDER.length, 8);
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
    assert.match(l0, /locked_use/);
    assert.match(l0, /group-actions/);
    assert.equal(l0.includes("WORKBENCH_BROWSER_CTL"), false);
    assert.equal(l0.includes("WORKBENCH_LOCKED_USE_CTL"), false);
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
    const legacyPrompt = buildRoleSystemPrompt(BASE_CHAT, member, {
      workspace,
      config: { legacyFullPrompt: true },
    });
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
      compiled.savedPct >= 75,
      `Expected >=75% first-turn token reduction for ${member.role}, got ${compiled.savedPct}% (${compiled.estimatedTokens} vs ${legacyTokensReal})`,
    );
    assert.ok(
      compiled.prompt.length < legacyPrompt.length * 0.35,
      `Expected compact prompt <35% of legacy length for ${member.role}, got ${compiled.prompt.length}/${legacyPrompt.length}`,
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
    assert.ok(compiledAutoBaseline.savedPct >= 75);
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
  assert.equal(fullFallback.neededPacks.length, 8);
  assert.equal(fullFallback.newlyInjectedPacks.length, 8);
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

test("All 6 role variants enforce anti-laziness and anti-hallucination rules across L0, L1 packs, and legacy prompts within strict budgets", () => {
  const workspace = {
    name: "demo-workspace",
    folders: ["/workspace/demo-repo"],
    instructions: "遵循 ESM 规范。",
  };
  const maxLenChat = {
    ...BASE_CHAT,
    title: "超长协作群标题用于极限压力测试验证六类角色内核绝不突破七百字符红线".repeat(2),
  };

  const roleSpecs = [
    {
      member: { id: "r1", role: "moderator", label: "主管理" },
      l0MustMatch: [
        /明确目标\/契约\/路径\/验收标准/,
        /禁模糊甩手/,
        /真实回执/,
        /脑补已完成/,
        /2\. 轻量用1研发/,
        /allocate_roles\{planTitle,workers:\[\{role,label,ownedPaths,task\}\]\}/,
      ],
      legacyMustMatch: [/反偷懒与防幻觉铁律/, /严禁模糊甩手/, /严禁脑补已完成/],
    },
    {
      member: { id: "r2", role: "dev", label: "研发·核心" },
      l0MustMatch: [
        /先读目标源码与调用方/,
        /TODO\/占位\/省略代码/,
        /弱化测试凑绿/,
        /未跑校验说成已通过/,
        /\[并行分工批次\]完工直出免handoff/,
        /非批次完工未转交\/等待须handoff回@主管理/,
      ],
      legacyMustMatch: [/反偷懒与防幻觉铁律/, /TODO\/占位\/省略代码/, /未运行校验说成已通过/],
    },
    {
      member: { id: "r3", role: "qa", label: "测试·回归" },
      l0MustMatch: [
        /严禁只看diff或跑空壳检查/,
        /边界反例/,
        /复现与实测输出证据/,
        /未覆盖项明列缺口/,
        /\[并行分工批次\]完工直出免handoff/,
        /非批次完工未转交\/等待须handoff回@主管理/,
      ],
      legacyMustMatch: [/反偷懒与防幻觉铁律/, /严禁只看 diff 或跑空壳检查/, /未覆盖项明列缺口/],
    },
    {
      member: { id: "r4", role: "mr_review", engine: "agy", mrReviewMode: "peer_review", label: "MR评审" },
      l0MustMatch: [/全量diff/, /严禁只看局部敷衍LGTM/, /编造行号\/事实/, /静态审查与实跑验证/],
      legacyMustMatch: [/反偷懒与防幻觉铁律/, /严禁只看局部敷衍 LGTM/, /静态审查与实跑验证/, /已验证事实/],
    },
    {
      member: { id: "r5", role: "mr_review", engine: "mr_gateway", mrReviewMode: "author_gateway", label: "MR网关" },
      l0MustMatch: [/平台实查回执为准/, /严禁猜测或编造结论/],
      legacyMustMatch: [/反偷懒与防幻觉铁律/, /跟踪反幻觉纪律/, /平台实查回执为准/],
    },
    {
      member: { id: "r6", role: "custom", label: "架构顾问", roleTag: "架构师" },
      l0MustMatch: [
        /先查证再作答/,
        /TODO\/占位\/省略敷衍/,
        /真实依据/,
        /未验证边界/,
        /\[并行分工批次\]完工直出免handoff/,
        /非批次完工未转交\/等待须handoff回@主管理/,
      ],
      legacyMustMatch: [/反偷懒与防幻觉铁律/, /占位\/省略敷衍/, /未验证边界/],
    },
  ];

  for (const spec of roleSpecs) {
    const l0 = buildRoleL0Kernel(BASE_CHAT, spec.member);
    const l0Max = buildRoleL0Kernel(maxLenChat, {
      ...spec.member,
      label: `${spec.member.label}·极长边界测试标签名验证`.repeat(3),
      roleTag: `${spec.member.roleTag || spec.member.role}·超长角色标签`.repeat(3),
    });

    assert.ok(l0.length <= 700, `${spec.member.role}/${spec.member.engine || "default"} L0=${l0.length}`);
    assert.ok(l0Max.length <= 700, `${spec.member.role}/${spec.member.engine || "default"} worst-case L0=${l0Max.length}`);
    assert.match(l0, /防幻觉/);
    assert.match(l0, /编造/);
    assert.match(l0, /已验证事实/);
    assert.match(l0, /未验证缺口/);
    for (const re of spec.l0MustMatch) {
      assert.match(l0, re, `${spec.member.role}/${spec.member.engine || "default"} missing ${re}`);
    }

    const legacy = buildRoleSystemPrompt(BASE_CHAT, spec.member, {
      workspace,
      config: { legacyFullPrompt: true },
    });
    for (const re of spec.legacyMustMatch) {
      assert.match(legacy, re, `legacy ${spec.member.role}/${spec.member.engine || "default"} missing ${re}`);
    }

    const compactMeta = buildRoleSystemPrompt(BASE_CHAT, spec.member, {
      workspace,
      triggerPrompt: "处理常规工程任务",
      compactMode: true,
      returnMeta: true,
    });
    assert.ok(
      compactMeta.prompt.length < legacy.length * 0.35,
      `${spec.member.role}/${spec.member.engine || "default"} ratio=${(compactMeta.prompt.length / legacy.length).toFixed(3)}`,
    );
    const realSavedPct = Number(
      (((estimateTokenCount(legacy) - estimateTokenCount(compactMeta.prompt)) / estimateTokenCount(legacy)) * 100).toFixed(1),
    );
    assert.ok(
      realSavedPct >= 75,
      `${spec.member.role}/${spec.member.engine || "default"} real savedPct=${realSavedPct}%`,
    );
    assert.ok(
      compactMeta.savedPct >= 75,
      `${spec.member.role}/${spec.member.engine || "default"} auto savedPct=${compactMeta.savedPct}%`,
    );
  }

  // Verify L1 capability packs carry anti-hallucination & evidence rules
  const allPacksPrompt = compileRoleSystemPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "全面测试",
    compactMode: false,
  }).prompt;
  assert.match(allPacksPrompt, /真实 `console`\/`network`\/`screenshot` 实查结果为准/);
  assert.match(allPacksPrompt, /人工操作卡点实时监测纪律/);
  assert.match(allPacksPrompt, /汇报可用前须实查端口监听与响应/);
  assert.match(allPacksPrompt, /评论、CI 检查项、合并卡点与核准状态严格以平台实查回执为准/);
  assert.match(allPacksPrompt, /禁把静态阅读冒充实跑验证/);
  assert.match(allPacksPrompt, /禁虚报未执行操作/);
  assert.match(allPacksPrompt, /以当前代码事实为准并立即提交 `flag_memory`/);

  // Verify peer_review with external rules also keeps anti-laziness/anti-hallucination clause
  const extPeerLegacy = buildRoleSystemPrompt(
    BASE_CHAT,
    { id: "r_ext", role: "mr_review", engine: "agy", mrReviewMode: "peer_review", label: "MR评审" },
    {
      workspace: {
        name: "ext-ws",
        folders: ["/workspace/demo-repo"],
      },
      config: { legacyFullPrompt: true },
      pluginHost: {
        getPrimaryCodeReview: () => null,
        getCollabExtensions: () => [],
      },
    },
  );
  assert.match(extPeerLegacy, /严禁只看局部敷衍 LGTM/);
  assert.match(extPeerLegacy, /严禁将未跑验证冒充已通过/);
});

test("All 6 role variants enforce AI-full-execution, bold root-cause design, end-to-end autonomy, and discussion/execution boundaries", () => {
  const workspace = {
    name: "demo-workspace",
    folders: ["/workspace/demo-repo"],
    instructions: "遵循 ESM 规范。",
  };
  const maxLenChat = {
    ...BASE_CHAT,
    title: "超长协作群标题用于极限压力测试验证六类角色内核绝不突破七百字符红线".repeat(2),
  };

  const strategySpecs = [
    {
      member: { id: "s1", role: "moderator", label: "主管理" },
      l0MustMatch: [
        /统筹AI全执行/,
        /治本一步到位/,
        /禁人天折中/,
        /AI分钟\/小时估量/,
        /纯讨论给方案\+一键启动\(禁改码\)/,
        /研发→测试→修复→收口/,
        /禁步步反问/,
        /仅高危\/硬门禁\/缺凭据确认/,
        /reuseIdle:true/,
        /宣称派发必附合法group-actions，禁漏派\/截断/,
        /末尾```group-actions JSON\(无动作省\)/,
      ],
      compactExtraMatch: [/2\. 工作量评估与动态多角色分工：轻量用1研发/, /完工自检纪律：/],
      legacyMustMatch: [
        /AI 全执行与自主推进策略/,
        /架构治本、一步到位与合理并行拆解/,
        /AI 分钟\/小时级速度估量/,
        /讨论与执行边界/,
        /suggest_next_steps/,
        /不得每完成一步就停下来汇报或反问“要不要继续”/,
      ],
    },
    {
      member: { id: "s2", role: "dev", label: "研发·核心" },
      l0MustMatch: [
        /AI自主实现交付/,
        /治本一步到位/,
        /禁人天折中/,
        /AI分钟\/小时估量/,
        /纯讨论给方案\+估量\(禁改码\)/,
        /常规取舍直取最优解/,
        /禁步步反问/,
        /ownedPaths内关联缺口主动闭环验证/,
        /仅高危\/硬门禁\/缺凭据确认/,
      ],
      compactExtraMatch: [/完工自检纪律：/],
      legacyMustMatch: [
        /AI 全执行与自主推进策略/,
        /架构治本与综合最优工程方案/,
        /严禁步步反问/,
        /`ownedPaths` 内发现的关联缺口主动一并闭环修完验证/,
        /默认严格遵守合并前汇报确认门禁/,
        /仅当用户对本 MR 显式授权免确认直合且自动合并开启时/,
      ],
    },
    {
      member: { id: "s3", role: "qa", label: "测试·回归" },
      l0MustMatch: [
        /AI分钟\/小时级速度/,
        /彻底对抗回归与边界深挖/,
        /精准handoff研发驱动修复闭环/,
        /禁把缺陷甩给用户决定要不要修/,
        /仅高危\/硬门禁\/缺凭据确认/,
        /禁泛称研发/,
        /update_steps闭环/,
        /group-actions合法无截断/,
        /busy纠偏true/,
      ],
      compactExtraMatch: [/完工自检纪律：/],
      legacyMustMatch: [
        /AI 全执行与自主推进策略/,
        /AI 分钟\/小时级速度/,
        /驱动修复闭环/,
        /严禁把缺陷甩给用户决定要不要修/,
      ],
    },
    {
      member: { id: "s4", role: "mr_review", engine: "agy", mrReviewMode: "peer_review", label: "MR评审" },
      l0MustMatch: [
        /一次深度审透/,
        /直给治本根因与完整修法建议/,
        /禁浅尝辄止或分步试探追问/,
        /仅高危不可逆\/硬门禁\/缺凭据确认/,
      ],
      compactExtraMatch: [/完工自检纪律：/],
      legacyMustMatch: [
        /AI 全执行与自主推进策略/,
        /一次深度审透并直给治本根因与完整修法建议/,
        /不浅尝辄止或分步试探追问/,
      ],
    },
    {
      member: { id: "s5", role: "mr_review", engine: "mr_gateway", mrReviewMode: "author_gateway", label: "MR网关" },
      l0MustMatch: [
        /自主持续驱动研发修复复审闭环/,
        /禁中途无故停顿反问/,
        /严守合并前汇报确认门禁/,
        /未获确认禁直合/,
      ],
      compactExtraMatch: [/完工自检纪律：/],
      legacyMustMatch: [
        /AI 全执行与自主推进策略/,
        /自主持续驱动研发修复与复审闭环/,
        /不中途无故停顿反问/,
        /合并前汇报确认门禁/,
      ],
    },
    {
      member: { id: "s6", role: "custom", label: "架构顾问", roleTag: "架构师" },
      l0MustMatch: [
        /按AI执行标准一次交付完整彻底结果/,
        /治本一步到位/,
        /AI分钟\/小时级估量/,
        /纯讨论给完整方案\+估量\(禁改码\)/,
        /常规分支直取最优解推进禁步步反问/,
        /仅高危不可逆\/硬门禁\/缺凭据确认/,
      ],
      compactExtraMatch: [/完工自检纪律：/],
      legacyMustMatch: [
        /AI 全执行与自主推进策略/,
        /按 AI 执行标准一次交付完整彻底结果/,
        /常规分支直接按最优解推进禁步步反问/,
      ],
    },
  ];

  for (const spec of strategySpecs) {
    const l0 = buildRoleL0Kernel(BASE_CHAT, spec.member);
    const l0Max = buildRoleL0Kernel(maxLenChat, {
      ...spec.member,
      label: `${spec.member.label}·极长边界测试标签名验证`.repeat(3),
      roleTag: `${spec.member.roleTag || spec.member.role}·超长角色标签`.repeat(3),
    });

    assert.ok(l0.length <= 700, `${spec.member.role}/${spec.member.engine || "default"} L0=${l0.length}`);
    assert.ok(l0Max.length <= 700, `${spec.member.role}/${spec.member.engine || "default"} l0Max=${l0Max.length}`);
    for (const re of spec.l0MustMatch) {
      assert.match(l0, re, `L0 ${spec.member.role}/${spec.member.engine || "default"} missing ${re}`);
    }

    const legacy = buildRoleSystemPrompt(BASE_CHAT, spec.member, {
      workspace,
      config: { legacyFullPrompt: true },
    });
    for (const re of spec.legacyMustMatch) {
      assert.match(legacy, re, `legacy ${spec.member.role}/${spec.member.engine || "default"} missing ${re}`);
    }
    assert.match(legacy, /极度克制/);
    assert.match(legacy, /严禁做一步问一步或频繁弹窗打扰/);
    assert.match(legacy, /纯问答、评估或方案讨论只输出完整方案与 AI 估量（不擅自改码，并在末尾附 `suggest_next_steps` 提供一键落地启动）/);
    if (spec.member.role === "moderator") {
      assert.equal(l0.includes("【策略】AI全执行"), false, "moderator L0 must not repeat AI全执行 in strategy line");
    }

    const compactMeta = buildRoleSystemPrompt(BASE_CHAT, spec.member, {
      workspace,
      triggerPrompt: "处理常规工程任务",
      compactMode: true,
      returnMeta: true,
    });
    for (const re of spec.compactExtraMatch) {
      assert.match(compactMeta.prompt, re, `compact ${spec.member.role}/${spec.member.engine || "default"} missing ${re}`);
    }
    assert.ok(
      compactMeta.prompt.length < legacy.length * 0.35,
      `${spec.member.role}/${spec.member.engine || "default"} lenRatio=${(compactMeta.prompt.length / legacy.length).toFixed(3)}`,
    );
    const realSavedPct = Number(
      (((estimateTokenCount(legacy) - estimateTokenCount(compactMeta.prompt)) / estimateTokenCount(legacy)) * 100).toFixed(1),
    );
    assert.ok(realSavedPct >= 75, `${spec.member.role}/${spec.member.engine || "default"} realSavedPct=${realSavedPct}%`);
    assert.ok(compactMeta.savedPct >= 75, `${spec.member.role}/${spec.member.engine || "default"} autoSavedPct=${compactMeta.savedPct}%`);
  }

  // Verify MR_REVIEW L1 capability pack unifies merge confirmation gate wording
  const mrPackPrompt = compileRoleSystemPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "处理 MR 评审意见",
    compactMode: true,
  }).prompt;
  assert.match(mrPackPrompt, /核准全绿后遵守合并前汇报确认门禁/);
  assert.match(mrPackPrompt, /仅本 MR 显式授权免确认直合且自动合并开启时/);
});

test("LOCKED_USE L1 capability pack triggers accurately, avoids false positives, links with locked screen, and deduplicates incrementally", () => {
  // 1. Trigger prompts cover CLI/MCP/GUI/lock-screen/privacy-curtain/external-browser cues
  const positivePrompts = [
    "cua-driver 执行点击时提示 screen_locked",
    "检查 CGSSessionScreenIsLocked 并调用 WORKBENCH_LOCKED_USE_CTL",
    "排查 locked_use 策略与 lockedUse 状态同步",
    "当前 Mac 锁屏了，需要自动解锁并开启防窥隐私屏",
    "防窥屏和防窥遮罩为什么没亮起来",
    "请操控外部 Chrome 完成回归测试",
    "打开外部浏览器进行桌面操控与 GUI 自动化验证",
    "调用 launch_app 和 bring_to_front 切换目标窗口",
    "请帮我解锁当前 Mac 屏幕",
    "Mac 自动解锁功能为什么没生效",
  ];
  for (const prompt of positivePrompts) {
    const packs = detectNeededCapabilities({
      chat: BASE_CHAT,
      member: BASE_CHAT.members[1],
      triggerPrompt: prompt,
    });
    assert.equal(packs.has(CAPABILITY_PACKS.LOCKED_USE), true, `Expected locked_use for: ${prompt}`);
  }

  // 2. Plain Q&A, pure backend coding, and non-desktop "解锁" wording must NOT false-trigger
  const negativePrompts = [
    "Node 22 原生 ESM 和 CommonJS 的主要差异是什么？",
    "给 src/utils/date.mjs 补一个格式化函数并写单元测试",
    "实现 Redis 分布式锁的获取和解锁逻辑",
    "实现加锁和解锁逻辑",
    "帮玩家解锁新技能和关卡成就",
    "排查 Redis setnx 死锁后怎么解锁",
    "用户账号连续输错密码被锁定，后台怎么解锁用户",
    "MySQL 表被锁了，怎么解锁",
    "帮我看看 iOS 代码里指纹解锁的逻辑",
    "帮我写一个 React 表单组件，支持自动解锁编辑按钮",
    "优化 SQL 查询并排查 HTTP 500 报错",
    "打开 https://demo-chat.localhost 排查 console 报错并截屏",
  ];
  for (const prompt of negativePrompts) {
    const packs = detectNeededCapabilities({
      chat: BASE_CHAT,
      member: BASE_CHAT.members[1],
      triggerPrompt: prompt,
    });
    assert.equal(packs.has(CAPABILITY_PACKS.LOCKED_USE), false, `Unexpected locked_use for: ${prompt}`);
  }

  // 3. pluginHints containing WORKBENCH_LOCKED_USE_CTL or workbench_locked_use_ trigger pack
  const fromCtlHint = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[0],
    triggerPrompt: "继续当前任务",
    pluginHints: ["- 可调用 $WORKBENCH_LOCKED_USE_CTL status"],
  });
  assert.equal(fromCtlHint.has(CAPABILITY_PACKS.LOCKED_USE), true);

  const fromMcpHint = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "继续当前任务",
    pluginHints: ["- MCP: workbench_locked_use_acquire"],
  });
  assert.equal(fromMcpHint.has(CAPABILITY_PACKS.LOCKED_USE), true);

  // 4. lockedUseStatus linkage: only auto-injects when enabled=true && screenLocked=true && BROWSER pack active
  const linkedBoth = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "打开 https://demo-chat.localhost 检查页面截屏",
    lockedUseStatus: { enabled: true, screenLocked: true },
  });
  assert.equal(linkedBoth.has(CAPABILITY_PACKS.BROWSER), true);
  assert.equal(linkedBoth.has(CAPABILITY_PACKS.LOCKED_USE), true);

  const disabledStatus = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "打开 https://demo-chat.localhost 检查页面截屏",
    lockedUseStatus: { enabled: false, screenLocked: true },
  });
  assert.equal(disabledStatus.has(CAPABILITY_PACKS.BROWSER), true);
  assert.equal(disabledStatus.has(CAPABILITY_PACKS.LOCKED_USE), false);

  const unlockedStatus = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "打开 https://demo-chat.localhost 检查页面截屏",
    lockedUseStatus: { enabled: true, screenLocked: false },
  });
  assert.equal(unlockedStatus.has(CAPABILITY_PACKS.BROWSER), true);
  assert.equal(unlockedStatus.has(CAPABILITY_PACKS.LOCKED_USE), false);

  const noBrowserStatus = detectNeededCapabilities({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[1],
    triggerPrompt: "给 src/math.mjs 补充单元测试",
    lockedUseStatus: { enabled: true, screenLocked: true },
  });
  assert.equal(noBrowserStatus.has(CAPABILITY_PACKS.BROWSER), false);
  assert.equal(noBrowserStatus.has(CAPABILITY_PACKS.LOCKED_USE), false);

  // 5. Full pack rendering & incremental injection deduplication across moderator and sub-role
  for (const member of [BASE_CHAT.members[0], BASE_CHAT.members[1]]) {
    const compiled = compileRoleSystemPrompt({
      chat: BASE_CHAT,
      member,
      triggerPrompt: "打开 https://demo-chat.localhost 截屏验证",
      lockedUseStatus: { enabled: true, screenLocked: true },
    });
    assert.ok(compiled.newlyInjectedPacks.includes(CAPABILITY_PACKS.LOCKED_USE));
    assert.match(compiled.prompt, /【L1 能力包 · 锁屏受控解锁与隐私屏】/);
    assert.match(compiled.prompt, /\$WORKBENCH_LOCKED_USE_CTL/);
    assert.match(compiled.prompt, /acquire --reason/);
    assert.match(compiled.prompt, /release \[--reason/);
    assert.match(compiled.prompt, /workbench_locked_use_status/);
    assert.match(compiled.prompt, /workbench_locked_use_acquire/);
    assert.match(compiled.prompt, /workbench_locked_use_release/);
    assert.match(compiled.prompt, /autoUnlockForAgentGui=true/);
    assert.match(compiled.prompt, /HUMAN_TAKEOVER_COOLDOWN/);
    assert.match(compiled.prompt, /AUTO_UNLOCK_SUPPRESSED/);
    assert.match(compiled.prompt, /LOCKED_USE_DISABLED/);
    assert.match(compiled.prompt, /AGENT_GUI_UNLOCK_DISABLED/);
    assert.match(compiled.prompt, /READONLY_FORBIDDEN/);
    assert.match(compiled.prompt, /login\.keychain-db/);
    assert.match(compiled.prompt, /alreadyUnlockedByUser:true/);

    // Second turn must NOT re-inject locked_use
    const injected = new Set(compiled.newlyInjectedPacks);
    const incAgain = compileIncrementalCapabilityPrompt({
      chat: BASE_CHAT,
      member,
      triggerPrompt: "继续处理锁屏与外部 Chrome 操控",
      injectedPacks: injected,
      lockedUseStatus: { enabled: true, screenLocked: true },
    });
    assert.equal(incAgain.prompt, "");
    assert.deepEqual(incAgain.newlyInjectedPacks, []);
  }

  // Warm session transitions from unlocked to locked -> incrementally injects locked_use once
  const warmInjected = new Set([CAPABILITY_PACKS.BROWSER, CAPABILITY_PACKS.PREVIEW]);
  const incLocked = compileIncrementalCapabilityPrompt({
    chat: BASE_CHAT,
    member: BASE_CHAT.members[2],
    triggerPrompt: "继续验收页面截屏",
    injectedPacks: warmInjected,
    lockedUseStatus: { enabled: true, screenLocked: true },
  });
  assert.deepEqual(incLocked.newlyInjectedPacks, [CAPABILITY_PACKS.LOCKED_USE]);
  assert.match(incLocked.prompt, /【L1 能力包 · 锁屏受控解锁与隐私屏】/);
});
