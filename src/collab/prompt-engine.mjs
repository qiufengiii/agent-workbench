/**
 * Layered on-demand prompt compiler for collaborative agent chats.
 *
 * Architecture:
 * - L0 Core Kernel (<= 700 chars per role): minimal identity, core discipline,
 *   essential group-actions syntax, completion guard, and a single-line L1 index.
 * - L1 Capability Packs (zero-LLM deterministic detection): injected strictly
 *   on demand when triggered and never duplicated within the same session.
 */

export const CAPABILITY_PACKS = Object.freeze({
  BROWSER: "browser",
  MR_REVIEW: "mr_review",
  AUTOMATION: "automation",
  EXTERNAL_REPLY: "external_reply",
  PREVIEW: "preview",
  MEMORY_TOOLS: "memory_tools",
  WORKTREE_MR: "worktree_mr",
});

export const CAPABILITY_PACK_ORDER = Object.freeze([
  CAPABILITY_PACKS.PREVIEW,
  CAPABILITY_PACKS.BROWSER,
  CAPABILITY_PACKS.MR_REVIEW,
  CAPABILITY_PACKS.WORKTREE_MR,
  CAPABILITY_PACKS.AUTOMATION,
  CAPABILITY_PACKS.EXTERNAL_REPLY,
  CAPABILITY_PACKS.MEMORY_TOOLS,
]);

const VALID_PACK_SET = new Set(CAPABILITY_PACK_ORDER);
const VALID_PERMISSION_MODES = new Set(["readonly", "safe_auto", "full_auto"]);

// Deterministic capability trigger regexes (zero LLM cost).
const BROWSER_TRIGGER_RE =
  /(?:WORKBENCH_BROWSER_CTL|browser[-_]?ctl|browser_open|browser_watch|右侧浏览器|内置浏览器|浏览器人工操作|浏览器状态监测|打开(?:页面|网页|链接|浏览器)|截屏|截图|screenshot|console\s*(?:报错|错误|日志|error)|network\s*(?:报错|失败|请求|failed)|扫码|二维码|登录态|验证码|captcha|人脸核身|页面交互|点击(?:按钮|元素)|表单填写|playwright|e2e|端到端|实屏验收|网页验收|界面走查|视觉走查|ui\s*走查|浅色.{0,6}深色|深色.{0,6}浅色|https?:\/\/[^\s]*\.localhost\b)/i;

const QA_UI_BROWSER_TRIGGER_RE =
  /(?:ui|页面|前端|样式|视觉|界面|渲染|浏览器|preview|预览|截图|截屏)/i;

const PREVIEW_TRIGGER_RE =
  /(?:预览(?:域名|服务|链接|地址|环境|页面)?|preview(?:\s+server|\s+domain|\s+url)?|bind_preview_port|start_preview_server|起(?:一个|个)?(?:本地)?(?:服务|dev|前端)|启动(?:本地)?(?:服务|前端|开发服|预览)|pnpm\s+(?:run\s+)?dev|yarn\s+dev|npm\s+run\s+dev|dev\s*server|本地服务端口|绑定端口|https?:\/\/[^\s]*\.localhost\b)/i;

const MR_REVIEW_TRIGGER_RE =
  /(?:\b(?:pr|mr|cr)\b|pull[\s_-]?request|merge[\s_-]?request|code[\s_-]?review|mr_review|mr_control|mr_merged|评审(?:群|人|意见|结论|阻塞|通过|核准)|提\s*(?:pr|mr)|合(?:并|入)\s*(?:pr|mr|代码|分支)|核准|lgtm|reviewMode|peer_review|author_gateway|github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|merge_requests\/\d+|mrId=\d+)/i;

const WORKTREE_MR_TRIGGER_RE =
  /(?:prepare_mr_worktree|peer_review|隔离\s*worktree|他人\s*(?:pr|mr)|别人的?\s*(?:pr|mr)|检出\s*(?:pr|mr)\s*分支|拉取\s*(?:pr|mr)\s*分支|worktree.{0,16}(?:mr|pr)|(?:mr|pr).{0,16}worktree)/i;

const AUTOMATION_TRIGGER_RE =
  /(?:create_automation|定时任务|定时器|提醒我|闹钟|每天|每周|每月|每隔\s*\d+|每\s*\d+\s*(?:分钟|小时|天)|工作日\s*\d|cron(?:Expr)?|scheduleType|runAt|intervalMinutes|(?:明|后|今)天\s*(?:上午|下午|晚上|早[上晨]|\d{1,2}\s*[点时:])|\d{1,2}\s*[点时:]\s*\d{0,2}\s*(?:分)?\s*(?:提醒|执行|运行|发|检查|跑)|\d+\s*(?:分钟|小时|秒)(?:后|之后)\s*(?:提醒|执行|运行|检查|发)|schedule\s+(?:a\s+)?(?:task|job|reminder)|remind\s+me\s+(?:in|at|every)|every\s+(?:day|week|hour|\d+\s*(?:min|minutes|hours)))/i;

const EXTERNAL_REPLY_TRIGGER_RE =
  /(?:send_external_reply|回发(?:外部|群|消息|结果|结论)|同步到外部(?:会话|群)|关联外部会话|外部会话)/i;

const MEMORY_TRIGGER_RE =
  /(?:search_memory|read_memory|save_memory|flag_memory|lookup_chat|记住(?:这个|这条|以后|规范|流程|教训)?|沉淀(?:经验|规范|记忆|sop)|长期记忆|经验记忆|工作流目录|记忆过时|纠偏记忆|跨对话|历史对话|之前(?:那个|的)?对话|已归档(?:对话)?|查(?:一下|阅)(?:之前|历史)对话)/i;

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
 * Build canonical preview isolation policy line for a chat/workspace pair.
 *
 * @param {object} chat
 * @param {object|null} workspace
 * @returns {string}
 */
export function buildPreviewPolicyLine(chat = {}, workspace = null) {
  const previewDomain = String(chat?.previewDomain || "").trim();
  const previewUrl = previewDomain ? `https://${previewDomain}` : "";
  const defaultPreviewCmd = String(workspace?.defaultPreviewCommand || "").trim();
  const cmdHint = defaultPreviewCmd ? `（默认命令参考：\`${defaultPreviewCmd}\`）` : "";
  if (previewUrl) {
    return `专属预览域名：${previewUrl}${cmdHint}。禁跑默认 \`pnpm run dev\`/\`yarn dev\`；须监听独立空闲端口绑定本对话域名，禁覆盖全局路由。`;
  }
  return `禁跑默认 \`pnpm run dev\`/\`yarn dev\`${cmdHint}；启动预览须监听独立空闲端口绑定专属域名。`;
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
  if (hintTexts.length > 0) {
    const joined = hintTexts.join("\n");
    if (/\b(?:mr_control|mr_merged)\b/.test(joined)) needed.add(CAPABILITY_PACKS.MR_REVIEW);
    if (/\bprepare_mr_worktree\b/.test(joined)) needed.add(CAPABILITY_PACKS.WORKTREE_MR);
    if (/\bsend_external_reply\b/.test(joined) && (canExternalReplyByRole || hasLinkedExternal)) {
      needed.add(CAPABILITY_PACKS.EXTERNAL_REPLY);
    }
    if (/\b(?:browser_watch|browser_open)\b/.test(joined)) needed.add(CAPABILITY_PACKS.BROWSER);
    if (/\b(?:bind_preview_port|start_preview_server)\b/.test(joined)) needed.add(CAPABILITY_PACKS.PREVIEW);
    if (/\bcreate_automation\b/.test(joined)) needed.add(CAPABILITY_PACKS.AUTOMATION);
    if (/\b(?:search_memory|read_memory|save_memory|flag_memory|lookup_chat)\b/.test(joined)) {
      needed.add(CAPABILITY_PACKS.MEMORY_TOOLS);
    }
  }

  return needed;
}

const CAPABILITY_INDEX_LINE =
  "【按需能力】browser/preview/mr_review/worktree_mr/automation/external_reply/memory_tools 触发时自动补注详规。";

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

function renderCapabilityPack(packId, { chat = {}, workspace = null, previewPolicyLine = "" } = {}) {
  const previewDomain = String(chat?.previewDomain || "").trim();
  const previewUrl = previewDomain ? `https://${previewDomain}` : "https://<本对话域名>";
  const effectivePreviewPolicy = String(previewPolicyLine || "").trim() || buildPreviewPolicyLine(chat, workspace);

  switch (packId) {
    case CAPABILITY_PACKS.BROWSER:
      return [
        "【L1 能力包 · 浏览器操控与实时监测】",
        `- CLI(\`$WORKBENCH_BROWSER_CTL\`，已注\`WORKBENCH_BRIDGE_URL/CHAT_ID/MEMBER_ID/PREVIEW_DOMAIN\`)：\`navigate "${previewUrl}" [--new-tab|--same-tab|--tab <id>]\`、` +
          "`state --live`、`dom --mode interactive`、`tabs|new-tab|switch-tab|close-tab`、`click|type|select|scroll|press|wait|eval`、" +
          "`console --level error|warn|all`、`network --failed|--status 5xx|--filter <kw>`、`screenshot --title \"...\"`、`watch|watches|unwatch`。",
        '- 动作：`{"type":"browser_open","url":"https://...","foreground":false,"newTab":false,"tabId":"","reuseTab":false}`；' +
          '`{"type":"browser_watch","target":"background|foreground","tabId":"","bringToFront":true,"reason":"","until":{"urlChanged":true,"urlContains":[],"urlNotContains":[],"selector":[],"selectorGone":[],"text":[],"textGone":[],"js":""},"matchMode":"any|all","resumePrompt":"","pollIntervalMs":1200,"timeoutMs":600000}`；' +
          '`{"type":"browser_watch_cancel","watchId":"","reason":""}`。',
        "- 取证：验收须以真实 `console`/`network`/`screenshot` 实查结果为准，禁凭空描述页面或报错。",
        "- 人工操作卡点实时监测纪律：遇扫码/登录/验证码/上传/人脸核身/人工确认禁让用户“好了告诉我”或sleep/轮询；立即结束本轮并提交`browser_watch`(`bringToFront:true`+`until`+`resumePrompt`)。",
      ].join("\n");

    case CAPABILITY_PACKS.PREVIEW:
      return [
        "【L1 能力包 · 隔离预览服务】",
        `- ${effectivePreviewPolicy}汇报可用前须实查端口监听与响应，禁猜测已就绪。`,
        '- 动作：`{"type":"bind_preview_port","port":4321,"label":"服务名"}`；' +
          '`{"type":"start_preview_server","cwd":"可选","command":"命令({{domain}}/{{port}})","mode":"command|static|bind-port","port":4321,"label":"服务名"}`。',
      ].join("\n");

    case CAPABILITY_PACKS.MR_REVIEW:
      return [
        "【L1 能力包 · PR/MR 评审与流转】",
        '- 角色分派：评审他人 PR/MR 拉入 `invite_role{role:"mr_review",reviewMode:"peer_review",mrUrl,initialMessage}`；跟踪本人 PR/MR 用 `reviewMode:"author_gateway"`。',
        "- 证据红线：评论、CI 检查项、合并卡点与核准状态严格以平台实查回执为准，严禁猜测或编造；研发修评审时先查平台真实评论与卡点，极窄边界可说明理由请「MR评审」确认；真实缺陷按推前门禁（全调用方核对+复现反例/定向单测+增量检查+自审 diff）修复推送、解决评论并 `handoff` 复审；核准全绿后遵守合并前汇报确认门禁（仅本 MR 显式授权免确认直合且自动合并开启时，确认无未推提交后直接合并并通知收尾）。",
        '- 动作：`{"type":"mr_control","target":"MR评审或memberId","action":"send_group|bind_reviewer|reassign|nudge|pause|resume","text":"纯文本禁Markdown","preferredReviewer":"","mentionReviewer":true,"mentionTarget":"","mentions":[],"silent":false}`；' +
          '`{"type":"mr_merged","target":"MR评审或memberId","summary":"合入摘要"}`。',
      ].join("\n");

    case CAPABILITY_PACKS.WORKTREE_MR:
      return [
        "【L1 能力包 · 他人 PR/MR 隔离 Worktree】",
        '- 动作：`{"type":"prepare_mr_worktree","mrUrl":"可选","repoName":"可选","sourceBranch":"可选","waitForDeps":true}`（强制隔离不改主工作区，自动预装离线依赖）。',
        "- 红线：仅在隔离 Worktree 中只读排查、跑定向单测或预览 E2E（结论注明 worktree 路径与实跑输出，禁把静态阅读冒充实跑验证）；严禁污染主工作区或代为提交/推送/合并/关闭他人 PR/MR。",
      ].join("\n");

    case CAPABILITY_PACKS.AUTOMATION:
      return [
        "【L1 能力包 · 定时任务创建协议】",
        '- 仅主人明确要求创建时提交：`{"type":"create_automation","name":"","prompt":"","scheduleType":"once|cron|interval","runAt":"ISO/ms","cronExpr":"5字段","intervalMinutes":30,"enabled":true,"isolateWorktree":false,"notifyMacOs":true}`(可选workspaceId/cwd/permissionMode/model/effort)。',
        "- 约束：多日期分别建`once`；时间不明先问；布尔项须为布尔；只读/规划/讨论/排查/执行已有禁建；禁计时器/sleep代替；以App落盘回执为准。",
      ].join("\n");

    case CAPABILITY_PACKS.EXTERNAL_REPLY:
      return [
        "【L1 能力包 · 关联外部会话回发】",
        '- 仅主管理或他人 PR/MR 评审员可用：主人明确要求回发或 `autoReplyOnComplete=true` 且彻底收口时提交 `{"type":"send_external_reply","text":"干净正文","sessionId":"可选默认关联会话","refMsgId":"auto或原消息ID","mentionSender":true,"mentions":[{"uid":"","name":""}]}`（正文仅陈述已核实事实与缺口，禁虚报未执行操作）。',
      ].join("\n");

    case CAPABILITY_PACKS.MEMORY_TOOLS:
      return [
        "【L1 能力包 · 跨对话检索与长期经验记忆】",
        '- 跨对话：`{"type":"lookup_chat","query":"关键词","includeArchived":true}` 或 `{"type":"lookup_chat","chatId":"<id>","query":"可选"}`（提及历史/归档对话禁猜测，先查阅）。',
        '- 记忆：`{"type":"search_memory","query":"...","kind":"workflow|pitfall|preference|repo_knowledge","scope":"global|repo"}` / `{"type":"read_memory","memoryId":"<mem_xxx>"}`；' +
          '沉淀用 `{"type":"save_memory","kind":"...","scope":"global|repo","repoKey":"","roles":["all"],"title":"","summary":"","trigger":"","content":"","antiPatterns":[],"tags":[]}`；' +
          '过时/冲突用 `{"type":"flag_memory","memoryId":"<mem_xxx>","reason":"原因及新事实"}`（记忆与现行代码实查冲突时，以当前代码事实为准并立即提交 `flag_memory`，禁盲从）。',
      ].join("\n");

    default:
      return "";
  }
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
  const inferred =
    member?.permissionMode ||
    ((role === "mr_review" || role === "code_review") && member?.engine === "agy"
      ? "readonly"
      : chat?.permissionMode);
  const mode = normalizePermissionModeLocal(inferred, "full_auto");
  if (mode === "readonly") {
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
