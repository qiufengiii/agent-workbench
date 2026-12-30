export const DEFAULT_TAIL_LIMIT = 50;
export const WORK_LOG_PREVIEW_MAX_CHARS = 120;

const FAST_SAMPLE_COUNT = 16;

function collapseSingleLine(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function truncateChars(text, maxChars) {
  const s = collapseSingleLine(text);
  if (s.length <= maxChars) return s;
  return maxChars <= 1 ? s.slice(0, maxChars) : `${s.slice(0, maxChars - 1)}…`;
}

function summarizeWorkLogEntry(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.kind === "thinking") return "";
  if (entry.kind === "tool") {
    const verb = collapseSingleLine(entry.verb || "");
    const target = collapseSingleLine(entry.target || entry.rawPath || entry.toolName || "");
    return [verb, target].filter(Boolean).join(" ") || collapseSingleLine(entry.toolName || "tool");
  }
  return (
    collapseSingleLine(entry.summary || "") ||
    collapseSingleLine(entry.title || "") ||
    collapseSingleLine(entry.verb || "") ||
    collapseSingleLine(entry.text || "") ||
    collapseSingleLine(entry.toolName || "")
  );
}

/**
 * Build a concise single-line preview (strictly <= 120 chars) summarizing a message's workLog.
 */
export function buildWorkLogPreview(workLog, maxChars = WORK_LOG_PREVIEW_MAX_CHARS) {
  if (!Array.isArray(workLog) || workLog.length === 0) return "";
  const visible = workLog.filter((e) => e && typeof e === "object" && e.kind !== "thinking");
  if (visible.length === 0) return "";
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.floor(Number(maxChars))
    : WORK_LOG_PREVIEW_MAX_CHARS;
  const parts = [];
  let len = 0;
  for (let i = 0; i < visible.length; i++) {
    const label = summarizeWorkLogEntry(visible[i]);
    if (!label) continue;
    parts.push(label);
    len += label.length + (parts.length > 1 ? 3 : 0);
    if (parts.length >= 4 || len >= cap) break;
  }
  if (parts.length === 0) {
    return truncateChars(`${visible.length} steps`, cap);
  }
  const joined = parts.join(" · ");
  if (parts.length < visible.length && joined.length + 10 <= cap) {
    return truncateChars(`${joined} 等${visible.length}步`, cap);
  }
  return truncateChars(joined, cap);
}

function isLiveMessage(msg) {
  return Boolean(msg && (msg.streaming === true || msg.inFlight === true || msg.status === "streaming"));
}

function sanitizeWorkLogEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const copy = { ...entry };
  if (copy.fullOutput) copy.fullOutput = "";
  return copy;
}

function projectMessageForWindow(msg, includeWorkLog) {
  if (!msg || typeof msg !== "object") return { msg, stripped: false };
  const wl = Array.isArray(msg.workLog) ? msg.workLog : null;
  if (!wl || wl.length === 0) return { msg, stripped: false };

  if (includeWorkLog || isLiveMessage(msg)) {
    let hasFullOutput = false;
    for (let i = 0; i < wl.length; i++) {
      if (wl[i]?.fullOutput) {
        hasFullOutput = true;
        break;
      }
    }
    if (!hasFullOutput) return { msg, stripped: false };
    return {
      msg: { ...msg, workLog: wl.map(sanitizeWorkLogEntry) },
      stripped: false,
    };
  }

  // Strip bulky workLog from persisted historical messages and emit lightweight summary metadata (excluding thinking entries)
  const visible = wl.filter((e) => e && typeof e === "object" && e.kind !== "thinking");
  const copy = { ...msg };
  delete copy.workLog;
  if (visible.length === 0) {
    copy.workLogCount = 0;
    copy.hasWorkLog = false;
    delete copy.workLogPreview;
    return { msg: copy, stripped: true };
  }
  copy.workLogCount = visible.length;
  copy.hasWorkLog = true;
  copy.workLogPreview = buildWorkLogPreview(visible, WORK_LOG_PREVIEW_MAX_CHARS);
  return { msg: copy, stripped: true };
}

/**
 * Project a chat onto a bounded tail (or cursor-paginated) timeline window without mutating source objects.
 */
export function projectChatTailWindow(
  chat,
  {
    tailLimit = DEFAULT_TAIL_LIMIT,
    beforeId = "",
    beforeIndex = null,
    includeWorkLog = false,
  } = {},
) {
  if (!chat || typeof chat !== "object") return null;

  const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
  const totalCount = timeline.length;
  const rawLimit =
    tailLimit === null || tailLimit === undefined || tailLimit === "" ? NaN : Number(tailLimit);
  const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : DEFAULT_TAIL_LIMIT;

  const cleanBeforeId = typeof beforeId === "string" ? beforeId.trim() : "";
  const hasBeforeIndex =
    beforeIndex !== null &&
    beforeIndex !== undefined &&
    beforeIndex !== "" &&
    Number.isFinite(Number(beforeIndex));

  let endIndex = totalCount;
  if (cleanBeforeId) {
    const idx = timeline.findIndex((m) => m && String(m.id ?? "") === cleanBeforeId);
    if (idx >= 0) {
      endIndex = idx;
    } else if (hasBeforeIndex) {
      endIndex = Math.max(0, Math.min(totalCount, Math.floor(Number(beforeIndex))));
    } else {
      endIndex = 0;
    }
  } else if (hasBeforeIndex) {
    endIndex = Math.max(0, Math.min(totalCount, Math.floor(Number(beforeIndex))));
  }

  const startIndex = Math.max(0, endIndex - limit);
  const sliced = timeline.slice(startIndex, endIndex);
  const projectedTimeline = new Array(sliced.length);
  let workLogStripped = false;
  for (let i = 0; i < sliced.length; i++) {
    const res = projectMessageForWindow(sliced[i], Boolean(includeWorkLog));
    projectedTimeline[i] = res.msg;
    if (res.stripped) workLogStripped = true;
  }

  const hasMoreBefore = startIndex > 0;
  const nextBeforeId =
    hasMoreBefore && projectedTimeline.length > 0
      ? String(projectedTimeline[0]?.id ?? "")
      : "";

  return {
    ...chat,
    timeline: projectedTimeline,
    timelineMeta: {
      totalCount,
      returnedCount: projectedTimeline.length,
      startIndex,
      endIndex,
      hasMoreBefore,
      nextBeforeId,
      workLogStripped,
    },
  };
}

/**
 * Retrieve a single message's full workLog with bulky fullOutput blanked for on-demand expansion APIs.
 */
export function getMessageWorkLog(chat, messageId) {
  if (!chat || typeof chat !== "object") return null;
  const cleanMsgId = String(messageId ?? "").trim();
  if (!cleanMsgId) return null;
  const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
  const msg = timeline.find((m) => m && String(m.id ?? "") === cleanMsgId);
  if (!msg) return null;
  const rawList = Array.isArray(msg.workLog) ? msg.workLog : [];
  const workLog = rawList
    .filter((e) => e && typeof e === "object" && e.kind !== "thinking")
    .map(sanitizeWorkLogEntry);
  return {
    ok: true,
    chatId: String(chat.id ?? ""),
    messageId: cleanMsgId,
    workLogCount: workLog.length,
    workLog,
  };
}

function estimateStringBytes(str) {
  return typeof str === "string" ? Math.ceil(str.length * 1.5) : 0;
}

function estimateMessageBytes(msg) {
  if (!msg || typeof msg !== "object") return 0;
  let bytes = 160;
  bytes += estimateStringBytes(msg.text);
  bytes += estimateStringBytes(msg.thinking);
  bytes += estimateStringBytes(msg.workLogPreview);
  if (Array.isArray(msg.attachments)) bytes += msg.attachments.length * 180;
  if (Array.isArray(msg.workLog)) {
    const wlLen = msg.workLog.length;
    bytes += wlLen * 240;
    const sampleStep = wlLen > 8 ? wlLen / 8 : 1;
    let sampledOut = 0;
    let sampleCount = 0;
    for (let pos = 0; pos < wlLen && sampleCount < 8; pos += sampleStep) {
      const w = msg.workLog[Math.floor(pos)];
      if (!w || typeof w !== "object") continue;
      sampledOut +=
        estimateStringBytes(w.outputPreview) +
        estimateStringBytes(w.fullOutput) +
        estimateStringBytes(w.summary) +
        estimateStringBytes(w.text);
      sampleCount++;
    }
    if (sampleCount > 0) bytes += (sampledOut / sampleCount) * wlLen;
  }
  return bytes;
}

/**
 * O(1)-bounded shallow byte-size estimator for chat payloads. Never calls JSON.stringify.
 */
export function estimateChatBytesFast(chat) {
  if (!chat || typeof chat !== "object") return 0;
  let bytes = 512;
  bytes += estimateStringBytes(chat.id);
  bytes += estimateStringBytes(chat.title);
  bytes += estimateStringBytes(chat.defaultCwd);
  bytes += estimateStringBytes(chat.previewDomain);
  bytes += estimateStringBytes(chat.lastMessagePreview?.text);

  if (Array.isArray(chat.members)) bytes += chat.members.length * 384;
  if (Array.isArray(chat.resources)) bytes += chat.resources.length * 256;

  const timeline = Array.isArray(chat.timeline) ? chat.timeline : null;
  if (!timeline || timeline.length === 0) return Math.round(bytes);

  const len = timeline.length;
  if (len <= FAST_SAMPLE_COUNT * 2) {
    for (let i = 0; i < len; i++) {
      bytes += estimateMessageBytes(timeline[i]);
    }
    return Math.round(bytes);
  }

  let sampleSum = 0;
  let samples = 0;
  for (let i = 0; i < FAST_SAMPLE_COUNT; i++) {
    const idx = Math.floor((i * (len - 1)) / (FAST_SAMPLE_COUNT - 1));
    sampleSum += estimateMessageBytes(timeline[idx]);
    samples++;
  }
  if (samples > 0) {
    bytes += (sampleSum / samples) * len;
  }
  return Math.round(bytes);
}
