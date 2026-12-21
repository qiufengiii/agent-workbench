/**
 * Fast-path task tier classifier and opt-in model tiering resolver.
 *
 * Goals:
 * - Route trivial Q&A / status lookups directly with zero orchestration overhead,
 *   skipping pre-turn git checkpoints. Moderator answers skip redundant wrap-up,
 *   while dispatched worker turns always reflow back to moderator unless opted out.
 * - Direct single-owner tasks cleanly while keeping full checkpoint safety for writes.
 * - Escalate complex parallel refactors and deep PR/MR reviews to deep reasoning.
 * - Never override user-locked `member.model` or activate when `autoModelTiering` is off.
 */

export const TASK_TIERS = Object.freeze({
  TRIVIAL_QA: "trivial_qa",
  SINGLE_ACTION: "single_action",
  COMPLEX_PARALLEL: "complex_parallel",
  MR_REVIEW: "mr_review",
});

export const MODEL_TIERS = Object.freeze({
  FAST: "fast",
  BALANCED: "balanced",
  DEEP: "deep",
});

export const DEFAULT_PROVIDER_MODEL_TIERS = Object.freeze({
  agy: Object.freeze({
    fast: Object.freeze({ model: "gemini-2.5-flash", effort: "low" }),
    balanced: Object.freeze({ model: "claude-sonnet-4-5", effort: "medium" }),
    deep: Object.freeze({ model: "gemini-2.5-pro", effort: "high" }),
  }),
  claude: Object.freeze({
    fast: Object.freeze({ model: "haiku", effort: "low" }),
    balanced: Object.freeze({ model: "sonnet", effort: "medium" }),
    deep: Object.freeze({ model: "opus", effort: "high" }),
  }),
  codex: Object.freeze({
    fast: Object.freeze({ model: "o4-mini", effort: "low" }),
    balanced: Object.freeze({ model: "gpt-5", effort: "medium" }),
    deep: Object.freeze({ model: "gpt-5-codex", effort: "high" }),
  }),
});

const VALID_EFFORTS = new Set([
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

const MR_REVIEW_PROMPT_RE =
  /(?:github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|merge_requests\/\d+|mrId=\d+|\b(?:mr_review|peer_review|author_gateway|mr_control|mr_merged)\b|(?:评审|审查|review|核准|合入|合并)\s*(?:一下|下)?\s*(?:这个|该|当前)?\s*(?:pr|mr|pull[\s_-]?request|merge[\s_-]?request|!\d+|#\d+)|(?:这个|该|当前|根据)?\s*(?:pr|mr)(?:\s*[!#]?\d+)?\s*(?:的)?\s*(?:diff|评审|审查|意见|评论|阻塞|卡点|核准|合并|状态))/i;

const COMPLEX_PARALLEL_PROMPT_RE =
  /(?:\[并行分工批次\]|架构(?:优化|设计|重构|升级|改造)|全面(?:优化|重构|改造|升级)|重新优化.{0,12}(?:代码|架构)|系统性(?:重构|优化|改造)|端到端(?:重构|改造|搭建|实现)|前后端(?:联调|并行|协同|改造)|跨模块|多模块|并行(?:开发|研发|改造|拆解|执行|验证|实现)|分阶段(?:改造|实施|推进|总装)|全量(?:迁移|替换|改造)|从零(?:搭建|实现|构建)|完整(?:实现|重构)|设计并实现|降低\s*token|全栈|multi[- ]?(?:module|agent|service|repo)|architect(?:ure)?\s+(?:refactor|redesign|overhaul)|parallel\s+(?:dev|work|tasks|execution)|end[- ]to[- ]end\s+(?:refactor|redesign|implementation))/i;

const WRITE_OR_EXEC_ACTION_RE =
  /(?:修改|改动|改一下|改下|修复|修一下|修个|修下|新增|新建|创建|添加|加上|补一个|补齐|补写|删除|移除|去掉|实现|编写|写一个|写个|重构|优化代码|升级(?:一下|下|到|依赖|版本)|迁移(?:一下|下|到|至|代码|数据|脚本)|接入(?:一下|下|到|新)?|集成(?:一下|下|到|进)|安装(?:一下|下|依赖|包)?|配置(?:一下|下|一个)|(?:运行|跑一下|跑下|执行|做一下|补|写)(?:个|一下|下)?(?:单测|测试|用例|构建|检查|脚本|命令)|排查|调试|debug|构建打包|打包发布|发布(?:一下|下|到|构建版|新版本|上线)|执行发布|统一发布|部署(?:一下|下|到)|提交代码|推送|合入|合并|打开(?:浏览器|页面|网页|链接)|截屏|截图|定时任务|提醒我|git\s+(?:commit|push|checkout|merge|rebase|cherry-pick|reset)|\b(?:fix|implement|refactor|deploy|commit|push|merge|delete|remove)\b|\b(?:add|create|edit|update|modify|write)\s+(?:a\s+|an\s+|the\s+)?(?:file|code|test|tests|unit\s+test|function|module|script|endpoint|feature|class|component|config)\b|\b(?:run|execute)\s+(?:the\s+)?(?:test|tests|build|lint|script|command|npm|pnpm|yarn|node)\b|open\s+browser|screenshot)/i;

const READONLY_EXPLORE_ONLY_RE =
  /(?:只读|看一下|看看|查一下|查下|读一下|读下|分析一下|分析下|检查一下|检查下|列出|搜一下|搜索|统计|查看|inspect|read|check|list|search|analyze|explain|summarize|status)/i;

const TRIVIAL_QA_CUE_RE =
  /(?:^(?:你好|您好|hi|hello|hey|在吗|谢谢|感谢|多谢|好的|收到|明白|了解|ok|okay|thanks|thx)\b|[？?]\s*$|^(?:什么|为啥|为什么|怎么|如何|是否|能不能|可不可以|区别|对比|解释|介绍|说明|总结|概述|当前进度|现在进度|进度如何|what|why|how|when|where|who|which|explain|describe|summarize|difference|compare|status)\b|(?:是什么|有什么区别|什么意思|怎么理解|原理是什么|进度如何|完成了吗|进展怎样))/i;

const FILE_OR_CODE_REF_RE =
  /(?:(?:src|test|docs|scripts|packages|apps)\/[\w.-]+|\b[\w-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|swift|css|html|json|yaml|yml|sh|sql)\b)/i;

const MULTI_STEP_LIST_RE = /(?:^|\n)\s*(?:\d+[.、)]|[-*•])\s+\S+/g;

function normalizeRole(role) {
  return String(role || "").trim().toLowerCase() || "custom";
}

function normalizeProvider(provider) {
  const clean = String(provider || "").trim().toLowerCase();
  if (clean === "claude" || clean === "codex" || clean === "agy") return clean;
  return clean || "agy";
}

function normalizeEffortLocal(effort) {
  const clean = String(effort || "").trim().toLowerCase();
  return VALID_EFFORTS.has(clean) ? clean : "";
}

function isReadonlyMode(chat, member) {
  const mMode = String(member?.permissionMode || "").trim().toLowerCase();
  const cMode = String(chat?.permissionMode || "").trim().toLowerCase();
  if (mMode === "readonly" || cMode === "readonly") return true;
  const role = normalizeRole(member?.role);
  if ((role === "mr_review" || role === "code_review") && member?.engine === "agy" && !mMode) {
    return true;
  }
  return false;
}

/**
 * Deterministically classify an incoming turn / task into a routing tier
 * with fast-path, pre-turn checkpoint, wrap-up, model tier, and effort hints.
 *
 * @param {object} params
 * @returns {{
 *   tier: 'trivial_qa' | 'single_action' | 'complex_parallel' | 'mr_review',
 *   fastPathDirect: boolean,
 *   skipPreTurnCheckpoint: boolean,
 *   skipModeratorWrapup: boolean,
 *   suggestedModelTier: 'fast' | 'balanced' | 'deep',
 *   suggestedEffort: 'low' | 'medium' | 'high',
 *   reason: string
 * }}
 */
export function classifyTaskTier({
  prompt = "",
  chat = null,
  member = null,
  attachments = [],
  mentionedMembers = [],
} = {}) {
  const text = String(prompt ?? "").trim();
  const role = normalizeRole(member?.role);
  const safeAttachments = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  const safeMentions = Array.isArray(mentionedMembers) ? mentionedMembers.filter(Boolean) : [];
  const readonly = isReadonlyMode(chat, member);
  const autoExternalReply = Boolean(chat?.linkedSession?.autoReplyOnComplete);

  const hasMrMention = safeMentions.some((m) => {
    const r = normalizeRole(m?.role);
    return r === "mr_review" || r === "code_review";
  });
  const isMrRole = role === "mr_review" || role === "code_review";
  const hasMrPromptCue = Boolean(text && MR_REVIEW_PROMPT_RE.test(text));
  const hasWriteOrExec = Boolean(text && WRITE_OR_EXEC_ACTION_RE.test(text));

  // 1. MR Review tier
  if (isMrRole || hasMrMention || hasMrPromptCue) {
    const isGateway = isMrRole && member?.engine === "mr_gateway";
    const isDevFixingMr = role === "dev" && hasWriteOrExec && !readonly;
    return {
      tier: TASK_TIERS.MR_REVIEW,
      fastPathDirect: Boolean(isMrRole || hasMrMention),
      skipPreTurnCheckpoint: isDevFixingMr ? false : true,
      skipModeratorWrapup: false,
      suggestedModelTier: isGateway ? MODEL_TIERS.FAST : MODEL_TIERS.DEEP,
      suggestedEffort: isGateway ? "low" : "high",
      reason: isMrRole
        ? `MR 评审角色 (${isGateway ? "author_gateway" : "peer_review"})`
        : hasMrMention
          ? "已直接点名 MR 评审成员"
          : "命中 PR/MR 评审或合入指令",
    };
  }

  // 2. Complex Parallel tier
  const bulletMatches = text ? text.match(MULTI_STEP_LIST_RE) || [] : [];
  const hasMultiStepPlan = bulletMatches.length >= 3 && hasWriteOrExec;
  const hasComplexKeyword = Boolean(text && COMPLEX_PARALLEL_PROMPT_RE.test(text));
  const hasMultiDomainLongPrompt =
    text.length >= 260 &&
    hasWriteOrExec &&
    /(?:前端|后端|协议|测试|单测|架构|模块|引擎|渲染|同步|接口|迁移|重构)/i.test(text);
  const isMultiMention = safeMentions.length >= 2;
  const isBatchDispatchTurn = Boolean(text && /\[并行分工批次\]/.test(text));

  if (isMultiMention || isBatchDispatchTurn || hasComplexKeyword || hasMultiStepPlan || hasMultiDomainLongPrompt) {
    let reason = "命中复杂重构/多模块并行特征";
    if (isMultiMention) reason = `同时点名 ${safeMentions.length} 个成员协同`;
    else if (isBatchDispatchTurn) reason = "处于并行分工批次执行";
    else if (hasMultiStepPlan) reason = `包含 ${bulletMatches.length} 项多步骤实现清单`;
    else if (hasMultiDomainLongPrompt) reason = "长文本跨领域工程改造任务";

    return {
      tier: TASK_TIERS.COMPLEX_PARALLEL,
      fastPathDirect: false,
      skipPreTurnCheckpoint: readonly,
      skipModeratorWrapup: false,
      suggestedModelTier: MODEL_TIERS.DEEP,
      suggestedEffort: "high",
      reason,
    };
  }

  // 3. Trivial Q&A / status lookup tier (strictly guarded against write/exec intents)
  const hasFileRef = Boolean(text && FILE_OR_CODE_REF_RE.test(text));
  const isShortPureQuestion =
    !hasWriteOrExec &&
    safeAttachments.length === 0 &&
    safeMentions.length <= 1 &&
    (text.length === 0 ||
      (text.length <= 180 && TRIVIAL_QA_CUE_RE.test(text)) ||
      (text.length <= 60 && !hasFileRef));

  if (isShortPureQuestion) {
    return {
      tier: TASK_TIERS.TRIVIAL_QA,
      fastPathDirect: true,
      skipPreTurnCheckpoint: true,
      skipModeratorWrapup: role === "moderator" && !autoExternalReply,
      suggestedModelTier: MODEL_TIERS.FAST,
      suggestedEffort: "low",
      reason: text.length === 0 ? "空指令快速直通" : "轻量问答/状态查询，无代码修改或重执行动作",
    };
  }

  // 4. Default: Single Action tier
  const isDirectToWorker =
    (role !== "moderator" && Boolean(member?.role)) ||
    safeMentions.length === 1;
  const isReadonlyLookupAction =
    readonly ||
    (!hasWriteOrExec && Boolean(text && READONLY_EXPLORE_ONLY_RE.test(text)));

  return {
    tier: TASK_TIERS.SINGLE_ACTION,
    fastPathDirect: isDirectToWorker,
    skipPreTurnCheckpoint: isReadonlyLookupAction,
    skipModeratorWrapup: false,
    suggestedModelTier: MODEL_TIERS.BALANCED,
    suggestedEffort: "medium",
    reason: isReadonlyLookupAction
      ? "单点只读排查/分析任务，可跳过写前快照"
      : isDirectToWorker
        ? "单点明确执行任务，直达目标角色"
        : "常规单点工程任务",
  };
}

function isAutoModelTieringEnabled(config) {
  if (!config || typeof config !== "object") return false;
  if (config.autoModelTiering === true) return true;
  if (config.autoModelTiering && typeof config.autoModelTiering === "object" && config.autoModelTiering.enabled === true) {
    return true;
  }
  if (config.collab && typeof config.collab === "object") {
    if (config.collab.autoModelTiering === true) return true;
    if (
      config.collab.autoModelTiering &&
      typeof config.collab.autoModelTiering === "object" &&
      config.collab.autoModelTiering.enabled === true
    ) {
      return true;
    }
  }
  return false;
}

function resolveModelTierForRoleAndTask(role, tier, member) {
  const cleanRole = normalizeRole(role || member?.role);
  const cleanTier = String(tier || "").trim().toLowerCase();

  // Direct model-tier input support ('fast' | 'balanced' | 'deep')
  if (cleanTier === MODEL_TIERS.FAST) return MODEL_TIERS.FAST;
  if (cleanTier === MODEL_TIERS.BALANCED) {
    return cleanRole === "moderator" ? MODEL_TIERS.BALANCED : MODEL_TIERS.BALANCED;
  }
  if (cleanTier === MODEL_TIERS.DEEP) {
    return MODEL_TIERS.DEEP;
  }

  // Task-tier input mapping
  if (cleanTier === TASK_TIERS.TRIVIAL_QA) {
    return MODEL_TIERS.FAST;
  }

  if (cleanRole === "moderator") {
    if (cleanTier === TASK_TIERS.SINGLE_ACTION || !cleanTier) {
      return MODEL_TIERS.FAST;
    }
    // Complex parallel orchestration or MR coordination uses balanced model
    return MODEL_TIERS.BALANCED;
  }

  if (cleanRole === "mr_review" || cleanRole === "code_review") {
    if (member?.engine === "mr_gateway") return MODEL_TIERS.FAST;
    return MODEL_TIERS.DEEP;
  }

  // Execution roles (dev, qa, custom)
  if (cleanTier === TASK_TIERS.COMPLEX_PARALLEL || cleanTier === TASK_TIERS.MR_REVIEW) {
    return MODEL_TIERS.DEEP;
  }
  return MODEL_TIERS.BALANCED;
}

function extractCustomTierEntry(config, provider, modelTier) {
  const containers = [
    config?.autoModelTiering?.tiers,
    config?.collab?.autoModelTiering?.tiers,
    config?.modelTiers,
    config?.collab?.modelTiers,
  ].filter((c) => c && typeof c === "object");

  for (const box of containers) {
    const providerScoped = box[provider];
    const candidate =
      providerScoped && typeof providerScoped === "object" && providerScoped[modelTier] !== undefined
        ? providerScoped[modelTier]
        : box[modelTier];
    if (typeof candidate === "string" && candidate.trim()) {
      return { model: candidate.trim(), effort: "" };
    }
    if (candidate && typeof candidate === "object") {
      const m = String(candidate.model || "").trim();
      const e = normalizeEffortLocal(candidate.effort || "");
      if (m || e) return { model: m, effort: e };
    }
  }
  return null;
}

function resolveFallbackBaselineModel(config, role, provider) {
  const cleanRole = normalizeRole(role);
  const providerItem = config?.providers?.items?.[provider];
  if (providerItem?.defaultModel && String(providerItem.defaultModel).trim()) {
    return String(providerItem.defaultModel).trim();
  }
  if (cleanRole === "moderator" && config?.collab?.moderatorModel) {
    return String(config.collab.moderatorModel).trim();
  }
  if (cleanRole !== "moderator" && config?.collab?.roleModel) {
    return String(config.collab.roleModel).trim();
  }
  if (config?.agent?.model) {
    return String(config.agent.model).trim();
  }
  const preset = DEFAULT_PROVIDER_MODEL_TIERS[provider] || DEFAULT_PROVIDER_MODEL_TIERS.agy;
  return preset.balanced.model;
}

/**
 * Resolve tiered model & effort configuration.
 *
 * Strictly applies tiering ONLY when `config.autoModelTiering` is enabled AND
 * the user has NOT explicitly locked `member.model`. Never overrides a user-selected model.
 *
 * @param {object} config
 * @param {{ role?: string, tier?: string, member?: object, provider?: string }} [options]
 * @returns {{ model: string, effort: string, applied: boolean, tier: 'fast' | 'balanced' | 'deep' }}
 */
export function resolveTieredModelConfig(
  config = {},
  { role = "", tier = TASK_TIERS.SINGLE_ACTION, member = null, provider = "" } = {},
) {
  const effectiveRole = normalizeRole(role || member?.role);
  const effectiveProvider = normalizeProvider(
    provider || member?.provider || config?.providers?.defaultProvider || config?.agent?.provider || "agy",
  );
  const modelTier = resolveModelTierForRoleAndTask(effectiveRole, tier, member);
  const lockedModel = String(member?.model || "").trim();
  const lockedEffort = normalizeEffortLocal(member?.effort || "");

  // Guard 1: Never override user-explicitly specified or locked member.model
  if (lockedModel || member?.modelLocked === true) {
    return {
      model: lockedModel || resolveFallbackBaselineModel(config, effectiveRole, effectiveProvider),
      effort: lockedEffort,
      applied: false,
      tier: modelTier,
    };
  }

  // Guard 2: Only apply when autoModelTiering is explicitly enabled
  if (!isAutoModelTieringEnabled(config)) {
    return {
      model: resolveFallbackBaselineModel(config, effectiveRole, effectiveProvider),
      effort: lockedEffort,
      applied: false,
      tier: modelTier,
    };
  }

  const presetTable = DEFAULT_PROVIDER_MODEL_TIERS[effectiveProvider] || DEFAULT_PROVIDER_MODEL_TIERS.agy;
  const preset = presetTable[modelTier] || presetTable.balanced;
  const custom = extractCustomTierEntry(config, effectiveProvider, modelTier);

  const model = custom?.model || preset.model;
  // Preserve explicit user effort if set on member; otherwise use custom or tiered preset effort
  const effort = lockedEffort || custom?.effort || preset.effort;

  return {
    model,
    effort,
    applied: true,
    tier: modelTier,
  };
}
