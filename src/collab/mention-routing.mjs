/**
 * Pure Markdown-aware mention routing and stripping helpers for owner messages.
 * Zero I/O, zero process.env reads.
 */

const LINE_RE = /([^\r\n]*)(\r\n|\n|\r|$)/g;
const BACKTICK_OPEN_FENCE_RE = /^([ \t]*)(`{3,})([^`]*)$/;
const TILDE_OPEN_FENCE_RE = /^([ \t]*)(~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
const BLOCKQUOTE_LINE_RE = /^\s*>/;
const MENTION_LEFT_BOUNDARY = "(?<![A-Za-z0-9._%+-])";
const MENTION_RIGHT_PUNCT = "[\\s,，。：:、!?！？;)）\\]」”\"'；]";
const ASCII_END_RE = /[A-Za-z0-9]$/;

export const escapeMentionRegex = (str) => String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const buildRightBoundary = (label) =>
  ASCII_END_RE.test(String(label || "")) ? `(?=$|${MENTION_RIGHT_PUNCT}|[\\u4e00-\\u9fff])` : `(?=$|${MENTION_RIGHT_PUNCT})`;
export const buildMentionLabelRegex = (label, flags = "i") =>
  new RegExp(`${MENTION_LEFT_BOUNDARY}@${escapeMentionRegex(label)}${buildRightBoundary(label)}`, flags);
export const buildMrShorthandRegex = (mrId, flags = "i") =>
  new RegExp(`${MENTION_LEFT_BOUNDARY}@(?:mr\\s*)?!${escapeMentionRegex(mrId)}${buildRightBoundary(mrId)}`, flags);

function maskInlineCodeSpans(line) {
  if (!line.includes("`")) return line;
  const chars = line.split("");
  const len = line.length;
  for (let i = 0; i < len; ) {
    if (line[i] === "\\" && i + 1 < len && (line[i + 1] === "`" || line[i + 1] === "\\")) { i += 2; continue; }
    if (line[i] !== "`") { i += 1; continue; }
    let runLen = 1;
    while (i + runLen < len && line[i + runLen] === "`") runLen += 1;
    let search = i + runLen;
    let closeStart = -1;
    while (search < len) {
      if (line[search] !== "`") { search += 1; continue; }
      let candLen = 1;
      while (search + candLen < len && line[search + candLen] === "`") candLen += 1;
      if (candLen === runLen) { closeStart = search; break; }
      search += candLen;
    }
    if (closeStart >= 0) {
      for (let k = i; k < closeStart + runLen; k += 1) chars[k] = " ";
      i = closeStart + runLen;
    } else {
      i += runLen;
    }
  }
  return chars.join("");
}

function measureMarkdownIndent(ws) {
  let n = 0;
  for (let i = 0; i < ws.length; i += 1) n += ws[i] === "\t" ? 4 - (n % 4) : 1;
  return n;
}

/** Masks Markdown blockquotes, fenced code blocks, and inline code spans with equal-length spaces. */
export function stripNonRoutableMarkdownForMentions(text) {
  const src = String(text ?? "");
  if (!src) return "";
  let fence = null;
  let out = "";
  LINE_RE.lastIndex = 0;
  let m;
  while ((m = LINE_RE.exec(src)) !== null) {
    const [, line, eol] = m;
    if (line === "" && eol === "" && m.index === src.length) break;
    if (fence) {
      const closeMatch = CLOSE_FENCE_RE.exec(line);
      if (
        closeMatch &&
        closeMatch[2][0] === fence.char &&
        closeMatch[2].length >= fence.len &&
        measureMarkdownIndent(closeMatch[1]) <= fence.indent + 3
      ) fence = null;
      out += " ".repeat(line.length) + eol;
      continue;
    }
    const btOpen = BACKTICK_OPEN_FENCE_RE.exec(line);
    if (btOpen) { fence = { char: "`", len: btOpen[2].length, indent: measureMarkdownIndent(btOpen[1]) }; out += " ".repeat(line.length) + eol; continue; }
    const tlOpen = TILDE_OPEN_FENCE_RE.exec(line);
    if (tlOpen) { fence = { char: "~", len: tlOpen[2].length, indent: measureMarkdownIndent(tlOpen[1]) }; out += " ".repeat(line.length) + eol; continue; }
    out += (BLOCKQUOTE_LINE_RE.test(line) ? " ".repeat(line.length) : maskInlineCodeSpans(line)) + eol;
  }
  return out;
}

export function resolveOwnerRouting(chat, text, explicitMentions = [], replyTo = null, { resolveMemberRef } = {}) {
  const members = Array.isArray(chat?.members) ? chat.members : [];
  const resolved = [];
  const seen = new Set();
  const add = (m) => { if (m && !seen.has(m.id)) { seen.add(m.id); resolved.push(m); } };

  if (Array.isArray(explicitMentions)) {
    const lookup = typeof resolveMemberRef === "function"
      ? (ref) => resolveMemberRef(chat, ref)
      : (ref) => members.find((m) => m.id === String(ref || "").trim() || m.label === String(ref || "").trim()) || null;
    for (const raw of explicitMentions) {
      if (raw && typeof raw === "object") add(lookup(raw.memberId || raw.id || raw.label));
    }
  }

  let scanText = stripNonRoutableMarkdownForMentions(text);
  const maskAllMatches = (re) => {
    const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    let hit = false;
    scanText = scanText.replace(globalRe, (match) => { hit = true; return " ".repeat(match.length); });
    return hit;
  };
  const candidates = [];
  for (const m of members) {
    if (m?.label) candidates.push({ label: m.label, member: m, isMr: false });
    const targetMrId = m?.role === "mr_review" ? m.mr?.mrId || m.peerMr?.mrId : "";
    if (targetMrId) candidates.push({ label: targetMrId, member: m, isMr: true });
  }
  candidates.sort((a, b) => (b.isMr ? b.label.length + 1 : b.label.length) - (a.isMr ? a.label.length + 1 : a.label.length));
  for (const c of candidates) {
    const re = c.isMr ? buildMrShorthandRegex(c.label, "i") : buildMentionLabelRegex(c.label, "i");
    if (maskAllMatches(re)) add(c.member);
  }

  const targets = [];
  if (resolved.length > 0) targets.push(...resolved);
  else if (replyTo?.senderMemberId && replyTo.senderMemberId !== "owner" && replyTo.senderMemberId !== "system") {
    const quoted = members.find((m) => m.id === replyTo.senderMemberId);
    if (quoted) targets.push(quoted);
  }
  if (targets.length === 0) {
    const mod = members.find((m) => m.role === "moderator") || members[0];
    if (mod) targets.push(mod);
  }
  return { mentions: resolved.map((m) => ({ memberId: m.id, role: m.role, label: m.label })), targets };
}

function collectNonOverlappingSpans(maskedText, labels) {
  const spans = [];
  for (const label of labels) {
    const re = buildMentionLabelRegex(label, "gi");
    let m;
    while ((m = re.exec(maskedText)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!spans.some((u) => start < u.end && end > u.start)) spans.push({ start, end });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** Strips resolved `@<label>` mentions strictly from routable prose, keeping quotes/code verbatim. */
export function stripMentionsFromOwnerText(text, mentions = []) {
  const src = String(text ?? "");
  if (!src) return "";
  const hasNewline = /[\r\n]/.test(src);
  const cleanFallback = () => (hasNewline ? src.trim() : src.replace(/^[，,：:\s]+/, "").replace(/[ \t]{2,}/g, " ").trim());
  const labels = [...new Set((Array.isArray(mentions) ? mentions : []).map((m) => m?.label).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (labels.length === 0) return cleanFallback();

  const spans = collectNonOverlappingSpans(stripNonRoutableMarkdownForMentions(src), labels);
  if (spans.length === 0) return cleanFallback();

  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += src.slice(cursor, span.start);
    const prevChar = span.start > 0 ? src[span.start - 1] : "";
    const nextChar = span.end < src.length ? src[span.end] : "";
    const lineStart = Math.max(src.lastIndexOf("\n", span.start - 1), src.lastIndexOf("\r", span.start - 1)) + 1;
    if (/^[ \t]*$/.test(src.slice(lineStart, span.start))) {
      let skip = span.end;
      while (skip < src.length && /[，,：: \t]/.test(src[skip])) skip += 1;
      cursor = skip;
    } else if (nextChar === "" || nextChar === "\r" || nextChar === "\n" || prevChar === " " || prevChar === "\t" || nextChar === " " || nextChar === "\t") {
      cursor = span.end;
    } else {
      out += " ";
      cursor = span.end;
    }
  }
  out += src.slice(cursor);
  return hasNewline
    ? out.replace(/[ \t]+(\r?\n)/g, "$1").trim()
    : out.replace(/^[，,：:\s]+/, "").replace(/[ \t]{2,}/g, " ").trim();
}
