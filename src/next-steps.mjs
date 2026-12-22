export const DEFAULT_MAX_NEXT_STEPS = 4;
export const MAX_NEXT_STEPS = 4;
export const MAX_NEXT_STEP_LABEL_LEN = 36;
export const MAX_NEXT_STEP_PROMPT_LEN = 500;
export const MAX_NEXT_STEP_TARGET_LEN = 64;
export const MAX_MARKDOWN_ITEM_LEN = 180;

export const NEXT_STEPS_ACTION_TYPES = new Set(["suggest_next_steps", "next_steps"]);

export const NEXT_STEPS_ACTION_PROMPT =
  '- 提供消息下方一键执行的下一步建议按钮（1~3 条，最多 4 条；label 简短清晰不超过 36 字且不带装饰符号，prompt 为点击后直接发给 Agent 执行的完整指令，target 可选）：{"type":"suggest_next_steps","items":[{"label":"...","prompt":"...","target":"可选角色名"}]}';

export const NEXT_STEPS_GUIDANCE_PROMPT = [
  "【下一步建议按钮（suggest_next_steps）】",
  "- 仅在两类场景附带 1~3 条高价值、点击即可直接执行的 `suggest_next_steps` 建议按钮（最多 4 条）：① **纯问答、评估或方案讨论**（未要求立即改码时，提供一键落地启动指令）；② **整项任务端到端彻底收口后**（提供可选延伸或优化动作），避免泛泛而谈或重复已完成动作。",
  "- **执行中途严禁借按钮停顿**：当任务明确要求落地/改码/修复/实现且尚需继续研发、测试、修复或验收时，必须直接派发或 `handoff` 自主推进，**严禁**输出 `suggest_next_steps` 停下来让用户一步步点下一步。",
  "- 每条建议的 `label` 保持简短克制（建议 6~18 字、不超过 36 字，不带 `→`/`✓`/编号等装饰符号），`prompt` 为点击后可直接发给对应 Agent 执行的具体指令；如需交由群内特定角色执行，可填写 `target`（精确角色名，不带 `@`）。",
  "- 当本轮正在发起 `ask_user_question` 等待高危/硬门禁/凭据确认，或处于执行中间流转（`handoff` / `allocate_roles`）时，请省略 `suggest_next_steps`。",
].join("\n");

const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u;
const SAFE_STEP_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;

// Strip leading list bullets, task checkboxes, numbering, decorative arrows/checkmarks/icons.
const LEADING_CHECKBOX_RE = /^\[\s*[xX ]?\s*\]\s*/;
const LEADING_BULLET_RE =
  /^(?:[-*+]\s+|(?:[•·◦▪▸▹‣⁃①②③④⑤⑥⑦⑧⑨⑩]|\d{1,2}[)）、]|[(（]\d{1,2}[)）])\s*|\d{1,2}\.(?!\d)(?:\s+|(?=[\u4e00-\u9fff])))/;
const LEADING_DECORATION_RE =
  /^(?:->|=>|<-|>>|<<|[→←↑↓⇒⇐➜➔➤▶▷»«›‹✓✔☑✅❌✗✘★☆✦✧⚡🔥🚀👉💡✨🎯📌🔹🔸▪️▫️•·◦▪▸▹‣⁃|｜—–~～·]+)\s*/u;
const TRAILING_DECORATION_RE =
  /\s*(?:->|=>|<-|>>|<<|[→←↑↓⇒⇐➜➔➤▶▷»«›‹✓✔☑✅❌✗✘★☆✦✧⚡🔥🚀👉💡✨🎯📌🔹🔸▪️▫️•·◦▪▸▹‣⁃|｜—–~～:：;；,，、。]+)$/u;
const TRAILING_SINGLE_PERIOD_RE = /(?<!\.)\.$/;

// Markdown fence and list structure regexes.
const FENCE_OPEN_RE = /^[ \t]*(?:(`{3,})[^`]*$|(~{3,}).*$)/;
const HEADING_LINE_RE = /^[ \t]{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const LIST_ITEM_RE =
  /^([ \t]*)(?:(?:[-*+•]|\d{1,2}[.)])\s+|(?:\d{1,2}、|[(（]\d{1,2}[)）])\s*)(.+)$/;
const CHECKED_CHECKBOX_RE = /^\[[xX]\]\s*/;
const UNCHECKED_CHECKBOX_RE = /^\[\s\]\s*/;
const HORIZONTAL_RULE_RE = /^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/;
const SHORT_INTRO_AFTER_HEADING_RE = /^[^#>*`\n]{2,45}[:：]\s*$/;

// Strict anchored lead-in / heading phrases for conservative markdown fallback.
const HEADING_SECTION_NUMBER_RE =
  /^(?:(?:第\s*[一二三四五六七八九十\d]+\s*[部分节步项]|[一二三四五六七八九十]+\s*[、.．]|[(（][一二三四五六七八九十\d]{1,2}[)）]|\d{1,2}\s*[.、)）])\s*)/;
const HEADING_TRAILING_HINT_RE =
  /\s*[（(](?:可选|任选(?:一项)?|推荐|点击(?:即可)?执行|optional|recommended)[）)]\s*$/i;

const EXPLICIT_CN_HEADING_RE =
  /^(?:(?:如果(?:需要|你愿意|方便)[，,、\s]*)?(?:可选的?)?(?:下一步建议|建议的?下一步|推荐的?下一步|后续建议|后续行动建议|下一步行动(?:建议)?|下一步操作建议|下一步可选操作|下一步可做|下一步可以(?:做|执行|继续)?|接下来(?:你)?可以(?:做|执行|继续)?|接下来建议(?:做|执行|继续)?|你可以(?:接下来|继续)(?:做|执行)?)(?:(?:做|执行|继续)?以下(?:几项|事项|操作|内容)?)?)$/;
const EXPLICIT_EN_HEADING_RE =
  /^(?:(?:suggested|recommended|possible|optional)\s+)?next\s+steps?(?:\s+(?:you\s+can\s+take|to\s+consider))?$|^(?:what\s+to\s+do\s+next|what'?s\s+next|follow[- ]?up\s+(?:steps?|suggestions?|actions?))$/i;

// Bold prefix split patterns: "**Label**：Body", "**Label：** Body", "**Label** - Body".
const BOLD_PREFIX_COLON_INSIDE_RE = /^(?:\*\*|__)([^\n*_]{1,60}?)([:：])\s*(?:\*\*|__)\s*(.+)$/;
const BOLD_PREFIX_SEP_OUTSIDE_RE =
  /^(?:\*\*|__)([^\n*_]{1,60}?)(?:\*\*|__)(?:\s*[（(](?:推荐|可选|recommended|optional)[）)])?\s*(?:[:：]\s*|\s+[-–—]\s+|[—–]\s*)(.+)$/;

// Pure completion-state filters (skip already-done reports in fallback extraction).
const EXPLICIT_DONE_TAG_RE = /^(?:[✅✔☑]\s*|(?:[\[【（(]\s*(?:已完成|已通过|已修复|已解决|done|completed)\s*[\]】）)]\s*))/i;
const CN_LEADING_COMPLETION_RE =
  /^(?:(?:目前|当前|现在|已经|均|全部|本次|本轮)?(?:已|已经)(?:全部|完全|基本|彻底|均)?(?:完成|实现|修复|补充|验证|通过|跑通|更新|创建|新增|删除|移除|提交|推送|合并|合入|解决|部署|确认|覆盖|清理|处理|上线|发布|落盘|同步|安装|配置|接入)|(?:完成|实现|修复|补充|验证|通过|跑通|更新|创建|提交|合并|解决)了|(?:所有|全部).{0,20}(?:均已|已全部|全部)?(?:完成|通过|跑通|修复|解决|就绪))/;
const EN_LEADING_COMPLETION_RE =
  /^(?:(?:already\s+)?(?:completed|done|finished|fixed|implemented|updated|added|created|removed|deleted|submitted|pushed|merged|resolved|verified|passed|deployed|confirmed)\b|(?:we|i)\s+(?:have|already)\b|has\s+been\s+|have\s+been\s+|everything\s+is\s+(?:done|ready|complete)\b)/i;
const CN_CONTINUATION_ACTION_RE = /(?:后|之后|完后|完成后|通过后)?[，,\s]*(?:请|再|继续|然后|接下来|可以|需要|执行|运行|发起|提交|推送|合并|部署|验证|检查|打开)/;
const EN_CONTINUATION_ACTION_RE = /\b(?:and\s+then|next|please|run|check|test|verify|review|merge|push|deploy|open|add|fix|update|create|implement)\b/i;
const IMPERATIVE_CUE_RE =
  /(?:请|建议|可以|需要|待|准备|确保|接下来|继续|去|帮我|(?:^|[：:，,；;\s])(?:运行|执行|重跑|跑通|检查|确认|验证|补充|补齐|发起|提交|推送|合并|部署|打开|查看|排查|接入|重构|优化|清理|修改|更新|创建|新增|修复|实现|安装|配置|构建|发布)|^\s*(?:run|check|test|verify|ensure|confirm|review|merge|push|deploy|open|add|fix|update|create|implement|please)\b)/i;
const TRAILING_COMPLETION_RE =
  /(?:(?:已|已经)(?:全部|完全|基本|彻底|均)?(?:完成|通过|跑通|修复|实现|解决|就绪|验证|提交|推送|合并|部署)|(?:全部|均已)(?:通过|完成|修复|解决|就绪)|\bis\s+(?:done|complete|completed|ready)\b|\b(?:has|have)\s+(?:all\s+)?(?:been\s+)?(?:done|completed|fixed|merged|resolved|passed)\b)[。.!！]?$/i;

function resolveMaxItems(maxItems) {
  if (maxItems === undefined || maxItems === null) return DEFAULT_MAX_NEXT_STEPS;
  const num = Number(maxItems);
  if (!Number.isFinite(num)) return DEFAULT_MAX_NEXT_STEPS;
  if (num <= 0) return 0;
  return Math.min(Math.floor(num), MAX_NEXT_STEPS);
}

function parseMaybeJsonArray(val) {
  if (Array.isArray(val)) return val;
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function stripControlChars(str, { preserveNewlines = false } = {}) {
  let out = String(str ?? "").replace(/\r\n?/g, "\n");
  out = out.replace(/[\u200B-\u200D\uFEFF]/g, "");
  if (preserveNewlines) {
    out = out.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
    out = out.replace(/\t+/g, " ");
    return out;
  }
  out = out.replace(/[\x00-\x1F\x7F]/g, " ");
  return out;
}

function stripInlineMarkdown(text) {
  let out = String(text ?? "");
  // Convert markdown links [text](url) -> text (not images); linear-time without nested quantifier backtracking
  out = out.replace(/(?<!!)\[([^\]\n]+)\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)/g, "$1");
  // Unwrap inline code spans `code`
  out = out.replace(/`([^`\n]+)`/g, "$1");
  // Unwrap bold / strikethrough / italic
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  out = out.replace(/__([^_\n]+)__/g, "$1");
  out = out.replace(/~~([^~\n]+)~~/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![A-Za-z0-9_*])/g, "$1");
  return out;
}

function truncateSmooth(text, maxLen) {
  const str = String(text ?? "");
  if (maxLen <= 0) return "";
  const chars = Array.from(str);
  if (chars.length <= maxLen) return str;
  if (maxLen === 1) return "…";

  const bodyMax = maxLen - 1;
  let slice = chars.slice(0, bodyMax).join("");
  const nextChar = chars[bodyMax] || "";

  // Avoid cutting an ASCII word/identifier right in the middle when a nearby boundary exists.
  if (/[A-Za-z0-9]$/.test(slice) && /^[A-Za-z0-9]/.test(nextChar)) {
    const sliceChars = Array.from(slice);
    const minBoundary = Math.floor(bodyMax * 0.55);
    let cutIdx = -1;
    for (let i = sliceChars.length - 1; i >= minBoundary; i--) {
      if (/[\s,，、;；:：/\-–—(（]/.test(sliceChars[i])) {
        cutIdx = i;
        break;
      }
    }
    if (cutIdx >= minBoundary) {
      slice = sliceChars.slice(0, cutIdx).join("");
    }
  }

  let trimmed = slice.replace(/[\s,，、;；:：\-–—(（\[【/]+$/g, "").trim();
  if (!trimmed) {
    trimmed = chars.slice(0, bodyMax).join("").trim();
  }
  return `${trimmed}…`;
}

function hasMeaningfulContent(text) {
  return MEANINGFUL_CHAR_RE.test(String(text ?? ""));
}

function cleanSingleLineDecorations(raw) {
  let text = stripControlChars(raw, { preserveNewlines: false });
  text = stripInlineMarkdown(text).replace(/\s+/g, " ").trim();
  if (!text) return "";

  for (let pass = 0; pass < 4; pass++) {
    const prev = text;
    text = text.replace(LEADING_CHECKBOX_RE, "").trim();
    text = text.replace(LEADING_BULLET_RE, "").trim();
    text = text.replace(LEADING_DECORATION_RE, "").trim();
    text = text.replace(TRAILING_DECORATION_RE, "").trim();
    text = text.replace(TRAILING_SINGLE_PERIOD_RE, "").trim();
    if (text === prev) break;
  }

  return text.replace(/\s+/g, " ").trim();
}

function cleanLabel(raw) {
  const cleaned = cleanSingleLineDecorations(raw);
  if (!cleaned || !hasMeaningfulContent(cleaned)) return "";
  return truncateSmooth(cleaned, MAX_NEXT_STEP_LABEL_LEN);
}

function cleanPrompt(raw, { stripDecorations = false } = {}) {
  let text = stripControlChars(raw, { preserveNewlines: true });
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]{2,}/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (stripDecorations && !text.includes("\n")) {
    text = cleanSingleLineDecorations(text);
  }
  if (!text || !hasMeaningfulContent(text)) return "";
  return truncateSmooth(text, MAX_NEXT_STEP_PROMPT_LEN);
}

function cleanTarget(raw) {
  if (typeof raw !== "string") return "";
  let text = stripControlChars(raw, { preserveNewlines: false }).replace(/\s+/g, " ").trim();
  text = text.replace(/^[@＠\s]+/, "").trim();
  if (!text || !hasMeaningfulContent(text)) return "";
  return Array.from(text).slice(0, MAX_NEXT_STEP_TARGET_LEN).join("").trim();
}

function normalizeDedupKey(text) {
  return String(text ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function pickFirstString(values) {
  for (const val of values) {
    if (typeof val === "string" && val.trim()) {
      return val;
    }
  }
  return "";
}

function allocateStepId(rawId, nextIndex, usedIds) {
  if (typeof rawId === "string") {
    const trimmed = rawId.trim();
    if (trimmed && SAFE_STEP_ID_RE.test(trimmed) && !usedIds.has(trimmed)) {
      usedIds.add(trimmed);
      return trimmed;
    }
  }
  let seq = nextIndex;
  while (usedIds.has(`ns_${seq}`)) {
    seq += 1;
  }
  const id = `ns_${seq}`;
  usedIds.add(id);
  return id;
}

export function normalizeNextSteps(rawItems, { maxItems = DEFAULT_MAX_NEXT_STEPS } = {}) {
  const limit = resolveMaxItems(maxItems);
  if (limit <= 0) return [];

  const list = parseMaybeJsonArray(rawItems);
  if (!list || list.length === 0) return [];

  const result = [];
  const usedIds = new Set();
  const seenPrompts = new Set();
  const seenLabels = new Set();

  for (let i = 0; i < list.length && result.length < limit; i++) {
    const entry = list[i];
    let rawLabel = "";
    let rawPrompt = "";
    let rawTarget = "";
    let rawId = "";
    let shouldStripPromptDecorations = false;

    if (typeof entry === "string") {
      shouldStripPromptDecorations = true;
      rawLabel = entry;
      rawPrompt = entry;
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      rawId = typeof entry.id === "string" ? entry.id : "";
      rawLabel = pickFirstString([entry.label, entry.title, entry.text, entry.prompt, entry.command]);
      const explicitPrompt = pickFirstString([entry.prompt, entry.command, entry.text]);
      rawPrompt = explicitPrompt || rawLabel;
      shouldStripPromptDecorations = !explicitPrompt;
      rawTarget = typeof entry.target === "string" ? entry.target : "";
    } else {
      continue;
    }

    let prompt = cleanPrompt(rawPrompt, { stripDecorations: shouldStripPromptDecorations });
    let label = cleanLabel(rawLabel);

    // Cross-backfill if one field became empty after cleaning decorations/punctuation.
    if (!label && prompt) {
      label = cleanLabel(prompt);
    }
    if (!prompt && label) {
      prompt = cleanPrompt(rawLabel, { stripDecorations: true }) || label;
    }
    if (!label || !prompt) continue;

    const labelKey = normalizeDedupKey(label);
    const promptKey = normalizeDedupKey(prompt);
    if (seenLabels.has(labelKey) || seenPrompts.has(promptKey)) continue;

    seenLabels.add(labelKey);
    seenPrompts.add(promptKey);

    const id = allocateStepId(rawId, result.length + 1, usedIds);
    const target = cleanTarget(rawTarget);
    const item = { id, label, prompt };
    if (target) {
      item.target = target;
    }
    result.push(item);
  }

  return result;
}

function collectActionRawItems(action) {
  if (!action || typeof action !== "object") return [];
  for (const key of ["items", "steps", "suggestions"]) {
    if (action[key] !== undefined && action[key] !== null) {
      const parsed = parseMaybeJsonArray(action[key]);
      if (parsed) return parsed;
    }
  }
  // Single-item shorthand on the action object itself
  if (pickFirstString([action.label, action.title, action.text, action.prompt, action.command])) {
    return [action];
  }
  return [];
}

export function extractNextStepsFromActions(actions = [], { maxItems = DEFAULT_MAX_NEXT_STEPS } = {}) {
  if (!Array.isArray(actions) || actions.length === 0) {
    return { nextSteps: [], remainingActions: [], hasSuggestionAction: false };
  }

  const remainingActions = [];
  const collectedRaw = [];
  let hasSuggestionAction = false;

  for (const action of actions) {
    const type =
      action && typeof action === "object" && typeof action.type === "string"
        ? action.type.trim().toLowerCase()
        : "";

    if (type && NEXT_STEPS_ACTION_TYPES.has(type)) {
      hasSuggestionAction = true;
      collectedRaw.push(...collectActionRawItems(action));
      continue;
    }
    remainingActions.push(action);
  }

  const nextSteps =
    collectedRaw.length > 0 ? normalizeNextSteps(collectedRaw, { maxItems }) : [];

  return {
    nextSteps,
    remainingActions,
    hasSuggestionAction,
  };
}

const FENCE_BREAK_SENTINEL = "\u0000NEXT_STEPS_FENCE_BREAK\u0000";

function stripFencedCodeBlocks(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (!inFence) {
      const open = line.match(FENCE_OPEN_RE);
      if (open) {
        const marker = open[1] || open[2];
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
        out.push(FENCE_BREAK_SENTINEL);
        continue;
      }
      out.push(line);
      continue;
    }

    const trimmedStart = line.trimStart();
    let run = 0;
    while (run < trimmedStart.length && trimmedStart[run] === fenceChar) {
      run += 1;
    }
    if (run >= fenceLen && trimmedStart.slice(run).trim() === "") {
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
    }
  }

  return out;
}

function isExplicitNextStepsLeadLine(rawLine) {
  const line = String(rawLine ?? "").trim();
  if (!line || line === FENCE_BREAK_SENTINEL) return { matched: false, isHeading: false };
  if (line.startsWith(">") || line.startsWith("|") || LIST_ITEM_RE.test(rawLine)) {
    return { matched: false, isHeading: false };
  }

  let isHeading = false;
  let core = line;

  const headingMatch = rawLine.match(HEADING_LINE_RE);
  if (headingMatch) {
    isHeading = true;
    core = headingMatch[2].trim();
  } else if (Array.from(line).length > 52) {
    return { matched: false, isHeading: false };
  }

  // Strip outer markdown emphasis and wrapper brackets/symbols
  for (let pass = 0; pass < 3; pass++) {
    const prev = core;
    core = core.replace(/^(\*\*|__|~~|\*)(.+?)\1$/, "$2").trim();
    core = core.replace(/^[【\[](.+?)[】\]]$/, "$1").trim();
    core = core.replace(LEADING_DECORATION_RE, "").trim();
    core = core.replace(HEADING_TRAILING_HINT_RE, "").trim();
    core = core.replace(/[:：]\s*$/, "").trim();
    if (isHeading) {
      core = core.replace(HEADING_SECTION_NUMBER_RE, "").trim();
    }
    if (core === prev) break;
  }

  if (!core) return { matched: false, isHeading };
  const matched = EXPLICIT_CN_HEADING_RE.test(core) || EXPLICIT_EN_HEADING_RE.test(core);
  return { matched, isHeading };
}

function isPureCompletionStatement(rawBody, plainText, bodyAfterBold = "") {
  if (CHECKED_CHECKBOX_RE.test(rawBody)) return true;

  const normalized = String(plainText ?? "").trim();
  if (!normalized) return true;

  const rawTrimmed = String(rawBody ?? "").trim();
  if (EXPLICIT_DONE_TAG_RE.test(rawTrimmed)) return true;

  const targets = [normalized];
  const trimmedBody = String(bodyAfterBold ?? "").trim();
  if (trimmedBody && trimmedBody !== normalized) {
    targets.push(trimmedBody);
  }

  for (const candidate of targets) {
    if (CN_LEADING_COMPLETION_RE.test(candidate) && !CN_CONTINUATION_ACTION_RE.test(candidate)) {
      return true;
    }
    if (EN_LEADING_COMPLETION_RE.test(candidate) && !EN_CONTINUATION_ACTION_RE.test(candidate)) {
      return true;
    }
  }

  if (TRAILING_COMPLETION_RE.test(normalized) && !IMPERATIVE_CUE_RE.test(normalized)) {
    return true;
  }

  return false;
}

function parseMarkdownListItem(rawBody) {
  const trimmedRaw = String(rawBody ?? "").trim();
  if (!trimmedRaw) return null;
  if (CHECKED_CHECKBOX_RE.test(trimmedRaw)) return null;

  const withoutCheckbox = trimmedRaw.replace(UNCHECKED_CHECKBOX_RE, "").trim();
  if (!withoutCheckbox) return null;

  let boldLabel = "";
  let bodyAfterBold = "";
  let fullSentenceRaw = withoutCheckbox;

  const insideMatch = withoutCheckbox.match(BOLD_PREFIX_COLON_INSIDE_RE);
  if (insideMatch) {
    boldLabel = insideMatch[1].trim();
    const sep = insideMatch[2];
    bodyAfterBold = insideMatch[3].trim();
    fullSentenceRaw = `${boldLabel}${sep === ":" ? ": " : "："}${bodyAfterBold}`;
  } else {
    const outsideMatch = withoutCheckbox.match(BOLD_PREFIX_SEP_OUTSIDE_RE);
    if (outsideMatch) {
      boldLabel = outsideMatch[1].trim();
      bodyAfterBold = outsideMatch[2].trim();
      fullSentenceRaw = withoutCheckbox;
    }
  }

  const plainSentence = stripInlineMarkdown(fullSentenceRaw).replace(/\s+/g, " ").trim();
  const plainBody = bodyAfterBold ? stripInlineMarkdown(bodyAfterBold).replace(/\s+/g, " ").trim() : "";

  if (!plainSentence || !hasMeaningfulContent(plainSentence)) return null;
  if (Array.from(plainSentence).length > MAX_MARKDOWN_ITEM_LEN) return null;
  if (isPureCompletionStatement(trimmedRaw, plainSentence, plainBody)) return null;

  return {
    label: boldLabel ? stripInlineMarkdown(boldLabel).replace(/\s+/g, " ").trim() : plainSentence,
    prompt: plainSentence,
  };
}

export function extractNextStepsFromMarkdown(text = "", { maxItems = DEFAULT_MAX_NEXT_STEPS } = {}) {
  const limit = resolveMaxItems(maxItems);
  if (limit <= 0) return [];
  if (typeof text !== "string" || !text.trim()) return [];

  const lines = stripFencedCodeBlocks(text);
  let bestSteps = [];

  for (let i = 0; i < lines.length; i++) {
    const lead = isExplicitNextStepsLeadLine(lines[i]);
    if (!lead.matched) continue;

    let j = i + 1;
    let blankRun = 0;
    while (j < lines.length && lines[j].trim() === "") {
      blankRun += 1;
      j += 1;
    }
    if (blankRun > 2 || j >= lines.length) continue;

    // Allow at most one short colon-terminated lead-in line directly under an explicit # heading.
    if (
      lead.isHeading &&
      !LIST_ITEM_RE.test(lines[j]) &&
      lines[j] !== FENCE_BREAK_SENTINEL &&
      !HEADING_LINE_RE.test(lines[j]) &&
      !HORIZONTAL_RULE_RE.test(lines[j]) &&
      SHORT_INTRO_AFTER_HEADING_RE.test(lines[j].trim())
    ) {
      j += 1;
      while (j < lines.length && lines[j].trim() === "") {
        j += 1;
      }
      if (j >= lines.length) continue;
    }

    const firstItemMatch = lines[j].match(LIST_ITEM_RE);
    if (!firstItemMatch) continue;

    const baseIndent = firstItemMatch[1].replace(/\t/g, "  ").length;
    const rawCandidates = [];

    for (; j < lines.length; j++) {
      const cur = lines[j];
      const trimmed = cur.trim();

      if (cur === FENCE_BREAK_SENTINEL || HEADING_LINE_RE.test(cur) || HORIZONTAL_RULE_RE.test(cur)) {
        break;
      }

      if (!trimmed) {
        // Look ahead past at most one blank line to support loose markdown lists.
        let k = j + 1;
        while (k < lines.length && lines[k].trim() === "") k += 1;
        if (k - j <= 2 && k < lines.length && LIST_ITEM_RE.test(lines[k])) {
          j = k - 1;
          continue;
        }
        break;
      }

      const itemMatch = cur.match(LIST_ITEM_RE);
      if (!itemMatch) {
        // Non-list line ends the consecutive suggestion list.
        break;
      }

      const indent = itemMatch[1].replace(/\t/g, "  ").length;
      if (indent >= baseIndent + 2) {
        // Skip nested sub-bullets so they aren't promoted into top-level action buttons.
        continue;
      }

      const parsed = parseMarkdownListItem(itemMatch[2]);
      if (parsed) {
        rawCandidates.push(parsed);
      }
    }

    const normalized = normalizeNextSteps(rawCandidates, { maxItems: limit });
    if (normalized.length > 0) {
      bestSteps = normalized;
    }
    i = Math.max(i, j - 1);
  }

  return bestSteps;
}

export function resolveMessageNextSteps({
  actions = [],
  text = "",
  explicitNextSteps = null,
  maxItems = DEFAULT_MAX_NEXT_STEPS,
} = {}) {
  const limit = resolveMaxItems(maxItems);
  if (limit <= 0) return [];

  const explicit = normalizeNextSteps(explicitNextSteps, { maxItems: limit });
  if (explicit.length > 0) return explicit;

  const fromActions = extractNextStepsFromActions(actions, { maxItems: limit });
  if (fromActions.nextSteps.length > 0) return fromActions.nextSteps;

  return extractNextStepsFromMarkdown(text, { maxItems: limit });
}
