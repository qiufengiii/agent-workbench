const SYSTEM_MESSAGE_TYPES = new Set([
  "RICH_NOTICE",
  "RECALL",
  "NOTICE",
  "SYSTEM",
  "TIPS",
  "GRAY_TIPS",
]);

const DEFAULT_BOT_NAME_PATTERNS = [
  /(?:服务号|小助手|机器人|智能客服|·Agent|Oncall|流程中心|通知号)$/i,
];

const DEFAULT_HUMAN_DELEGATION_PATTERNS = [
  /(?:^|\s)\/(?:agent|auto)\b/i,
  /(?:^|\s)@agent\b/i,
  /(?:交给\s*agent|agent\s*跟进|agent\s*接管|agent\s*处理|agent\s*回复)/i,
];

const NON_CODE_REVIEW_PHRASE_RE =
  /(?:需求|prd|方案|技术方案|架构|设计|交互|视觉|ui|原型|用例|测试|排期|立项|发布|上线|安全|合规|产品|业务|运营|活动|绩效|晋升|述职)\s*的?\s*评审|评审\s*(?:会|会议|文档|稿|材料|排期|结论|纪要)/gi;

const PURE_TRIVIAL_ACK_TOKEN_SRC =
  "(?:收到|好的|好哒|好嘞|谢谢|感谢|多谢|辛苦了?|明白|了解|知道了|嗯嗯|嗯|ok|okay|roger|noted|thanks|thx|1|\\+1|👍|👌|🙏|哈哈+)";
const PURE_TRIVIAL_GROUP_ACK_RE = new RegExp(
  `^${PURE_TRIVIAL_ACK_TOKEN_SRC}(?:[!！。.,，、~～\\s]*${PURE_TRIVIAL_ACK_TOKEN_SRC}){0,2}[!！。.,，、~～\\s]*$`,
  "i",
);

const REQUIREMENT_DISPATCH_PATTERNS = [
  /(?:需求|任务|工单|卡片|事项)(?:单|卡片)?\s*(?:派发|分配|指派|认领|承接|分派|交办|交付|排期|拆解|对齐|定稿|立项)/i,
  /(?:派发|分派|指派|分配|交办)\s*(?:一下|下|给)?\s*(?:这个|该|新)?(?:需求|任务|工作|事项|开发)/i,
  /(?:这个|该|新)?(?:需求|任务|活|事项)(?:单|卡片)?[^。！？!?\n]{0,24}(?:派给|分给|指派给|交给|你来负责|你负责|你来接|你接|你跟进|你来做|你来开发|你开发|认领|承接|安排下?开发|排期|人日|工作量|交付|提测)/i,
  /(?:接下来|后续|本周|下周|今天|明天)的?(?:工作|任务|重点|安排|事项)\s*[:：]/i,
  /(?:对接|跟进|协调|对齐)[^。！？!?\n]{0,16}(?:接下来的工作|排期|交付|人日|需求开发)/i,
  /\bP[0-3]\s*[:：][^\n]{0,36}(?:需求|交付|原型|设计稿|排期|上线)/i,
  /(?:评估|估|报|给|确认|对齐)\s*(?:一下|下)?\s*(?:排期|人日|工作量|开发周期|交付时间|提测时间|上线时间)/i,
  /(?:周[一二三四五六日天]|今天|明天|后天|下周|月底|本月底)(?:上|下|早|晚|中)?(?:午|晚)?(?:前|之前)?\s*(?:交付|产出|上线|提测)/i,
  /(?:参加|开一下|拉个|约个|组织|主持)\s*(?:需求|方案|评审|站|例|周|同步|对齐|复盘)?\s*(?:会|会议|讨论会)/i,
  /(?:需求|prd|方案|技术方案|架构|设计|交互|视觉|ui|原型|用例|测试|排期|立项|发布|上线|安全|合规|产品|业务|运营|活动|绩效|晋升|述职)\s*的?\s*评审|评审\s*(?:会|会议|文档|稿|材料|排期|结论|纪要)/i,
  /(?:帮忙|麻烦)?\s*(?:审批|点一下审批|请假|报销|权限申请|开权限|拉人|拉群|加群|拉[^。！？!?\n]{0,8}进群)/i,
];

const CODE_ERROR_SYMPTOM_RE =
  /(?:报错|异常|错误|崩溃|白屏|黑屏|卡死|卡顿|超时|无响应|没反应|不生效|打不开|加载不出|登不上|连不上|拉不下来|跑不起来|不触发|没触发|死循环|内存泄漏|堆栈|\b(?:oom|crash|timeout|exception|stack\s*trace|traceback|panic|segfault|error|bug|500|502|503|504|400|401|403|404|429|5xx|4xx)\b)/i;

const CODE_OR_FEATURE_SUBJECT_RE =
  /(?:代码|源码|实现|逻辑|原理|机制|调用链|链路|接口|api|endpoint|路由|函数|方法|模块|组件|字段|参数|返回值|响应|请求|header|cookie|token|鉴权|配置|环境变量|env|端口|数据库|sql|表结构|索引|缓存|cache|redis|kafka|mq|队列|日志|log|依赖|版本|编译|构建|打包|单测|脚本|命令|cli|sdk|webhook|hook|worktree|分支|git|commit|rebase|diff|功能|特性|入口|按钮|页面|弹窗|预览|导出|回调|限流|重试|权限逻辑)/i;

const CONSULTATION_INTENT_CUE_RE =
  /(?:[?？]|请问|请教|咨询|问下|问一下|问个问题|提问|想问|帮看下|帮我看下|帮忙看下|帮查下|帮我查下|帮忙查下|麻烦看下|麻烦查下|怎么|如何|为啥|为什么|啥原因|什么原因|原因是什么|哪里|哪个文件|哪行|是不是|是否|支持吗|支不支持|能不能|可不可以|有没有|排查|定位|复现|什么情况|咋回事|怎么回事)/i;

const GROUP_THREAD_FOLLOWUP_CUE_RE =
  /(?:看下|看看|帮看|帮忙|帮查|审一下|审下|过一下|核准|通过|点一下|处理|确认|复核|复审|改好了|修好了|更新了|重新推|已改|已修|已推|补充|继续|追问|上面|这个|那个|这里|那里|还是|仍然|依然|不行|没用|同样|同理|再看|再查|验证|review|approve|lgtm|\+1)/i;

const NON_WORK_SOCIAL_RE =
  /(?:吃饭|午饭|晚饭|早饭|聚餐|干饭|喝奶茶|喝咖啡|奶茶|拼车|打车|团建|放假|旅游|电影|快递|外卖|失物招领|生日快乐)/i;

const STRONG_REVIEW_REF_PATTERNS = [
  /merge[\s_-]?requests?/i,
  /\b(?:mrId|prId|pull_request)=\d+\b/i,
  /https?:\/\/[^\s]*?\/(?:merge_requests|pull|pulls|mr)\/\d+/i,
  /(?<![A-Za-z0-9_])!\d{2,}\b/,
  /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b/,
  /\bmr\b/i,
  /\bcr\b/i,
  /\bpr\b/i,
  /code[\s_-]?review/i,
  /pull[\s_-]?request/i,
  /合并请求/,
];

const CODE_REVIEW_ACTION_PATTERNS = [
  /代码(?:评审|审查|review)/i,
  /\b(?:review(?:er|ing|ed)?|approve[d]?|lgtm)\b/i,
  /核准|复审|重审|提审|派审|代审/,
  /\+1\s*(?:核准|通过|approve)/i,
  /(?:核准|approve|lgtm)\s*\+1/i,
];

export const REVIEW_CONTEXT_FOLLOWUP_CUE_RE =
  /(?:看下|看看|帮看|帮忙|审一下|审下|过一下|核准|通过|点一下|处理|确认|复核|review|approve|lgtm|上面|这个|那个|链接|麻烦|辛苦|谢谢|\+1)/i;

export const MR_CONTEXT_FOLLOWUP_CUE_RE = REVIEW_CONTEXT_FOLLOWUP_CUE_RE;

function extractGenericUserId(obj, preferredKeys = ["targetId", "userId", "accountId", "id"]) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of preferredKeys) {
    const val = obj[key];
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      return String(val).trim();
    }
  }
  for (const [key, val] of Object.entries(obj)) {
    if (/userid$/i.test(key) && val !== undefined && val !== null && String(val).trim() !== "") {
      return String(val).trim();
    }
  }
  return "";
}

function matchPluginCodeReviewUrl(pluginHost, text) {
  if (!pluginHost || typeof pluginHost.matchCodeReviewUrl !== "function") return false;
  try {
    return Boolean(pluginHost.matchCodeReviewUrl(text));
  } catch {
    return false;
  }
}

export function parseHumanDelegation(text, patterns = DEFAULT_HUMAN_DELEGATION_PATTERNS) {
  const raw = String(text ?? "").trim();
  if (!raw) return { delegated: false, strippedText: "" };
  for (const re of patterns) {
    if (re.test(raw)) {
      const strippedText = raw.replace(re, " ").replace(/\s+/g, " ").trim();
      return { delegated: true, strippedText };
    }
  }
  return { delegated: false, strippedText: raw };
}

export function compilePatterns(patterns = []) {
  const out = [];
  for (const p of patterns) {
    if (p instanceof RegExp) {
      out.push(p);
    } else if (typeof p === "string" && p.trim()) {
      try {
        out.push(new RegExp(p, "i"));
      } catch {
        // Ignore invalid user regex
      }
    }
  }
  return out;
}

export function isBotSender(msg, botNamePatterns = DEFAULT_BOT_NAME_PATTERNS) {
  if (msg.senderType && msg.senderType !== "USER") {
    return true;
  }
  if (msg.senderName && botNamePatterns.some((re) => re.test(msg.senderName))) {
    return true;
  }
  return false;
}

const MAX_REGEX_CACHE = 64;
const _mentionBoundaryReCache = new Map();
const _stripLeadingReCache = new Map();
const _botBoundaryReCache = new Map();

function getCachedRegex(cache, key, factory) {
  let re = cache.get(key);
  if (re) return re;
  re = factory();
  cache.set(key, re);
  if (cache.size > MAX_REGEX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return re;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function joinQuoteTexts(msg) {
  const quotes = msg?.quotes;
  if (!Array.isArray(quotes) || quotes.length === 0) return "";
  if (quotes.length === 1) return quotes[0]?.text || "";
  return quotes.map((q) => q?.text || "").join("\n");
}

function buildMessageHaystack(msg) {
  const own = msg?.cleanText || msg?.text || "";
  const qt = joinQuoteTexts(msg);
  if (!qt) return own;
  if (!own) return qt;
  return `${own}\n${qt}`;
}

export function matchesTopicPatterns(msg, compiledPatterns = []) {
  if (!compiledPatterns || compiledPatterns.length === 0) return true;
  const haystack = buildMessageHaystack(msg);
  if (!haystack) return false;
  return compiledPatterns.some((re) => re.test(haystack));
}

export function hasStrongReviewReference(text, { pluginHost = null } = {}) {
  const raw = String(text ?? "").trim();
  if (!raw) return false;
  if (matchPluginCodeReviewUrl(pluginHost, raw)) return true;
  return STRONG_REVIEW_REF_PATTERNS.some((re) => re.test(raw));
}

export const hasStrongMrReference = hasStrongReviewReference;

export function matchesCodeReviewPatterns(msg, customPatternsOrOptions = null) {
  const haystack = buildMessageHaystack(msg);
  if (!haystack) return false;

  let customPatterns = null;
  let pluginHost = null;
  if (Array.isArray(customPatternsOrOptions)) {
    customPatterns = customPatternsOrOptions;
  } else if (customPatternsOrOptions && typeof customPatternsOrOptions === "object") {
    customPatterns = Array.isArray(customPatternsOrOptions.customPatterns)
      ? customPatternsOrOptions.customPatterns
      : null;
    pluginHost = customPatternsOrOptions.pluginHost || null;
  }

  if (Array.isArray(customPatterns) && customPatterns.length > 0) {
    return customPatterns.some((re) => re.test(haystack));
  }
  if (matchPluginCodeReviewUrl(pluginHost, haystack)) return true;
  if (STRONG_REVIEW_REF_PATTERNS.some((re) => re.test(haystack))) return true;
  if (CODE_REVIEW_ACTION_PATTERNS.some((re) => re.test(haystack))) return true;
  if (haystack.includes("评审")) {
    const cleanedForReviewWord = haystack.replace(NON_CODE_REVIEW_PHRASE_RE, " ");
    if (cleanedForReviewWord.includes("评审")) return true;
  }
  return false;
}

export const matchesMrReviewPatterns = matchesCodeReviewPatterns;

export function isPureTrivialGroupAck(msg) {
  if (!msg) return false;
  if (Array.isArray(msg.quotes) && msg.quotes.length > 0) return false;
  const ownText = String(msg.cleanText || msg.text || "").trim();
  if (!ownText) return true;
  return PURE_TRIVIAL_GROUP_ACK_RE.test(ownText);
}

export function isLikelyRequirementDispatch(msg, { pluginHost = null } = {}) {
  if (!msg) return false;
  const ownText = String(msg.cleanText || msg.text || "").trim();
  if (ownText && REQUIREMENT_DISPATCH_PATTERNS.some((re) => re.test(ownText))) {
    return true;
  }
  const quoteText = joinQuoteTexts(msg).trim();
  if (quoteText && REQUIREMENT_DISPATCH_PATTERNS.some((re) => re.test(quoteText))) {
    const ownHasCodeOrReview =
      CODE_ERROR_SYMPTOM_RE.test(ownText) ||
      (CODE_OR_FEATURE_SUBJECT_RE.test(ownText) && CONSULTATION_INTENT_CUE_RE.test(ownText)) ||
      hasStrongReviewReference(ownText, { pluginHost });
    if (!ownHasCodeOrReview) return true;
  }
  return false;
}

export function matchesCodeOrFeatureQueryPatterns(
  msg,
  { ignoreDispatchBlock = false, skipTrivialAckCheck = false, pluginHost = null } = {},
) {
  if (!msg) return false;
  const ownText = String(msg.cleanText || msg.text || "").trim();
  const quoteText = joinQuoteTexts(msg).trim();
  const haystack = quoteText ? (ownText ? `${ownText}\n${quoteText}` : quoteText) : ownText;
  if (!haystack) return false;
  if (!skipTrivialAckCheck && isPureTrivialGroupAck(msg)) return false;
  if (!ignoreDispatchBlock && isLikelyRequirementDispatch(msg, { pluginHost })) return false;
  if (CODE_ERROR_SYMPTOM_RE.test(haystack)) return true;
  if (CODE_OR_FEATURE_SUBJECT_RE.test(haystack) && CONSULTATION_INTENT_CUE_RE.test(haystack)) {
    return true;
  }
  return false;
}

export function matchesGroupMentionScope(
  msg,
  { hasRecentMrContext = null, hasRecentReviewContext = null, hasActiveThread = null, pluginHost = null } = {},
) {
  if (!msg) return { matched: false, kind: "none", reason: "group_non_mr_ignored" };
  if (isPureTrivialGroupAck(msg)) {
    return { matched: false, kind: "trivial_ack", reason: "group_non_mr_ignored" };
  }
  if (matchesCodeReviewPatterns(msg, { pluginHost })) {
    return { matched: true, kind: "mr_review", reason: "group_mr_matched" };
  }
  const recentCheck = typeof hasRecentReviewContext === "function" ? hasRecentReviewContext : hasRecentMrContext;
  if (typeof recentCheck === "function" && Boolean(recentCheck(msg))) {
    return { matched: true, kind: "recent_mr", reason: "group_mr_matched" };
  }
  if (isLikelyRequirementDispatch(msg, { pluginHost })) {
    return { matched: false, kind: "dispatch", reason: "group_non_mr_ignored" };
  }
  if (matchesCodeOrFeatureQueryPatterns(msg, { ignoreDispatchBlock: true, skipTrivialAckCheck: true, pluginHost })) {
    return { matched: true, kind: "code_query", reason: "group_code_query_matched" };
  }
  if (typeof hasActiveThread === "function" && Boolean(hasActiveThread(msg))) {
    const ownText = String(msg.cleanText || msg.text || "").trim();
    const hasQuotes = Array.isArray(msg.quotes) && msg.quotes.length > 0;
    const isSocial = ownText && NON_WORK_SOCIAL_RE.test(ownText);
    if (!isSocial && (hasQuotes || GROUP_THREAD_FOLLOWUP_CUE_RE.test(ownText))) {
      return { matched: true, kind: "active_thread", reason: "group_mr_thread_followup" };
    }
  }
  return { matched: false, kind: "other", reason: "group_non_mr_ignored" };
}

export function shouldFastSkipGroupMentionBeforeTriage(msg, { pluginHost = null, config = null } = {}) {
  if (!msg) return true;
  if (pluginHost && typeof pluginHost.getTriageProviders === "function") {
    for (const provider of pluginHost.getTriageProviders()) {
      if (typeof provider?.shouldFastSkip === "function") {
        try {
          if (provider.shouldFastSkip(msg, { config })) return true;
        } catch {
          // Ignore faulty plugin triage hook
        }
      }
    }
  }
  if (isPureTrivialGroupAck(msg)) return true;
  if (matchesCodeReviewPatterns(msg, { pluginHost })) return false;
  if (
    isLikelyRequirementDispatch(msg, { pluginHost }) &&
    !matchesCodeOrFeatureQueryPatterns(msg, { ignoreDispatchBlock: true, skipTrivialAckCheck: true, pluginHost })
  ) {
    return true;
  }
  return false;
}

function normalizeTimestampMs(rawTs) {
  const num = Number(rawTs);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
}

function stripSimpleHtml(str) {
  const raw = String(str ?? "");
  if (!raw) return "";
  if (!raw.includes("<") && !raw.includes("&")) return raw;
  let out = raw;
  if (out.includes("<")) {
    out = out
      .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => {
        const cleanLabel = String(label || "").replace(/<[^>]+>/g, "").trim();
        const cleanHref = String(href || "").trim();
        if (!cleanHref) return cleanLabel;
        if (!cleanLabel || cleanLabel === cleanHref) return cleanHref;
        return `[${cleanLabel}](${cleanHref})`;
      })
      .replace(/<[^>]+>/g, "");
  }
  if (out.includes("&")) {
    out = out
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, "\"")
      .replace(/&nbsp;/g, " ");
  }
  return out;
}

function extractTextFromContent(content) {
  if (!content || typeof content !== "object") return "";
  if (Array.isArray(content.textData)) {
    return content.textData
      .map((item) => {
        if (!item || typeof item !== "object") return "";
        const extra = item.extra && typeof item.extra === "object" ? item.extra : null;
        if (item.type === "docs" && extra?.url) {
          return `[云文档: ${extra.title || item.raw || "文档"}](${extra.url})`;
        }
        if ((item.type === "link" || item.type === "url") && extra?.url) {
          return `[${item.raw || extra.url}](${extra.url})`;
        }
        if (item.type === "image") {
          return "[图片]";
        }
        return String(item.raw ?? "");
      })
      .join("");
  }
  if (content.type === "image") return "[图片]";
  if (content.type === "file" || content.type === "video" || content.type === "audio") {
    const label = content.type === "video" ? "视频" : content.type === "audio" ? "语音" : "文件";
    const name = content.extra?.name ? ` ${content.extra.name}` : "";
    return `[${label}${name}]`;
  }
  if (typeof content.url === "string" && content.url) {
    return `[${content.title || content.extra || "链接"}](${content.url})`;
  }
  if (typeof content.content === "string" && content.content) return content.content;
  if (typeof content.extra === "string" && content.extra) return content.extra;
  return "";
}

function collectMentionsFromTextData(textData, out) {
  if (!Array.isArray(textData)) return;
  for (const item of textData) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "mention" || item.type === "at") {
      const extra = item.extra && typeof item.extra === "object" ? item.extra : {};
      const remindType = Number(extra.remindType ?? 0);
      const targetId = extractGenericUserId(extra, ["targetId", "userId", "accountId"]);
      const raw = String(item.raw ?? "");
      const isAll =
        remindType === 1 ||
        targetId === "0" ||
        targetId.toLowerCase() === "all" ||
        /^@(all|所有人)$/i.test(raw.trim());
      const mention = { targetId, remindType, raw, isAll };
      if (extra.startIndex !== undefined && Number.isFinite(Number(extra.startIndex))) {
        mention.startIndex = Number(extra.startIndex);
      }
      out.push(mention);
    }
  }
}

function extractMentions(raw, fullText) {
  const mentions = [];
  const content = raw?.content;
  if (content && typeof content === "object") {
    collectMentionsFromTextData(content.textData, mentions);
    if (raw.type === "REFERENCE" && content.content && typeof content.content === "object") {
      collectMentionsFromTextData(content.content.content?.textData, mentions);
      collectMentionsFromTextData(content.content.textData, mentions);
    }
  }

  for (const listField of [
    raw?.remindBody,
    content?.mentions,
    content?.content?.remindBody,
    raw?.mentionList,
    raw?.atUserIds,
    raw?.mentions,
  ]) {
    if (!Array.isArray(listField)) continue;
    for (const entry of listField) {
      if (typeof entry === "string" || typeof entry === "number") {
        const id = String(entry);
        mentions.push({ targetId: id, remindType: id === "0" ? 1 : 2, raw: "", isAll: id === "0" });
      } else if (entry && typeof entry === "object") {
        const id = extractGenericUserId(entry, ["targetId", "userId", "accountId", "id"]);
        const remindType = Number(entry.remindType ?? entry.mentionType ?? 0);
        const isAll = remindType === 1 || id === "0" || Boolean(entry.isAll);
        const mention = {
          targetId: id,
          remindType,
          raw: String(entry.raw ?? entry.userName ?? entry.name ?? ""),
          isAll,
        };
        const rawStart = entry.startIndex ?? entry.mentionStart;
        if (rawStart !== undefined && rawStart !== null && Number.isFinite(Number(rawStart))) {
          mention.startIndex = Number(rawStart);
        }
        mentions.push(mention);
      }
    }
  }

  // HTML mention spans: <span class="mention" data-*-user-id="123">@Name</span>
  if (fullText && /data-[a-z0-9-]*user-id=/i.test(fullText)) {
    const spanRe = /data-[a-z0-9-]*user-id=["']([^"']+)["'][^>]*>([^<]*)</gi;
    let match;
    while ((match = spanRe.exec(fullText)) !== null) {
      mentions.push({
        targetId: String(match[1]),
        remindType: 2,
        raw: String(match[2] || ""),
        isAll: false,
      });
    }
  }

  return mentions;
}

function extractQuoteOrigins(raw) {
  if (raw?.type !== "REFERENCE") return [];
  const origins = raw?.content?.origins;
  if (!Array.isArray(origins) || origins.length === 0) return [];

  let profileMap = {};
  if (typeof raw?.msgExtra?.profile === "string") {
    try {
      profileMap = JSON.parse(raw.msgExtra.profile) || {};
    } catch {
      profileMap = {};
    }
  }

  return origins.map((q) => {
    const fromId = String(q?.fromId ?? q?.senderId ?? "");
    const rawFromName = profileMap?.[fromId]?.name || q?.fromName || q?.senderName || fromId;
    const fromName = String(rawFromName).replace(/[:：]\s*$/, "").trim();
    const rawText = stripSimpleHtml(String(q?.raw ?? q?.brief ?? "")).replace(/^[^:：]+[:：]\s*/, "").trim();
    const ids = [q?.msgId, q?.id, q?.originalMessageId, q?.seqId, q?.clientSeqId]
      .filter((v) => v !== undefined && v !== null && String(v) !== "")
      .map(String);
    return {
      ids: [...new Set(ids)],
      fromId,
      fromName,
      text: rawText,
    };
  });
}

export function resolveSessionId(raw) {
  if (!raw || typeof raw !== "object") return "";
  for (const candidate of [raw.sessionId, raw.strTargetId, raw.channelId]) {
    if (typeof candidate === "string" && candidate.trim()) {
      const s = candidate.trim();
      if (s.includes("_") || s.includes(":")) return s;
      const t = raw.sessionTargetType ?? raw.chatTargetType ?? raw.targetType;
      if (t !== undefined && t !== null) return `${t}_${s}`;
      return s;
    }
  }
  const targetId = raw.sessionTargetId ?? raw.targetId;
  if (targetId !== undefined && targetId !== null && String(targetId).trim()) {
    const t = raw.sessionTargetType ?? raw.chatTargetType ?? raw.targetType ?? 0;
    return `${t}_${String(targetId).trim()}`;
  }
  return "";
}

export function normalizeIncomingMessage(raw) {
  const sessionId = resolveSessionId(raw);
  const explicitChatType = String(raw?.chatType || "").trim().toLowerCase();
  const chatType =
    explicitChatType === "group" || explicitChatType === "dm"
      ? explicitChatType
      : sessionId.startsWith("4_") || sessionId.startsWith("2_")
        ? "group"
        : "dm";
  const msgId = String(raw?.id ?? raw?.msgId ?? raw?.messageId ?? raw?.seqId ?? raw?.clientSeqId ?? "");
  const seqId = String(raw?.seqId ?? raw?.clientSeqId ?? raw?.id ?? raw?.msgId ?? raw?.messageId ?? "");
  const allIds = [...new Set(
    [raw?.id, raw?.originalMessageId, raw?.msgId, raw?.messageId, raw?.seqId, raw?.clientSeqId]
      .filter((v) => v !== undefined && v !== null && String(v) !== "")
      .map(String),
  )];
  const senderId = String(
    raw?._fromId ??
      raw?.fromId ??
      raw?.fromUserId ??
      extractGenericUserId(raw?.from, ["userId", "accountId", "id"]) ??
      raw?.senderId ??
      "",
  ).trim() || String(raw?.senderId ?? "");
  const senderName = String(
    raw?.from?.displayName ??
      raw?.from?.name ??
      raw?.from?.username ??
      raw?.senderName ??
      senderId ??
      "",
  ).trim();
  const senderUserName = String(raw?.from?.username ?? raw?.from?.userName ?? raw?.senderUserName ?? "").trim();
  const senderType = String(raw?.from?.type ?? raw?.senderType ?? "").trim().toUpperCase();
  const messageType = String(raw?.type ?? raw?.content?.type ?? "TEXT");

  let rawText = "";
  const content = raw?.content;
  if (content && typeof content === "object") {
    if (messageType === "REFERENCE" && content.content && typeof content.content === "object") {
      rawText = extractTextFromContent(content.content.content ?? content.content);
    } else if (messageType === "MIX_CARD" && Array.isArray(content.blocks)) {
      rawText = content.blocks
        .filter((b) => b?.text && typeof b.text === "object")
        .map((b) => String(b.text.content ?? ""))
        .join(" ");
    } else {
      rawText = extractTextFromContent(content);
    }
  } else if (typeof content === "string") {
    rawText = content;
  }
  if (!rawText && typeof raw?.text === "string") {
    rawText = raw.text;
  }
  if (!rawText && typeof raw?.brief === "string") {
    rawText = raw.brief;
  }

  const mentions = extractMentions(raw, rawText);
  const quotes = Array.isArray(raw?.quotes) ? raw.quotes : extractQuoteOrigins(raw);
  const text = stripSimpleHtml(rawText).trim();
  const isSystemMessage =
    SYSTEM_MESSAGE_TYPES.has(messageType.toUpperCase()) ||
    (!senderId && !senderName && (messageType === "RICH_NOTICE" || messageType === "MIX_CARD"));

  return {
    ...(raw?.channel ? { channel: String(raw.channel) } : {}),
    sessionId,
    chatType,
    msgId,
    seqId,
    allIds,
    senderId,
    senderName: senderName || senderId || "unknown",
    senderUserName,
    senderType,
    timestampMs: normalizeTimestampMs(raw?.date ?? raw?.timestamp ?? raw?.timestampMs ?? raw?.createTime),
    isSendByMe: Boolean(raw?.isSendByMe),
    messageType,
    text,
    mentions,
    quotes,
    isSystemMessage,
    raw,
  };
}

export function isMentioningMe(msg, { myUserId = "", myUserName = "", myDisplayName = "", triggerOnMentionAll = false } = {}) {
  const myIdStr = String(myUserId || "").trim();
  for (const m of msg.mentions || []) {
    if (m.isAll) {
      if (triggerOnMentionAll) return true;
      continue;
    }
    if (myIdStr && m.targetId && String(m.targetId) === myIdStr) {
      return true;
    }
    if (myDisplayName && m.raw && m.raw.trim() === `@${myDisplayName}`) {
      return true;
    }
    if (myUserName && m.raw && m.raw.trim().toLowerCase() === `@${myUserName.toLowerCase()}`) {
      return true;
    }
  }

  // Fallback for plain text @DisplayName when structured mention metadata is absent
  const text = msg.text || "";
  if (text.includes("@")) {
    if (myDisplayName) {
      const re = getCachedRegex(
        _mentionBoundaryReCache,
        `cs:${myDisplayName}`,
        () => new RegExp(`@${escapeRegExp(myDisplayName)}(?:\\s|$|[,，。!?！？:：])`),
      );
      if (re.test(text)) {
        return true;
      }
    }
    if (myUserName) {
      const re = getCachedRegex(
        _mentionBoundaryReCache,
        `ci:${myUserName.toLowerCase()}`,
        () => new RegExp(`@${escapeRegExp(myUserName)}(?:\\s|$|[,，。!?！？:：])`, "i"),
      );
      if (re.test(text)) {
        return true;
      }
    }
  }
  return false;
}

export function stripLeadingSelfMention(text, { myDisplayName = "", myUserName = "", mentions = [], myUserId = "" } = {}) {
  let out = String(text ?? "").trim();
  if (!out) return out;
  const candidates = new Set();
  const myIdStr = String(myUserId || "").trim();
  for (const m of mentions || []) {
    if (!m.isAll && m.raw && (!myIdStr || !m.targetId || String(m.targetId) === myIdStr)) {
      candidates.add(m.raw.trim());
    }
  }
  if (myDisplayName) candidates.add(`@${myDisplayName}`);
  if (myUserName) candidates.add(`@${myUserName}`);

  for (const tag of candidates) {
    if (!tag) continue;
    if (tag.startsWith("@") && !out.startsWith("@")) continue;
    const re = getCachedRegex(
      _stripLeadingReCache,
      tag.toLowerCase(),
      () => new RegExp(`^${escapeRegExp(tag)}[\\s,，:：]*`, "i"),
    );
    out = out.replace(re, "").trim();
  }
  return out;
}

export function isMentioningBot(msg, binding) {
  if (!msg || !binding) return false;
  const botUserId = extractGenericUserId(binding, ["botUserId", "botId", "userId", "accountId"]);
  const botName = String(binding.botName || binding.name || "").trim();
  const botNameLower = botName.toLowerCase();
  const botNameBoundaryRe = botName
    ? getCachedRegex(
        _botBoundaryReCache,
        botNameLower,
        () => new RegExp(`@${escapeRegExp(botName)}(?:\\s|$|[,，。!?！？:：;；)）\\]】])`, "i"),
      )
    : null;

  for (const m of msg.mentions || []) {
    if (!m || m.isAll) continue;
    if (botUserId && m.targetId && String(m.targetId).trim() === botUserId) {
      return true;
    }
    const rawTag = String(m.raw || "").trim();
    if (botName && rawTag) {
      const normalizedRaw = rawTag.replace(/^@+/, "").trim().toLowerCase();
      if (normalizedRaw === botNameLower || botNameBoundaryRe.test(rawTag)) {
        return true;
      }
    }
  }

  if (botNameBoundaryRe) {
    const text = String(msg.text || "");
    if (text.includes("@") && botNameBoundaryRe.test(text)) {
      return true;
    }
  }
  return false;
}

class BoundedSet {
  constructor(limit = 2000) {
    this.limit = limit;
    this.set = new Set();
  }

  has(key) {
    return this.set.has(key);
  }

  add(key) {
    if (!key) return;
    if (this.set.has(key)) return;
    this.set.add(key);
    if (this.set.size > this.limit) {
      const oldest = this.set.values().next().value;
      if (oldest !== undefined) this.set.delete(oldest);
    }
  }
}

export function extractSendResultIds(sendResult) {
  if (!sendResult || typeof sendResult !== "object") return [];
  const items = Array.isArray(sendResult) ? sendResult : [sendResult];
  const ids = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    for (const v of [
      item.id,
      item.originalMessageId,
      item.msgId,
      item.messageId,
      item.seqId,
      item.clientSeqId,
      item.message?.id,
      item.message?.originalMessageId,
      item.message?.msgId,
      item.message?.seqId,
    ]) {
      if (v !== undefined && v !== null && String(v) !== "") {
        ids.push(String(v));
      }
    }
  }
  return [...new Set(ids)];
}

export class MessageFilter {
  constructor(options = {}) {
    this.pluginHost = options.pluginHost || null;
    this.allowedSessions = new Set(Array.isArray(options.allowedSessions) ? options.allowedSessions.map(String) : []);
    this.allowAllSessions = Boolean(options.allowAllSessions) || this.allowedSessions.has("*");
    this.allowSelfChat = Boolean(options.allowSelfChat);
    this.groupOnlyMrReview = options.groupOnlyMrReview ?? true;
    this.ignoreBotSenders = options.ignoreBotSenders ?? true;
    this.botNamePatterns =
      Array.isArray(options.botNamePatterns) && options.botNamePatterns.length > 0
        ? compilePatterns(options.botNamePatterns)
        : DEFAULT_BOT_NAME_PATTERNS;
    const tf = options.topicFilter || {};
    this.topicFilter = {
      enabled: Boolean(tf.enabled),
      patterns: compilePatterns(tf.patterns || []),
      allowActiveThreadFollowup: tf.allowActiveThreadFollowup ?? true,
      followupWindowMs: (tf.followupWindowMinutes ?? 10) * 60 * 1000,
    };
    const pgt = options.pinnedGroupTriage || {};
    this.pinnedGroupTriage = {
      enabled: Boolean(pgt.enabled),
      includeDm: pgt.includeDm !== undefined ? Boolean(pgt.includeDm) : Boolean(pgt.enabled),
    };
    const bt = options.botMessageTriage || {};
    this.botMessageTriage = {
      enabled: bt.enabled !== undefined ? Boolean(bt.enabled) : Boolean(pgt.enabled),
      includeGroup: bt.includeGroup !== undefined ? Boolean(bt.includeGroup) : true,
      includeDm: bt.includeDm !== undefined ? Boolean(bt.includeDm) : true,
    };
    const hg = options.humanMessageGuard || {};
    this.humanMessageGuard = {
      enabled: hg.enabled ?? true,
      allowReplyToHumanSessions: new Set(
        Array.isArray(hg.allowReplyToHumanSessions) ? hg.allowReplyToHumanSessions.map(String) : [],
      ),
      dmCooldownMs: (hg.dmCooldownMinutes ?? 15) * 60 * 1000,
      groupCooldownMs: (hg.groupCooldownMinutes ?? 5) * 60 * 1000,
      delegationPatterns:
        Array.isArray(hg.delegationPatterns) && hg.delegationPatterns.length > 0
          ? compilePatterns(hg.delegationPatterns)
          : DEFAULT_HUMAN_DELEGATION_PATTERNS,
    };
    this.myUserId = String(options.myUserId || "");
    this.myUserName = String(options.myUserName || "");
    this.myDisplayName = String(options.myDisplayName || "");
    this.triggerOnMentionAll = Boolean(options.triggerOnMentionAll);
    this.startedAt = options.startedAt ?? Date.now();
    this.ignoreOlderThanMs = options.ignoreOlderThanMs ?? 15000;
    this.seenIds = new BoundedSet(options.maxDedupSize ?? 2000);
    this.ownSentIds = new BoundedSet(1000);
    this.ownSentFingerprints = []; // { sessionId, text, expiresAt }
  }

  setAccountInfo(account) {
    if (!account || typeof account !== "object") return;
    const resolvedId = extractGenericUserId(account, ["userId", "myUserId", "accountId", "id"]);
    if (resolvedId) {
      this.myUserId = resolvedId;
    }
    if (account.userName || account.username || account.myUserName) {
      this.myUserName = String(account.userName || account.username || account.myUserName);
    }
    if (account.displayName || account.name || account.myDisplayName) {
      this.myDisplayName = String(account.displayName || account.name || account.myDisplayName);
    }
  }

  _normalizeFingerprint(text) {
    return stripSimpleHtml(String(text ?? "")).replace(/\s+/g, " ").trim().slice(0, 160);
  }

  _pruneOwnFingerprints(now) {
    const fps = this.ownSentFingerprints;
    if (fps.length === 0 || fps[0].expiresAt > now) return;
    let firstValid = 0;
    while (firstValid < fps.length && fps[firstValid].expiresAt <= now) {
      firstValid++;
    }
    if (firstValid >= fps.length) {
      fps.length = 0;
    } else if (firstValid > 0) {
      fps.splice(0, firstValid);
    }
  }

  rememberOwnSent(sessionId, text, sendResult, conversationId = null) {
    const ids = extractSendResultIds(sendResult);
    for (const id of ids) {
      this.ownSentIds.add(id);
    }
    const normalizedText = this._normalizeFingerprint(text);
    if (sessionId && normalizedText) {
      const now = Date.now();
      this._pruneOwnFingerprints(now);
      this.ownSentFingerprints.push({
        sessionId: String(sessionId),
        text: normalizedText,
        conversationId: conversationId ? String(conversationId) : null,
        expiresAt: now + 120000,
      });
    }
    return ids;
  }

  _matchOwnFingerprint(sessionId, text) {
    if (this.ownSentFingerprints.length === 0) return null;
    const now = Date.now();
    this._pruneOwnFingerprints(now);
    if (this.ownSentFingerprints.length === 0) return null;
    const prefix = this._normalizeFingerprint(text);
    if (!prefix) return null;
    for (let i = this.ownSentFingerprints.length - 1; i >= 0; i--) {
      const e = this.ownSentFingerprints[i];
      if (e.sessionId === sessionId && e.text === prefix) return e;
    }
    return null;
  }

  evaluate(rawMsg, context = {}) {
    const host = context.pluginHost || this.pluginHost;
    const msg = context.normalizedMessage || normalizeIncomingMessage(rawMsg);
    if (!msg.sessionId) {
      return { accept: false, reason: "missing_session", message: msg };
    }

    // Deduplicate across seqId/msgId/clientSeqId
    if (msg.allIds.length > 0) {
      if (msg.allIds.some((id) => this.seenIds.has(id))) {
        return { accept: false, reason: "duplicate", message: msg };
      }
      for (const id of msg.allIds) this.seenIds.add(id);
    }

    // Ignore old historical sync messages delivered right after connecting
    if (this.ignoreOlderThanMs >= 0 && msg.timestampMs > 0 && msg.timestampMs < this.startedAt - this.ignoreOlderThanMs) {
      return { accept: false, reason: "stale_history", message: msg };
    }

    // Anti-loop 1: NEVER respond to replies sent by this bridge itself (even in self-chat)
    const fpMatch = this._matchOwnFingerprint(msg.sessionId, msg.text);
    if (msg.allIds.some((id) => this.ownSentIds.has(id)) || fpMatch) {
      return {
        accept: false,
        reason: "bridge_reply_echo",
        message: msg,
        matchedConversationId: fpMatch?.conversationId || null,
      };
    }

    // Anti-loop 2: Owner's own human messages
    const isFromMe = msg.isSendByMe || (this.myUserId && msg.senderId && msg.senderId === this.myUserId);
    const isSelfChatSession = Boolean(this.myUserId && msg.sessionId === `0_${this.myUserId}`);
    if (isFromMe && !(this.allowSelfChat && isSelfChatSession)) {
      const delegation = parseHumanDelegation(msg.text, this.humanMessageGuard.delegationPatterns);
      // Owner explicitly quoted a peer's message and replied with `/agent ...` -> immediately delegate to Agent!
      const quotedPeer = (msg.quotes || []).some((q) => !this.myUserId || (q.fromId && String(q.fromId) !== this.myUserId));
      if (delegation.delegated && quotedPeer) {
        return {
          accept: true,
          reason: "human_explicit_delegation",
          message: {
            ...msg,
            cleanText: delegation.strippedText || "请根据我引用的这条消息内容帮我处理并回复。",
            isDelegatedByOwner: true,
          },
        };
      }
      return {
        accept: false,
        reason: "self_message",
        message: msg,
        humanDelegated: delegation.delegated,
      };
    }

    const isBot = !isFromMe && isBotSender(msg, this.botNamePatterns);

    // Hard-block bots only when botMessageTriage is disabled; otherwise let eligible bot messages go through fast-model triage -> collab chat
    if (this.ignoreBotSenders && isBot && !this.botMessageTriage.enabled) {
      return { accept: false, reason: "bot_sender", message: msg };
    }

    if (msg.isSystemMessage || !msg.text) {
      return { accept: false, reason: "system_or_empty", message: msg };
    }

    // Whitelist check
    if (!this.allowAllSessions && !this.allowedSessions.has(msg.sessionId)) {
      return { accept: false, reason: "not_in_whitelist", message: msg };
    }

    // Group chats require @me; DMs trigger directly
    if (msg.chatType === "group") {
      const mentioned = isMentioningMe(msg, {
        myUserId: this.myUserId,
        myUserName: this.myUserName,
        myDisplayName: this.myDisplayName,
        triggerOnMentionAll: this.triggerOnMentionAll,
      });
      if (!mentioned) {
        return { accept: false, reason: "group_not_mentioned", message: msg };
      }
    }

    const cleanText =
      msg.chatType === "group"
        ? stripLeadingSelfMention(msg.text, {
            myDisplayName: this.myDisplayName,
            myUserName: this.myUserName,
            mentions: msg.mentions,
            myUserId: this.myUserId,
          })
        : msg.text;

    const normalizedMsg = { ...msg, cleanText: cleanText || msg.text, isBotSender: isBot };

    // Bot messages (group @me or DM): never enter direct auto-reply when ignoreBotSenders=true;
    // instead evaluate via fast LLM and route into a reused or new collaboration chat.
    if (this.ignoreBotSenders && isBot) {
      if (msg.chatType === "group" && !this.botMessageTriage.includeGroup) {
        return { accept: false, reason: "bot_sender", message: normalizedMsg };
      }
      if (msg.chatType === "dm" && !this.botMessageTriage.includeDm) {
        return { accept: false, reason: "bot_sender", message: normalizedMsg };
      }
      if (msg.chatType === "group" && this.groupOnlyMrReview) {
        const matchedReview = matchesCodeReviewPatterns(normalizedMsg, { pluginHost: host });
        const recentCheck = context.hasRecentReviewContext || context.hasRecentMrContext;
        const matchedRecent =
          !matchedReview &&
          typeof recentCheck === "function" &&
          Boolean(recentCheck(normalizedMsg));
        if (!matchedReview && !matchedRecent) {
          return { accept: false, reason: "group_non_mr_ignored", message: normalizedMsg };
        }
      }
      return {
        accept: true,
        needsTriage: true,
        triageScope: "bot",
        reason: "bot_triage_pending",
        message: normalizedMsg,
      };
    }

    // Distinguish replies to human owner's own messages vs. Agent-sent messages
    let replyTargetKind = "normal";
    if (
      this.humanMessageGuard.enabled &&
      !isFromMe &&
      !this.humanMessageGuard.allowReplyToHumanSessions.has(msg.sessionId) &&
      typeof context.inspectReplyTarget === "function"
    ) {
      const guardResult = context.inspectReplyTarget(normalizedMsg, this.humanMessageGuard);
      if (guardResult && !guardResult.allow) {
        return {
          accept: false,
          reason: guardResult.kind || "reply_to_human_message",
          message: normalizedMsg,
        };
      }
      replyTargetKind = guardResult?.kind || "normal";
    }

    // Group @me scope gate: restricts auto-replies to code review and code/feature problem consultation
    if (msg.chatType === "group" && this.groupOnlyMrReview) {
      if (replyTargetKind === "reply_to_delegated_human") {
        return {
          accept: true,
          reason: "reply_to_delegated_human",
          message: normalizedMsg,
        };
      }

      if (this.pinnedGroupTriage.enabled) {
        if (shouldFastSkipGroupMentionBeforeTriage(normalizedMsg, { pluginHost: host, config: context.config })) {
          return { accept: false, reason: "group_non_mr_ignored", message: normalizedMsg };
        }
        return {
          accept: true,
          needsTriage: true,
          triageScope: "group_mr",
          reason: "group_mr_triage_pending",
          message: normalizedMsg,
        };
      }

      const recentCheck = context.hasRecentReviewContext || context.hasRecentMrContext;
      const scopeMatch = matchesGroupMentionScope(normalizedMsg, {
        pluginHost: host,
        hasRecentReviewContext: typeof recentCheck === "function" ? (m) => recentCheck(m) : null,
        hasActiveThread:
          this.topicFilter.allowActiveThreadFollowup && typeof context.hasActiveThread === "function"
            ? (m) => context.hasActiveThread(m, this.topicFilter.followupWindowMs)
            : null,
      });

      if (!scopeMatch.matched) {
        return { accept: false, reason: "group_non_mr_ignored", message: normalizedMsg };
      }

      return {
        accept: true,
        reason: scopeMatch.reason,
        message: normalizedMsg,
      };
    }

    // Pinned groups & DMs use fast LLM triage instead of regex topicFilter (unless explicitly owner-delegated or self-chat)
    const isPinnedGroup =
      msg.chatType === "group" &&
      this.pinnedGroupTriage.enabled &&
      replyTargetKind !== "reply_to_delegated_human" &&
      typeof context.isPinnedGroup === "function" &&
      Boolean(context.isPinnedGroup(msg.sessionId));

    if (isPinnedGroup) {
      return {
        accept: true,
        needsTriage: true,
        triageScope: "pinned_group",
        reason: "pinned_group_triage_pending",
        message: normalizedMsg,
      };
    }

    const shouldTriageDm =
      msg.chatType === "dm" &&
      !isFromMe &&
      this.pinnedGroupTriage.includeDm &&
      replyTargetKind !== "reply_to_delegated_human";

    if (shouldTriageDm) {
      return {
        accept: true,
        needsTriage: true,
        triageScope: "dm",
        reason: "dm_triage_pending",
        message: normalizedMsg,
      };
    }

    // Optional topic gate (non-pinned groups, or DMs when fast DM triage is disabled)
    if (this.topicFilter.enabled && replyTargetKind !== "reply_to_delegated_human") {
      const matchedTopic = matchesTopicPatterns(normalizedMsg, this.topicFilter.patterns);
      if (!matchedTopic) {
        const allowFollowup =
          this.topicFilter.allowActiveThreadFollowup &&
          typeof context.hasActiveThread === "function" &&
          Boolean(context.hasActiveThread(normalizedMsg, this.topicFilter.followupWindowMs));
        if (!allowFollowup) {
          return { accept: false, reason: "topic_not_matched", message: normalizedMsg };
        }
        return {
          accept: true,
          reason: msg.chatType === "group" ? "group_mentioned_thread_followup" : "dm_thread_followup",
          message: normalizedMsg,
        };
      }
    }

    return {
      accept: true,
      reason:
        replyTargetKind === "reply_to_delegated_human"
          ? "reply_to_delegated_human"
          : msg.chatType === "group"
            ? "group_mentioned"
            : "dm_whitelisted",
      message: normalizedMsg,
    };
  }
}
