import { parseSearchTerms, searchConversations } from "./conversation-search.mjs";

const DEFAULT_MAX_MESSAGES = 16;
const DEFAULT_MAX_CHARS = 5500;
const DEFAULT_PER_MSG_CHARS = 900;
const DEFAULT_MAX_RESOURCES = 12;

const DEFAULT_REF_MAX_MESSAGES = 14;
const DEFAULT_REF_MAX_CHARS_PER_CHAT = 4500;
const DEFAULT_REF_MAX_TOTAL_CHARS = 11000;

const DEFAULT_SEARCH_LIMIT = 20;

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

function normalizeSingleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function normalizeMultiline(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function safeSliceEnd(str, maxIdx) {
  if (maxIdx <= 0) return 0;
  if (maxIdx >= str.length) return str.length;
  // Avoid splitting a UTF-16 surrogate pair
  const code = str.charCodeAt(maxIdx - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return maxIdx - 1;
  }
  return maxIdx;
}

function truncateGracefully(rawText, maxLen) {
  const text = normalizeMultiline(rawText);
  if (maxLen <= 0) return { text: "", truncated: text.length > 0 };
  if (text.length <= maxLen) return { text, truncated: false };
  if (maxLen <= 2) {
    return { text: text.slice(0, safeSliceEnd(text, maxLen)), truncated: true };
  }

  const limit = safeSliceEnd(text, maxLen - 1);
  const floor = Math.floor(limit * 0.6);

  // 1. Prefer a clean newline boundary
  const nlIdx = text.lastIndexOf("\n", limit);
  if (nlIdx >= floor) {
    const cut = text.slice(0, nlIdx).trimEnd();
    if (cut.length > 0) return { text: `${cut}…`, truncated: true };
  }

  // 2. Prefer a sentence-ending punctuation boundary
  let sentenceCut = -1;
  for (let i = limit - 1; i >= floor; i--) {
    const ch = text[i];
    if (ch === "。" || ch === "！" || ch === "？" || ch === "；") {
      sentenceCut = i + 1;
      break;
    }
    if ((ch === "." || ch === "!" || ch === "?" || ch === ";") && (i + 1 >= text.length || /\s/.test(text[i + 1]))) {
      sentenceCut = i + 1;
      break;
    }
  }
  if (sentenceCut >= floor) {
    const cut = text.slice(0, sentenceCut).trimEnd();
    if (cut.length > 0) return { text: `${cut}…`, truncated: true };
  }

  // 3. Prefer a clause or whitespace boundary
  let softCut = -1;
  for (let i = limit - 1; i >= floor; i--) {
    const ch = text[i];
    if (ch === "，" || ch === "、" || ch === "," || ch === " " || ch === "\t") {
      softCut = ch === " " || ch === "\t" ? i : i + 1;
      break;
    }
  }
  if (softCut >= floor) {
    const cut = text.slice(0, softCut).trimEnd();
    if (cut.length > 0) return { text: `${cut}…`, truncated: true };
  }

  // 4. Hard cut at surrogate-safe limit
  const hard = text.slice(0, limit).trimEnd();
  return { text: `${hard}…`, truncated: true };
}

function formatTimestamp(ts) {
  const n = toFiniteNumber(ts, 0);
  if (n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatShortTimestamp(ts) {
  const n = toFiniteNumber(ts, 0);
  if (n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (v) => String(v).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function resolveMsgKind(msg) {
  if (msg?.kind === "owner" || msg?.sender?.role === "owner" || msg?.sender?.memberId === "owner") {
    return "owner";
  }
  if (msg?.kind === "system" || msg?.sender?.role === "system" || msg?.sender?.memberId === "system") {
    return "system";
  }
  return "member";
}

function resolveMsgAuthor(msg, kind) {
  const label = normalizeSingleLine(msg?.sender?.label || "");
  if (label) return label;
  if (kind === "owner") return "我";
  if (kind === "system") return "系统";
  return "成员";
}

function hasMessageContent(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (normalizeSingleLine(msg.text || "").length > 0) return true;
  if (Array.isArray(msg.attachments) && msg.attachments.length > 0) return true;
  if (normalizeSingleLine(msg.replyTo?.snippet || msg.replyTo?.text || "").length > 0) return true;
  return false;
}

function isNoisySystemMessage(msg, kind = resolveMsgKind(msg)) {
  if (kind !== "system") return false;
  if (msg?.transient === true || msg?.meta?.transient === true || msg?.subtype === "status") return true;
  const senderLabel = normalizeSingleLine(msg?.sender?.label || "");
  if (NOISY_SYSTEM_SENDERS.has(senderLabel)) return true;

  const single = normalizeSingleLine(msg?.text || "");
  if (!single && !(Array.isArray(msg?.attachments) && msg.attachments.length > 0)) return true;

  for (const re of NOISY_SYSTEM_PATTERNS) {
    if (re.test(single)) return true;
  }

  if (single.length <= 120 && /(?:加入|离开|移出)(?:协作)?(?:群聊|群|对话)/.test(single)) {
    return true;
  }
  if (single.length <= 80 && /(?:排队中|等待中|连接中|重连中|同步中|处理中|加载中)/.test(single)) {
    return true;
  }
  return false;
}

function countTermHits(haystackLower, terms) {
  let distinctTerms = 0;
  let totalHits = 0;
  if (!haystackLower || !terms.length) return { distinctTerms, totalHits };
  for (const term of terms) {
    let pos = haystackLower.indexOf(term);
    if (pos === -1) continue;
    distinctTerms++;
    let hits = 0;
    while (pos !== -1 && hits < 16) {
      hits++;
      pos = haystackLower.indexOf(term, pos + term.length);
    }
    totalHits += hits;
  }
  return { distinctTerms, totalHits };
}

function buildMessageSearchableText(msg) {
  const parts = [];
  if (msg?.text) parts.push(String(msg.text));
  if (msg?.sender?.label) parts.push(String(msg.sender.label));
  if (msg?.subtitle) parts.push(String(msg.subtitle));
  const replyText = msg?.replyTo?.snippet || msg?.replyTo?.text || "";
  if (replyText) parts.push(String(replyText));
  if (Array.isArray(msg?.attachments)) {
    for (const att of msg.attachments) {
      if (att?.name) parts.push(String(att.name));
      if (att?.title && att.title !== att.name) parts.push(String(att.title));
    }
  }
  return parts.join(" \n ").toLowerCase();
}

function buildMemberMrSummary(member) {
  if (!member || typeof member !== "object") return "";
  if (member.mr && (member.mr.mrId !== undefined && member.mr.mrId !== null && String(member.mr.mrId).trim() !== "")) {
    const repo = normalizeSingleLine(member.mr.repoName || "");
    const mrId = String(member.mr.mrId).trim();
    const head = repo ? `${repo} !${mrId}` : `!${mrId}`;
    const details = [];
    if (member.mr.sourceBranch || member.mr.targetBranch) {
      details.push(`${member.mr.sourceBranch || "?"}->${member.mr.targetBranch || "?"}`);
    }
    if (member.status) details.push(String(member.status));
    return details.length ? `${head} (${details.join(", ")})` : head;
  }
  if (member.peerMr && (member.peerMr.mrId !== undefined && member.peerMr.mrId !== null && String(member.peerMr.mrId).trim() !== "")) {
    const repo = normalizeSingleLine(member.peerMr.repoName || "");
    const mrId = String(member.peerMr.mrId).trim();
    const head = repo ? `${repo} !${mrId}` : `!${mrId}`;
    const details = [];
    if (member.peerMr.author) details.push(`作者:${member.peerMr.author}`);
    if (member.peerMr.sourceBranch) details.push(member.peerMr.sourceBranch);
    return details.length ? `评审 ${head} (${details.join(", ")})` : `评审 ${head}`;
  }
  return "";
}

function getEffectiveUpdatedAt(chat) {
  const explicit = toFiniteNumber(chat?.updatedAt, 0);
  if (explicit > 0) return explicit;
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  if (timeline.length > 0) {
    const lastTs = toFiniteNumber(timeline[timeline.length - 1]?.ts, 0);
    if (lastTs > 0) return lastTs;
  }
  return toFiniteNumber(chat?.createdAt, 0);
}

function buildChatPreviewSnippet(chat) {
  if (chat?.lastMessagePreview?.text) {
    const author = normalizeSingleLine(chat.lastMessagePreview.author || "");
    const text = normalizeSingleLine(chat.lastMessagePreview.text);
    const combined = author ? `${author}: ${text}` : text;
    return combined.slice(0, 160);
  }
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  for (let i = timeline.length - 1; i >= 0; i--) {
    const msg = timeline[i];
    if (!msg) continue;
    const kind = resolveMsgKind(msg);
    if (isNoisySystemMessage(msg, kind)) continue;
    const author = resolveMsgAuthor(msg, kind);
    const body =
      normalizeSingleLine(msg.text || "") ||
      (Array.isArray(msg.attachments) && msg.attachments.length
        ? `[附件] ${msg.attachments.map((a) => normalizeSingleLine(a?.name || a?.title || "")).filter(Boolean).join(", ")}`
        : "");
    if (body) {
      return `${author}: ${body}`.slice(0, 160);
    }
  }
  const last = timeline[timeline.length - 1];
  if (last) {
    const author = normalizeSingleLine(last.sender?.label || "");
    const body = normalizeSingleLine(last.text || "");
    const combined = author && body ? `${author}: ${body}` : body || author;
    if (combined) return combined.slice(0, 160);
  }
  const labels = (Array.isArray(chat?.members) ? chat.members : [])
    .map((m) => normalizeSingleLine(m?.label || ""))
    .filter(Boolean);
  return labels.join(" · ").slice(0, 160);
}

function formatMessageLine(msgObj, textOverride = null) {
  const timeTag = msgObj.ts > 0 ? `[${formatShortTimestamp(msgObj.ts)}] ` : "";
  const roleSuffix =
    msgObj.roleTag && msgObj.roleTag !== msgObj.author && msgObj.kind === "member"
      ? `（${msgObj.roleTag}）`
      : "";
  const subSuffix = msgObj.subtitle ? ` [${msgObj.subtitle}]` : "";
  const replyPart = msgObj.replyTo?.snippet
    ? ` [回复 ${msgObj.replyTo.author || ""}: ${msgObj.replyTo.snippet.slice(0, 80)}]`
    : "";
  const attPart =
    Array.isArray(msgObj.attachments) && msgObj.attachments.length > 0
      ? ` [附件: ${msgObj.attachments
          .map((a) => (a.kind === "chat_ref" ? `引用对话:${a.name}` : a.name))
          .filter(Boolean)
          .slice(0, 5)
          .join(", ")}]`
      : "";
  const body = textOverride !== null ? textOverride : msgObj.text;
  const content = [body, replyPart.trim(), attPart.trim()].filter(Boolean).join(" ");
  return `- ${timeTag}${msgObj.author}${roleSuffix}${subSuffix}: ${content || "(空消息)"}`;
}

/**
 * 1. Normalize a cross-chat reference attachment (`kind: "chat_ref"`).
 * Returns null if invalid (missing non-empty `chatId` and `id`).
 */
export function normalizeChatRefAttachment(item) {
  if (!item || typeof item !== "object") return null;
  const rawChatId = String(item.chatId ?? "").trim();
  const rawId = String(item.id ?? "").trim();
  const chatId = rawChatId || rawId;
  if (!chatId) return null;

  const rawTitle = String(item.title ?? "").trim();
  const rawName = String(item.name ?? "").trim();
  const title = (rawTitle || rawName || chatId).slice(0, 200);
  const name = (rawName || rawTitle || chatId).slice(0, 200);

  const isArchived = item.status === "archived" || (!item.status && item.archived === true);
  const msgCountRaw =
    item.messageCount !== undefined && item.messageCount !== null && item.messageCount !== ""
      ? toFiniteNumber(item.messageCount, 0)
      : Array.isArray(item.timeline)
        ? item.timeline.length
        : 0;

  return {
    id: rawId || `ref_${chatId}`,
    kind: "chat_ref",
    chatId,
    title,
    name,
    status: isArchived ? "archived" : "active",
    updatedAt: toFiniteNumber(item.updatedAt, 0),
    messageCount: Math.max(0, Math.floor(msgCountRaw)),
    defaultCwd: String(item.defaultCwd ?? "").trim(),
    previewSnippet: String(item.previewSnippet ?? item.lastPreview ?? "").trim().slice(0, 300),
    note: String(item.note ?? "").trim().slice(0, 500),
    filePath: String(item.filePath ?? "").trim(),
  };
}

/**
 * 2. Extract rich, budget-capped reference context from any chat (active OR archived).
 */
export function buildChatReferenceContext(
  chat,
  { query = "", maxMessages = DEFAULT_MAX_MESSAGES, maxChars = DEFAULT_MAX_CHARS, filePath = "" } = {},
) {
  const cleanFilePath = String(filePath ?? "").trim();
  if (!chat || typeof chat !== "object") {
    return {
      meta: {
        id: "",
        title: "",
        status: "active",
        statusLabel: "活跃",
        updatedAt: 0,
        createdAt: 0,
        defaultCwd: "",
        previewDomain: "",
        linkedChannel: null,
        members: [],
      },
      resources: [],
      messages: [],
      truncated: false,
      totalMessages: 0,
      filePath: cleanFilePath,
      promptText: "",
    };
  }

  const normMaxMessages = clampInt(maxMessages, DEFAULT_MAX_MESSAGES, 0, 200);
  const normMaxChars = clampInt(maxChars, DEFAULT_MAX_CHARS, 120, 200000);
  const terms = parseSearchTerms(query);

  const id = String(chat.id ?? "").trim();
  const status = chat.status === "archived" ? "archived" : "active";
  const statusLabel = status === "archived" ? "已归档" : "活跃";
  const title = normalizeSingleLine(chat.title || "") || id || "未命名协作对话";
  const createdAt = toFiniteNumber(chat.createdAt, 0);
  const updatedAt = getEffectiveUpdatedAt(chat);
  const defaultCwd = String(chat.defaultCwd || chat.worktree?.worktreePath || "").trim();
  const previewDomain = String(chat.previewDomain || "").trim();
  const rawLinked = chat.linkedChannel || chat.linkedSession || null;
  const linkedChannel =
    rawLinked && (rawLinked.sessionId || rawLinked.sessionTitle)
      ? {
          sessionId: String(rawLinked.sessionId || "").trim(),
          sessionTitle: String(rawLinked.sessionTitle || "").trim(),
        }
      : null;

  const members = (Array.isArray(chat.members) ? chat.members : [])
    .filter((m) => m && typeof m === "object")
    .map((m) => ({
      id: String(m.id ?? "").trim(),
      label: normalizeSingleLine(m.label || m.id || ""),
      role: String(m.role ?? "").trim(),
      roleTag: normalizeSingleLine(m.roleTag || ""),
      mrSummary: buildMemberMrSummary(m),
    }));

  const meta = {
    id,
    title,
    status,
    statusLabel,
    updatedAt,
    createdAt,
    defaultCwd,
    previewDomain,
    linkedChannel,
    members,
  };

  // Normalize up to 12 concise resources
  const rawResources = (Array.isArray(chat.resources) ? chat.resources : [])
    .filter((r) => r && typeof r === "object" && !r.dismissed)
    .map((r, originalIdx) => ({ r, originalIdx, updatedAt: toFiniteNumber(r.updatedAt, 0) }));

  rawResources.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.originalIdx - b.originalIdx;
  });

  const resources = rawResources.slice(0, DEFAULT_MAX_RESOURCES).map(({ r }) => ({
    id: String(r.id ?? "").trim(),
    kind: String(r.kind || "artifact").trim(),
    title: normalizeSingleLine(r.title || r.name || "").slice(0, 160),
    path: String(r.path ?? "").trim(),
    url: String(r.url ?? "").trim(),
    summary: normalizeSingleLine(r.summary || "").slice(0, 240),
    status: String(r.status ?? "").trim(),
  }));

  // Classify timeline entries
  const timeline = (Array.isArray(chat.timeline) ? chat.timeline : []).filter((e) => e && typeof e === "object");
  const totalMessages = timeline.length;

  const classified = timeline.map((msg, idx) => {
    const kind = resolveMsgKind(msg);
    const hasContent = hasMessageContent(msg);
    const noisy = isNoisySystemMessage(msg, kind);
    const meaningful = hasContent && !noisy;
    const primary = hasContent && (kind === "owner" || kind === "member");
    return { msg, idx, kind, hasContent, noisy, meaningful, primary };
  });

  const meaningfulPrefix = new Int32Array(classified.length + 1);
  for (let i = 0; i < classified.length; i++) {
    meaningfulPrefix[i + 1] = meaningfulPrefix[i] + (classified[i].meaningful ? 1 : 0);
  }
  const meaningfulCount = meaningfulPrefix[classified.length];
  const selectedIdxSet = new Set();
  const queryMatchedIdxSet = new Set();

  let earliestOwnerIdx = -1;
  for (const c of classified) {
    if (c.kind === "owner" && c.hasContent) {
      earliestOwnerIdx = c.idx;
      break;
    }
  }

  if (normMaxMessages > 0 && classified.length > 0) {
    // Always preserve earliest owner message (initial task intent) unless maxMessages === 1 with explicit query
    if (earliestOwnerIdx >= 0 && (terms.length === 0 || normMaxMessages >= 2)) {
      selectedIdxSet.add(earliestOwnerIdx);
    }

    // Query-focused selection (can include noisy system messages if query matches them)
    let rankedQueryHits = [];
    if (terms.length > 0) {
      for (const c of classified) {
        if (!c.hasContent) continue;
        const searchable = buildMessageSearchableText(c.msg);
        const { distinctTerms, totalHits } = countTermHits(searchable, terms);
        if (distinctTerms > 0) {
          rankedQueryHits.push({
            idx: c.idx,
            distinctTerms,
            totalHits,
            nonNoisy: c.noisy ? 0 : 1,
            primary: c.primary ? 1 : 0,
            ts: toFiniteNumber(c.msg.ts, 0),
          });
        }
      }

      rankedQueryHits.sort((a, b) => {
        if (b.distinctTerms !== a.distinctTerms) return b.distinctTerms - a.distinctTerms;
        if (b.nonNoisy !== a.nonNoisy) return b.nonNoisy - a.nonNoisy;
        if (b.primary !== a.primary) return b.primary - a.primary;
        if (b.totalHits !== a.totalHits) return b.totalHits - a.totalHits;
        if (b.ts !== a.ts) return b.ts - a.ts;
        return b.idx - a.idx;
      });

      const recentReserve = normMaxMessages >= 6 ? 2 : normMaxMessages >= 4 ? 1 : 0;
      const queryCap = Math.max(1, normMaxMessages - recentReserve);

      const findAdjacentReplyIdx = (hitIdx) => {
        const hitMsg = classified[hitIdx].msg;
        const hitId = String(hitMsg.id || "").trim();
        const hitSender = String(hitMsg.sender?.memberId || hitMsg.sender?.label || "");
        const maxLookahead = Math.min(classified.length - 1, hitIdx + 4);

        // Prefer an explicit replyTo targeting hitMsg
        if (hitId) {
          for (let j = hitIdx + 1; j <= maxLookahead; j++) {
            const cand = classified[j];
            if (cand.primary && String(cand.msg.replyTo?.id || "").trim() === hitId) {
              return j;
            }
          }
        }
        // Otherwise pick the next meaningful message (preferring a different sender)
        let fallbackNext = -1;
        for (let j = hitIdx + 1; j <= maxLookahead; j++) {
          const cand = classified[j];
          if (!cand.primary) continue;
          const candSender = String(cand.msg.sender?.memberId || cand.msg.sender?.label || "");
          if (!hitSender || candSender !== hitSender) {
            return j;
          }
          if (fallbackNext === -1) fallbackNext = j;
        }
        return fallbackNext;
      };

      for (const hit of rankedQueryHits) {
        if (selectedIdxSet.size >= queryCap) break;
        selectedIdxSet.add(hit.idx);
        queryMatchedIdxSet.add(hit.idx);

        if (selectedIdxSet.size < queryCap) {
          const adjIdx = findAdjacentReplyIdx(hit.idx);
          if (adjIdx >= 0 && !selectedIdxSet.has(adjIdx)) {
            selectedIdxSet.add(adjIdx);
          }
        }
      }
    }

    // Fill remaining slots with most recent primary (owner/member) messages
    for (let i = classified.length - 1; i >= 0 && selectedIdxSet.size < normMaxMessages; i--) {
      const c = classified[i];
      if (!c.primary || selectedIdxSet.has(c.idx)) continue;
      selectedIdxSet.add(c.idx);
    }

    // If slots still remain, include any additional query hits that didn't fit under queryCap
    for (const hit of rankedQueryHits) {
      if (selectedIdxSet.size >= normMaxMessages) break;
      if (selectedIdxSet.has(hit.idx)) continue;
      selectedIdxSet.add(hit.idx);
      queryMatchedIdxSet.add(hit.idx);
    }

    // If slots still remain, include recent non-noisy system messages
    for (let i = classified.length - 1; i >= 0 && selectedIdxSet.size < normMaxMessages; i--) {
      const c = classified[i];
      if (!c.meaningful || c.primary || selectedIdxSet.has(c.idx)) continue;
      selectedIdxSet.add(c.idx);
    }
  }

  const sortedIndices = [...selectedIdxSet].sort((a, b) => a - b);

  // Build header & footer blocks first so we know the available message budget
  const headerLines = [`### 引用对话：《${meta.title}》`];
  const metaSummaryParts = [`ID: ${meta.id || "未知"}`, `状态: ${meta.statusLabel}`];
  if (meta.updatedAt > 0) metaSummaryParts.push(`更新: ${formatTimestamp(meta.updatedAt)}`);
  metaSummaryParts.push(`消息数: ${totalMessages}`);
  headerLines.push(`- ${metaSummaryParts.join(" | ")}`);
  if (meta.defaultCwd) headerLines.push(`- 工作目录: ${meta.defaultCwd}`);
  if (meta.previewDomain) headerLines.push(`- 预览域名: https://${meta.previewDomain}`);
  if (meta.linkedChannel) {
    const channelDesc = meta.linkedChannel.sessionTitle
      ? `${meta.linkedChannel.sessionTitle} (${meta.linkedChannel.sessionId || ""})`
      : meta.linkedChannel.sessionId;
    headerLines.push(`- 关联会话: ${channelDesc}`);
  }
  if (meta.members.length > 0) {
    const memberDescs = meta.members.map((m) => {
      const tag = m.roleTag && m.roleTag !== m.label ? m.roleTag : "";
      const extras = [tag, m.mrSummary].filter(Boolean).join(" · ");
      return extras ? `@${m.label}(${extras})` : `@${m.label}`;
    });
    headerLines.push(`- 群成员 (${meta.members.length}): ${memberDescs.join("、")}`);
  }
  const headerText = headerLines.join("\n");

  const footerLines = [];
  if (cleanFilePath) {
    footerLines.push(`- 完整对话文件: ${cleanFilePath}（可用 read_file 查看完整历史）`);
  }
  if (meta.id) {
    footerLines.push(
      `- 深度读取 API: GET $WORKBENCH_BRIDGE_URL/api/chats/${encodeURIComponent(meta.id)}/reference-context`,
    );
  }
  const baseFooterText = footerLines.length > 0 ? `\n${footerLines.join("\n")}` : "";

  // Build resources block (capped to <= 25% of maxChars when budget is tight)
  let resourcesText = "";
  let resourcesTruncated = false;
  if (resources.length > 0) {
    const resBudget = Math.max(120, Math.floor(normMaxChars * 0.25));
    const resLines = [`- 关联资源 (${resources.length}):`];
    let used = resLines[0].length;
    let shown = 0;
    for (const r of resources) {
      const loc = r.path || r.url || "";
      const statusPart = r.status ? ` [${r.status}]` : "";
      const sumPart = r.summary ? ` — ${r.summary.slice(0, 100)}` : "";
      const line = `  - [${r.kind}] ${r.title || loc || r.id}${statusPart}${loc && loc !== r.title ? ` (${loc})` : ""}${sumPart}`;
      if (shown > 0 && used + line.length + 1 > resBudget) {
        resourcesTruncated = true;
        break;
      }
      if (shown === 0 && used + line.length + 1 > resBudget) {
        const clipped = truncateGracefully(line, Math.max(40, resBudget - used - 1));
        resLines.push(clipped.text);
        used += clipped.text.length + 1;
        shown++;
        if (resources.length > 1) resourcesTruncated = true;
        break;
      }
      resLines.push(line);
      used += line.length + 1;
      shown++;
    }
    if (resourcesTruncated && shown < resources.length) {
      resLines.push(`  - ...（另有 ${resources.length - shown} 项资源）`);
    }
    resourcesText = `\n${resLines.join("\n")}`;
  }

  const sectionHeader = `\n[对话摘录]`;
  const fixedOverhead = headerText.length + resourcesText.length + sectionHeader.length + baseFooterText.length + 4;
  const availableForMessages = Math.max(0, normMaxChars - fixedOverhead);

  // Determine per-message char cap (~900 chars default; allow larger when few messages & budget allows)
  const rawTotalSelectedChars = sortedIndices.reduce(
    (sum, idx) => sum + normalizeMultiline(classified[idx].msg.text || "").length,
    0,
  );
  let perMsgCap = DEFAULT_PER_MSG_CHARS;
  if (sortedIndices.length > 0 && sortedIndices.length <= 3 && rawTotalSelectedChars <= availableForMessages - sortedIndices.length * 60) {
    perMsgCap = Math.max(DEFAULT_PER_MSG_CHARS, Math.min(2400, Math.floor(availableForMessages / sortedIndices.length)));
  }

  let anyMsgTruncated = false;
  let workingMessages = sortedIndices.map((idx) => {
    const c = classified[idx];
    const msg = c.msg;
    const author = resolveMsgAuthor(msg, c.kind);
    const { text, truncated: msgTruncated } = truncateGracefully(msg.text || "", perMsgCap);
    if (msgTruncated) anyMsgTruncated = true;

    const attachments = Array.isArray(msg.attachments)
      ? msg.attachments
          .filter((a) => a && (a.name || a.title))
          .slice(0, 6)
          .map((a) => ({
            name: normalizeSingleLine(a.name || a.title || "").slice(0, 120),
            kind: String(a.kind || "file").trim(),
          }))
      : [];

    const replySnippet = normalizeSingleLine(msg.replyTo?.snippet || msg.replyTo?.text || "").slice(0, 120);
    const replyTo = replySnippet
      ? {
          id: String(msg.replyTo?.id || "").trim(),
          author: normalizeSingleLine(msg.replyTo?.author || ""),
          snippet: replySnippet,
        }
      : null;

    return {
      _timelineIdx: idx,
      id: String(msg.id ?? "").trim(),
      ts: toFiniteNumber(msg.ts, 0),
      kind: c.kind,
      author,
      roleTag: normalizeSingleLine(msg.sender?.roleTag || ""),
      subtitle: normalizeSingleLine(msg.subtitle || ""),
      text,
      truncated: msgTruncated,
      matchedQuery: queryMatchedIdxSet.has(idx),
      attachments,
      replyTo,
    };
  });

  const renderMessageBlock = (list) => {
    if (list.length === 0) return "（暂无有效对话消息）";
    const lines = [];
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      if (i > 0) {
        const gap = cur._timelineIdx - list[i - 1]._timelineIdx - 1;
        if (gap > 0) {
          // O(1) count of meaningful messages skipped in gap via prefix sums
          const skippedMeaningful = meaningfulPrefix[cur._timelineIdx] - meaningfulPrefix[list[i - 1]._timelineIdx + 1];
          if (skippedMeaningful > 0) {
            lines.push(`  ...（中间省略 ${skippedMeaningful} 条消息）...`);
          }
        }
      }
      lines.push(formatMessageLine(cur));
    }
    return lines.join("\n");
  };

  let msgBlock = renderMessageBlock(workingMessages);
  let droppedForBudget = false;

  // Enforce maxChars budget gracefully on message block
  if (workingMessages.length > 0 && msgBlock.length > availableForMessages) {
    // Pass 1: tighten per-message text length proportionally
    const targetPerMsg = Math.max(100, Math.floor(availableForMessages / workingMessages.length) - 55);
    if (targetPerMsg < perMsgCap) {
      workingMessages = workingMessages.map((m) => {
        if (m.text.length <= targetPerMsg) return m;
        const { text, truncated } = truncateGracefully(m.text, targetPerMsg);
        if (truncated) anyMsgTruncated = true;
        return { ...m, text, truncated: m.truncated || truncated };
      });
      msgBlock = renderMessageBlock(workingMessages);
    }

    // Pass 2: drop lowest-priority messages until within budget (keep query hits, newest, and earliest owner)
    while (workingMessages.length > 1 && msgBlock.length > availableForMessages) {
      // Find lowest-priority index to drop
      let dropPos = -1;
      // Prefer dropping middle non-query, non-earliest-owner, non-latest messages
      for (let i = 0; i < workingMessages.length; i++) {
        const m = workingMessages[i];
        const isEarliestOwner = m._timelineIdx === earliestOwnerIdx;
        const isNewest = i === workingMessages.length - 1;
        if (!m.matchedQuery && !isEarliestOwner && !isNewest) {
          dropPos = i;
          break;
        }
      }
      // Next drop earliest owner before dropping query matches or newest
      if (dropPos === -1) {
        for (let i = 0; i < workingMessages.length; i++) {
          const m = workingMessages[i];
          if (!m.matchedQuery && i !== workingMessages.length - 1) {
            dropPos = i;
            break;
          }
        }
      }
      // Finally drop oldest remaining
      if (dropPos === -1) {
        dropPos = 0;
      }
      workingMessages.splice(dropPos, 1);
      droppedForBudget = true;
      msgBlock = renderMessageBlock(workingMessages);
    }

    // Pass 3: if even 1 message still exceeds availableForMessages, trim that single message
    if (workingMessages.length === 1 && msgBlock.length > availableForMessages && availableForMessages >= 40) {
      const m = workingMessages[0];
      const prefixOverhead = formatMessageLine(m, "").length;
      const room = Math.max(20, availableForMessages - prefixOverhead);
      const { text, truncated } = truncateGracefully(m.text, room);
      workingMessages[0] = { ...m, text, truncated: m.truncated || truncated };
      if (truncated) anyMsgTruncated = true;
      msgBlock = renderMessageBlock(workingMessages);
    }
  }

  const omittedMeaningful = meaningfulCount > workingMessages.filter((m) => classified[m._timelineIdx]?.meaningful).length;
  let truncated = Boolean(
    omittedMeaningful || anyMsgTruncated || droppedForBudget || resourcesTruncated || (normMaxMessages === 0 && meaningfulCount > 0),
  );

  // Assemble full promptText and strictly verify maxChars
  const assemblePrompt = (resPart, blockPart, footPart) =>
    `${headerText}${resPart}${sectionHeader}\n${blockPart}${footPart}`;

  let promptText = assemblePrompt(resourcesText, msgBlock, baseFooterText);

  if (promptText.length > normMaxChars && resourcesText) {
    // Drop resources block first if tight budget
    resourcesText = "";
    truncated = true;
    promptText = assemblePrompt(resourcesText, msgBlock, baseFooterText);
  }
  if (promptText.length > normMaxChars) {
    truncated = true;
    const withoutFooter = assemblePrompt(resourcesText, msgBlock, "");
    if (baseFooterText && withoutFooter.length + baseFooterText.length > normMaxChars) {
      const roomForBody = normMaxChars - baseFooterText.length;
      if (roomForBody >= headerText.length + 30) {
        const clippedBody = truncateGracefully(withoutFooter, roomForBody).text;
        promptText = `${clippedBody}${baseFooterText}`;
      } else {
        promptText = truncateGracefully(promptText, normMaxChars).text;
      }
    } else {
      promptText = truncateGracefully(promptText, normMaxChars).text;
    }
  }

  // Final hard guard to strictly enforce maxChars
  if (promptText.length > normMaxChars) {
    truncated = true;
    promptText = truncateGracefully(promptText, normMaxChars).text;
  }

  const messages = workingMessages.map(({ _timelineIdx, ...rest }) => rest);

  return {
    meta,
    resources,
    messages,
    truncated,
    totalMessages,
    filePath: cleanFilePath,
    promptText,
  };
}

/**
 * 3. Format 1+ attached chat references (`kind: "chat_ref"`) into a single prompt block.
 * Resolves live chat state via `getChat(chatId)` and splits `maxTotalChars` proportionally.
 */
export function formatChatRefsForPrompt(
  chatRefAttachments,
  {
    getChat,
    getChatFilePath,
    maxMessages = DEFAULT_REF_MAX_MESSAGES,
    maxCharsPerChat = DEFAULT_REF_MAX_CHARS_PER_CHAT,
    maxTotalChars = DEFAULT_REF_MAX_TOTAL_CHARS,
  } = {},
) {
  if (!Array.isArray(chatRefAttachments) || chatRefAttachments.length === 0) return "";

  const normMaxTotal = clampInt(maxTotalChars, DEFAULT_REF_MAX_TOTAL_CHARS, 120, 400000);
  const normMaxPerChat = clampInt(maxCharsPerChat, DEFAULT_REF_MAX_CHARS_PER_CHAT, 120, 200000);
  const normMaxMessages = clampInt(maxMessages, DEFAULT_REF_MAX_MESSAGES, 0, 200);

  // Normalize and deduplicate by chatId preserving order
  const uniqueRefs = [];
  const refByChatId = new Map();
  for (const raw of chatRefAttachments) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.kind && raw.kind !== "chat_ref") continue;
    const norm = normalizeChatRefAttachment(raw);
    if (!norm) continue;
    const existing = refByChatId.get(norm.chatId);
    if (existing) {
      if (!existing.note && norm.note) existing.note = norm.note;
      if (!existing.filePath && norm.filePath) existing.filePath = norm.filePath;
      continue;
    }
    refByChatId.set(norm.chatId, norm);
    uniqueRefs.push(norm);
  }

  if (uniqueRefs.length === 0) return "";

  const wrapperHeader = "[跨对话引用上下文（用户显式引用，包含已归档对话记录）]";
  const separator = "\n\n---\n\n";
  const wrapperOverhead = wrapperHeader.length + 2 + separator.length * Math.max(0, uniqueRefs.length - 1);

  // Resolve each chat live
  const entries = uniqueRefs.map((ref) => {
    let chat = null;
    if (typeof getChat === "function") {
      try {
        chat = getChat(ref.chatId) || null;
      } catch {
        chat = null;
      }
    }
    let resolvedFilePath = "";
    if (typeof getChatFilePath === "function") {
      try {
        resolvedFilePath = String(getChatFilePath(ref.chatId) || "").trim();
      } catch {
        resolvedFilePath = "";
      }
    }
    if (!resolvedFilePath) resolvedFilePath = ref.filePath || "";

    const noteLine = ref.note ? `> 引用备注: ${ref.note}\n` : "";
    if (!chat) {
      const fallbackText = `${noteLine}[引用对话未找到或已删除: ${ref.title} (${ref.chatId})]`;
      return { ref, chat: null, filePath: resolvedFilePath, noteLine, rendered: fallbackText };
    }
    return { ref, chat, filePath: resolvedFilePath, noteLine, rendered: "" };
  });

  const missingChars = entries
    .filter((e) => !e.chat)
    .reduce((sum, e) => sum + e.rendered.length, 0);

  const foundEntries = entries.filter((e) => Boolean(e.chat));
  const availableForFound = Math.max(0, normMaxTotal - wrapperOverhead - missingChars);

  if (foundEntries.length > 0) {
    // First pass: measure natural size at normMaxPerChat for water-filling allocation
    const measured = foundEntries.map((entry) => {
      const maxContextBudget = Math.max(120, normMaxPerChat - entry.noteLine.length);
      const ctx = buildChatReferenceContext(entry.chat, {
        maxMessages: normMaxMessages,
        maxChars: maxContextBudget,
        filePath: entry.filePath,
      });
      const fullText = `${entry.noteLine}${ctx.promptText}`;
      return { entry, fullText, naturalLen: fullText.length };
    });

    const totalNatural = measured.reduce((sum, m) => sum + m.naturalLen, 0);

    if (totalNatural <= availableForFound) {
      for (const m of measured) {
        m.entry.rendered = m.fullText;
      }
    } else {
      // Water-filling: short chats keep full size, long chats split remaining budget fairly
      const sorted = [...measured].sort((a, b) => a.naturalLen - b.naturalLen);
      let remainingBudget = availableForFound;
      let remainingCount = sorted.length;

      for (const item of sorted) {
        const fairShare = Math.floor(remainingBudget / remainingCount);
        const targetChars = Math.min(normMaxPerChat, Math.max(40, fairShare));
        if (item.naturalLen <= targetChars) {
          item.entry.rendered = item.fullText;
          remainingBudget = Math.max(0, remainingBudget - item.naturalLen);
        } else {
          const noteLen = item.entry.noteLine.length;
          const ctxBudget = Math.max(120, targetChars - noteLen);
          const ctx = buildChatReferenceContext(item.entry.chat, {
            maxMessages: normMaxMessages,
            maxChars: ctxBudget,
            filePath: item.entry.filePath,
          });
          let combined = `${item.entry.noteLine}${ctx.promptText}`;
          if (combined.length > targetChars && targetChars >= 40) {
            combined = truncateGracefully(combined, targetChars).text;
          }
          item.entry.rendered = combined;
          remainingBudget = Math.max(0, remainingBudget - combined.length);
        }
        remainingCount--;
      }
    }
  }

  let output = `${wrapperHeader}\n\n${entries.map((e) => e.rendered).join(separator)}`;
  if (output.length > normMaxTotal) {
    output = truncateGracefully(output, normMaxTotal).text;
  }
  return output;
}

/**
 * 4. Search or list referenceable chats (excluding current chat if specified).
 */
export function searchReferenceableChats({
  chats = [],
  excludeChatId = "",
  query = "",
  includeArchived = true,
  limit = DEFAULT_SEARCH_LIMIT,
} = {}) {
  const normExclude = String(excludeChatId ?? "").trim();
  const normIncludeArchived = includeArchived !== false;
  const normLimit = clampInt(limit, DEFAULT_SEARCH_LIMIT, 1, 100);
  const trimmedQuery = String(query ?? "").trim();

  const filteredChats = (Array.isArray(chats) ? chats : []).filter((c) => {
    if (!c || typeof c !== "object") return false;
    const cid = String(c.id ?? "").trim();
    if (!cid) return false;
    if (normExclude && cid === normExclude) return false;
    if (!normIncludeArchived && c.status === "archived") return false;
    return true;
  });

  if (!trimmedQuery) {
    const sorted = [...filteredChats].sort((a, b) => {
      const ua = getEffectiveUpdatedAt(a);
      const ub = getEffectiveUpdatedAt(b);
      if (ub !== ua) return ub - ua;
      const aa = a.status === "archived" ? 1 : 0;
      const ab = b.status === "archived" ? 1 : 0;
      if (aa !== ab) return aa - ab;
      return String(a.id).localeCompare(String(b.id));
    });

    return sorted.slice(0, normLimit).map((chat) => {
      const memberLabels = (Array.isArray(chat.members) ? chat.members : [])
        .map((m) => normalizeSingleLine(m?.label || ""))
        .filter(Boolean);
      return {
        chatId: String(chat.id),
        title: normalizeSingleLine(chat.title || "") || "未命名协作对话",
        status: chat.status === "archived" ? "archived" : "active",
        updatedAt: getEffectiveUpdatedAt(chat),
        messageCount: Array.isArray(chat.timeline) ? chat.timeline.length : Math.max(0, Math.floor(toFiniteNumber(chat.messageCount, 0))),
        defaultCwd: String(chat.defaultCwd || "").trim(),
        memberLabels,
        previewSnippet: buildChatPreviewSnippet(chat),
        matchedIn: [],
      };
    });
  }

  const chatById = new Map(filteredChats.map((c) => [String(c.id), c]));
  const searchRes = searchConversations({
    collabChats: filteredChats,
    autoReplyChats: [],
    auditEntries: [],
    query: trimmedQuery,
    scope: "all",
    kind: "collab",
    includeArchived: normIncludeArchived,
    limit: normLimit,
    maxSnippets: 2,
  });

  return (searchRes.results || []).map((r) => {
    const raw = chatById.get(String(r.id)) || null;
    const memberLabels = raw
      ? (Array.isArray(raw.members) ? raw.members : [])
          .map((m) => normalizeSingleLine(m?.label || ""))
          .filter(Boolean)
      : [];
    const firstSnippet = Array.isArray(r.snippets) && r.snippets.length > 0 ? r.snippets[0] : null;
    const previewSnippet = firstSnippet?.text
      ? (firstSnippet.author ? `${firstSnippet.author}: ${firstSnippet.text}` : firstSnippet.text).slice(0, 200)
      : String(r.lastPreview || (raw ? buildChatPreviewSnippet(raw) : "")).slice(0, 200);

    return {
      chatId: String(r.id),
      title: String(r.title || "未命名协作对话"),
      status: r.status === "archived" ? "archived" : "active",
      updatedAt: toFiniteNumber(r.updatedAt, raw ? getEffectiveUpdatedAt(raw) : 0),
      messageCount: raw
        ? Array.isArray(raw.timeline)
          ? raw.timeline.length
          : Math.max(0, Math.floor(toFiniteNumber(raw.messageCount, 0)))
        : 0,
      defaultCwd: raw ? String(raw.defaultCwd || "").trim() : "",
      memberLabels,
      previewSnippet,
      matchedIn: Array.isArray(r.matchedIn) ? r.matchedIn : [],
      snippets: Array.isArray(r.snippets) ? r.snippets : [],
      score: toFiniteNumber(r.score, 0),
    };
  });
}

/**
 * 5. Format the result of an agent's `lookup_chat` action (`search` or `read`)
 * for feeding back to the requesting member in a continuation turn.
 */
export function formatChatLookupResultForPrompt({ mode, query = "", results = [], context = null } = {}) {
  const effectiveMode = mode === "read" || mode === "search" ? mode : context ? "read" : "search";
  const cleanQuery = normalizeSingleLine(query || "");

  if (effectiveMode === "read") {
    const hasValidContext = Boolean(context && (context.promptText || context.meta?.id));
    if (!hasValidContext) {
      return [
        "[跨对话读取结果（lookup_chat · read）]",
        "未找到目标协作对话或对话为空。请先使用 lookup_chat（search 模式）检索确认有效的 chatId。",
      ].join("\n");
    }

    const header = `[跨对话读取结果（lookup_chat · read）]${cleanQuery ? ` 聚焦关键词: ${cleanQuery}` : ""}`;
    const body =
      context.promptText ||
      [
        `### 引用对话：《${context.meta?.title || context.meta?.id || "未命名"}》`,
        `- ID: ${context.meta?.id || ""} | 状态: ${context.meta?.statusLabel || "活跃"}`,
      ].join("\n");

    const lines = [header, "", body];
    if (context.truncated) {
      lines.push("");
      lines.push("（注：当前摘录已按字符预算截断；如需定位特定细节，可带 query 关键词再次调用 lookup_chat，或直接 read_file 查看完整对话文件。）");
    }
    return lines.join("\n");
  }

  // mode === "search"
  const list = Array.isArray(results) ? results : [];
  const header = cleanQuery
    ? `[跨对话检索结果（lookup_chat · search）] 关键词: "${cleanQuery}" | 共找到 ${list.length} 个对话`
    : `[跨对话检索结果（lookup_chat · search）] 最近可引用对话（共 ${list.length} 个）`;

  if (list.length === 0) {
    return [
      header,
      "未找到匹配的协作对话。可尝试更换更短的关键词，或确认目标对话是否存在。",
    ].join("\n");
  }

  const lines = [header];
  for (let i = 0; i < list.length; i++) {
    const item = list[i] || {};
    const chatId = String(item.chatId || item.id || "").trim();
    const title = normalizeSingleLine(item.title || chatId || "未命名协作对话");
    const statusLabel = item.status === "archived" ? "已归档" : "活跃";
    const msgCount = toFiniteNumber(item.messageCount, 0);
    const timeStr = formatTimestamp(item.updatedAt);

    const metaParts = [`chatId=${chatId}`, statusLabel, `${msgCount}条消息`];
    if (timeStr) metaParts.push(`更新:${timeStr}`);
    if (typeof item.score === "number" && item.score > 0) metaParts.push(`score=${item.score}`);

    lines.push(`${i + 1}. 《${title}》 (${metaParts.join(" | ")})`);

    const detailParts = [];
    if (item.defaultCwd) detailParts.push(`目录: ${item.defaultCwd}`);
    if (Array.isArray(item.memberLabels) && item.memberLabels.length > 0) {
      detailParts.push(`成员: ${item.memberLabels.slice(0, 6).join("、")}`);
    }
    if (Array.isArray(item.matchedIn) && item.matchedIn.length > 0) {
      detailParts.push(`命中: ${item.matchedIn.join("+")}`);
    }
    if (detailParts.length > 0) {
      lines.push(`   - ${detailParts.join(" | ")}`);
    }

    if (Array.isArray(item.snippets) && item.snippets.length > 0) {
      for (const sn of item.snippets.slice(0, 2)) {
        const snText = normalizeSingleLine(sn?.text || "");
        if (!snText) continue;
        const snAuthor = normalizeSingleLine(sn?.author || "");
        lines.push(`   - 命中片段: ${snAuthor ? `${snAuthor}: ` : ""}${snText}`);
      }
    } else if (item.previewSnippet) {
      lines.push(`   - 摘要: ${normalizeSingleLine(item.previewSnippet)}`);
    }
  }

  lines.push("");
  lines.push("如需读取某个对话的详细上下文，请继续使用 lookup_chat（mode=\"read\"）并指定对应 chatId（可选 query 聚焦特定关键词）。");
  return lines.join("\n");
}
