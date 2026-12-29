/**
 * Single source of truth for reconstructing turn trigger context and attachments
 * across resume fallback, checkpoint serialization/recovery, failed-message
 * retries, verification repair continuations, and incremental chat snapshots.
 */

import path from "node:path";

const HEADER_REGULAR_ATTACHMENTS = "[附带附件";
const HEADER_ELEMENT_ATTACHMENTS = "[页面元素引用";
const HEADER_CHAT_REF_ATTACHMENTS = "[跨对话引用上下文";

function normalizeList(raw, normalizeAttachments) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  if (typeof normalizeAttachments === "function") {
    return normalizeAttachments(raw);
  }
  return raw.filter((item) => item && typeof item === "object");
}

function findTimelineEntryById(chat, entryId) {
  const cleanId = String(entryId || "").trim();
  if (!cleanId || !Array.isArray(chat?.timeline)) return null;
  for (let i = chat.timeline.length - 1; i >= 0; i -= 1) {
    const entry = chat.timeline[i];
    if (entry && entry.id === cleanId) return entry;
  }
  return null;
}

/**
 * Resolve attachments for a job/checkpoint/retry item in strict priority order:
 *   1. job.attachments
 *   2. fallbackItem.attachments
 *   3. job.deferredOwnerState.entryDraft.attachments (or serialized deferredOwnerEntry)
 *   4. chat.timeline lookup by ownerEntryId
 */
export function resolveJobAttachments(chat, job, { fallbackItem = null, normalizeAttachments = null } = {}) {
  const candidates = [
    job?.attachments,
    fallbackItem?.attachments,
    job?.deferredOwnerState?.entryDraft?.attachments,
    job?.deferredOwnerEntry?.entryDraft?.attachments,
  ];
  for (const list of candidates) {
    const normalized = normalizeList(list, normalizeAttachments);
    if (normalized.length > 0) return normalized;
  }

  const ownerEntryId = String(job?.ownerEntryId || fallbackItem?.ownerEntryId || "").trim();
  if (ownerEntryId) {
    const ownerEntry = findTimelineEntryById(chat, ownerEntryId);
    const normalized = normalizeList(ownerEntry?.attachments, normalizeAttachments);
    if (normalized.length > 0) return normalized;
  }

  return [];
}

/**
 * Format compact inline attachment tags for timeline deltas and context snapshots
 * so image-only or attachment-bearing messages remain visible in chat context.
 */
export function formatDeltaAttachmentTag(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return "";
  const tags = [];
  for (const item of attachments.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    if (item.kind === "element") {
      const label = String(item.selector || item.name || (item.tagName ? `<${item.tagName}>` : "element")).trim();
      const shotPath = String(item.screenshotPath || item.path || "").trim();
      tags.push(`[页面元素: ${label}${shotPath ? ` → ${shotPath}` : ""}]`);
      continue;
    }
    if (item.kind === "chat_ref") {
      const label = String(item.title || item.name || item.chatId || "chat").trim();
      tags.push(`[引用对话: ${label}]`);
      continue;
    }
    const absPath = String(item.path || "").trim();
    const name = String(item.name || (absPath ? path.basename(absPath) : "") || "attachment").trim();
    tags.push(`[附件: ${name}${absPath ? ` → ${absPath}` : ""}]`);
  }
  return tags.join(" ");
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasPathToken(text, targetPath) {
  const clean = String(targetPath || "").trim();
  if (!clean) return false;
  const re = new RegExp(`(?<![\\p{L}\\p{N}_./\\\\~-])${escapeRegExp(clean)}(?![\\p{L}\\p{N}_./\\\\-])`, "u");
  return re.test(text);
}

function hasIdToken(text, targetId) {
  const clean = String(targetId || "").trim();
  if (!clean) return false;
  const re = new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(clean)}(?![\\p{L}\\p{N}_-])`, "u");
  return re.test(text);
}

function hasElementBlock(text, el, hasElementHeader) {
  const shot = el.screenshotPath || el.path;
  if (shot) return hasPathToken(text, shot);
  if (!hasElementHeader) return false;
  if (el.selector && !text.includes(`CSS Selector：\`${el.selector}\``)) return false;
  if (el.pageUrl && !hasPathToken(text, el.pageUrl)) return false;
  if (el.userNote && !text.includes(el.userNote)) return false;
  return true;
}

/**
 * Append any missing attachment / element / chat_ref prompt blocks without
 * duplicating blocks already present in `baseText`.
 */
export function appendMissingAttachmentBlocks(
  baseText,
  chat,
  attachments,
  { formatAttachmentsForPrompt = null, formatChatRefsForPrompt = null, getChat = null, getChatFilePath = null } = {},
) {
  const text = String(baseText ?? "");
  const list = Array.isArray(attachments) ? attachments.filter((a) => a && typeof a === "object") : [];
  if (list.length === 0) return text;

  const missingBlocks = [];
  const regular = list.filter((a) => a.kind !== "element" && a.kind !== "chat_ref");
  const elements = list.filter((a) => a.kind === "element");
  const chatRefs = list.filter((a) => a.kind === "chat_ref");
  const hasElementHeader = text.includes(HEADER_ELEMENT_ATTACHMENTS);
  const hasChatRefHeader = text.includes(HEADER_CHAT_REF_ATTACHMENTS);

  const missingRegular = regular.filter((a) => (a.path ? !hasPathToken(text, a.path) : !text.includes(HEADER_REGULAR_ATTACHMENTS)));
  const missingElements = elements.filter((el) => !hasElementBlock(text, el, hasElementHeader));
  const missingChatRefs = chatRefs.filter((r) => !hasChatRefHeader || (r.chatId ? !hasIdToken(text, r.chatId) : false));

  if (missingRegular.length > 0 && typeof formatAttachmentsForPrompt === "function") {
    const block = String(formatAttachmentsForPrompt(missingRegular) || "").trim();
    if (block) missingBlocks.push(block);
  }
  if (missingElements.length > 0 && typeof formatAttachmentsForPrompt === "function") {
    const block = String(formatAttachmentsForPrompt(missingElements) || "").trim();
    if (block) missingBlocks.push(block);
  }
  if (missingChatRefs.length > 0 && typeof formatChatRefsForPrompt === "function") {
    const refCtx =
      getChat || getChatFilePath
        ? { ...(getChat ? { getChat } : {}), ...(getChatFilePath ? { getChatFilePath } : {}) }
        : undefined;
    const block = String(
      (refCtx ? formatChatRefsForPrompt(missingChatRefs, refCtx) : formatChatRefsForPrompt(missingChatRefs)) || "",
    ).trim();
    if (block) missingBlocks.push(block);
  }

  if (missingBlocks.length === 0) return text;
  return text.trim() ? `${text.trimEnd()}\n\n${missingBlocks.join("\n\n")}` : missingBlocks.join("\n\n");
}

/**
 * Choose the canonical trigger prompt persisted in checkpoints:
 * - Normal turns keep full `job.triggerPrompt` (steer/plan/quote/composerContexts/attachments/chatRefs).
 * - Recovery and retry turns store `originalTriggerPrompt` so outer wrapper shells never nest.
 */
export function resolveCheckpointTriggerPrompt(job) {
  if (!job || typeof job !== "object") return "";
  if (job.isRecoveryTurn || job.isRetryTurn) {
    return String(job.originalTriggerPrompt ?? job.recoveryItem?.triggerPrompt ?? "");
  }
  return String(job.triggerPrompt || job.originalTriggerPrompt || "");
}

/**
 * Build a concise single-line snippet for checkpoint queues and UI display.
 */
export function buildJobSnippet(job, attachments = []) {
  const base = String(job?.snippet || job?.originalTriggerPrompt || "")
    .replace(/\s+/g, " ")
    .trim();
  if (base) return base.slice(0, 300);
  const attTag = formatDeltaAttachmentTag(attachments);
  if (attTag) return attTag.slice(0, 300);
  return String(job?.triggerPrompt || "").replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * Build the prompt used when a fresh session's `--resume` fails and the turn
 * falls back once to a clean session with rebuilt context.
 *
 * - Normal turns preserve full `job.triggerPrompt` (steer/plan/quote/composerContexts/attachment/chatRef blocks).
 * - Retry turns rebuild from `originalTriggerPrompt` plus missing attachment/chatRef blocks to avoid double-nested retry shells.
 * - Image-only messages with empty text still preserve their full attachment blocks.
 */
export function buildResumeFallbackPrompt(
  chat,
  job,
  {
    capturedWorkLog = [],
    buildWorkLogSummaryForCheckpoint = null,
    formatAttachmentsForPrompt = null,
    formatChatRefsForPrompt = null,
    normalizeAttachments = null,
    getChat = null,
    getChatFilePath = null,
  } = {},
) {
  const attachments = resolveJobAttachments(chat, job, {
    fallbackItem: job?.recoveryItem || null,
    normalizeAttachments,
  });
  const baseTask = job?.isRetryTurn
    ? String(job.originalTriggerPrompt ?? "")
    : String(job?.triggerPrompt || job?.originalTriggerPrompt || "");
  const body = appendMissingAttachmentBlocks(baseTask, chat, attachments, {
    formatAttachmentsForPrompt,
    formatChatRefsForPrompt,
    getChat,
    getChatFilePath,
  });
  const summaryBlock =
    (typeof buildWorkLogSummaryForCheckpoint === "function" ? buildWorkLogSummaryForCheckpoint(capturedWorkLog) : "") ||
    String(job?.retryWorkLogSummary || "");
  return [
    `=== 来自「${job?.fromLabel || "我"}」的新消息 / 指令（原会话恢复失败，已降级重建上下文） ===`,
    ...(body ? [body] : []),
    ...(summaryBlock ? [`\n【中断前已执行步骤摘要】\n${summaryBlock}`] : []),
  ].join("\n");
}
