/**
 * Layered on-demand prompt compiler for collaborative agent chats.
 *
 * Architecture:
 * - L0 Core Kernel (<= 700 chars per role): minimal identity, core discipline,
 *   essential group-actions syntax, completion guard, and a single-line L1 index.
 * - L1 Capability Packs (zero-LLM deterministic detection): injected strictly
 *   on demand when triggered and never duplicated within the same session.
 */

import {
  AUTOMATION_TRIGGER_RE,
  BROWSER_TRIGGER_RE,
  CAPABILITY_INDEX_LINE,
  CAPABILITY_PACKS,
  CAPABILITY_PACK_ORDER,
  EXTERNAL_REPLY_TRIGGER_RE,
  LOCKED_USE_TRIGGER_RE,
  MEMORY_TRIGGER_RE,
  MR_REVIEW_TRIGGER_RE,
  PREVIEW_TRIGGER_RE,
  QA_UI_BROWSER_TRIGGER_RE,
  VALID_PACK_SET,
  WORKTREE_MR_TRIGGER_RE,
  buildPreviewPolicyLine,
  renderCapabilityPack,
} from "./capability-packs.mjs";

export { CAPABILITY_PACKS, CAPABILITY_PACK_ORDER, buildPreviewPolicyLine };

const VALID_PERMISSION_MODES = new Set(["readonly", "safe_auto", "full_auto"]);

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef]/;
const ASCII_WORD_RE = /[A-Za-z0-9_]/;

/**
 * Deterministic mixed CJK/English/code token estimator.
 * Designed for reproducible before/after prompt size quantification without
 * external tokenizer dependencies.
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokenCount(text) {
  const str = String(text ?? "");
  if (!str) return 0;

  let tokens = 0;
  let i = 0;
  const len = str.length;

  while (i < len) {
    const ch = str[i];

    // Newlines
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && i + 1 < len && str[i + 1] === "\n") i += 1;
      tokens += 0.5;
      i += 1;
      continue;
    }

    // Horizontal whitespace runs
    if (ch === " " || ch === "\t") {
      let run = 0;
      while (i < len && (str[i] === " " || str[i] === "\t")) {
        run += 1;
        i += 1;
      }
      if (run > 1) tokens += Math.ceil(run / 4) * 0.4;
      continue;
    }

    // ASCII alphanumeric/identifier runs (~4 chars per token)
    if (ASCII_WORD_RE.test(ch)) {
      let run = 0;
      while (i < len && ASCII_WORD_RE.test(str[i])) {
        run += 1;
        i += 1;
      }
      tokens += Math.max(1, Math.ceil(run / 4));
      continue;
    }

    // CJK ideographs (~1.5 chars per token in modern BPE tokenizers)
    if (CJK_CHAR_RE.test(ch)) {
      let run = 0;
      while (i < len && CJK_CHAR_RE.test(str[i])) {
        run += 1;
        i += 1;
      }
      tokens += run * 0.68;
      continue;
    }

    // CJK / full-width punctuation
    if (CJK_PUNCT_RE.test(ch)) {
      tokens += 0.75;
      i += 1;
      continue;
    }

    // ASCII punctuation & code symbols (JSON/Markdown structural chars)
    const code = str.charCodeAt(i);
    if (code >= 33 && code <= 126) {
      let run = 0;
      while (i < len) {
        const c = str.charCodeAt(i);
        if (c >= 33 && c <= 126 && !ASCII_WORD_RE.test(str[i])) {
          run += 1;
          i += 1;
        } else {
          break;
        }
      }
      tokens += Math.max(0.6, run * 0.65);
      continue;
    }

    // Surrogate pairs / emoji / other Unicode symbols
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      tokens += 1.8;
      i += 2;
      continue;
    }
    tokens += 1.1;
    i += 1;
  }

  return Math.max(1, Math.round(tokens));
}

function normalizePermissionModeLocal(raw, fallback = "full_auto") {
  const clean = String(raw || "").trim().toLowerCase();
  if (VALID_PERMISSION_MODES.has(clean)) return clean;
  return VALID_PERMISSION_MODES.has(fallback) ? fallback : "full_auto";
}

function toPackSet(injectedPacks) {
  const out = new Set();
  if (!injectedPacks) return out;
  const iterable = injectedPacks instanceof Set ? injectedPacks : Array.isArray(injectedPacks) ? injectedPacks : [];
  for (const item of iterable) {
    const key = String(item || "").trim().toLowerCase();
    if (VALID_PACK_SET.has(key)) out.add(key);
  }
  return out;
}

function normalizeStringList(value) {
  if (!value) return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? "").trim()).filter(Boolean);
  }
  return [];
}

function hasRetrievedMemories(retrievedMemories) {
  if (!retrievedMemories) return false;
  if (Array.isArray(retrievedMemories)) return retrievedMemories.length > 0;
  if (typeof retrievedMemories === "string") return Boolean(retrievedMemories.trim());
  if (typeof retrievedMemories === "object") {
    if (typeof retrievedMemories.promptText === "string" && retrievedMemories.promptText.trim()) return true;
    if (Array.isArray(retrievedMemories.selected) && retrievedMemories.selected.length > 0) return true;
    if (Array.isArray(retrievedMemories.workflowIndex) && retrievedMemories.workflowIndex.length > 0) return true;
    if (Array.isArray(retrievedMemories.injectedIds) && retrievedMemories.injectedIds.length > 0) return true;
  }
  return false;
}

/**
 * Zero-LLM deterministic detection of required L1 capability packs.
 *
 * @param {object} params
 * @returns {Set<string>}
 */
export function detectNeededCapabilities({
  chat = {},
  member = {},
  triggerPrompt = "",
  workspace = null,
  activeWatches = [],
  retrievedMemories = null,
  pluginHints = null,
  lockedUseStatus = null,
} = {}) {
  const needed = new Set();
  const promptText = String(triggerPrompt || "").trim();
  const role = String(member?.role || "").trim().toLowerCase();
  const reviewMode = String(member?.mrReviewMode || "").trim().toLowerCase();
  const isMrRole = role === "mr_review" || role === "code_review";
  const isPeerReview = isMrRole && (member?.engine === "agy" || reviewMode === "peer_review" || Boolean(member?.peerMr));

  const watches = Array.isArray(activeWatches)
    ? activeWatches.filter(Boolean)
    : Array.isArray(chat?.activeWatches)
      ? chat.activeWatches.filter(Boolean)
      : [];

  // 1. Browser capability
  const browserFromWatches = watches.length > 0;
  const browserFromPrompt = Boolean(promptText && BROWSER_TRIGGER_RE.test(promptText));
  const browserFromQaUi = role === "qa" && Boolean(promptText && QA_UI_BROWSER_TRIGGER_RE.test(promptText));
  if (browserFromWatches || browserFromPrompt || browserFromQaUi) {
    needed.add(CAPABILITY_PACKS.BROWSER);
  }

  // 2. Preview capability
  const previewFromPrompt = Boolean(promptText && PREVIEW_TRIGGER_RE.test(promptText));
  const previewFromBrowserLocal =
    needed.has(CAPABILITY_PACKS.BROWSER) &&
    Boolean(chat?.previewDomain) &&
    (!promptText || !/https?:\/\/(?!.*(?:\.localhost\b|127\.0\.0\.1|localhost\b))/i.test(promptText) || /本地|预览|preview|\.localhost/i.test(promptText));
  const previewFromWorkspaceHint =
    Boolean(workspace?.defaultPreviewCommand) &&
    Boolean(promptText && /(?:启动|运行|预览|验收|页面|frontend|web\s*app)/i.test(promptText));
  if (previewFromPrompt || previewFromBrowserLocal || previewFromWorkspaceHint) {
    needed.add(CAPABILITY_PACKS.PREVIEW);
  }

  // 3. MR Review capability
  const hasMrMemberInChat =
    Array.isArray(chat?.members) &&
    chat.members.some((m) => m && (m.role === "mr_review" || m.role === "code_review"));
  const mrFromMember = isMrRole || Boolean(member?.mr?.mrId || member?.peerMr?.mrId);
  const mrFromChat = hasMrMemberInChat && (role === "moderator" || role === "dev");
  const mrFromPrompt = Boolean(promptText && MR_REVIEW_TRIGGER_RE.test(promptText));
  if (mrFromMember || mrFromChat || mrFromPrompt) {
    needed.add(CAPABILITY_PACKS.MR_REVIEW);
  }

  // 4. Isolated MR Worktree capability
  const worktreeFromPrompt = Boolean(promptText && WORKTREE_MR_TRIGGER_RE.test(promptText));
  if (isPeerReview || worktreeFromPrompt) {
    needed.add(CAPABILITY_PACKS.WORKTREE_MR);
  }

  // 5. Automation / Scheduling capability
  if (promptText && AUTOMATION_TRIGGER_RE.test(promptText)) {
    needed.add(CAPABILITY_PACKS.AUTOMATION);
  }

  // 6. External session reply capability
  const hasLinkedExternal = Boolean(chat?.linkedSession?.sessionId || member?.peerMr?.replySessionId);
  const canExternalReplyByRole = role === "moderator" || isMrRole;
  const externalFromPrompt = Boolean(promptText && EXTERNAL_REPLY_TRIGGER_RE.test(promptText));
  if ((hasLinkedExternal && canExternalReplyByRole) || externalFromPrompt) {
    needed.add(CAPABILITY_PACKS.EXTERNAL_REPLY);
  }

  // 7. Memory & Cross-Chat Lookup capability
  const memoryFromRetrieved = hasRetrievedMemories(retrievedMemories);
  const memoryFromChat = Array.isArray(chat?.injectedMemories) && chat.injectedMemories.length > 0;
  const memoryFromPrompt = Boolean(promptText && MEMORY_TRIGGER_RE.test(promptText));
  if (memoryFromRetrieved || memoryFromChat || memoryFromPrompt) {
    needed.add(CAPABILITY_PACKS.MEMORY_TOOLS);
  }

  // Optional pluginHints explicit capability cues
  const hintTexts = normalizeStringList(pluginHints);
  const joinedHints = hintTexts.length > 0 ? hintTexts.join("\n") : "";
  if (joinedHints) {
    if (/\b(?:mr_control|mr_merged)\b/.test(joinedHints)) needed.add(CAPABILITY_PACKS.MR_REVIEW);
    if (/\bprepare_mr_worktree\b/.test(joinedHints)) needed.add(CAPABILITY_PACKS.WORKTREE_MR);
    if (/\bsend_external_reply\b/.test(joinedHints) && (canExternalReplyByRole || hasLinkedExternal)) {
      needed.add(CAPABILITY_PACKS.EXTERNAL_REPLY);
    }
    if (/\b(?:browser_watch|browser_open)\b/.test(joinedHints)) needed.add(CAPABILITY_PACKS.BROWSER);
    if (/\b(?:bind_preview_port|start_preview_server)\b/.test(joinedHints)) needed.add(CAPABILITY_PACKS.PREVIEW);
    if (/\bcreate_automation\b/.test(joinedHints)) needed.add(CAPABILITY_PACKS.AUTOMATION);
    if (/\b(?:search_memory|read_memory|save_memory|flag_memory|lookup_chat)\b/.test(joinedHints)) {
      needed.add(CAPABILITY_PACKS.MEMORY_TOOLS);
    }
  }

  // 8. Locked Use controlled unlock & privacy curtain capability
  const lockedUseFromPrompt = Boolean(promptText && LOCKED_USE_TRIGGER_RE.test(promptText));
  const lockedUseFromHints = Boolean(joinedHints && /WORKBENCH_LOCKED_USE_CTL|workbench_locked_use_/.test(joinedHints));
  const lockedUseFromStatus =
    lockedUseStatus?.enabled === true &&
    lockedUseStatus?.screenLocked === true &&
    needed.has(CAPABILITY_PACKS.BROWSER);
  if (lockedUseFromPrompt || lockedUseFromHints || lockedUseFromStatus) {
    needed.add(CAPABILITY_PACKS.LOCKED_USE);
  }

  return needed;
}

/**
 * Build the ultra-compact L0 kernel prompt for a given role.
 * Strictly kept <= 700 chars for every role (moderator/dev/qa/mr_review/custom).
 *
 * @param {object} chat
 * @param {object} member
 * @returns {string}
 */
export function buildRoleL0Kernel(chat = {}, member = {}) {
  const title = String(chat?.title || "协作对话").trim().slice(0, 48);
  const label = String(member?.label || member?.role || "助手").trim().slice(0, 32);
  const role = String(member?.role || "custom").trim().toLowerCase();
  const roleTag = String(
    member?.roleTag || (role === "mr_review" || role === "code_review" ? "MR 评审" : "自定义角色"),
  )
    .trim()
    .slice(0, 20);

  if (role === "moderator") {
    return [
      `你是「${title}」主管理（${label}），统筹AI全执行。`,
      "【策略】治本一步到位、禁人天折中，按AI分钟/小时估量；纯讨论给方案+一键启动(禁改码)；落地自主推研发→测试→修复→收口，禁步步反问，仅高危/硬门禁/缺凭据确认。",
      "【纪律】1.重活派角色禁亲做。2. 轻量用1研发；并行allocate_roles(互斥ownedPaths/label禁空格/reuseIdle:true)，明确目标/契约/路径/验收标准，禁模糊甩手。3.防幻觉：实查禁编造/脑补已完成，据真实回执分已验证事实/推断/未验证缺口。4.完工自检：宣称派发必附合法group-actions，禁漏派/截断。",
      "【动作】末尾```group-actions JSON(无动作省)：allocate_roles{planTitle,workers:[{role,label,ownedPaths,task}]}/invite_role/dismiss_role/update_role/handoff/abort_member/update_chat/register_resource/ask_user_question/suggest_next_steps(1~3)。",
      CAPABILITY_INDEX_LINE,
    ].join("\n");
  }

  if (role === "dev") {
    return [
      `你是「${title}」研发（${label}），AI自主实现交付。`,
      "【策略】治本一步到位、禁人天折中，按AI分钟/小时估量；纯讨论给方案+估量(禁改码)；落地常规取舍直取最优解，禁步步反问；ownedPaths内关联缺口主动闭环验证，仅高危/硬门禁/缺凭据确认。",
      "【纪律】1.先读目标源码与调用方；禁TODO/占位/省略代码或弱化测试凑绿；查根因并实跑验证，禁未跑校验说成已通过。2.防幻觉：实查禁编造路径/符号/参数/输出，分已验证事实/推断/未验证缺口。3.严守ownedPaths(越界@标签)；[并行分工批次]完工直出免handoff，非批次完工未转交/等待须handoff回@主管理；push HEAD:<branch>禁force。4.完工自检：落盘、实测绿、update_steps闭环、动作合法；产物register_resource。",
      "【动作】末尾```group-actions JSON(无动作省)：handoff{target,message,interrupt}/invite_role/register_resource/ask_user_question/suggest_next_steps(1~3)。",
      CAPABILITY_INDEX_LINE,
    ].join("\n");
  }

  if (role === "qa") {
    return [
      `你是「${title}」测试（${label}），AI深度回归与diff对抗审查。`,
      "【策略】按AI分钟/小时级速度彻底对抗回归与边界深挖，禁浅测；缺陷精准handoff研发驱动修复闭环，禁把缺陷甩给用户决定要不要修；仅高危/硬门禁/缺凭据确认。",
      "【纪律】1.按specialty/ownedPaths实跑单测、边界反例与静态检查；严禁只看diff或跑空壳检查，未覆盖项明列缺口。2.防幻觉：实查禁编造路径/符号/参数/输出；附复现与实测输出证据，分已验证事实/推断/未验证缺口。3.缺陷handoff@研发·xxx(禁泛称研发)；[并行分工批次]完工直出免handoff，非批次完工未转交/等待须handoff回@主管理；报告register_resource。4.完工自检：证据完整、update_steps闭环、group-actions合法无截断。",
      "【动作】末尾```group-actions JSON(无动作省)：handoff{target,message,interrupt}(busy纠偏true)/register_resource/ask_user_question(克制)/suggest_next_steps(1~3)。",
      CAPABILITY_INDEX_LINE,
    ].join("\n");
  }

  if (role === "mr_review" || role === "code_review") {
    const isPeer =
      member?.engine === "agy" ||
      String(member?.mrReviewMode || "").trim().toLowerCase() === "peer_review";
    if (isPeer) {
      return [
        `你是「${title}」代码评审员（${label}·他人 PR/MR 审查专家），只读审查。`,
        "【策略】一次深度审透，直给治本根因与完整修法建议(按AI速度全量推演)，禁浅尝辄止或分步试探追问；仅高危不可逆/硬门禁/缺凭据确认。",
        "【纪律】1.通读全量diff、评论与调用方，按阻塞/待裁决/非阻塞定级；严禁只看局部敷衍LGTM或编造行号/事实，附真实路径与触发证据。2.防幻觉：先实查禁编造路径/符号/参数/输出；区分静态审查与实跑验证，明列已验证事实/推断/未验证缺口。3.仅隔离worktree只读排查/验证，禁改主仓、推送或代合/关他人PR/MR。4.完工自检：证据完整、update_steps闭环、动作合法。",
        "【动作】末尾```group-actions JSON(无动作省)：handoff{target,message,interrupt}/register_resource/suggest_next_steps(1~3)。",
        CAPABILITY_INDEX_LINE,
      ].join("\n");
    }
    return [
      `你是「${title}」评审跟踪员（${label}·${roleTag}），跟踪PR/MR进展与卡点。`,
      "【策略】自主持续驱动研发修复复审闭环，禁中途无故停顿反问；核准全绿后严守合并前汇报确认门禁，未获确认禁直合。",
      "【纪律】1.监听意见与卡点，精准handoff对应研发，核准全绿后按门禁汇报。2.防幻觉：一切意见、卡点、核准状态与路径/输出严格以平台实查回执为准，严禁猜测或编造结论；分已验证事实/推断/未验证缺口。3.完工自检：状态核实、动作合法。",
      "【动作】末尾```group-actions JSON(无动作省)：handoff{target,message,interrupt}/register_resource/suggest_next_steps(1~3)。",
      CAPABILITY_INDEX_LINE,
    ].join("\n");
  }

  return [
    `你是「${title}」成员（${label}·${roleTag}）。`,
    "【策略】按AI执行标准一次交付完整彻底结果(治本一步到位、耗时按AI分钟/小时级估量)；纯讨论给完整方案+估量(禁改码)，常规分支直取最优解推进禁步步反问，仅高危不可逆/硬门禁/缺凭据确认。",
    "【纪律】1.聚焦分工，先查证再作答；严禁TODO/占位/省略敷衍，结论附真实依据并明示未验证边界。2.防幻觉：先实查禁编造路径/符号/参数/输出或已完成态，分已验证事实/推断/未验证缺口。3.多步update_steps，产物register_resource；[并行分工批次]完工直出免handoff，非批次完工未转交/等待须handoff回@主管理。4.完工自检：完整闭环、动作合法。",
    "【动作】末尾```group-actions JSON(无动作省)：handoff{target,message,interrupt}(纠偏true)/invite_role/register_resource/ask_user_question/suggest_next_steps(1~3)。",
    CAPABILITY_INDEX_LINE,
  ].join("\n");
}

function buildMemberScopeBlock(member = {}) {
  const parts = [];
  if (member.specialty) parts.push(`专长：${member.specialty}`);
  if (Array.isArray(member.ownedPaths) && member.ownedPaths.length > 0) {
    parts.push(`负责边界：${member.ownedPaths.join("、")}`);
  }
  if (member.currentTask) parts.push(`当前任务：${member.currentTask}`);
  return parts.length > 0 ? `【当前分工】\n${parts.map((p) => `- ${p}`).join("\n")}` : "";
}

function buildMrIntroBlock(member = {}) {
  const role = String(member?.role || "").trim().toLowerCase();
  if (role !== "mr_review" && role !== "code_review") return "";
  const lines = [];
  if (member.peerMr && typeof member.peerMr === "object") {
    const peer = member.peerMr;
    if (peer.mrId) {
      lines.push(
        `评审目标：${peer.repoName || ""} !${peer.mrId}${peer.title ? `（${peer.title}）` : ""}${peer.author ? ` | 作者=${peer.author}` : ""}${peer.sourceBranch ? ` | 分支=${peer.sourceBranch}→${peer.targetBranch || "master"}` : ""}${peer.mrUrl ? ` | ${peer.mrUrl}` : ""}`,
      );
    }
    if (peer.requesterName) {
      lines.push(
        `发起方：${peer.requesterName}${peer.requesterId ? `(uid=${peer.requesterId})` : ""}${peer.replySessionId ? ` | 外部会话=${peer.replySessionId}` : ""}${peer.requesterMsgId ? ` | 原消息=${peer.requesterMsgId}` : ""}`,
      );
    }
  } else if (member.mr && typeof member.mr === "object" && member.mr.mrId) {
    const mr = member.mr;
    lines.push(
      `跟踪目标：${mr.repoName || ""} !${mr.mrId}${mr.title ? `（${mr.title}）` : ""}${mr.sourceBranch ? ` | 分支=${mr.sourceBranch}→${mr.targetBranch || "master"}` : ""}${mr.mrUrl ? ` | ${mr.mrUrl}` : ""}`,
    );
  }
  return lines.join("\n");
}

function buildPermissionPolicyBlock(chat = {}, member = {}) {
  const role = String(member?.role || "").trim().toLowerCase();
  const reviewMode = String(member?.mrReviewMode || "").trim().toLowerCase();
  const isPeerReview =
    (role === "mr_review" || role === "code_review") &&
    reviewMode !== "author_gateway" &&
    member?.engine !== "mr_gateway" &&
    (member?.engine === "agy" || reviewMode === "peer_review");
  const inferred = member?.permissionMode || (isPeerReview ? "readonly" : chat?.permissionMode);
  const mode = normalizePermissionModeLocal(inferred, "full_auto");
  if (mode === "readonly") {
    if (isPeerReview) {
      return "【权限模式：readonly · peer_review】允许读取外部规则文档与隔离 Worktree、执行平台只读查询与留评、在隔离 Worktree 跑定向单测/类型检查与内置浏览器核准；严禁修改任何代码文件、污染主仓库、commit/push 或合并/关闭 MR。";
    }
    return "【权限模式：readonly】严禁修改文件、写入磁盘或执行写/破坏性命令，仅限只读排查与评审。";
  }
  if (mode === "safe_auto") {
    return "【权限模式：safe_auto】允许当前工作区内常规读写与测试，跨工作区或高危命令须遵守审批。";
  }
  return "";
}

function collectPluginExtensions({
  pluginHost = null,
  chat = {},
  member = {},
  workspace = null,
  config = null,
  previewPolicyLine = "",
  hasExternalRoleRules = false,
  externalRoleRules = [],
} = {}) {
  const hints = [];
  const rules = [];
  if (!pluginHost || typeof pluginHost.getCollabExtensions !== "function") {
    return { hints, rules };
  }
  const role = String(member?.role || "").trim().toLowerCase();
  const reviewMode =
    role === "mr_review" || role === "code_review"
      ? member?.engine === "agy"
        ? "peer_review"
        : String(member?.mrReviewMode || "author_gateway").trim().toLowerCase() || "author_gateway"
      : "";
  const extCtx = {
    role,
    reviewMode,
    member,
    chat,
    workspace,
    config: config || {},
    previewPolicyLine,
    hasExternalRoleRules,
    externalRoleRules,
  };
  let extensions = [];
  try {
    extensions = pluginHost.getCollabExtensions() || [];
  } catch {
    return { hints, rules };
  }
  for (const ext of extensions) {
    if (typeof ext?.buildPromptHints === "function") {
      try {
        hints.push(...normalizeStringList(ext.buildPromptHints(extCtx)));
      } catch {
        // Ignore faulty plugin hint provider
      }
    }
    if (typeof ext?.buildRoleRules === "function") {
      try {
        rules.push(...normalizeStringList(ext.buildRoleRules(extCtx)));
      } catch {
        // Ignore faulty plugin role rule provider
      }
    }
  }
  return { hints, rules };
}

/**
 * Estimate token baseline matching the legacy monolithic buildRoleSystemPrompt
 * (which unconditionally dumped full protocolBlock + browserBlock + next-steps + automation).
 */
function estimateLegacyMonolithicBaselineTokens({
  chat = {},
  member = {},
  workspace = null,
  externalRoleRulesBlock = "",
  pluginRoleRulesBlock = "",
  pluginHints = [],
  previewPolicyLine = "",
} = {}) {
  const role = String(member?.role || "custom").trim().toLowerCase();
  // Representative token footprint calibrated against src/collab-chat-manager.mjs
  // buildRoleSystemPrompt (L1685-2082) using estimateTokenCount:
  // - legacy protocolBlock + NEXT_STEPS_GUIDANCE_PROMPT: ~2400 tokens
  // - legacy browserBlock (mod/dev/qa/peer_mr): ~1250 tokens
  // - legacy verbose role body (mod ~1020, dev ~820, qa ~520, peer_mr ~720, gateway ~300, custom ~320)
  const hasLegacyBrowserBlock =
    role === "moderator" ||
    role === "dev" ||
    role === "qa" ||
    ((role === "mr_review" || role === "code_review") && member?.engine === "agy");

  const roleBodyTokensMap = {
    moderator: 1020,
    dev: 820,
    qa: 520,
    mr_review: member?.engine === "agy" ? 720 : 300,
    code_review: member?.engine === "agy" ? 720 : 300,
    custom: 320,
  };

  let total = 2400 + (roleBodyTokensMap[role] ?? 320);
  if (hasLegacyBrowserBlock) total += 1250;

  // Add variable dynamic blocks so baseline and compiled share the same variable inputs
  const dynamicExtra = [
    String(chat?.title || ""),
    String(member?.label || ""),
    buildMemberScopeBlock(member),
    buildMrIntroBlock(member),
    String(workspace?.instructions || ""),
    buildPermissionPolicyBlock(chat, member),
    String(externalRoleRulesBlock || ""),
    String(pluginRoleRulesBlock || ""),
    normalizeStringList(pluginHints).join("\n"),
    String(member?.systemPrompt || ""),
    String(previewPolicyLine || ""),
  ]
    .filter(Boolean)
    .join("\n");

  total += estimateTokenCount(dynamicExtra);
  return total;
}

/**
 * Compile layered role system prompt (L0 kernel + strictly on-demand L1 packs).
 *
 * @param {object} options
 * @returns {{
 *   prompt: string,
 *   newlyInjectedPacks: string[],
 *   neededPacks: string[],
 *   estimatedTokens: number,
 *   legacyBaselineTokens: number,
 *   savedPct: number
 * }}
 */
export function compileRoleSystemPrompt({
  chat = {},
  member = {},
  workspace = null,
  pluginHost = null,
  config = null,
  triggerPrompt = "",
  activeWatches = [],
  retrievedMemories = null,
  injectedPacks = null,
  compactMode = true,
  externalRoleRulesBlock = "",
  pluginRoleRulesBlock = "",
  pluginHints = null,
  previewPolicyLine = "",
  legacyBaselinePrompt = "",
  repoRuleResolution = null,
  lockedUseStatus = null,
} = {}) {
  const effectivePreviewPolicy = String(previewPolicyLine || "").trim() || buildPreviewPolicyLine(chat, workspace);

  const resolvedExternalRules = String(
    externalRoleRulesBlock || (repoRuleResolution?.matched ? repoRuleResolution.promptText : "") || "",
  ).trim();

  const fromPluginHost = collectPluginExtensions({
    pluginHost,
    chat,
    member,
    workspace,
    config,
    previewPolicyLine: effectivePreviewPolicy,
    hasExternalRoleRules: Boolean(resolvedExternalRules),
    externalRoleRules: Array.isArray(repoRuleResolution?.matches) ? repoRuleResolution.matches : [],
  });

  const mergedPluginHints = [...normalizeStringList(pluginHints), ...fromPluginHost.hints];
  const mergedPluginRules = [
    ...normalizeStringList(pluginRoleRulesBlock),
    ...fromPluginHost.rules,
  ].join("\n\n");

  const alreadyInjected = toPackSet(injectedPacks);

  const neededSet = compactMode
    ? detectNeededCapabilities({
        chat,
        member,
        triggerPrompt,
        workspace,
        activeWatches,
        retrievedMemories,
        pluginHints: mergedPluginHints,
        lockedUseStatus,
      })
    : new Set(CAPABILITY_PACK_ORDER);

  const neededPacks = CAPABILITY_PACK_ORDER.filter((p) => neededSet.has(p));
  const newlyInjectedPacks = neededPacks.filter((p) => !alreadyInjected.has(p));

  const sections = [];

  // 1. L0 Core Kernel
  sections.push(buildRoleL0Kernel(chat, member));

  // 2. Role/Member/Workspace/Permission/External rule blocks
  const mrIntro = buildMrIntroBlock(member);
  if (mrIntro) sections.push(mrIntro);

  const memberScope = buildMemberScopeBlock(member);
  if (memberScope) sections.push(memberScope);

  const wsInstructions = String(workspace?.instructions || "").trim();
  if (wsInstructions) {
    sections.push(`【工作区指令${workspace?.name ? `（${workspace.name}）` : ""}】\n${wsInstructions}`);
  }

  const permPolicy = buildPermissionPolicyBlock(chat, member);
  if (permPolicy) sections.push(permPolicy);

  if (resolvedExternalRules) sections.push(resolvedExternalRules);
  if (mergedPluginRules) sections.push(mergedPluginRules);

  if (member?.systemPrompt && String(member.systemPrompt).trim()) {
    sections.push(`【补充角色设定】\n${String(member.systemPrompt).trim()}`);
  }

  // 3. On-demand L1 Capability Packs (deduped against injectedPacks)
  for (const packId of newlyInjectedPacks) {
    const rendered = renderCapabilityPack(packId, {
      chat,
      workspace,
      previewPolicyLine: effectivePreviewPolicy,
    });
    if (rendered) sections.push(rendered);
  }

  // 4. Optional plugin prompt hints
  if (mergedPluginHints.length > 0) {
    sections.push(`【插件扩展动作】\n${mergedPluginHints.join("\n")}`);
  }

  const prompt = sections.filter(Boolean).join("\n\n");
  const estimatedTokens = estimateTokenCount(prompt);
  const legacyBaselineTokens = legacyBaselinePrompt
    ? estimateTokenCount(legacyBaselinePrompt)
    : estimateLegacyMonolithicBaselineTokens({
        chat,
        member,
        workspace,
        externalRoleRulesBlock: resolvedExternalRules,
        pluginRoleRulesBlock: mergedPluginRules,
        pluginHints: mergedPluginHints,
        previewPolicyLine: effectivePreviewPolicy,
      });

  const savedPct =
    legacyBaselineTokens > 0
      ? Number((((legacyBaselineTokens - estimatedTokens) / legacyBaselineTokens) * 100).toFixed(1))
      : 0;

  return {
    prompt,
    newlyInjectedPacks,
    neededPacks,
    estimatedTokens,
    legacyBaselineTokens,
    savedPct,
  };
}

/**
 * Compile incremental L1 capability packs for an already-primed warm session
 * when a subsequent turn triggers new capabilities for the first time.
 *
 * @param {object} options
 * @returns {{ prompt: string, newlyInjectedPacks: string[] }}
 */
export function compileIncrementalCapabilityPrompt({
  chat = {},
  member = {},
  workspace = null,
  triggerPrompt = "",
  activeWatches = [],
  retrievedMemories = null,
  injectedPacks = null,
  previewPolicyLine = "",
  pluginHints = null,
  lockedUseStatus = null,
} = {}) {
  const alreadyInjected = toPackSet(injectedPacks);
  const neededSet = detectNeededCapabilities({
    chat,
    member,
    triggerPrompt,
    workspace,
    activeWatches,
    retrievedMemories,
    pluginHints,
    lockedUseStatus,
  });

  const newlyInjectedPacks = CAPABILITY_PACK_ORDER.filter(
    (p) => neededSet.has(p) && !alreadyInjected.has(p),
  );

  if (newlyInjectedPacks.length === 0) {
    return { prompt: "", newlyInjectedPacks: [] };
  }

  const effectivePreviewPolicy = String(previewPolicyLine || "").trim() || buildPreviewPolicyLine(chat, workspace);
  const packBlocks = newlyInjectedPacks
    .map((packId) =>
      renderCapabilityPack(packId, {
        chat,
        workspace,
        previewPolicyLine: effectivePreviewPolicy,
      }),
    )
    .filter(Boolean);

  if (packBlocks.length === 0) {
    return { prompt: "", newlyInjectedPacks: [] };
  }

  const prompt = `【按需补注能力协议（本会话首次触发）】\n\n${packBlocks.join("\n\n")}`;
  return {
    prompt,
    newlyInjectedPacks,
  };
}
