/* ==========================================================================
   Agent Workbench — Message Next-Steps Suggestions UI Component
   Calm Monochrome inline action chips rendered beneath chat messages.
   Zero-dependency Vanilla JS (UMD + window/globalThis.WorkbenchNextSteps).
   ========================================================================== */

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && typeof module.exports === "object") {
    module.exports = api;
  }
  if (typeof define === "function" && define.amd) {
    define([], function () {
      return api;
    });
  }
  if (typeof window !== "undefined" && window && typeof window === "object") {
    window.WorkbenchNextSteps = api;
  }
  if (root && typeof root === "object" && root !== (typeof window !== "undefined" ? window : null)) {
    root.WorkbenchNextSteps = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_NEXT_STEPS = 4;
  const MAX_LABEL_LEN = 36;
  const MAX_PROMPT_LEN = 500;
  const MAX_TARGET_LEN = 64;
  const MAX_MARKDOWN_ITEM_LEN = 180;
  const MAX_TRAILING_PROSE_LINES = 4;
  const ACTION_HINT = "点击直接执行，Shift+点击填入输入框";

  const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u;

  const FENCE_RE = /^[ \t]*(`{3,}|~{3,})(.*)$/;
  const MD_HEADING_RE = /^[ \t]{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
  const HR_RE = /^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/;
  const LIST_ITEM_RE =
    /^([ \t]*)(?:(?:[-*+•]|\d{1,2}[.)])\s+|(?:\d{1,2}、|[(（]\d{1,2}[)）])\s*)(.+)$/;
  const SHORT_INTRO_AFTER_HEADING_RE = /^[^#>*`\n]{2,45}[:：]\s*$/;

  const CHECKBOX_DONE_RE = /^\[[xX]\]\s*/;
  const CHECKBOX_TODO_RE = /^\[\s\]\s*/;

  // Aligned with backend src/next-steps.mjs conservative lead-in / heading phrases.
  const HEADING_SECTION_NUMBER_RE =
    /^(?:(?:第\s*[一二三四五六七八九十\d]+\s*[部分节步项]|[一二三四五六七八九十]+\s*[、.．]|[(（][一二三四五六七八九十\d]{1,2}[)）]|\d{1,2}\s*[.、)）])\s*)/;
  const HEADING_TRAILING_HINT_RE =
    /\s*[（(](?:可选|任选(?:一项)?|推荐|点击(?:即可)?执行|optional|recommended)[）)]\s*$/i;
  const EXPLICIT_CN_HEADING_RE =
    /^(?:(?:如果(?:需要|你愿意|方便)[，,、\s]*)?(?:可选的?)?(?:下一步建议|建议的?下一步|推荐的?下一步|后续建议|后续行动建议|下一步行动(?:建议)?|下一步操作(?:建议)?|下一步可选操作|下一步可做|下一步可以(?:做|执行|继续)?|接下来(?:你)?可以(?:做|执行|继续)?|接下来建议(?:做|执行|继续)?|你可以(?:接下来|继续)(?:做|执行)?)(?:(?:做|执行|继续)?以下(?:几项|事项|操作|内容)?)?)$/;
  const EXPLICIT_CN_SHORT_HEADING_RE = /^下一步$/;
  const EXPLICIT_EN_HEADING_RE =
    /^(?:(?:suggested|recommended|possible|optional)\s+)?next\s+steps?(?:\s+(?:you\s+can\s+take|to\s+consider))?$|^(?:what\s+to\s+do\s+next|what'?s\s+next|follow[- ]?up\s+(?:steps?|suggestions?|actions?))$/i;

  const LEADING_TARGET_BALANCED_RE =
    /^(?:\*\*[@＠]([^\s,，。：:、!?！？;；)）\]*`]+)\*\*|__[@＠]([^\s,，。：:、!?！？;；)）\]*`]+)__|[@＠]([^\s,，。：:、!?！？;；)）\]*`]+))(?:\s*[:：\-—–]\s*|\s+)(.+)$/;
  const LEADING_TARGET_WRAPPED_RE = /^(\*\*|__)[@＠]([^\s,，。：:、!?！？;；)）\]*`]+)\s+(.+)$/;

  // Bold prefix split patterns: "**Label**：Body", "**Label：** Body", "**Label** - Body".
  const BOLD_PREFIX_COLON_INSIDE_RE =
    /^(?:\*\*([^*\n]{1,60}?)([:：])\s*\*\*|__([^_\n]{1,60}?)([:：])\s*__)\s*(.+)$/;
  const BOLD_PREFIX_SEP_OUTSIDE_RE =
    /^(?:\*\*([^*\n]{1,60}?)\*\*|__([^_\n]{1,60}?)__)(?:\s*[（(](?:推荐|可选|recommended|optional)[）)])?\s*(?:[:：]\s*|\s+[-–—]\s+|[—–]\s*)(.+)$/;
  const PLAIN_LABEL_DETAIL_RE = /^([^:：\n]{2,28})[:：]\s*(.+)$/;

  // Pure completion-state filters (skip already-done reports in fallback extraction).
  const EXPLICIT_DONE_TAG_RE =
    /^(?:[✅✔☑]\s*|(?:[\[【（(]\s*(?:已完成|已通过|已修复|已解决|done|completed)\s*[\]】）)]\s*))/i;
  const CN_LEADING_COMPLETION_RE =
    /^(?:(?:目前|当前|现在|已经|均|全部|本次|本轮)?(?:已|已经)(?:全部|完全|基本|彻底|均)?(?:完成|实现|修复|补充|验证|通过|跑通|更新|创建|新增|删除|移除|提交|推送|合并|合入|解决|部署|确认|覆盖|清理|处理|上线|发布|落盘|同步|安装|配置|接入)|(?:完成|实现|修复|补充|验证|通过|跑通|更新|创建|提交|合并|解决)了|(?:所有|全部).{0,20}(?:均已|已全部|全部)?(?:完成|通过|跑通|修复|解决|就绪))/;
  const EN_LEADING_COMPLETION_RE =
    /^(?:(?:already\s+)?(?:completed|done|finished|fixed|implemented|updated|added|created|removed|deleted|submitted|pushed|merged|resolved|verified|passed|deployed|confirmed)\b|(?:we|i)\s+(?:have|already)\b|has\s+been\s+|have\s+been\s+|everything\s+is\s+(?:done|ready|complete)\b)/i;
  const CN_CONTINUATION_ACTION_RE =
    /(?:后|之后|完后|完成后|通过后)?[，,\s]*(?:请|再|继续|然后|接下来|可以|需要|执行|运行|发起|提交|推送|合并|部署|验证|检查|打开)/;
  const EN_CONTINUATION_ACTION_RE =
    /\b(?:and\s+then|next|please|run|check|test|verify|review|merge|push|deploy|open|add|fix|update|create|implement)\b/i;
  const IMPERATIVE_CUE_RE =
    /(?:请|建议|可以|需要|待|准备|确保|接下来|继续|去|帮我|(?:^|[，,；;]\s*)(?:检查|确认)|^\s*(?:run|check|test|verify|ensure|confirm|review|merge|push|deploy|open|add|fix|update|create|implement|please)\b)/i;
  const TRAILING_COMPLETION_RE =
    /(?:(?:已|已经)(?:全部|完全|基本|彻底|均)?(?:完成|通过|跑通|修复|实现|解决|就绪|验证|提交|推送|合并|部署)|(?:全部|均已)(?:通过|完成|修复|解决|就绪)|\bis\s+(?:done|complete|completed|ready)\b|\b(?:has|have)\s+(?:all\s+)?(?:been\s+)?(?:done|completed|fixed|merged|resolved|passed)\b)[。.!！]?$/i;

  const LEADING_DECOR_RE =
    /^(?:(?:->|=>|<-|>>|<<)\s+|[→←↑↓⇒⇐➜➔➤▶▸►▷»«›‹✓✔☑✅❌✗✘★☆✦✧⚡🔥🚀👉💡✨🎯📌🔹🔸▪️▫️•·◦▪▸▹‣⁃]+\s*)+/u;
  const TRAILING_DECOR_RE =
    /(?:\s*(?:->|=>|<-|>>|<<|[→←↑↓⇒⇐➜➔➤▶▸►▷»«›‹✓✔☑✅❌✗✘★☆✦✧⚡🔥🚀👉💡✨🎯📌🔹🔸▪️▫️•·◦▪▸▹‣⁃]))+$/u;

  const NOISE_ITEMS = new Set([
    "无",
    "暂无",
    "没有",
    "略",
    "none",
    "n/a",
    "na",
    "null",
    "-",
    "--",
    "---",
  ]);

  // ==================== Pure Utilities ====================

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegExp(str) {
    return String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

  function stripDecorativeAffixes(text) {
    const raw = String(text ?? "").trim();
    if (!raw) return "";
    let cur = raw;
    for (let pass = 0; pass < 3; pass++) {
      const prev = cur;
      cur = cur.replace(LEADING_DECOR_RE, "").replace(TRAILING_DECOR_RE, "").trim();
      if (cur === prev) break;
    }
    return cur || raw;
  }

  function stripInlineMarkdown(text) {
    let s = String(text ?? "");
    // Links & images: [label](url) -> label
    s = s.replace(/!?\[([^\]\n]+)\]\((?:[^()\n]+|\([^()\n]*\))*\)/g, "$1");
    // Inline code: `code` -> code
    s = s.replace(/`([^`\n]+)`/g, "$1");
    // Bold / strikethrough / italic
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1");
    s = s.replace(/__([^_\n]+)__/g, "$1");
    s = s.replace(/~~([^~\n]+)~~/g, "$1");
    s = s.replace(/(?<![A-Za-z0-9_*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![A-Za-z0-9_*])/g, "$1");
    return s.replace(/\s+/g, " ").trim();
  }

  function cleanTargetToken(raw) {
    const text = stripControlChars(raw, { preserveNewlines: false })
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[@＠\s]+/, "")
      .trim();
    if (!text || !MEANINGFUL_CHAR_RE.test(text)) return "";
    return Array.from(text).slice(0, MAX_TARGET_LEN).join("").trim();
  }

  function collapseWhitespace(str) {
    return stripControlChars(str, { preserveNewlines: false }).replace(/\s+/g, " ").trim();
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

    const trimmed = slice.replace(/[\s,，、;；:：\-–—(（\[【/]+$/g, "").trim() || slice.trim();
    return `${trimmed}…`;
  }

  function cleanPromptText(str) {
    const normalized = stripControlChars(str, { preserveNewlines: true })
      .split("\n")
      .map((line) => line.replace(/[ \t]{2,}/g, " ").trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (!normalized || !MEANINGFUL_CHAR_RE.test(normalized)) return "";
    return truncateSmooth(normalized, MAX_PROMPT_LEN);
  }

  function deriveConciseLabel(rawText, maxLen = MAX_LABEL_LEN) {
    const clean = stripDecorativeAffixes(collapseWhitespace(stripInlineMarkdown(rawText)));
    if (!clean) return "";
    if (Array.from(clean).length <= maxLen) return clean;

    const cutPunctRe = /[：，,。；;（(]|:(?!\/\/)|(?:\s[-—–]\s)/g;
    let m;
    while ((m = cutPunctRe.exec(clean)) !== null) {
      const candidate = clean.slice(0, m.index).trim();
      const candLen = Array.from(candidate).length;
      if (candLen >= 6 && candLen <= maxLen) {
        return candidate;
      }
      if (candLen > maxLen) break;
    }

    return truncateSmooth(clean, maxLen);
  }

  function cleanExplicitLabel(rawLabel) {
    const clean = stripDecorativeAffixes(collapseWhitespace(rawLabel));
    if (!clean || !MEANINGFUL_CHAR_RE.test(clean)) return "";
    return truncateSmooth(clean, MAX_LABEL_LEN);
  }

  function isNoiseText(text) {
    const clean = collapseWhitespace(stripInlineMarkdown(text)).toLowerCase();
    if (!clean || Array.from(clean).length < 2 || !MEANINGFUL_CHAR_RE.test(clean)) return true;
    return NOISE_ITEMS.has(clean);
  }

  // ==================== Step Normalization ====================

  function normalizeNextStepItem(raw, idx, { conciseLabel = false } = {}) {
    if (raw == null) return null;

    if (typeof raw === "string") {
      const prompt = cleanPromptText(stripDecorativeAffixes(raw));
      if (!prompt || isNoiseText(prompt)) return null;
      const label = conciseLabel ? deriveConciseLabel(prompt) : cleanExplicitLabel(prompt);
      if (!label) return null;
      return {
        id: `ns_${idx + 1}`,
        label,
        prompt,
      };
    }

    if (typeof raw !== "object" || Array.isArray(raw)) return null;

    const rawLabel = raw.label ?? raw.title ?? "";
    const rawPrompt = raw.prompt ?? raw.command ?? raw.text ?? "";
    const rawTarget = raw.target ?? raw.targetMember ?? raw.mention ?? "";

    const promptText = cleanPromptText(rawPrompt) || cleanPromptText(rawLabel);
    const labelText = rawLabel
      ? cleanExplicitLabel(rawLabel)
      : conciseLabel
        ? deriveConciseLabel(promptText)
        : cleanExplicitLabel(promptText);

    if (!labelText || !promptText || isNoiseText(labelText)) return null;

    const id = String(raw.id ?? "").trim() || `ns_${idx + 1}`;
    const target = cleanTargetToken(rawTarget);

    const out = {
      id,
      label: labelText,
      prompt: promptText,
    };
    if (target) out.target = target;
    return out;
  }

  function normalizeNextStepList(list, opts = {}) {
    if (!Array.isArray(list) || !list.length) return [];
    const maxRaw = opts?.maxItems;
    let maxItems = MAX_NEXT_STEPS;
    if (maxRaw !== undefined && maxRaw !== null) {
      const num = Number(maxRaw);
      if (Number.isFinite(num)) {
        if (num <= 0) return [];
        maxItems = Math.min(Math.floor(num), MAX_NEXT_STEPS);
      }
    }

    const out = [];
    const seenPromptKeys = new Set();
    const seenLabelKeys = new Set();
    const usedIds = new Set();

    for (let i = 0; i < list.length && out.length < maxItems; i++) {
      const step = normalizeNextStepItem(list[i], out.length, { conciseLabel: Boolean(opts?.conciseLabel) });
      if (!step) continue;

      const targetKey = (step.target || "").toLowerCase();
      const promptKey = `${targetKey}::${collapseWhitespace(step.prompt).toLowerCase()}`;
      const labelKey = `${targetKey}::${collapseWhitespace(step.label).toLowerCase()}`;
      if (seenPromptKeys.has(promptKey) || seenLabelKeys.has(labelKey)) continue;
      seenPromptKeys.add(promptKey);
      seenLabelKeys.add(labelKey);

      let uniqueId = step.id;
      if (usedIds.has(uniqueId)) {
        let suffix = out.length + 1;
        while (usedIds.has(`${step.id}_${suffix}`)) suffix++;
        uniqueId = `${step.id}_${suffix}`;
      }
      usedIds.add(uniqueId);
      step.id = uniqueId;
      out.push(step);
    }

    return out;
  }

  // ==================== Conservative Markdown Fallback Extractor ====================

  function isNextStepsHeadingLine(rawLine) {
    const trimmed = String(rawLine ?? "").trim();
    if (!trimmed) return { matched: false, isHeading: false };
    if (trimmed.startsWith(">") || trimmed.startsWith("|") || LIST_ITEM_RE.test(rawLine)) {
      return { matched: false, isHeading: false };
    }

    let isHeading = false;
    let core = trimmed;
    const headingMatch = rawLine.match(MD_HEADING_RE);
    if (headingMatch) {
      isHeading = true;
      core = headingMatch[2].trim();
    } else if (Array.from(trimmed).length > 52) {
      return { matched: false, isHeading: false };
    }

    const hasLeadDecoration =
      isHeading ||
      /^(?:\*\*|__|【|\[)/.test(trimmed) ||
      /[:：]\s*$/.test(trimmed);

    for (let pass = 0; pass < 3; pass++) {
      const prev = core;
      core = core.replace(/^(?:\*\*|__|~~|\*)(.+?)(?:\*\*|__|~~|\*)$/, "$1").trim();
      core = core.replace(/^[【\[](.+?)[】\]]$/, "$1").trim();
      core = core.replace(LEADING_DECOR_RE, "").trim();
      core = core.replace(HEADING_TRAILING_HINT_RE, "").trim();
      core = core.replace(/[:：]\s*$/, "").trim();
      if (isHeading) {
        core = core.replace(HEADING_SECTION_NUMBER_RE, "").trim();
      }
      if (core === prev) break;
    }

    if (!core) return { matched: false, isHeading };
    const matched =
      EXPLICIT_CN_HEADING_RE.test(core) ||
      EXPLICIT_EN_HEADING_RE.test(core) ||
      (hasLeadDecoration && EXPLICIT_CN_SHORT_HEADING_RE.test(core));
    return { matched, isHeading };
  }

  function updateFenceState(line, fenceState) {
    const m = FENCE_RE.exec(line);
    if (!m) return false;
    const marker = m[1];
    const ch = marker[0];
    const len = marker.length;
    const rest = (m[2] || "").trim();

    if (!fenceState.open) {
      if (ch === "`" && rest.includes("`")) return false;
      fenceState.open = true;
      fenceState.ch = ch;
      fenceState.len = len;
      return true;
    }

    if (fenceState.ch === ch && len >= fenceState.len && !rest) {
      fenceState.open = false;
      fenceState.ch = "";
      fenceState.len = 0;
      return true;
    }
    return false;
  }

  function isPureCompletionStatement(rawBody, plainText, bodyAfterBold = "") {
    if (CHECKBOX_DONE_RE.test(rawBody)) return true;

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

  function parseFallbackBulletItem(rawBody, idx) {
    const trimmedRaw = String(rawBody ?? "").trim();
    if (!trimmedRaw) return null;
    if (CHECKBOX_DONE_RE.test(trimmedRaw)) return null;

    let body = trimmedRaw.replace(CHECKBOX_TODO_RE, "").trim();
    if (!body) return null;

    let target = "";
    const balancedTargetMatch = LEADING_TARGET_BALANCED_RE.exec(body);
    if (balancedTargetMatch) {
      target = cleanTargetToken(balancedTargetMatch[1] || balancedTargetMatch[2] || balancedTargetMatch[3]);
      body = balancedTargetMatch[4].trim();
    } else {
      const wrappedTargetMatch = LEADING_TARGET_WRAPPED_RE.exec(body);
      if (wrappedTargetMatch) {
        target = cleanTargetToken(wrappedTargetMatch[2]);
        body = `${wrappedTargetMatch[1]}${wrappedTargetMatch[3].trim()}`;
      }
    }

    const rawAfterTarget = body;
    body = stripDecorativeAffixes(body);
    if (!body || isNoiseText(body)) return null;

    let label = "";
    let prompt = "";
    let bodyAfterBold = "";

    const insideBold = BOLD_PREFIX_COLON_INSIDE_RE.exec(body);
    if (insideBold) {
      const rawBoldHead = insideBold[1] || insideBold[3] || "";
      const sep = insideBold[2] || insideBold[4] || "：";
      const detail = stripDecorativeAffixes(insideBold[5].trim());
      const candidateLabel = stripDecorativeAffixes(collapseWhitespace(stripInlineMarkdown(rawBoldHead)));
      if (candidateLabel && detail) {
        label = cleanExplicitLabel(candidateLabel);
        bodyAfterBold = stripInlineMarkdown(detail);
        prompt = cleanPromptText(`${candidateLabel}${sep === ":" ? ": " : "："}${detail}`);
      }
    }

    if (!label) {
      const outsideBold = BOLD_PREFIX_SEP_OUTSIDE_RE.exec(body);
      if (outsideBold) {
        const rawBoldHead = outsideBold[1] || outsideBold[2] || "";
        const detail = stripDecorativeAffixes(outsideBold[3].trim());
        const candidateLabel = stripDecorativeAffixes(collapseWhitespace(stripInlineMarkdown(rawBoldHead)));
        if (candidateLabel && detail) {
          label = cleanExplicitLabel(candidateLabel);
          bodyAfterBold = stripInlineMarkdown(detail);
          prompt = cleanPromptText(`${candidateLabel}：${detail}`);
        }
      }
    }

    if (!label) {
      const plainText = stripInlineMarkdown(body);
      const plainSplit = PLAIN_LABEL_DETAIL_RE.exec(plainText);
      if (
        plainSplit &&
        plainSplit[2].trim().length >= 4 &&
        !/^\/\//.test(plainSplit[2].trim()) &&
        !/(?:^|\s)(?:https?|ftp|file|ws|wss)$/i.test(plainSplit[1].trim())
      ) {
        const candidateLabel = stripDecorativeAffixes(collapseWhitespace(plainSplit[1]));
        if (candidateLabel && Array.from(candidateLabel).length <= MAX_LABEL_LEN) {
          label = cleanExplicitLabel(candidateLabel);
          bodyAfterBold = plainSplit[2].trim();
          prompt = cleanPromptText(stripDecorativeAffixes(plainText));
        }
      }
    }

    if (!label) {
      const cleanedBody = stripDecorativeAffixes(stripInlineMarkdown(body));
      if (!cleanedBody || isNoiseText(cleanedBody)) return null;
      prompt = cleanPromptText(cleanedBody);
      label = deriveConciseLabel(cleanedBody, MAX_LABEL_LEN);
    }

    const plainSentence = stripInlineMarkdown(prompt);
    if (!label || !prompt || isNoiseText(label)) return null;
    if (Array.from(plainSentence).length > MAX_MARKDOWN_ITEM_LEN) return null;
    if (isPureCompletionStatement(rawAfterTarget, plainSentence, bodyAfterBold)) return null;

    const item = {
      id: `ns_${idx + 1}`,
      label,
      prompt,
    };
    if (target) item.target = target;
    return item;
  }

  function extractFallbackNextStepsFromMarkdown(text, opts = {}) {
    const raw = String(text ?? "");
    if (!raw.trim()) return [];

    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    const fencedFlags = new Array(lines.length).fill(false);
    const fenceState = { open: false, ch: "", len: 0 };

    for (let i = 0; i < lines.length; i++) {
      const wasOpen = fenceState.open;
      const toggled = updateFenceState(lines[i], fenceState);
      fencedFlags[i] = wasOpen || toggled;
    }

    const candidates = [];

    for (let i = 0; i < lines.length; i++) {
      if (fencedFlags[i]) continue;
      const lead = isNextStepsHeadingLine(lines[i]);
      if (!lead.matched) continue;

      let cursor = i + 1;
      let blankRun = 0;
      while (cursor < lines.length && !fencedFlags[cursor] && !lines[cursor].trim()) {
        blankRun++;
        cursor++;
      }
      if (blankRun > 2 || cursor >= lines.length || fencedFlags[cursor]) continue;

      // Allow at most one short colon-terminated intro sentence directly under an explicit # heading.
      if (
        lead.isHeading &&
        !LIST_ITEM_RE.test(lines[cursor]) &&
        !MD_HEADING_RE.test(lines[cursor]) &&
        !HR_RE.test(lines[cursor]) &&
        SHORT_INTRO_AFTER_HEADING_RE.test(lines[cursor].trim())
      ) {
        cursor++;
        while (cursor < lines.length && !fencedFlags[cursor] && !lines[cursor].trim()) {
          cursor++;
        }
        if (cursor >= lines.length || fencedFlags[cursor]) continue;
      }

      const firstItemMatch = LIST_ITEM_RE.exec(lines[cursor]);
      if (!firstItemMatch) continue;

      const items = [];
      const baseIndent = firstItemMatch[1].replace(/\t/g, "  ").length;
      let listEndIdx = i;

      while (cursor < lines.length) {
        if (fencedFlags[cursor]) break;
        const line = lines[cursor];
        const trimmed = line.trim();

        if (!trimmed) {
          let next = cursor + 1;
          while (next < lines.length && !fencedFlags[next] && !lines[next].trim()) next++;
          if (next - cursor <= 2 && next < lines.length && !fencedFlags[next]) {
            const nextMatch = LIST_ITEM_RE.exec(lines[next]);
            if (nextMatch && nextMatch[1].replace(/\t/g, "  ").length <= baseIndent + 1) {
              cursor = next;
              continue;
            }
          }
          break;
        }

        if (MD_HEADING_RE.test(line) || HR_RE.test(line) || trimmed.startsWith(">")) {
          break;
        }

        const listMatch = LIST_ITEM_RE.exec(line);
        if (!listMatch) break;

        const indent = listMatch[1].replace(/\t/g, "  ").length;
        if (indent >= baseIndent + 2) {
          listEndIdx = cursor;
          cursor++;
          continue;
        }

        const parsed = parseFallbackBulletItem(listMatch[2], items.length);
        if (parsed) items.push(parsed);
        listEndIdx = cursor;
        cursor++;
      }

      if (items.length > 0) {
        candidates.push({ headingIdx: i, listEndIdx, items });
      }
      i = Math.max(i, cursor - 1);
    }

    if (!candidates.length) return [];

    const chosen = candidates[candidates.length - 1];
    let trailingProseLines = 0;
    for (let j = chosen.listEndIdx + 1; j < lines.length; j++) {
      if (fencedFlags[j]) continue;
      const trimmed = lines[j].trim();
      if (!trimmed || HR_RE.test(trimmed)) continue;
      if (MD_HEADING_RE.test(lines[j])) {
        return [];
      }
      trailingProseLines++;
      if (trailingProseLines > MAX_TRAILING_PROSE_LINES) {
        return [];
      }
    }

    return normalizeNextStepList(chosen.items, { ...opts, conciseLabel: false });
  }

  // ==================== Client Message Normalization ====================

  function normalizeClientNextSteps(item, opts = {}) {
    if (!item || typeof item !== "object") return [];

    const explicitRaw =
      Array.isArray(item.nextSteps) && item.nextSteps.length > 0
        ? item.nextSteps
        : Array.isArray(item.meta?.nextSteps) && item.meta.nextSteps.length > 0
          ? item.meta.nextSteps
          : null;

    if (explicitRaw) {
      const normalized = normalizeNextStepList(explicitRaw, opts);
      if (normalized.length > 0) return normalized;
    }

    if (item.kind === "member" && item.level !== "error") {
      const text = typeof item.text === "string" ? item.text : "";
      if (text.trim()) {
        return extractFallbackNextStepsFromMarkdown(text, opts);
      }
    }

    return [];
  }

  // ==================== Execution Payload Builder ====================

  function isMemberOnline(member) {
    if (!member || typeof member !== "object") return false;
    if (member.online === false || member.removed === true || member.dismissed === true) return false;
    if (String(member.status || "").toLowerCase() === "offline") return false;
    return true;
  }

  function resolveOnlineMember(rawTarget, members) {
    const clean = cleanTargetToken(rawTarget);
    if (!clean || !Array.isArray(members) || !members.length) return null;
    const lower = clean.toLowerCase();

    const online = members.filter(isMemberOnline);
    for (const m of online) {
      const id = String(m.id ?? "").trim();
      if (id && id.toLowerCase() === lower) return m;
    }
    for (const m of online) {
      const label = cleanTargetToken(m.label ?? "");
      if (label && label.toLowerCase() === lower) return m;
    }
    return null;
  }

  function buildExecutionPayload(step, { members = [] } = {}) {
    if (!step || typeof step !== "object") {
      return { text: "", mentions: [] };
    }

    const baseText = String(step.prompt ?? "").trim() || String(step.label ?? "").trim();
    if (!baseText) {
      return { text: "", mentions: [] };
    }

    const target = cleanTargetToken(step.target ?? "");
    if (!target) {
      return { text: baseText, mentions: [] };
    }

    const matched = resolveOnlineMember(target, members);
    if (!matched) {
      return { text: baseText, mentions: [] };
    }

    const memberLabel = cleanTargetToken(matched.label ?? "") || String(matched.id ?? "").trim();
    const mention = {
      memberId: matched.id,
      label: memberLabel,
    };
    if (matched.role !== undefined && matched.role !== null && String(matched.role).trim() !== "") {
      mention.role = matched.role;
    }

    let text = baseText;
    if (memberLabel) {
      const prefixRe = new RegExp(`^@${escapeRegExp(memberLabel)}(?=$|[\\s,，。：:、!?！？;；)）\\]])`, "i");
      if (!prefixRe.test(text)) {
        text = `@${memberLabel} ${text}`;
      }
    }

    return {
      text,
      mentions: [mention],
    };
  }

  // ==================== Rendering & DOM Helpers ====================

  function makeStepKey(msgId, stepId) {
    return `${String(msgId ?? "").trim()}:${String(stepId ?? "").trim()}`;
  }

  function hasExecutedKey(executedKeys, key) {
    if (!executedKeys || !key) return false;
    if (typeof executedKeys.has === "function") return Boolean(executedKeys.has(key));
    if (Array.isArray(executedKeys)) return executedKeys.includes(key);
    if (typeof executedKeys === "object") return Boolean(executedKeys[key]);
    return false;
  }

  function readStepFromElement(el) {
    if (!el || typeof el.getAttribute !== "function") return null;
    const msgId = String(el.getAttribute("data-msg-id") ?? "").trim();
    const id = String(el.getAttribute("data-step-id") ?? "").trim();
    const label = String(el.getAttribute("data-step-label") ?? "").trim();
    const prompt = String(el.getAttribute("data-step-prompt") ?? "").trim() || label;
    const target = cleanTargetToken(el.getAttribute("data-step-target") ?? "");
    if (!label && !prompt) return null;
    const step = {
      msgId,
      id,
      label: label || prompt,
      prompt: prompt || label,
      stepKey: makeStepKey(msgId, id),
    };
    if (target) step.target = target;
    return step;
  }

  function buildButtonTitle(step) {
    const label = String(step?.label ?? "").trim();
    const prompt = String(step?.prompt ?? "").trim();
    if (prompt && prompt !== label) {
      return `${prompt}\n${ACTION_HINT}`;
    }
    return ACTION_HINT;
  }

  function renderNextStepsHtml({
    chat = null,
    item = null,
    isLatestMessage = false,
    members = [],
    esc = null,
    runningKey = "",
    executedKeys = null,
    compact = false,
  } = {}) {
    const steps = normalizeClientNextSteps(item);
    if (!steps.length) return "";

    const escapeFn = typeof esc === "function" ? esc : escapeHtml;
    const msgId = String(item?.id ?? "").trim();
    const resolvedMembers =
      Array.isArray(members) && members.length > 0
        ? members
        : Array.isArray(chat?.members)
          ? chat.members
          : [];
    const runningKeyStr = String(runningKey ?? "");

    const containerClasses = [
      "gc-next-steps",
      isLatestMessage ? "is-latest" : "is-history",
    ];
    if (compact) containerClasses.push("is-compact");

    const buttonsHtml = steps
      .map((step) => {
        const key = makeStepKey(msgId, step.id);
        const isRunning = Boolean(runningKeyStr && runningKeyStr === key);
        const isExecuted = hasExecutedKey(executedKeys, key);

        const btnClasses = ["gc-next-step-btn"];
        if (isRunning) btnClasses.push("is-running");
        if (isExecuted) btnClasses.push("is-executed");

        let displayTarget = "";
        if (step.target) {
          const matched = resolveOnlineMember(step.target, resolvedMembers);
          displayTarget = matched
            ? cleanTargetToken(matched.label ?? "") || String(matched.id ?? "").trim()
            : step.target;
        }

        const targetHtml = displayTarget
          ? `<span class="gc-next-step-target">@${escapeFn(displayTarget)}</span>`
          : "";
        const statusHtml = isRunning
          ? `<span class="gc-next-step-status" aria-live="polite">执行中…</span>`
          : "";
        const titleText = buildButtonTitle(step);

        return (
          `<button type="button" class="${btnClasses.join(" ")}" data-next-step-exec` +
          ` data-msg-id="${escapeFn(msgId)}"` +
          ` data-step-id="${escapeFn(step.id)}"` +
          ` data-step-label="${escapeFn(step.label)}"` +
          ` data-step-prompt="${escapeFn(step.prompt)}"` +
          ` data-step-target="${escapeFn(step.target || "")}"` +
          ` title="${escapeFn(titleText)}"` +
          `${isRunning ? ' disabled aria-busy="true"' : ""}` +
          `>${targetHtml}<span class="gc-next-step-label">${escapeFn(step.label)}</span>${statusHtml}</button>`
        );
      })
      .join("");

    return `<div class="${containerClasses.join(" ")}" data-next-steps-msg="${escapeFn(msgId)}" role="group" aria-label="下一步建议">${buttonsHtml}</div>`;
  }

  return {
    MAX_NEXT_STEPS,
    MAX_LABEL_LEN,
    MAX_PROMPT_LEN,
    ACTION_HINT,
    extractFallbackNextStepsFromMarkdown,
    normalizeClientNextSteps,
    buildExecutionPayload,
    renderNextStepsHtml,
    makeStepKey,
    readStepFromElement,
    _internal: {
      escapeHtml,
      stripDecorativeAffixes,
      stripInlineMarkdown,
      deriveConciseLabel,
      truncateSmooth,
      normalizeNextStepItem,
      normalizeNextStepList,
      isNextStepsHeadingLine,
      isPureCompletionStatement,
      parseFallbackBulletItem,
      resolveOnlineMember,
      hasExecutedKey,
      buildButtonTitle,
    },
  };
});
