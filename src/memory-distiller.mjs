import os from "node:os";
import { execAgyCli, parseAgyJsonOutput } from "./agent-runner.mjs";
import {
  DEFAULT_MEMORY_CONFIG,
  MEMORY_KINDS,
  MEMORY_ROLES,
  MEMORY_SCOPES,
  normalizeMemoryConfig,
  normalizeRepoKey,
} from "./memory-store.mjs";
import {
  computeTokenSetMetrics,
  extractFilteredTokenSet,
  resolveChatRepoKey,
} from "./memory-retriever.mjs";

const MAX_OPERATIONS_PER_PASS = 2;
const MAX_CATALOG_MEMORIES = 80;
const DEFAULT_DISTILL_MAX_CHARS = 12000;
const CREATE_DEDUPE_JACCARD_THRESHOLD = 0.6;
const INCREMENTAL_PATCH_PREFIX_RE = /^\s*(?:补充|在原有(?:口径|约定|基础)上补充)[：:]/;
const AUTOMATED_TASK_TITLE_RE = /^\s*\[定时任务\]/;
const OWNER_CORRECTION_RE =
  /不要|严禁|禁止|别再|以后|记住|必须|改成|不对|错了|噪音|规范|原则|偏好|默认|总是|每次|红线|禁区|结论|决定|最终/;
const CONCLUSION_SIGNAL_RE =
  /根因|根本原因|结论|总结|最终方案|修复方案|解决|避坑|教训|踩坑|SOP|工作流|规范|约定|核准|已合并|mr_merged|验证通过/i;

const LOW_INFO_ACK_TOKENS = new Set([
  "收到",
  "好的",
  "好",
  "行",
  "可以",
  "ok",
  "okay",
  "yes",
  "yep",
  "yeah",
  "no",
  "nope",
  "继续",
  "谢谢",
  "多谢",
  "感谢",
  "确认",
  "明白",
  "了解",
  "知道了",
  "没问题",
  "赞",
  "棒",
  "嗯",
  "嗯嗯",
  "哦",
  "哈哈",
  "加油",
  "辛苦了",
  "麻烦了",
  "好的呢",
  "收到啦",
  "同意",
  "通过",
  "lgtm",
  "done",
  "thx",
  "thanks",
  "gotit",
  "sure",
  "ack",
  "+1",
]);

const NOISY_SYSTEM_SENDERS = new Set(["Worktree", "防循环护栏"]);
const NOISY_SYSTEM_PATTERNS = [
  /^已创建协作对话/,
  /拉入「.*」.*加入协作群/,
  /^已将「.*」移出协作群/,
  /^已(?:清空|打断|取消)「.*」.*排队消息/,
  /^已重置「.*」.*会话上下文/,
  /^为「.*」就绪(?:工作目录|他人\s*MR)/,
  /本轮已中止/,
  /^已(?:暂停|恢复)\s+.*(?:自动转发|实时监听)/,
  /自动合并已(?:开启|关闭)/,
  /^(?:正在|开始)(?:准备|连接|重连|同步|轮询|加载|预热|启动|等待|检查)/,
  /^(?:工作目录|Worktree|依赖预热|心跳|状态更新|系统状态|队列状态)/i,
  /^(?:状态|系统状态|进度|队列)[：:]/,
  /^(?:connected|reconnecting|disconnected|heartbeat|ping|pong|syncing|loading|idle|busy)\b/i,
  /连续自动角色接力已达到上限/,
  /^(?:已切换|已更新|已修改)(?:模型|配置|cwd|工作目录|标题)/i,
];

export const MEMORY_DISTILL_JSON_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["operations", "summaryNote"],
  properties: {
    summaryNote: { type: "string" },
    operations: {
      type: "array",
      maxItems: MAX_OPERATIONS_PER_PASS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "confidence", "reason"],
        properties: {
          action: { type: "string", enum: ["create", "update", "supersede", "skip"] },
          targetRef: { type: "string" },
          targetId: { type: "string" },
          reusabilityCheck: { type: "string" },
          kind: { type: "string", enum: ["workflow", "pitfall", "preference", "repo_knowledge"] },
          scope: { type: "string", enum: ["global", "repo"] },
          repoKey: { type: "string" },
          roles: {
            type: "array",
            items: { type: "string", enum: ["all", "moderator", "dev", "qa", "mr_review", "custom"] },
          },
          title: { type: "string" },
          summary: { type: "string" },
          trigger: { type: "string" },
          content: { type: "string" },
          antiPatterns: { type: "array", items: { type: "string" } },
          tags: { type: "array", items: { type: "string" } },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
        },
      },
    },
  },
});

function isLowInfoShortReply(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed || trimmed.includes("\n")) return false;
  if (trimmed.length > 8) return false;
  const stripped = trimmed
    .replace(/[。.!！~～?？,，、\s👌👍🙏✅]+/g, " ")
    .trim()
    .toLowerCase();
  if (!stripped) return true;
  const compact = stripped.replace(/\s+/g, "");
  if (LOW_INFO_ACK_TOKENS.has(compact)) return true;
  const parts = stripped.split(/\s+/).filter(Boolean);
  return parts.length > 0 && parts.every((p) => LOW_INFO_ACK_TOKENS.has(p));
}

function truncateInline(text, maxLen = 80) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function normalizeTitleForDedupe(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

function isDuplicateCreateCandidate(payload, existingEntries = []) {
  const targetScope = String(payload.scope || "global").toLowerCase();
  const targetRepo = String(payload.repoKey || "").toLowerCase();
  const candNormTitle = normalizeTitleForDedupe(payload.title);
  const candSummary = String(payload.summary || "").trim() || String(payload.content || "").split("\n")[0] || "";
  const candTitleTokens = extractFilteredTokenSet(payload.title || "");
  const candCombinedTokens = extractFilteredTokenSet(`${payload.title || ""} ${candSummary}`);

  for (const existing of existingEntries) {
    if (!existing) continue;
    if (existing.status !== "active" && existing.status !== "pending") continue;
    if (String(existing.scope || "").toLowerCase() !== targetScope) continue;
    if (targetScope === "repo" && String(existing.repoKey || "").toLowerCase() !== targetRepo) continue;

    // 1. Normalized title exact/containment overlap
    const existNormTitle = normalizeTitleForDedupe(existing.title);
    if (candNormTitle && existNormTitle) {
      if (candNormTitle === existNormTitle) {
        return { duplicate: true, matchedId: existing.id, reason: "exact_title" };
      }
      const minLen = Math.min(candNormTitle.length, existNormTitle.length);
      const maxLen = Math.max(candNormTitle.length, existNormTitle.length);
      if (
        minLen >= 6 &&
        maxLen > 0 &&
        minLen / maxLen >= 0.65 &&
        (candNormTitle.includes(existNormTitle) || existNormTitle.includes(candNormTitle))
      ) {
        return { duplicate: true, matchedId: existing.id, reason: "title_containment" };
      }
    }

    // 2. Title token Jaccard
    const existTitleTokens = extractFilteredTokenSet(existing.title || "");
    const titleMetrics = computeTokenSetMetrics(candTitleTokens, existTitleTokens);
    if (titleMetrics.intersection >= 2 && titleMetrics.jaccard >= 0.72) {
      return { duplicate: true, matchedId: existing.id, reason: `title_jaccard(${titleMetrics.jaccard.toFixed(2)})` };
    }

    // 3. Combined title + summary lexical Jaccard >= 0.60
    const existCombinedTokens = extractFilteredTokenSet(`${existing.title || ""} ${existing.summary || ""}`);
    const combinedMetrics = computeTokenSetMetrics(candCombinedTokens, existCombinedTokens);
    if (combinedMetrics.intersection >= 2 && combinedMetrics.jaccard >= CREATE_DEDUPE_JACCARD_THRESHOLD) {
      return {
        duplicate: true,
        matchedId: existing.id,
        reason: `combined_jaccard(${combinedMetrics.jaccard.toFixed(2)})`,
      };
    }
  }

  return { duplicate: false, matchedId: "", reason: "" };
}

function resolveOperationTargetId(op, refToId) {
  const rawRef = String(op?.targetRef || "").trim();
  if (rawRef) {
    const normRef = rawRef.startsWith("#") ? rawRef : /^\d+$/.test(rawRef) ? `#${rawRef}` : rawRef;
    if (refToId.has(normRef)) return refToId.get(normRef);
    if (rawRef.startsWith("mem_")) return rawRef;
  }
  const rawTargetId = String(op?.targetId || "").trim();
  if (rawTargetId) {
    const normAsRef = rawTargetId.startsWith("#")
      ? rawTargetId
      : /^\d+$/.test(rawTargetId)
        ? `#${rawTargetId}`
        : "";
    if (normAsRef && refToId.has(normAsRef)) return refToId.get(normAsRef);
    return rawTargetId;
  }
  return "";
}

function collectCatalogMemoriesForDistill(memoryStore, repoKey = "") {
  const repoLower = String(repoKey || "").trim().toLowerCase();
  const entries = memoryStore.getIndexEntries().filter((entry) => {
    if (!entry) return false;
    if (entry.status !== "active" && entry.status !== "pending") return false;
    if (entry.scope === "global") return true;
    if (entry.scope === "repo" && repoLower) {
      return String(entry.repoKey || "").toLowerCase() === repoLower;
    }
    return false;
  });

  entries.sort(
    (a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
      String(a.id).localeCompare(String(b.id)),
  );

  const limited = entries.slice(0, MAX_CATALOG_MEMORIES);
  const refToId = new Map();
  const catalog = limited.map((entry, idx) => {
    const ref = `#${idx + 1}`;
    refToId.set(ref, entry.id);
    return { ...entry, ref };
  });
  return { catalog, refToId };
}

function isNoisyMessage(msg) {
  if (!msg || typeof msg !== "object") return true;
  const isSystem = msg.kind === "system" || msg.sender?.role === "system" || msg.sender?.memberId === "system";
  const text = String(msg.text || "").replace(/\s+/g, " ").trim();
  if (!text) return true;
  if (!isSystem) return false;
  if (msg.transient === true || msg.meta?.transient === true || msg.subtype === "status") return true;
  if (NOISY_SYSTEM_SENDERS.has(String(msg.sender?.label || "").trim())) return true;
  for (const re of NOISY_SYSTEM_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

function parseJsonObjectLoose(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("Empty distiller response");
  try {
    return JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue
      }
    }
    let depth = 0;
    let start = -1;
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          try {
            return JSON.parse(raw.slice(start, i + 1));
          } catch {
            start = -1;
          }
        }
      }
    }
    throw new Error(`Invalid JSON in distiller output: ${raw.slice(0, 240)}`);
  }
}

/**
 * Extract clean incremental messages & resource summaries from a chat after `watermark`.
 */
export function extractChatDeltaForDistill(
  chat,
  { watermark = null, force = false, maxChars = DEFAULT_DISTILL_MAX_CHARS } = {},
) {
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  if (timeline.length === 0) {
    return {
      deltaText: "",
      meaningfulCount: 0,
      ownerMessageCount: 0,
      lastMsgId: "",
      messageIds: [],
      hasMilestoneSignal: false,
      skippedReason: "empty_timeline",
    };
  }

  let startIdx = 0;
  const wmId = !force && watermark?.lastDistilledMsgId ? String(watermark.lastDistilledMsgId).trim() : "";
  if (wmId) {
    // Watermark is almost always near the tail of timeline; scan backwards for O(delta)
    for (let i = timeline.length - 1; i >= 0; i--) {
      if (String(timeline[i]?.id || "") === wmId) {
        startIdx = i + 1;
        break;
      }
    }
  }

  const slice = timeline.slice(startIdx);
  const lastMsg = timeline[timeline.length - 1];
  const lastMsgId = String(lastMsg?.id || "").trim();

  if (slice.length === 0) {
    return {
      deltaText: "",
      meaningfulCount: 0,
      ownerMessageCount: 0,
      lastMsgId,
      messageIds: [],
      hasMilestoneSignal: false,
      skippedReason: "no_new_messages",
    };
  }

  const rawCandidates = [];
  const substantive = [];
  let hasMilestoneSignal = false;
  let ownerMessageCount = 0;

  for (const msg of slice) {
    if (isNoisyMessage(msg)) continue;
    const kind =
      msg.kind === "owner" || msg.sender?.role === "owner"
        ? "owner"
        : msg.kind === "system" || msg.sender?.role === "system"
          ? "system"
          : "member";
    const author = String(msg.sender?.label || (kind === "owner" ? "主人" : kind === "system" ? "系统" : "成员")).trim();
    const roleTag = String(msg.sender?.role || "").trim();
    const rawText = String(msg.text || "").trim();

    if (kind === "owner") {
      ownerMessageCount++;
    }

    if (
      msg.meta?.eventType === "dispatch_batch_done" ||
      /mr_merged|已确认合并|核准通过|已 \+1 核准|已回发/i.test(rawText)
    ) {
      hasMilestoneSignal = true;
    }

    const lowInfo = isLowInfoShortReply(rawText);
    const entry = {
      id: String(msg.id || "").trim(),
      kind,
      author,
      roleTag,
      text: rawText,
      ts: Number(msg.ts || 0),
      lowInfo,
      isOwnerCorrection: kind === "owner" && OWNER_CORRECTION_RE.test(rawText),
      isConclusion: CONCLUSION_SIGNAL_RE.test(rawText),
    };
    rawCandidates.push(entry);
    if (!lowInfo) {
      substantive.push(entry);
    }
  }

  // Filter out pure low-info short replies ("收到/好的/OK/继续/谢谢/确认" etc. <=8 chars)
  // unless the overall conversation delta is very short (<= 3 messages) and has >= 1 substantive msg.
  const meaningful =
    substantive.length === 0
      ? []
      : rawCandidates.length <= 3
        ? rawCandidates
        : substantive;

  const resources = (Array.isArray(chat?.resources) ? chat.resources : [])
    .filter((r) => r && !r.dismissed && (r.kind === "doc" || r.kind === "test" || r.kind === "artifact"))
    .slice(-8);

  // NOTE: Do NOT set hasMilestoneSignal = true merely because resources.length > 0;
  // registered artifacts/docs must not bypass minDeltaMessages.

  if (meaningful.length === 0) {
    return {
      deltaText: "",
      meaningfulCount: 0,
      ownerMessageCount,
      lastMsgId,
      messageIds: [],
      hasMilestoneSignal,
      skippedReason: "only_noisy_messages",
    };
  }

  // Budget packing: prioritize owner corrections/directives, owner turns, conclusion turns, head & tail
  const lines = [];
  let usedChars = 0;

  if (resources.length > 0) {
    const resLines = ["【本对话登记的关键产物/测试】"];
    for (const r of resources) {
      const line = `- [${r.kind}${r.status ? `/${r.status}` : ""}] ${String(r.title || "").slice(0, 100)}${r.summary ? `：${String(r.summary).slice(0, 180)}` : ""}`;
      resLines.push(line);
    }
    const block = `${resLines.join("\n")}\n`;
    lines.push(block);
    usedChars += block.length;
  }

  const maxMsgs = 36;
  const priorityOrder = [];
  const addedPriority = new Set();
  const pushPriority = (idx) => {
    if (idx < 0 || idx >= meaningful.length || addedPriority.has(idx)) return;
    addedPriority.add(idx);
    priorityOrder.push(idx);
  };

  // 1. Owner corrections & explicit rules first
  for (let i = 0; i < meaningful.length; i++) {
    if (meaningful[i].isOwnerCorrection) pushPriority(i);
  }
  // 2. Remaining owner messages
  for (let i = 0; i < meaningful.length; i++) {
    if (meaningful[i].kind === "owner") pushPriority(i);
  }
  // 3. Conclusion / root-cause / verification turns (newest first)
  for (let i = meaningful.length - 1; i >= 0; i--) {
    if (meaningful[i].isConclusion) pushPriority(i);
  }
  // 4. Recent tail context
  for (let i = meaningful.length - 1; i >= Math.max(0, meaningful.length - 14); i--) {
    pushPriority(i);
  }
  // 5. Opening context
  for (let i = 0; i < Math.min(4, meaningful.length); i++) {
    pushPriority(i);
  }
  // 6. Any remaining messages (tail to head)
  for (let i = meaningful.length - 1; i >= 0; i--) {
    pushPriority(i);
  }

  const perMsgCap = 700;
  const formattedCache = new Map();
  const formatMsg = (idx) => {
    if (formattedCache.has(idx)) return formattedCache.get(idx);
    const m = meaningful[idx];
    const cleaned = m.text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const snippet = cleaned.length > perMsgCap ? `${cleaned.slice(0, perMsgCap - 1)}…` : cleaned;
    const header = `[${m.author}${m.roleTag && m.roleTag !== "owner" && m.roleTag !== "system" ? `(${m.roleTag})` : ""}]`;
    const entryText = `${header} ${snippet}`;
    formattedCache.set(idx, entryText);
    return entryText;
  };

  // Pick highest-priority messages that fit within maxMsgs and maxChars, then emit chronologically
  const selectedIndices = [];
  for (const idx of priorityOrder) {
    if (selectedIndices.length >= maxMsgs) break;
    const entryText = formatMsg(idx);
    if (usedChars + entryText.length + 2 > maxChars && selectedIndices.length > 0) {
      continue;
    }
    selectedIndices.push(idx);
    usedChars += entryText.length + 2;
  }

  selectedIndices.sort((a, b) => a - b);
  const messageIds = [];
  for (const idx of selectedIndices) {
    lines.push(formatMsg(idx));
    if (meaningful[idx].id) messageIds.push(meaningful[idx].id);
  }

  return {
    deltaText: lines.join("\n\n"),
    meaningfulCount: meaningful.length,
    ownerMessageCount,
    lastMsgId,
    messageIds,
    hasMilestoneSignal,
    skippedReason: "",
  };
}

export function buildDistillPrompt({ chat, repoKey, deltaText, existingMemories = [], triggerReason = "" }) {
  const existingBlock =
    existingMemories.length > 0
      ? existingMemories
          .map((m, idx) => {
            const ref = m.ref || `#${idx + 1}`;
            const statusTag = `${m.status || "active"}${m.pinned ? ",置顶" : ""}`;
            const scopeTag = m.scope === "repo" && m.repoKey ? `repo:${m.repoKey}` : "global";
            const tagsTag = Array.isArray(m.tags) && m.tags.length > 0 ? ` [${m.tags.slice(0, 5).join(",")}]` : "";
            const triggerPart = m.trigger ? ` | 适用:${truncateInline(m.trigger, 60)}` : "";
            return `- ${ref} (${statusTag} · ${m.kind} · ${scopeTag}) ${truncateInline(m.title, 70)} — ${truncateInline(m.summary, 90)}${triggerPart}${tagsTag}`;
          })
          .join("\n")
      : "（暂无同作用域或全局已有记忆）";

  const rolesPresent = [
    ...new Set((chat?.members || []).map((m) => String(m?.role || "").trim()).filter(Boolean)),
  ].join(", ");

  return [
    "你是高门槛工程知识提炼器，负责从多角色协作对话中严格筛选真正具备跨对话复用价值的「长期经验记忆」，并对照已有完整目录去重或融合更新。",
    "",
    "【严格「代码事实 vs 长期记忆」宁缺毋滥准则（默认返回空 operations: []）】",
    "1. 只允许提炼未来完全不同的新对话也会反复需要的长期知识：",
    "   - workflow：可复用多步工作流 / SOP（必须有明确触发条件 + 可执行步骤 + 验收要点）；",
    "   - pitfall：真实踩坑与隐蔽根因（症状 + 根因 + 通用规避/修复方法）；",
    "   - preference：主人明确提出或反复纠正的长期工程风格、视觉审美红线、决策口径或沟通偏好；",
    "   - repo_knowledge：某仓库特有的隐蔽耦合、非显而易见的运行/构建/隔离约定。",
    "2. 【4 条硬拒绝红线（命中任一条必须放弃提取，直接返回空 operations 或 skip）】",
    "   - 红线① 严禁提取某次需求的代码实现边界、具体组件 props、CSS 像素/样式细节、接口/数据库字段名、单次 PR 评审 checklist（读代码即可知且随重构极易过时）；",
    "   - 红线② 严禁提取一次性任务进度、测试通过数量、某次 typo 修复或具体 MR/PR 编号流水账；",
    "   - 红线③ 严禁提取读一次 AGENTS.md / README.md / package.json 就能知道的常规常识；",
    "   - 红线④ 严禁提取只对单个页面、单次临时排查有效的局部细节；",
    "   - 此外严禁包含任何 API Key、Token、Cookie、密码或个人隐私信息。",
    "3. 每条非 skip 操作必须填写 reusabilityCheck：用一句话证明「未来完全不同的新对话为何会再次需要它」；说不清就不要提取！",
    "4. 【去重与完整重炼规则（使用 #N 短编号引用）】",
    "   - 先逐条核对下方「已有记忆目录（#1 ~ #N）」：若核心经验已被覆盖，严禁重复 create（直接跳过）；",
    "   - 若是对某条已有记忆的补充或演进，必须使用 action=\"update\" 并填写 targetRef（如 \"#3\"）；",
    "   - 【update 严禁写增量补丁】执行 update 时，必须输出与旧记忆整合重炼后的**完整规范标题、摘要、正文和标签**（自包含可直接替换旧版），严禁输出「补充：1)...」「在原有口径上补充：...」这类残缺补丁！",
    "   - 若新经验彻底推翻了某条过时记忆，使用 action=\"supersede\" 并填写 targetRef（如 \"#3\"）；",
    `   - 单次最多输出 ${MAX_OPERATIONS_PER_PASS} 条高密度操作；若无真正值得长期保留的经验，坚决返回 operations: []。`,
    "5. 【精准判定 scope 与 repoKey（勿盲从对话创建目录）】",
    "   - 必须根据经验实际生效的目标仓库判定 scope 与 repoKey，不要盲从当前对话的默认目录！",
    "   - 若对话虽在某业务仓发起，但经验实际作用于另一仓库或工具本身，repoKey 必须填写实际目标仓库名；若跨仓库通用或属于主人通用偏好，设 scope=\"global\" 且 repoKey=\"\"。",
    "6. 置信度评分（0~1）：明确经验证/主人确认的稳定 SOP、偏好或隐蔽根因给 0.85~0.98；有价值但尚需复核的候选给 0.65~0.84；不确定或一次性内容不要输出。",
    "",
    "【当前对话元信息】",
    `- 标题：${chat?.title || "协作对话"}`,
    `- 对话默认目录推导仓库 (仅供参考，请按实际内容判定)：${repoKey || "无（偏向全局）"}`,
    `- 触发原因：${triggerReason || "auto"}`,
    `- 参与角色：${rolesPresent || "moderator"}`,
    "",
    "【已有记忆完整目录（同仓库 + 全局 active/pending，update/supersede 请用 targetRef 如 #1）】",
    existingBlock,
    "",
    "【本次对话增量内容】",
    deltaText,
    "",
    "请严格按 JSON Schema 输出结构化 JSON，不要输出任何额外解释文本。",
  ].join("\n");
}

export class MemoryDistiller {
  constructor({
    memoryStore,
    config = {},
    agentConfig = {},
    repoMap = {},
    runDistillLlm = null,
    execAgy = null,
    logger = console,
  } = {}) {
    if (!memoryStore) throw new Error("MemoryDistiller requires memoryStore");
    this.memoryStore = memoryStore;
    this.config = normalizeMemoryConfig(config);
    this.agyBin = String(agentConfig?.agyBin || "agy");
    this.repoMap = repoMap && typeof repoMap === "object" ? { ...repoMap } : {};
    this.execAgy = execAgy || execAgyCli;
    this.runDistillLlm = runDistillLlm || null;
    this.logger = logger || console;

    this._chain = Promise.resolve();
    this._debounceTimers = new Map(); // chatId -> timer
    this._inFlightChatIds = new Set();
    this._listeners = new Set();
    this._idleSweepTimer = null;
    this._idleSweepProvider = null;
    this._closed = false;
  }

  applyConfig(memoryCfg = {}, agentCfg = {}, repoMap = null) {
    this.config = normalizeMemoryConfig(memoryCfg);
    if (agentCfg?.agyBin) this.agyBin = String(agentCfg.agyBin);
    if (repoMap && typeof repoMap === "object") {
      this.repoMap = { ...repoMap };
      this.memoryStore.setRepoMap(this.repoMap);
    }
    this._restartIdleSweepIfNeeded();
  }

  onEvent(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(type, payload = {}) {
    for (const fn of this._listeners) {
      try {
        fn({ type, ...payload });
      } catch (err) {
        this.logger?.warn?.(`[memory-distiller] listener error: ${err.message}`);
      }
    }
  }

  startIdleSweep(getActiveChats) {
    this._idleSweepProvider = typeof getActiveChats === "function" ? getActiveChats : null;
    this._restartIdleSweepIfNeeded();
  }

  _restartIdleSweepIfNeeded() {
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    if (this._closed || !this.config.enabled || !this._idleSweepProvider) return;
    const idleMinutes = Number(this.config.autoDistillOnIdleMinutes || 0);
    if (idleMinutes <= 0) return;

    const sweepIntervalMs = Math.max(60_000, Math.min(15 * 60_000, Math.floor((idleMinutes * 60_000) / 2)));
    this._idleSweepTimer = setInterval(() => {
      if (this._closed || !this.config.enabled) return;
      try {
        const chats = this._idleSweepProvider?.() || [];
        const now = Date.now();
        const idleThresholdMs = idleMinutes * 60_000;
        const idleMinDelta = Math.max(10, this.config.minDeltaMessages);
        for (const chat of chats) {
          if (!chat || chat.status === "archived" || chat.busy) continue;
          const updatedAt = Number(chat.updatedAt || 0);
          if (!updatedAt || now - updatedAt < idleThresholdMs) continue;
          const wm = this.memoryStore.getWatermark(chat.id);
          const delta = extractChatDeltaForDistill(chat, { watermark: wm });
          if (delta.meaningfulCount >= idleMinDelta) {
            this.scheduleDistill(chat, { reason: "idle_sweep", delayMs: 1000 });
          }
        }
      } catch (err) {
        this.logger?.warn?.(`[memory-distiller] idle sweep error: ${err.message}`);
      }
    }, sweepIntervalMs);
    this._idleSweepTimer.unref?.();
  }

  stop() {
    this._closed = true;
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    for (const timer of this._debounceTimers.values()) {
      clearTimeout(timer);
    }
    this._debounceTimers.clear();
  }

  /**
   * Schedule an asynchronous debounced distillation pass for a chat (non-blocking).
   */
  scheduleDistill(chat, { reason = "milestone", delayMs = 10000, force = false } = {}) {
    if (this._closed || !this.config.enabled || !chat?.id) return false;
    const chatId = String(chat.id);

    // Clone minimal snapshot or keep ref; caller may pass live raw chat
    const existingTimer = this._debounceTimers.get(chatId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      this._debounceTimers.delete(chatId);
      if (this._closed || !this.config.enabled) return;
      void this.distillChat(chat, { reason, force }).catch((err) => {
        this.logger?.warn?.(`[memory-distiller] scheduled distill failed for ${chatId}: ${err.message}`);
      });
    }, Math.max(0, Number(delayMs) || 0));
    timer.unref?.();
    this._debounceTimers.set(chatId, timer);
    return true;
  }

  /**
   * Run a serialized distillation pass for a single chat and return structured outcome.
   */
  async distillChat(chat, { reason = "manual", force = false, bypassMinDelta = false } = {}) {
    if (this._closed) {
      return { ok: false, skipped: true, reason: "distiller_closed" };
    }
    if (!chat || !chat.id) {
      return { ok: false, skipped: true, reason: "invalid_chat" };
    }
    if (!this.config.enabled && reason !== "manual") {
      return { ok: true, skipped: true, reason: "memory_disabled" };
    }

    const runTask = async () => {
      const chatId = String(chat.id);
      const startedAt = Date.now();
      const watermark = this.memoryStore.getWatermark(chatId);
      const delta = extractChatDeltaForDistill(chat, { watermark, force });

      // Skip automated scheduled task chats when no owner participated (unless triggered manually)
      const isAutomatedTask = AUTOMATED_TASK_TITLE_RE.test(String(chat.title || ""));
      if (
        reason !== "manual" &&
        isAutomatedTask &&
        delta.skippedReason !== "empty_timeline" &&
        delta.skippedReason !== "no_new_messages" &&
        delta.ownerMessageCount === 0
      ) {
        if (delta.lastMsgId) {
          this.memoryStore.setWatermark(chatId, {
            lastDistilledMsgId: delta.lastMsgId,
            lastDistilledAt: Date.now(),
            lastMeaningfulCount: delta.meaningfulCount,
          });
        }
        return {
          ok: true,
          skipped: true,
          reason: "automated_task_without_owner",
          chatId,
          meaningfulCount: delta.meaningfulCount,
          created: [],
          updated: [],
          superseded: [],
        };
      }

      const minRequired =
        bypassMinDelta || reason === "manual"
          ? 2
          : reason === "archive"
            ? Math.min(4, this.config.minDeltaMessages)
            : this.config.minDeltaMessages;

      if (delta.skippedReason || (!delta.hasMilestoneSignal && delta.meaningfulCount < minRequired) || delta.meaningfulCount < 2) {
        const skipWhy = delta.skippedReason || `below_min_delta(${delta.meaningfulCount}<${minRequired})`;
        if (delta.lastMsgId && !delta.skippedReason && delta.meaningfulCount < 2) {
          // Only advance watermark when explicitly zero useful content; keep small deltas accumulated otherwise
          this.memoryStore.setWatermark(chatId, {
            lastDistilledMsgId: delta.lastMsgId,
            lastDistilledAt: Date.now(),
            lastMeaningfulCount: delta.meaningfulCount,
          });
        }
        return {
          ok: true,
          skipped: true,
          reason: skipWhy,
          chatId,
          meaningfulCount: delta.meaningfulCount,
          created: [],
          updated: [],
          superseded: [],
        };
      }

      this._inFlightChatIds.add(chatId);
      this._emit("memory_distill_status", {
        chatId,
        chatTitle: chat.title || "",
        status: "running",
        reason,
        meaningfulCount: delta.meaningfulCount,
      });

      try {
        const repoKey = resolveChatRepoKey(chat, { repoMap: this.repoMap });
        const { catalog, refToId } = collectCatalogMemoriesForDistill(this.memoryStore, repoKey);

        const prompt = buildDistillPrompt({
          chat,
          repoKey,
          deltaText: delta.deltaText,
          existingMemories: catalog,
          triggerReason: reason,
        });

        const llmOut = await this._invokeDistillLlm(prompt);
        const rawOperations = Array.isArray(llmOut?.operations)
          ? llmOut.operations.slice(0, MAX_OPERATIONS_PER_PASS * 4)
          : [];

        const created = [];
        const updated = [];
        const superseded = [];
        let skippedOps = 0;
        let appliedOps = 0;

        const baseEvidence = {
          chatId,
          chatTitle: chat.title || "",
          messageIds: delta.messageIds.slice(0, 12),
          capturedAt: Date.now(),
          reason: `自动提炼 (${reason})`,
        };

        for (const op of rawOperations) {
          if (!op || typeof op !== "object") continue;
          const action = String(op.action || "skip").trim().toLowerCase();
          const confidence = Number(op.confidence ?? 0);

          if (action === "skip" || confidence < this.config.minCandidateConfidence) {
            skippedOps++;
            continue;
          }

          if (appliedOps >= MAX_OPERATIONS_PER_PASS) {
            skippedOps++;
            continue;
          }

          const targetId = resolveOperationTargetId(op, refToId);
          const targetStatus = this._resolveInitialStatus(confidence, { isManual: reason === "manual" });
          const cleanKind = MEMORY_KINDS.includes(String(op.kind || "").trim().toLowerCase())
            ? String(op.kind).trim().toLowerCase()
            : "pitfall";
          const cleanScope = MEMORY_SCOPES.includes(String(op.scope || "").trim().toLowerCase())
            ? String(op.scope).trim().toLowerCase()
            : repoKey
              ? "repo"
              : "global";
          const opRepoKey =
            cleanScope === "repo"
              ? normalizeRepoKey(op.repoKey || repoKey, this.repoMap)
              : "";
          const cleanRoles = Array.isArray(op.roles)
            ? op.roles.filter((r) => MEMORY_ROLES.includes(String(r || "").toLowerCase()))
            : ["all"];

          const payload = {
            kind: cleanKind,
            scope: opRepoKey ? cleanScope : "global",
            repoKey: opRepoKey,
            roles: cleanRoles.length > 0 ? cleanRoles : ["all"],
            title: op.title,
            summary: op.summary,
            trigger: op.trigger,
            content: op.content,
            antiPatterns: Array.isArray(op.antiPatterns) ? op.antiPatterns : [],
            tags: Array.isArray(op.tags) ? op.tags : [],
            confidence,
            status: targetStatus,
          };

          const evidence = {
            ...baseEvidence,
            reason: String(op.reason || op.reusabilityCheck || baseEvidence.reason).slice(0, 200),
          };

          try {
            if (action === "update" && targetId) {
              const existingItem = this.memoryStore.getMemory(targetId);
              if (!existingItem) {
                skippedOps++;
                continue;
              }

              // Code-level guard against destructive incremental patch overwrites
              const nextPayload = { ...payload };
              const rawNewContent = String(nextPayload.content || "").trim();
              const existingContent = String(existingItem.content || "").trim();
              if (
                rawNewContent &&
                existingContent &&
                INCREMENTAL_PATCH_PREFIX_RE.test(rawNewContent) &&
                rawNewContent.length < existingContent.length
              ) {
                nextPayload.content = existingContent.includes(rawNewContent)
                  ? existingContent
                  : `${existingContent}\n\n${rawNewContent}`;
                if (!nextPayload.title || INCREMENTAL_PATCH_PREFIX_RE.test(String(nextPayload.title))) {
                  nextPayload.title = existingItem.title;
                }
                if (!nextPayload.summary || INCREMENTAL_PATCH_PREFIX_RE.test(String(nextPayload.summary))) {
                  nextPayload.summary = existingItem.summary;
                }
                if (Array.isArray(existingItem.antiPatterns) && existingItem.antiPatterns.length > 0) {
                  nextPayload.antiPatterns = [
                    ...existingItem.antiPatterns,
                    ...(Array.isArray(nextPayload.antiPatterns) ? nextPayload.antiPatterns : []),
                  ];
                }
              }

              // Keep existing active status unless mode forces review_all
              const nextStatus =
                this.config.activationMode === "review_all" && existingItem.status !== "active"
                  ? "pending"
                  : existingItem.status;
              const res = this.memoryStore.updateMemory(
                targetId,
                {
                  ...nextPayload,
                  status: nextStatus,
                },
                { appendEvidence: evidence, bumpVersion: true, preserveTagsIfEmpty: true },
              );
              if (res?.memory) {
                updated.push(res.memory);
                appliedOps++;
              }
            } else if (action === "supersede" && targetId && this.memoryStore.getMemory(targetId)) {
              const res = this.memoryStore.supersedeMemory(targetId, payload, {
                sourceType: reason === "manual" ? "manual_distill" : "auto_distill",
                evidence,
              });
              if (res?.memory) {
                superseded.push({ replacement: res.memory, oldId: targetId });
                appliedOps++;
              }
            } else if (action === "create") {
              if (!payload.title || (!payload.content && !payload.summary)) {
                skippedOps++;
                continue;
              }
              // Code-level hard lexical deduplication against same-scope active/pending memories
              const dupCheck = isDuplicateCreateCandidate(payload, this.memoryStore.getIndexEntries());
              if (dupCheck.duplicate) {
                this.logger?.info?.(
                  `[memory-distiller] skipped duplicate create "${payload.title}" matching ${dupCheck.matchedId} (${dupCheck.reason})`,
                );
                skippedOps++;
                continue;
              }
              const res = this.memoryStore.createMemory(payload, {
                sourceType: reason === "manual" ? "manual_distill" : "auto_distill",
                evidence,
              });
              if (res?.memory) {
                created.push(res.memory);
                appliedOps++;
              }
            } else {
              skippedOps++;
            }
          } catch (opErr) {
            this.logger?.warn?.(`[memory-distiller] operation ${action} failed: ${opErr.message}`);
            skippedOps++;
          }
        }

        if (delta.lastMsgId) {
          this.memoryStore.setWatermark(chatId, {
            lastDistilledMsgId: delta.lastMsgId,
            lastDistilledAt: Date.now(),
            lastMeaningfulCount: delta.meaningfulCount,
          });
        }

        const elapsedMs = Date.now() - startedAt;
        const summaryNote = String(llmOut?.summaryNote || "").trim();
        this.memoryStore.appendDistillLog({
          chatId,
          chatTitle: chat.title || "",
          repoKey,
          reason,
          meaningfulCount: delta.meaningfulCount,
          createdCount: created.length,
          updatedCount: updated.length,
          supersededCount: superseded.length,
          skippedOps,
          elapsedMs,
          summaryNote,
          ok: true,
        });

        const outcome = {
          ok: true,
          skipped: false,
          chatId,
          repoKey,
          reason,
          meaningfulCount: delta.meaningfulCount,
          created,
          updated,
          superseded,
          skippedOps,
          summaryNote,
          elapsedMs,
        };

        this._emit("memory_distill_status", {
          chatId,
          chatTitle: chat.title || "",
          status: "done",
          reason,
          createdCount: created.length,
          updatedCount: updated.length,
          supersededCount: superseded.length,
          summaryNote,
          elapsedMs,
        });
        return outcome;
      } catch (err) {
        const elapsedMs = Date.now() - startedAt;
        this.memoryStore.appendDistillLog({
          chatId,
          chatTitle: chat.title || "",
          reason,
          meaningfulCount: delta.meaningfulCount,
          elapsedMs,
          ok: false,
          error: err.message,
        });
        this._emit("memory_distill_status", {
          chatId,
          chatTitle: chat.title || "",
          status: "error",
          reason,
          error: err.message,
        });
        return {
          ok: false,
          skipped: false,
          chatId,
          error: err.message,
          created: [],
          updated: [],
          superseded: [],
        };
      } finally {
        this._inFlightChatIds.delete(chatId);
      }
    };

    const next = this._chain.catch(() => {}).then(runTask);
    this._chain = next.catch(() => {});
    return next;
  }

  _resolveInitialStatus(confidence, { isManual = false } = {}) {
    if (this.config.activationMode === "review_all") {
      return isManual && confidence >= this.config.autoApproveConfidence ? "active" : "pending";
    }
    if (this.config.activationMode === "auto_all") {
      return confidence >= Math.max(0.7, this.config.minCandidateConfidence) ? "active" : "pending";
    }
    // auto_high_confidence (default)
    if (confidence >= this.config.autoApproveConfidence) return "active";
    return "pending";
  }

  async _invokeDistillLlm(prompt) {
    if (typeof this.runDistillLlm === "function") {
      const custom = await this.runDistillLlm(prompt, {
        model: this.config.distillModel,
        schema: MEMORY_DISTILL_JSON_SCHEMA,
      });
      if (typeof custom === "string") return parseJsonObjectLoose(custom);
      return custom;
    }

    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--json-schema",
      MEMORY_DISTILL_JSON_SCHEMA,
      "--print-timeout",
      this.config.distillTimeout || DEFAULT_MEMORY_CONFIG.distillTimeout,
    ];
    if (this.config.distillModel) {
      args.push("--model", this.config.distillModel);
    }

    const res = await this.execAgy(args, {
      agyBin: this.agyBin,
      cwd: os.tmpdir(),
      timeoutMs: this.config.distillProcessTimeoutMs || DEFAULT_MEMORY_CONFIG.distillProcessTimeoutMs,
    });

    const parsedOuter = parseAgyJsonOutput(res.stdout);
    const convId = String(parsedOuter?.conversation_id || "").trim();
    if (convId) {
      this._cleanupConversationAsync(convId);
    }

    if (parsedOuter?.status && parsedOuter.status !== "SUCCESS") {
      throw new Error(parsedOuter.error || `agy distill failed with status=${parsedOuter.status}`);
    }

    const rawText = String(parsedOuter?.response ?? parsedOuter?.text ?? "").trim();
    return parseJsonObjectLoose(rawText);
  }

  _cleanupConversationAsync(conversationId) {
    this.execAgy(["conversations", "clean", "--yes", String(conversationId)], {
      agyBin: this.agyBin,
      cwd: os.tmpdir(),
      timeoutMs: 15000,
    }).catch(() => {});
  }

  getStatus() {
    return {
      enabled: this.config.enabled,
      inFlightChatIds: [...this._inFlightChatIds],
      pendingDebounceChatIds: [...this._debounceTimers.keys()],
      activationMode: this.config.activationMode,
      distillModel: this.config.distillModel,
    };
  }
}
