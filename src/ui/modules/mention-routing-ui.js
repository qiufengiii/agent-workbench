/* ==========================================================================
   Agent Workbench — Mention Routing Helper (window.WorkbenchMentionRouting)
   Mirrors src/collab/mention-routing.mjs for browser UI parity.
   ========================================================================== */
(function () {
  "use strict";

  const LINE_RE = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  const BACKTICK_OPEN_FENCE_RE = /^([ \t]*)(`{3,})([^`]*)$/;
  const TILDE_OPEN_FENCE_RE = /^([ \t]*)(~{3,})(.*)$/;
  const CLOSE_FENCE_RE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
  const BLOCKQUOTE_LINE_RE = /^\s*>/;
  const MENTION_LEFT_BOUNDARY = "(?<![A-Za-z0-9._%+-])";
  const MENTION_RIGHT_PUNCT = "[\\s,，。：:、!?！？;)）\\]」”\"'；]";
  const ASCII_END_RE = /[A-Za-z0-9]$/;

  function escapeMentionRegex(str) {
    return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function buildRightBoundary(label) {
    return ASCII_END_RE.test(String(label || ""))
      ? `(?=$|${MENTION_RIGHT_PUNCT}|[\\u4e00-\\u9fff])`
      : `(?=$|${MENTION_RIGHT_PUNCT})`;
  }

  function buildMentionLabelRegex(label, flags) {
    const safe = String(label || "");
    return new RegExp(
      `${MENTION_LEFT_BOUNDARY}@${escapeMentionRegex(safe)}${buildRightBoundary(safe)}`,
      flags === undefined ? "i" : flags,
    );
  }

  function buildMrShorthandRegex(mrId, flags) {
    const safe = String(mrId || "");
    return new RegExp(
      `${MENTION_LEFT_BOUNDARY}@(?:mr\\s*)?!${escapeMentionRegex(safe)}${buildRightBoundary(safe)}`,
      flags === undefined ? "i" : flags,
    );
  }

  function maskInlineCodeSpans(line) {
    if (!line.includes("`")) return line;
    const chars = line.split("");
    const len = line.length;
    let i = 0;
    while (i < len) {
      if (line[i] === "\\" && i + 1 < len && (line[i + 1] === "`" || line[i + 1] === "\\")) {
        i += 2;
        continue;
      }
      if (line[i] !== "`") {
        i += 1;
        continue;
      }
      let runLen = 1;
      while (i + runLen < len && line[i + runLen] === "`") runLen += 1;
      let search = i + runLen;
      let closeStart = -1;
      while (search < len) {
        if (line[search] !== "`") {
          search += 1;
          continue;
        }
        let candLen = 1;
        while (search + candLen < len && line[search + candLen] === "`") candLen += 1;
        if (candLen === runLen) {
          closeStart = search;
          break;
        }
        search += candLen;
      }
      if (closeStart >= 0) {
        const closeEnd = closeStart + runLen;
        for (let k = i; k < closeEnd; k += 1) chars[k] = " ";
        i = closeEnd;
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

  function stripNonRoutableMarkdownForMentions(text) {
    const src = String(text ?? "");
    if (!src) return "";
    let fence = null;
    let out = "";
    LINE_RE.lastIndex = 0;
    let m;
    while ((m = LINE_RE.exec(src)) !== null) {
      const line = m[1];
      const eol = m[2];
      if (line === "" && eol === "" && m.index === src.length) break;
      if (fence) {
        const closeMatch = CLOSE_FENCE_RE.exec(line);
        if (
          closeMatch &&
          closeMatch[2][0] === fence.char &&
          closeMatch[2].length >= fence.len &&
          measureMarkdownIndent(closeMatch[1]) <= fence.indent + 3
        ) {
          fence = null;
        }
        out += " ".repeat(line.length) + eol;
        continue;
      }
      const btOpen = BACKTICK_OPEN_FENCE_RE.exec(line);
      if (btOpen) {
        fence = { char: "`", len: btOpen[2].length, indent: measureMarkdownIndent(btOpen[1]) };
        out += " ".repeat(line.length) + eol;
        continue;
      }
      const tlOpen = TILDE_OPEN_FENCE_RE.exec(line);
      if (tlOpen) {
        fence = { char: "~", len: tlOpen[2].length, indent: measureMarkdownIndent(tlOpen[1]) };
        out += " ".repeat(line.length) + eol;
        continue;
      }
      if (BLOCKQUOTE_LINE_RE.test(line)) {
        out += " ".repeat(line.length) + eol;
        continue;
      }
      out += maskInlineCodeSpans(line) + eol;
    }
    return out;
  }

  function collectChatMentionsFromInput(chat, text, selectedMap) {
    const clean = String(text || "");
    let scanText = stripNonRoutableMarkdownForMentions(clean);
    const members = Array.isArray(chat?.members) ? chat.members : [];
    const matched = [];
    const seen = new Set();

    const add = (m) => {
      if (!m || seen.has(m.id)) return;
      seen.add(m.id);
      matched.push({ memberId: m.id, role: m.role, label: m.label });
    };

    const maskAllMatches = (re) => {
      const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
      let hit = false;
      scanText = scanText.replace(globalRe, (match) => {
        hit = true;
        return " ".repeat(match.length);
      });
      return hit;
    };

    const candidates = [];
    if (selectedMap && typeof selectedMap.entries === "function") {
      for (const [label, ref] of selectedMap.entries()) {
        if (!label || !ref?.memberId) continue;
        const live = members.find((m) => m.id === ref.memberId);
        if (live) candidates.push({ label, member: live, isMr: false });
      }
    }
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

    return matched;
  }

  function collectNonOverlappingSpans(maskedText, labels) {
    const spans = [];
    const used = [];
    const overlaps = (start, end) => used.some((u) => start < u.end && end > u.start);
    for (const label of labels) {
      const re = buildMentionLabelRegex(label, "gi");
      let m;
      while ((m = re.exec(maskedText)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (overlaps(start, end)) continue;
        used.push({ start, end });
        spans.push({ start, end });
      }
    }
    return spans.sort((a, b) => a.start - b.start);
  }

  function renderOwnerGroupText(text, mentions, members, escFn) {
    const raw = String(text || "");
    const safeEsc = typeof escFn === "function" ? escFn : (s) => String(s ?? "");
    if (!raw) return "";
    const labels = [];
    const seen = new Set();
    for (const m of [...(Array.isArray(mentions) ? mentions : []), ...(Array.isArray(members) ? members : [])]) {
      if (m?.label && !seen.has(m.label)) {
        seen.add(m.label);
        labels.push(m.label);
      }
    }
    if (!labels.length) return safeEsc(raw);
    labels.sort((a, b) => b.length - a.length);
    const masked = stripNonRoutableMarkdownForMentions(raw);
    const spans = collectNonOverlappingSpans(masked, labels);
    if (!spans.length) return safeEsc(raw);
    let out = "";
    let cursor = 0;
    for (const span of spans) {
      out += safeEsc(raw.slice(cursor, span.start));
      out += `<span class="gc-mention-chip">${safeEsc(raw.slice(span.start, span.end))}</span>`;
      cursor = span.end;
    }
    out += safeEsc(raw.slice(cursor));
    return out;
  }

  const publicApi = {
    stripNonRoutableMarkdownForMentions,
    buildMentionLabelRegex,
    buildMrShorthandRegex,
    collectChatMentionsFromInput,
    renderOwnerGroupText,
  };
  if (typeof window !== "undefined") window.WorkbenchMentionRouting = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchMentionRouting = publicApi;
})();
