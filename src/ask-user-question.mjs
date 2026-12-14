import crypto from "node:crypto";

export const MAX_ASK_USER_QUESTIONS = 6;
export const MAX_ASK_USER_OPTIONS = 10;
export const DEFAULT_OTHER_PLACEHOLDER = "输入自定义回答…";

const MAX_TITLE_LEN = 120;
const MAX_CONTEXT_LEN = 500;
const MAX_HEADER_LEN = 32;
const MAX_QUESTION_LEN = 600;
const MAX_OPTION_LABEL_LEN = 160;
const MAX_OPTION_DESC_LEN = 260;
const MAX_OTHER_PLACEHOLDER_LEN = 80;
const MAX_OTHER_TEXT_LEN = 2000;
const MAX_NOTE_LEN = 2000;

const VALID_QUESTION_STATUSES = new Set(["pending", "answered", "dismissed", "superseded"]);
const VALID_QUESTION_SOURCES = new Set(["group_action", "native_tool", "api"]);

const ASK_USER_QUESTION_TOOL_NAMES = new Set([
  "ask_question",
  "ask_user_question",
  "askuserquestion",
  "askquestion",
]);

const LEADING_RECOMMENDED_RE =
  /^\s*(?:[\[(（【]\s*(?:recommended|推荐|推荐方案)\s*[\])）】])\s*[-–—:：]?\s*/i;
const TRAILING_RECOMMENDED_RE =
  /\s*(?:[\[(（【]\s*(?:recommended|推荐|推荐方案)\s*[\])）】])\s*$/i;

// Strip redundant list prefixes like "1. ", "1) ", "1、", "(1) ", "A. ", "A) ", "A、"
// without touching decimals like "1.5x" or years like "2026 年" or filenames like "A.js".
const LEADING_NUMBERING_RE =
  /^\s*(?:\(\s*\d{1,2}\s*\)\s*|\d{1,2}\s*[)）、]\s*|\d{1,2}\.(?!\d)\s*|[A-Za-z]\s*[)）]\s+|[A-Z]、\s*|[A-Za-z]\.\s+)/;

const NON_INTERACTIVE_OR_REJECTED_RE =
  /non[- ]?interactive|headless|not\s+(?:supported|available|allowed|interactive)|cannot\s+(?:ask|prompt|interact)|unable\s+to\s+(?:ask|prompt|interact)|user\s+(?:declined|cancelled|canceled|dismissed|rejected|did\s+not\s+respond)|no\s+(?:user|answer|response|tty|interactive)|encountered\s+error|tool\s+(?:failed|error|denied|disabled)|permission\s+denied|timed?\s*out|aborted|skipped|unavailable|无法交互|非交互|未回答|已取消|已拒绝|不支持交互/i;

function makeValidationError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function parseMaybeJson(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === "string" && parsed !== trimmed) {
        return parseMaybeJson(parsed);
      }
      return parsed;
    } catch {
      return val;
    }
  }
  return val;
}

function cleanString(val, maxLen = 0) {
  if (val == null) return "";
  const parsed = typeof val === "string" ? val : String(val);
  const trimmed = parsed.trim();
  if (!trimmed) return "";
  return maxLen > 0 ? trimmed.slice(0, maxLen) : trimmed;
}

function stripOptionDecorations(rawText) {
  let text = String(rawText ?? "").trim();
  let detectedRecommended = false;

  // Run up to 2 passes to handle both "1. (Recommended) foo" and "(Recommended) 1. foo"
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;

    const leadRec = text.match(LEADING_RECOMMENDED_RE);
    if (leadRec) {
      const rest = text.slice(leadRec[0].length).trim();
      if (rest) {
        text = rest;
        detectedRecommended = true;
        changed = true;
      }
    }

    const trailRec = text.match(TRAILING_RECOMMENDED_RE);
    if (trailRec) {
      const rest = text.slice(0, text.length - trailRec[0].length).trim();
      if (rest) {
        text = rest;
        detectedRecommended = true;
        changed = true;
      }
    }

    const leadNum = text.match(LEADING_NUMBERING_RE);
    if (leadNum) {
      const rest = text.slice(leadNum[0].length).trim();
      if (rest) {
        text = rest;
        changed = true;
      }
    }

    if (!changed) break;
  }

  return { label: text, detectedRecommended };
}

export function generateAskUserQuestionId(now = Date.now()) {
  const rand = crypto.randomBytes(3).toString("hex");
  return `auq_${Number(now) || Date.now()}_${rand}`;
}

export function isAskUserQuestionToolName(toolName) {
  const raw = String(toolName || "").trim();
  if (!raw) return false;
  const parts = raw.split(/[:/]/);
  const base = String(parts[parts.length - 1] || "").trim().toLowerCase();
  return ASK_USER_QUESTION_TOOL_NAMES.has(base);
}

export function normalizeAskUserOption(rawOpt, idx = 0, usedIds = null) {
  const index = Math.max(0, Number(idx) || 0);
  const fallbackId = `opt_${index + 1}`;

  let rawLabel = "";
  let description = "";
  let explicitRecommended;
  let desiredId = "";

  if (typeof rawOpt === "string" || typeof rawOpt === "number") {
    rawLabel = String(rawOpt).trim();
  } else if (rawOpt && typeof rawOpt === "object") {
    desiredId = cleanString(rawOpt.id, 64);
    rawLabel = cleanString(rawOpt.label ?? rawOpt.text ?? rawOpt.title ?? rawOpt.name ?? rawOpt.value);
    description = cleanString(
      rawOpt.description ?? rawOpt.desc ?? rawOpt.subtitle ?? rawOpt.detail ?? rawOpt.hint,
      MAX_OPTION_DESC_LEN,
    );
    const recVal = rawOpt.recommended ?? rawOpt.isRecommended ?? rawOpt.is_recommended ?? rawOpt.default;
    if (typeof recVal === "boolean") {
      explicitRecommended = recVal;
    } else if (typeof recVal === "string") {
      const lower = recVal.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") explicitRecommended = true;
      else if (lower === "false" || lower === "0" || lower === "no") explicitRecommended = false;
    }
  } else {
    return null;
  }

  if (!rawLabel) return null;

  const { label: cleanedLabel, detectedRecommended } = stripOptionDecorations(rawLabel);
  const finalLabel = cleanString(cleanedLabel || rawLabel, MAX_OPTION_LABEL_LEN);
  if (!finalLabel) return null;

  const recommended = explicitRecommended !== undefined ? explicitRecommended : detectedRecommended;

  let id = desiredId || fallbackId;
  if (usedIds) {
    if (usedIds.has(id)) {
      let suffix = index + 1;
      while (usedIds.has(`opt_${suffix}`)) suffix += 1;
      id = `opt_${suffix}`;
    }
    usedIds.add(id);
  }

  return {
    id,
    label: finalLabel,
    description,
    recommended: Boolean(recommended),
  };
}

export function normalizeAskUserQuestionItem(rawItem, idx = 0, usedIds = null) {
  const index = Math.max(0, Number(idx) || 0);
  const fallbackId = `q_${index + 1}`;
  const item = parseMaybeJson(rawItem);
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;

  const question = cleanString(
    item.question ?? item.prompt ?? item.text ?? item.title,
    MAX_QUESTION_LEN,
  );
  if (!question) return null;

  const header = cleanString(
    item.header ?? item.tab ?? item.topic ?? item.shortTitle ?? item.label,
    MAX_HEADER_LEN,
  );

  const rawMulti =
    item.multiSelect ?? item.is_multi_select ?? item.multi_select ?? item.multiple ?? false;
  const multiSelect = rawMulti === true || rawMulti === "true" || rawMulti === 1;

  const rawOptionsCandidate = parseMaybeJson(item.options ?? item.choices);
  const rawOptions = Array.isArray(rawOptionsCandidate) ? rawOptionsCandidate : [];
  const usedOptIds = new Set();
  const options = [];
  for (let i = 0; i < rawOptions.length && options.length < MAX_ASK_USER_OPTIONS; i++) {
    const normOpt = normalizeAskUserOption(rawOptions[i], options.length, usedOptIds);
    if (normOpt) options.push(normOpt);
  }

  const rawAllowOther = item.allowOther ?? item.allow_other;
  let allowOther = true;
  if (rawAllowOther !== undefined) {
    allowOther = !(rawAllowOther === false || rawAllowOther === "false" || rawAllowOther === 0);
  }
  // Free-text questions with no options must allow custom input so the user can always answer.
  if (options.length === 0) {
    allowOther = true;
  }

  const otherPlaceholder =
    cleanString(
      item.otherPlaceholder ?? item.other_placeholder ?? item.placeholder,
      MAX_OTHER_PLACEHOLDER_LEN,
    ) || DEFAULT_OTHER_PLACEHOLDER;

  let id = cleanString(item.id, 64) || fallbackId;
  if (usedIds) {
    if (usedIds.has(id)) {
      let suffix = index + 1;
      while (usedIds.has(`q_${suffix}`)) suffix += 1;
      id = `q_${suffix}`;
    }
    usedIds.add(id);
  }

  return {
    id,
    header,
    question,
    multiSelect,
    allowOther,
    otherPlaceholder,
    options,
  };
}

export function normalizeAskUserQuestionPayload(raw, defaults = {}) {
  const parsedRaw = parseMaybeJson(raw);
  if (!parsedRaw || typeof parsedRaw !== "object") return null;

  let rawQuestionsList = [];
  let srcObj = {};

  if (Array.isArray(parsedRaw)) {
    rawQuestionsList = parsedRaw;
  } else {
    srcObj = parsedRaw;
    const maybeQuestions = parseMaybeJson(srcObj.questions ?? srcObj.items);
    if (Array.isArray(maybeQuestions) && maybeQuestions.length > 0) {
      rawQuestionsList = maybeQuestions;
    } else if (srcObj.question ?? srcObj.prompt ?? srcObj.text) {
      // Single-question shorthand: { question, options, multiSelect/is_multi_select/multi_select, allowOther, ... }
      rawQuestionsList = [
        {
          id: srcObj.questionId || "q_1",
          header: srcObj.header ?? srcObj.tab ?? srcObj.topic ?? "",
          question: srcObj.question ?? srcObj.prompt ?? srcObj.text,
          multiSelect: srcObj.multiSelect ?? srcObj.is_multi_select ?? srcObj.multi_select ?? srcObj.multiple,
          allowOther: srcObj.allowOther ?? srcObj.allow_other,
          otherPlaceholder: srcObj.otherPlaceholder ?? srcObj.other_placeholder ?? srcObj.placeholder,
          options: srcObj.options ?? srcObj.choices,
        },
      ];
    }
  }

  const usedQuestionIds = new Set();
  const questions = [];
  for (let i = 0; i < rawQuestionsList.length && questions.length < MAX_ASK_USER_QUESTIONS; i++) {
    const normQ = normalizeAskUserQuestionItem(rawQuestionsList[i], questions.length, usedQuestionIds);
    if (normQ) questions.push(normQ);
  }
  if (questions.length === 0) return null;

  const rawStatus = cleanString(srcObj.status ?? defaults.status ?? "pending").toLowerCase();
  const status = VALID_QUESTION_STATUSES.has(rawStatus) ? rawStatus : "pending";

  const rawSource = cleanString(srcObj.source ?? defaults.source ?? "api").toLowerCase();
  const source = VALID_QUESTION_SOURCES.has(rawSource) ? rawSource : "api";

  const createdAtCandidate = Number(srcObj.createdAt ?? defaults.createdAt ?? Date.now());
  const createdAt = Number.isFinite(createdAtCandidate) && createdAtCandidate > 0 ? createdAtCandidate : Date.now();

  const existingId = cleanString(srcObj.id, 80) || cleanString(defaults.id, 80);
  const id = existingId || generateAskUserQuestionId(createdAt);

  return {
    id,
    chatId: cleanString(srcObj.chatId, 80) || cleanString(defaults.chatId, 80),
    memberId: cleanString(srcObj.memberId, 80) || cleanString(defaults.memberId, 80),
    memberLabel: cleanString(srcObj.memberLabel, 80) || cleanString(defaults.memberLabel, 80),
    memberRole: cleanString(srcObj.memberRole, 40) || cleanString(defaults.memberRole, 40),
    title: cleanString(srcObj.title, MAX_TITLE_LEN) || cleanString(defaults.title, MAX_TITLE_LEN),
    context:
      cleanString(srcObj.context ?? srcObj.description ?? srcObj.summary, MAX_CONTEXT_LEN) ||
      cleanString(defaults.context, MAX_CONTEXT_LEN),
    status,
    source,
    createdAt,
    questions,
  };
}

export function extractAskUserQuestionFromTool(toolName, parameters = {}) {
  if (!isAskUserQuestionToolName(toolName)) return null;
  const parsedParams = parseMaybeJson(parameters);
  if (!parsedParams || typeof parsedParams !== "object") return null;
  return normalizeAskUserQuestionPayload(parsedParams, { source: "native_tool" });
}

export function classifyAskQuestionToolOutcome({ state = "", output = "" } = {}) {
  const st = String(state || "").trim().toUpperCase();
  const out = String(output ?? "").trim();

  if (st === "ERROR" || st === "FAILED" || st === "CANCELLED" || st === "CANCELED") {
    return {
      rejected: true,
      answered: false,
      reason: out.slice(0, 200) || `tool_${st.toLowerCase()}`,
    };
  }

  if (out && NON_INTERACTIVE_OR_REJECTED_RE.test(out)) {
    return {
      rejected: true,
      answered: false,
      reason: out.slice(0, 200),
    };
  }

  if (!out || out === "{}" || out === "[]" || out === "null" || out === "undefined") {
    return {
      rejected: false,
      answered: false,
      reason: st === "DONE" ? "empty_output" : "pending",
    };
  }

  if (st && st !== "DONE") {
    return {
      rejected: false,
      answered: false,
      reason: `state_${st.toLowerCase()}`,
    };
  }

  return {
    rejected: false,
    answered: true,
    reason: "",
  };
}

export function summarizeAskUserQuestion(prompt) {
  if (!prompt || typeof prompt !== "object") return "向用户询问";
  const list = Array.isArray(prompt.questions) ? prompt.questions : [];
  const base = cleanString(prompt.title || list[0]?.header || list[0]?.question, 80) || "向用户询问";
  if (list.length > 1) {
    return `${base} (${list.length} 题)`;
  }
  return base;
}

function collectRawTokens(val) {
  if (val == null) return [];
  if (Array.isArray(val)) {
    return val
      .map((x) => {
        if (typeof x === "string" || typeof x === "number") return String(x).trim();
        if (x && typeof x === "object") return String(x.id ?? x.label ?? x.value ?? "").trim();
        return "";
      })
      .filter(Boolean);
  }
  if (typeof val === "string" || typeof val === "number") {
    const s = String(val).trim();
    return s ? [s] : [];
  }
  return [];
}

function findAnswerEntryForQuestion(rawBody, q, idx, totalQuestions) {
  if (!rawBody || typeof rawBody !== "object") return null;

  const listSource = Array.isArray(rawBody.answers)
    ? rawBody.answers
    : Array.isArray(rawBody.items)
      ? rawBody.items
      : null;

  if (listSource) {
    const exact = listSource.find(
      (entry) => entry && typeof entry === "object" && (entry.questionId === q.id || entry.id === q.id),
    );
    if (exact) return exact;
    const positional = listSource[idx];
    if (positional !== undefined) {
      if (!positional || typeof positional !== "object" || (!positional.questionId && !positional.id)) {
        return positional;
      }
    }
    return null;
  }

  if (rawBody.answers && typeof rawBody.answers === "object" && !Array.isArray(rawBody.answers)) {
    if (Object.prototype.hasOwnProperty.call(rawBody.answers, q.id)) {
      return rawBody.answers[q.id];
    }
    if (Object.prototype.hasOwnProperty.call(rawBody.answers, String(idx))) {
      return rawBody.answers[String(idx)];
    }
    return null;
  }

  if (totalQuestions === 1) {
    return rawBody;
  }

  return null;
}

export function normalizeAskUserAnswers(prompt, rawBody = {}, { allowPartial = false } = {}) {
  if (!prompt || !Array.isArray(prompt.questions) || prompt.questions.length === 0) {
    throw makeValidationError("无效的询问对象，缺少问题列表", 400);
  }
  if (!rawBody || typeof rawBody !== "object") {
    throw makeValidationError("回答内容不能为空", 400);
  }

  const note = cleanString(rawBody.note ?? rawBody.comment ?? rawBody.extraNote, MAX_NOTE_LEN);
  const items = [];

  for (let i = 0; i < prompt.questions.length; i++) {
    const q = prompt.questions[i];
    const entry = findAnswerEntryForQuestion(rawBody, q, i, prompt.questions.length);

    const options = Array.isArray(q.options) ? q.options : [];
    const byId = new Map();
    const byLabel = new Map();
    const byLowerLabel = new Map();
    for (const opt of options) {
      if (!opt) continue;
      byId.set(opt.id, opt);
      byLabel.set(opt.label, opt);
      byLowerLabel.set(opt.label.toLowerCase(), opt);
    }

    let rawIdTokens = [];
    let rawLabelTokens = [];
    let rawGenericTokens = [];
    let otherText = "";

    if (typeof entry === "string" || Array.isArray(entry)) {
      rawGenericTokens = collectRawTokens(entry);
    } else if (entry && typeof entry === "object") {
      rawIdTokens = [
        ...collectRawTokens(entry.selectedOptionIds),
        ...collectRawTokens(entry.optionIds),
        ...collectRawTokens(entry.selectedIds),
        ...collectRawTokens(entry.selectedOptionId),
        ...collectRawTokens(entry.optionId),
      ];
      rawLabelTokens = [
        ...collectRawTokens(entry.selectedLabels),
        ...collectRawTokens(entry.labels),
        ...collectRawTokens(entry.selectedLabel),
        ...collectRawTokens(entry.label),
      ];
      rawGenericTokens = [
        ...collectRawTokens(entry.selected),
        ...collectRawTokens(entry.values),
        ...collectRawTokens(entry.value),
      ];
      otherText = cleanString(
        entry.otherText ?? entry.customText ?? entry.other ?? entry.freeText ?? entry.text,
        MAX_OTHER_TEXT_LEN,
      );
    }

    const qLabel = q.header || q.question;
    const selectedOptions = [];
    const selectedOptionIdSet = new Set();

    const addMatchedOption = (opt) => {
      if (!opt || selectedOptionIdSet.has(opt.id)) return;
      selectedOptionIdSet.add(opt.id);
      selectedOptions.push(opt);
    };

    const resolveToken = (tok, mode) => {
      if (byId.has(tok)) {
        addMatchedOption(byId.get(tok));
        return true;
      }
      if (mode !== "id_only") {
        if (byLabel.has(tok)) {
          addMatchedOption(byLabel.get(tok));
          return true;
        }
        const lowerHit = byLowerLabel.get(tok.toLowerCase());
        if (lowerHit) {
          addMatchedOption(lowerHit);
          return true;
        }
      }
      return false;
    };

    for (const tok of rawIdTokens) {
      if (tok === "__other__" && q.allowOther && otherText) continue;
      if (!resolveToken(tok, "id_only")) {
        // Also allow matching by exact label if caller passed labels into optionIds
        if (!resolveToken(tok, "any")) {
          throw makeValidationError(`问题「${qLabel}」包含无效选项: ${tok}`, 400);
        }
      }
    }

    for (const tok of rawLabelTokens) {
      if (tok === "__other__" && q.allowOther && otherText) continue;
      if (!resolveToken(tok, "any")) {
        throw makeValidationError(`问题「${qLabel}」包含无效选项: ${tok}`, 400);
      }
    }

    for (const tok of rawGenericTokens) {
      if (tok === "__other__" && q.allowOther && otherText) continue;
      if (!resolveToken(tok, "any")) {
        // If options list is empty and allowOther is true, treat direct string value as otherText
        if (options.length === 0 && q.allowOther && !otherText) {
          otherText = cleanString(tok, MAX_OTHER_TEXT_LEN);
        } else {
          throw makeValidationError(`问题「${qLabel}」包含无效选项: ${tok}`, 400);
        }
      }
    }

    if (otherText && q.allowOther === false) {
      throw makeValidationError(`问题「${qLabel}」不允许自定义输入`, 400);
    }

    if (!q.multiSelect && selectedOptions.length > 1) {
      throw makeValidationError(`问题「${qLabel}」仅支持单选`, 400);
    }

    if (!allowPartial && selectedOptions.length === 0 && !otherText) {
      throw makeValidationError(`请先选择或填写问题「${qLabel}」的回答`, 400);
    }

    items.push({
      questionId: q.id,
      header: q.header || "",
      question: q.question,
      multiSelect: Boolean(q.multiSelect),
      selectedLabels: selectedOptions.map((o) => o.label),
      otherText,
    });
  }

  return {
    questionPromptId: prompt.id,
    title: prompt.title || "",
    memberId: prompt.memberId || "",
    memberLabel: prompt.memberLabel || "",
    items,
    note,
  };
}

export function formatAskUserAnswerText(prompt, normalized) {
  const resp = normalized && typeof normalized === "object" ? normalized : {};
  const items = Array.isArray(resp.items) ? resp.items : [];
  const title = cleanString(resp.title || prompt?.title);
  const note = cleanString(resp.note);

  const formatItemValue = (item) => {
    const parts = [];
    const labels = Array.isArray(item.selectedLabels) ? item.selectedLabels.filter(Boolean) : [];
    if (labels.length > 0) {
      parts.push(labels.join("、"));
    }
    const other = cleanString(item.otherText);
    if (other) {
      parts.push(labels.length > 0 ? `自定义补充：${other}` : other);
    }
    return parts.join("；") || "（未作答）";
  };

  if (items.length === 0) {
    return note ? `已回复询问${title ? `「${title}」` : ""}：${note}` : `已回复询问${title ? `「${title}」` : ""}`;
  }

  const lines = [];
  if (items.length === 1) {
    const item = items[0];
    const heading = title || item.header || item.question;
    lines.push(`已回复询问「${heading}」：`);
    lines.push(`- ${item.question}：${formatItemValue(item)}`);
  } else {
    lines.push(`已回复询问${title ? `「${title}」` : ""}：`);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const tag = item.header ? `[${item.header}] ` : "";
      lines.push(`${i + 1}. ${tag}${item.question}：${formatItemValue(item)}`);
    }
  }

  if (note) {
    lines.push(`补充说明：${note}`);
  }

  return lines.join("\n");
}
