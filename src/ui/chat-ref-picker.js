/* ==========================================================================
   Agent Workbench — Cross-Chat Reference Picker & Reference Card Helpers
   Zero-dependency Vanilla JS module exposed on window.WorkbenchChatRefPicker
   ========================================================================== */

(function () {
  "use strict";

  const BACKDROP_ID = "chatRefPickerModal";
  const DEBOUNCE_MS = 150;
  const SPINNER_DELAY_MS = 90;
  const REMOTE_LIMIT = 30;
  const REMOTE_MAX_SNIPPETS = 2;

  const SVG = {
    search:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    clear:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    close:
      '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    check:
      '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    checkSm:
      '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    chatRef:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>',
    arrowRight:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>',
    empty:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="9" y1="10" x2="15" y2="10"/></svg>',
  };

  const state = {
    open: false,
    mounted: false,
    opts: null,
    excludeChatId: "",
    selectedIds: new Set(),
    includeArchived: true,
    query: "",
    isComposing: false,
    keyboardNavActive: false,
    items: [],
    activeIndex: -1,
    remoteLoading: false,
    showSpinner: false,
    remoteError: "",
    remoteUsed: false,
    requestSeq: 0,
    debounceTimer: null,
    spinnerTimer: null,
    abortController: null,
    ignoreMouseUntilMove: false,
    lastPointerX: -1,
    lastPointerY: -1,
    docKeydownBound: false,
    prevFocusedEl: null,
  };

  const els = {
    backdrop: null,
    sheet: null,
    icon: null,
    input: null,
    clearBtn: null,
    escBtn: null,
    toolbarMeta: null,
    archivedBtn: null,
    warnBanner: null,
    listWrap: null,
    selectedCount: null,
    doneBtn: null,
  };

  // ==================== Pure Utilities ====================

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function normalizeSingleLine(text) {
    return String(text ?? "").replace(/\s+/g, " ").trim();
  }

  function parseQueryTerms(query) {
    const trimmed = String(query ?? "").trim();
    if (!trimmed) return [];
    const seen = new Set();
    const out = [];
    for (const part of trimmed.split(/\s+/)) {
      const lower = part.toLowerCase();
      if (!lower || seen.has(lower)) continue;
      seen.add(lower);
      out.push(lower);
      if (out.length >= 12) break;
    }
    return out;
  }

  function defaultFmtShortAgo(ts) {
    if (!ts) return "";
    const sec = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
    if (!Number.isFinite(sec)) return "";
    if (sec < 60) return "刚刚";
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}h`;
    const days = Math.round(hr / 24);
    if (days < 60) return `${days}d`;
    return `${Math.round(days / 30)}mo`;
  }

  function formatAgo(ts) {
    if (!ts) return "";
    try {
      const fn = typeof state.opts?.fmtShortAgo === "function" ? state.opts.fmtShortAgo : defaultFmtShortAgo;
      return String(fn(ts) || "");
    } catch {
      return defaultFmtShortAgo(ts);
    }
  }

  function shortCwd(cwd) {
    const clean = String(cwd || "").trim().replace(/[\\/]+$/, "");
    if (!clean) return "";
    const parts = clean.split(/[\\/]/).filter(Boolean);
    if (parts.length <= 2) return clean;
    return `…/${parts.slice(-2).join("/")}`;
  }

  function renderHighlightedRanges(text, ranges) {
    const str = String(text ?? "");
    if (!str) return "";
    if (!Array.isArray(ranges) || !ranges.length) return escapeHtml(str);

    const valid = ranges
      .filter((r) => Array.isArray(r) && r.length >= 2)
      .map((r) => [Math.max(0, Number(r[0]) || 0), Math.min(str.length, Number(r[1]) || 0)])
      .filter(([s, e]) => e > s)
      .sort((a, b) => a[0] - b[0] || b[1] - a[1]);

    if (!valid.length) return escapeHtml(str);

    const merged = [valid[0]];
    for (let i = 1; i < valid.length; i++) {
      const prev = merged[merged.length - 1];
      const cur = valid[i];
      if (cur[0] <= prev[1]) {
        if (cur[1] > prev[1]) prev[1] = cur[1];
      } else {
        merged.push(cur);
      }
    }

    let out = "";
    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) out += escapeHtml(str.slice(cursor, start));
      out += `<mark class="cref-mark">${escapeHtml(str.slice(start, end))}</mark>`;
      cursor = end;
    }
    if (cursor < str.length) out += escapeHtml(str.slice(cursor));
    return out;
  }

  function renderHighlightedTerms(text, terms) {
    const str = String(text ?? "");
    if (!str) return "";
    if (!Array.isArray(terms) || !terms.length) return escapeHtml(str);

    const ranges = [];
    for (const term of terms) {
      if (!term) continue;
      const re = new RegExp(escapeRegex(term), "gi");
      let m;
      let count = 0;
      while ((m = re.exec(str)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        ranges.push([m.index, m.index + m[0].length]);
        count += 1;
        if (count >= 16) break;
      }
    }
    return renderHighlightedRanges(str, ranges);
  }

  function extractSnippetFromChat(item) {
    if (!item || typeof item !== "object") return "";
    if (item.previewSnippet) return normalizeSingleLine(item.previewSnippet);
    if (Array.isArray(item.snippets) && item.snippets.length > 0 && item.snippets[0]?.text) {
      return normalizeSingleLine(item.snippets[0].text);
    }
    if (item.lastPreview) return normalizeSingleLine(item.lastPreview);
    if (item.lastMessagePreview?.text) return normalizeSingleLine(item.lastMessagePreview.text);
    if (Array.isArray(item.timeline) && item.timeline.length > 0) {
      for (let i = item.timeline.length - 1; i >= 0; i--) {
        const t = normalizeSingleLine(item.timeline[i]?.text || "");
        if (t) return t;
      }
    }
    return "";
  }

  /**
   * Pure helper: normalize a collab chat object, /api/search result, or existing chat_ref
   * into a canonical client-side chat_ref attachment object.
   */
  function toChatRefAttachment(chatOrSearchResult) {
    if (!chatOrSearchResult || typeof chatOrSearchResult !== "object") return null;
    const item = chatOrSearchResult;
    const chatId = String(item.chatId || item.id || "").trim();
    if (!chatId) return null;

    const title = (normalizeSingleLine(item.title || item.name || "") || chatId).slice(0, 200);
    const name = (normalizeSingleLine(item.name || item.title || "") || chatId).slice(0, 200);
    const isArchived = item.status === "archived" || item.archived === true;
    const status = isArchived ? "archived" : "active";
    const updatedAt = Number(item.updatedAt || item.lastMessagePreview?.ts || item.createdAt || 0) || 0;

    let messageCount = 0;
    if (Number.isFinite(Number(item.messageCount)) && Number(item.messageCount) > 0) {
      messageCount = Math.floor(Number(item.messageCount));
    } else if (Array.isArray(item.timeline)) {
      messageCount = item.timeline.length;
    }

    let memberCount = 0;
    if (Number.isFinite(Number(item.memberCount)) && Number(item.memberCount) > 0) {
      memberCount = Math.floor(Number(item.memberCount));
    } else if (Array.isArray(item.members)) {
      memberCount = item.members.length;
    } else if (Array.isArray(item.memberLabels)) {
      memberCount = item.memberLabels.length;
    }

    const defaultCwd = String(item.defaultCwd || "").trim();
    const previewSnippet = extractSnippetFromChat(item).slice(0, 300);
    const note = String(item.note || "").trim().slice(0, 500);
    const filePath = String(item.filePath || "").trim();
    const existingId = item.kind === "chat_ref" && item.id ? String(item.id).trim() : "";

    return {
      id: existingId || `ref_${chatId}`,
      kind: "chat_ref",
      chatId,
      title,
      name,
      status,
      updatedAt,
      memberCount,
      messageCount,
      defaultCwd,
      previewSnippet,
      note,
      filePath,
    };
  }

  /**
   * Pure helper: render composer attachment chip HTML for a chat_ref attachment.
   */
  function renderComposerChipHtml(att, idx, escFn) {
    const esc = typeof escFn === "function" ? escFn : escapeHtml;
    const ref = toChatRefAttachment(att);
    if (!ref) return "";

    const isArchived = ref.status === "archived";
    const metaParts = ["引用对话"];
    if (ref.memberCount > 0) metaParts.push(`${ref.memberCount} 角色`);
    if (ref.messageCount > 0) metaParts.push(`${ref.messageCount} 条消息`);
    const ago = ref.updatedAt ? defaultFmtShortAgo(ref.updatedAt) : "";
    if (ago && metaParts.length < 3) metaParts.push(ago);
    if (ref.note) metaParts.push(ref.note);

    const tooltipLines = [
      `引用对话：${ref.title}${isArchived ? "（已归档）" : ""}`,
      ref.defaultCwd ? `目录：${ref.defaultCwd}` : "",
      ref.previewSnippet ? `摘要：${ref.previewSnippet}` : "",
      ref.note ? `备注：${ref.note}` : "",
    ].filter(Boolean);

    return `
      <div class="t3-att-chip t3-att-chat-ref${isArchived ? " is-archived" : ""}" data-att-idx="${esc(idx)}" data-chat-ref-id="${esc(ref.chatId)}" title="${esc(tooltipLines.join("\n"))}">
        <span class="t3-att-icon t3-att-chat-ref-icon" aria-hidden="true">${SVG.chatRef}</span>
        <div class="t3-att-info">
          <div class="t3-att-chat-ref-top">
            <span class="t3-att-name t3-att-chat-ref-title">${esc(ref.title)}</span>
            ${isArchived ? '<span class="t3-att-chat-ref-badge is-archived">已归档</span>' : ""}
          </div>
          <span class="t3-att-meta t3-att-chat-ref-meta">${esc(metaParts.join(" · "))}</span>
        </div>
        <button type="button" class="t3-att-remove" data-remove-att="${esc(idx)}" title="移除对话引用" aria-label="移除对话引用">${SVG.close}</button>
      </div>`;
  }

  /**
   * Pure helper: render clickable timeline message card HTML for a chat_ref attachment.
   */
  function renderMessageCardHtml(att, escFn) {
    const esc = typeof escFn === "function" ? escFn : escapeHtml;
    const ref = toChatRefAttachment(att);
    if (!ref) return "";

    const isArchived = ref.status === "archived";
    const metaParts = ["引用对话"];
    if (ref.messageCount > 0) metaParts.push(`${ref.messageCount} 条消息`);
    if (ref.defaultCwd) metaParts.push(shortCwd(ref.defaultCwd));
    else if (ref.note) metaParts.push(ref.note);

    const tooltipLines = [
      `点击跳转到对话：${ref.title}${isArchived ? "（已归档）" : ""}`,
      ref.defaultCwd ? `目录：${ref.defaultCwd}` : "",
      ref.previewSnippet ? `摘要：${ref.previewSnippet}` : "",
    ].filter(Boolean);

    return `
      <button type="button" class="t3-msg-att-chat-ref${isArchived ? " is-archived" : ""}" data-open-chat-ref="${esc(ref.chatId)}" data-chat-id="${esc(ref.chatId)}" title="${esc(tooltipLines.join("\n"))}">
        <span class="t3-msg-att-chat-ref-icon" aria-hidden="true">${SVG.chatRef}</span>
        <span class="t3-msg-att-chat-ref-body">
          <span class="t3-msg-att-chat-ref-top">
            <span class="t3-msg-att-chat-ref-title">${esc(ref.title)}</span>
            ${isArchived ? '<span class="t3-msg-att-chat-ref-badge is-archived">已归档</span>' : ""}
          </span>
          <span class="t3-msg-att-chat-ref-meta">${esc(metaParts.join(" · "))}</span>
        </span>
        <span class="t3-msg-att-chat-ref-arrow" aria-hidden="true">${SVG.arrowRight}</span>
      </button>`;
  }

  // ==================== Local Chat Filtering & Merging ====================

  function getLocalChats() {
    if (typeof state.opts?.getChats !== "function") return [];
    try {
      const list = state.opts.getChats();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function buildLocalChatMap() {
    const map = new Map();
    for (const c of getLocalChats()) {
      const cid = String(c?.chatId || c?.id || "").trim();
      if (cid) map.set(cid, c);
    }
    return map;
  }

  function buildRowFromLocalChat(chat, { matchedSnippet = null, contentMatchCount = 0, matchedIn = [] } = {}) {
    const ref = toChatRefAttachment(chat);
    if (!ref) return null;
    const isArchived = ref.status === "archived";
    const busy = Boolean(chat.busy || (Array.isArray(chat.members) && chat.members.some((m) => m?.runtime?.busy)));
    return {
      chatId: ref.chatId,
      ref,
      title: ref.title,
      status: ref.status,
      archived: isArchived,
      busy,
      updatedAt: ref.updatedAt,
      memberCount: ref.memberCount,
      messageCount: ref.messageCount,
      defaultCwd: ref.defaultCwd,
      previewText: ref.previewSnippet,
      snippet: matchedSnippet,
      contentMatchCount,
      matchedIn,
    };
  }

  function filterLocalChats(query) {
    const terms = parseQueryTerms(query);
    const chats = getLocalChats();
    const excludeId = state.excludeChatId;
    const includeArchived = state.includeArchived;

    const scored = [];
    for (const chat of chats) {
      const cid = String(chat?.chatId || chat?.id || "").trim();
      if (!cid || (excludeId && cid === excludeId)) continue;
      const isArchived = chat.status === "archived" || chat.archived === true;
      if (!includeArchived && isArchived) continue;

      if (!terms.length) {
        const row = buildRowFromLocalChat(chat);
        if (row) scored.push({ row, score: 0 });
        continue;
      }

      const title = normalizeSingleLine(chat.title || chat.name || cid);
      const titleLower = title.toLowerCase();
      const linked =
        chat.linkedSession ||
        chat.linkedChannel ||
        Object.entries(chat).find(([k, v]) => /^linked[A-Z]/.test(k) && v && typeof v === "object")?.[1] ||
        null;
      const metaBlob = [
        cid,
        chat.defaultCwd || "",
        linked?.sessionTitle || "",
        linked?.sessionId || "",
        ...(Array.isArray(chat.members) ? chat.members.map((m) => `${m?.label || ""} ${m?.roleTag || ""}`) : []),
      ]
        .join(" ")
        .toLowerCase();
      const previewText = extractSnippetFromChat(chat);
      const previewLower = previewText.toLowerCase();

      let titleHits = 0;
      let metaHits = 0;
      let previewHits = 0;
      let timelineHits = 0;
      let bestTimelineMsg = null;

      // Check local timeline if present in memory
      const timeline = Array.isArray(chat.timeline) ? chat.timeline : [];
      let allTermsMatched = true;

      for (const term of terms) {
        const inTitle = titleLower.includes(term);
        const inMeta = metaBlob.includes(term);
        const inPreview = previewLower.includes(term);
        let inTimeline = false;

        if (inTitle) titleHits += 1;
        if (inMeta) metaHits += 1;
        if (inPreview) previewHits += 1;

        if (!inTitle && !inMeta && !inPreview && timeline.length > 0) {
          for (let i = timeline.length - 1; i >= 0; i--) {
            const msg = timeline[i];
            const txt = String(msg?.text || "");
            if (txt && txt.toLowerCase().includes(term)) {
              inTimeline = true;
              timelineHits += 1;
              if (!bestTimelineMsg) bestTimelineMsg = msg;
              break;
            }
          }
        }

        if (!inTitle && !inMeta && !inPreview && !inTimeline) {
          allTermsMatched = false;
          break;
        }
      }

      if (!allTermsMatched) continue;

      const matchedIn = [];
      if (titleHits > 0) matchedIn.push("title");
      if (previewHits > 0 || timelineHits > 0) matchedIn.push("content");

      let matchedSnippet = null;
      if (bestTimelineMsg) {
        const clean = normalizeSingleLine(bestTimelineMsg.text || "");
        matchedSnippet = {
          author: bestTimelineMsg.sender?.label || (bestTimelineMsg.kind === "owner" ? "我" : ""),
          text: clean.length > 140 ? `${clean.slice(0, 139)}…` : clean,
          highlights: null,
        };
      }

      const row = buildRowFromLocalChat(chat, {
        matchedSnippet,
        contentMatchCount: timelineHits,
        matchedIn,
      });
      if (row) {
        const score = titleHits * 100 + metaHits * 30 + previewHits * 20 + timelineHits * 15;
        scored.push({ row, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.row.updatedAt !== a.row.updatedAt) return b.row.updatedAt - a.row.updatedAt;
      return a.row.chatId.localeCompare(b.row.chatId);
    });

    return scored.map((s) => s.row);
  }

  function mergeRemoteSearchResults(remoteResults, localRows) {
    const localMap = buildLocalChatMap();
    const excludeId = state.excludeChatId;
    const includeArchived = state.includeArchived;
    const seen = new Set();
    const merged = [];

    for (const r of Array.isArray(remoteResults) ? remoteResults : []) {
      if (!r || typeof r !== "object") continue;
      if (r.kind && r.kind !== "collab") continue;
      const cid = String(r.chatId || r.id || "").trim();
      if (!cid || (excludeId && cid === excludeId) || seen.has(cid)) continue;

      const local = localMap.get(cid) || null;
      const isArchived = r.archived === true || r.status === "archived" || local?.status === "archived";
      if (!includeArchived && isArchived) continue;

      seen.add(cid);

      const firstSnippet = Array.isArray(r.snippets) && r.snippets.length > 0 ? r.snippets[0] : null;
      const combined = {
        ...(local || {}),
        ...r,
        id: cid,
        chatId: cid,
        status: isArchived ? "archived" : "active",
        archived: isArchived,
        messageCount:
          Number.isFinite(Number(r.messageCount)) && Number(r.messageCount) > 0
            ? Number(r.messageCount)
            : Number.isFinite(Number(local?.messageCount)) && Number(local.messageCount) > 0
              ? Number(local.messageCount)
              : Array.isArray(local?.timeline)
                ? local.timeline.length
                : 0,
        memberCount:
          Number.isFinite(Number(r.memberCount)) && Number(r.memberCount) > 0
            ? Number(r.memberCount)
            : Array.isArray(local?.members)
              ? local.members.length
              : 0,
        defaultCwd: String(r.defaultCwd || local?.defaultCwd || "").trim(),
        previewSnippet: firstSnippet?.text || r.lastPreview || extractSnippetFromChat(local),
      };

      const ref = toChatRefAttachment(combined);
      if (!ref) continue;

      merged.push({
        chatId: ref.chatId,
        ref,
        title: ref.title,
        status: ref.status,
        archived: isArchived,
        busy: Boolean(r.busy || local?.busy),
        updatedAt: ref.updatedAt,
        memberCount: ref.memberCount,
        messageCount: ref.messageCount,
        defaultCwd: ref.defaultCwd,
        previewText: normalizeSingleLine(r.lastPreview || extractSnippetFromChat(local) || ""),
        snippet: firstSnippet
          ? {
              author: firstSnippet.author || (firstSnippet.role === "owner" ? "我" : ""),
              text: String(firstSnippet.text || ""),
              highlights: Array.isArray(firstSnippet.highlights) ? firstSnippet.highlights : null,
            }
          : null,
        contentMatchCount: Number(r.contentMatchCount || 0),
        matchedIn: Array.isArray(r.matchedIn) ? r.matchedIn : [],
      });
    }

    // Preserve any local-only matches not returned by remote search
    for (const row of localRows) {
      if (!seen.has(row.chatId)) {
        seen.add(row.chatId);
        merged.push(row);
      }
    }

    return merged;
  }

  // ==================== DOM Mounting & Event Binding ====================

  function ensureMounted() {
    if (state.mounted && els.backdrop && els.backdrop.isConnected) return true;
    if (typeof document === "undefined" || !document.body) return false;

    let backdrop = document.getElementById(BACKDROP_ID);
    if (!backdrop) {
      backdrop = document.createElement("div");
      backdrop.id = BACKDROP_ID;
      backdrop.className = "cref-modal-backdrop hidden";
      backdrop.setAttribute("role", "dialog");
      backdrop.setAttribute("aria-modal", "true");
      backdrop.setAttribute("aria-label", "引用历史对话");
      backdrop.setAttribute("aria-hidden", "true");
      document.body.appendChild(backdrop);
    }

    backdrop.innerHTML = `
      <div class="cref-sheet" data-cref-sheet>
        <div class="cref-header">
          <span class="cref-input-icon" data-cref-icon aria-hidden="true">${SVG.search}</span>
          <input
            type="text"
            class="cref-input"
            data-cref-input
            placeholder="搜索历史协作对话（标题、消息内容、目录...）"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="off"
            spellcheck="false"
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls="crefResultsList"
          />
          <div class="cref-header-actions">
            <button type="button" class="cref-clear-btn hidden" data-cref-clear title="清空搜索" aria-label="清空搜索">
              ${SVG.clear}
            </button>
            <button type="button" class="cref-esc-btn" data-cref-esc title="关闭 (Esc)" aria-label="关闭">Esc</button>
          </div>
        </div>

        <div class="cref-toolbar">
          <div class="cref-toolbar-left">
            <span class="cref-toolbar-title">引用历史对话</span>
            <span class="cref-toolbar-meta" data-cref-toolbar-meta></span>
          </div>
          <button
            type="button"
            class="cref-toggle-chip active"
            data-cref-archived
            aria-pressed="true"
            title="切换是否包含已归档对话"
          >
            <span class="cref-toggle-check" aria-hidden="true">${SVG.checkSm}</span>
            <span>含已归档</span>
          </button>
        </div>

        <div class="cref-banner-warn hidden" data-cref-warn role="status"></div>

        <div
          class="cref-list-wrap"
          data-cref-list
          id="crefResultsList"
          role="listbox"
          aria-label="可引用的协作对话"
          aria-multiselectable="true"
        ></div>

        <div class="cref-footer">
          <div class="cref-hints">
            <span class="cref-hint"><kbd class="cref-kbd">↑↓</kbd><span>移动</span></span>
            <span class="cref-hint"><kbd class="cref-kbd">Enter</kbd><span>选择</span></span>
            <span class="cref-hint"><kbd class="cref-kbd">Space</kbd><span>多选</span></span>
            <span class="cref-hint"><kbd class="cref-kbd">Esc</kbd><span>关闭</span></span>
          </div>
          <div class="cref-footer-right">
            <span class="cref-selected-count" data-cref-selected-count>已选 0 个</span>
            <button type="button" class="cref-done-btn" data-cref-done>完成</button>
          </div>
        </div>
      </div>
    `;

    els.backdrop = backdrop;
    els.sheet = backdrop.querySelector("[data-cref-sheet]");
    els.icon = backdrop.querySelector("[data-cref-icon]");
    els.input = backdrop.querySelector("[data-cref-input]");
    els.clearBtn = backdrop.querySelector("[data-cref-clear]");
    els.escBtn = backdrop.querySelector("[data-cref-esc]");
    els.toolbarMeta = backdrop.querySelector("[data-cref-toolbar-meta]");
    els.archivedBtn = backdrop.querySelector("[data-cref-archived]");
    els.warnBanner = backdrop.querySelector("[data-cref-warn]");
    els.listWrap = backdrop.querySelector("[data-cref-list]");
    els.selectedCount = backdrop.querySelector("[data-cref-selected-count]");
    els.doneBtn = backdrop.querySelector("[data-cref-done]");

    bindModalEvents();
    state.mounted = true;
    return true;
  }

  function bindModalEvents() {
    if (!els.backdrop) return;

    if (!els.backdrop.dataset.crefBackdropBound) {
      els.backdrop.dataset.crefBackdropBound = "1";
      els.backdrop.addEventListener("mousedown", (ev) => {
        if (ev.target === els.backdrop) {
          ev.preventDefault();
          close();
        }
      });
    }

    els.escBtn?.addEventListener("click", () => close());
    els.doneBtn?.addEventListener("click", () => close());

    els.clearBtn?.addEventListener("click", () => {
      state.query = "";
      state.keyboardNavActive = false;
      state.remoteError = "";
      state.remoteUsed = false;
      if (els.input) {
        els.input.value = "";
        els.input.focus();
      }
      syncInputControls();
      refreshResults({ immediateRemote: false });
    });

    els.archivedBtn?.addEventListener("click", () => {
      state.includeArchived = !state.includeArchived;
      syncArchivedToggleUI();
      refreshResults({ immediateRemote: true });
      els.input?.focus();
    });

    els.input?.addEventListener("compositionstart", () => {
      state.isComposing = true;
    });

    els.input?.addEventListener("compositionend", () => {
      state.isComposing = false;
      handleQueryChange(els.input.value);
    });

    els.input?.addEventListener("input", () => {
      if (state.isComposing) return;
      handleQueryChange(els.input.value);
    });

    els.input?.addEventListener("mousedown", () => {
      state.keyboardNavActive = false;
    });

    els.listWrap?.addEventListener("mousemove", (ev) => {
      if (state.ignoreMouseUntilMove) {
        const dx = Math.abs(ev.clientX - state.lastPointerX);
        const dy = Math.abs(ev.clientY - state.lastPointerY);
        if (dx < 4 && dy < 4) return;
        state.ignoreMouseUntilMove = false;
      }
      state.lastPointerX = ev.clientX;
      state.lastPointerY = ev.clientY;
      const btn = ev.target?.closest?.(".cref-item[data-idx]");
      if (!btn) return;
      const idx = Number(btn.getAttribute("data-idx"));
      if (Number.isInteger(idx) && idx !== state.activeIndex) {
        setActiveIndex(idx, { scroll: false });
      }
    });

    els.listWrap?.addEventListener("click", (ev) => {
      const actionBtn = ev.target?.closest?.("[data-cref-action]");
      if (actionBtn) {
        const action = actionBtn.getAttribute("data-cref-action");
        if (action === "include-archived") {
          state.includeArchived = true;
          syncArchivedToggleUI();
          refreshResults({ immediateRemote: true });
          els.input?.focus();
        } else if (action === "clear-query") {
          state.query = "";
          state.keyboardNavActive = false;
          if (els.input) {
            els.input.value = "";
            els.input.focus();
          }
          syncInputControls();
          refreshResults({ immediateRemote: false });
        }
        return;
      }

      const rowBtn = ev.target?.closest?.(".cref-item[data-idx]");
      if (!rowBtn) return;
      const idx = Number(rowBtn.getAttribute("data-idx"));
      if (Number.isInteger(idx)) {
        setActiveIndex(idx, { scroll: false });
        toggleSelectionAt(idx);
        els.input?.focus();
      }
    });
  }

  function handleQueryChange(nextVal) {
    state.query = String(nextVal ?? "");
    state.keyboardNavActive = false;
    state.remoteError = "";
    syncInputControls();
    refreshResults({ immediateRemote: false });
  }

  // ==================== Keyboard Navigation ====================

  function handleDocKeydown(ev) {
    if (!state.open) return;

    // Never hijack CJK IME composition except Escape
    if (state.isComposing || ev.isComposing || ev.keyCode === 229) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close();
      }
      return;
    }

    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      return;
    }

    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      ev.stopPropagation();
      state.keyboardNavActive = true;
      moveActive(1);
      return;
    }

    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      ev.stopPropagation();
      state.keyboardNavActive = true;
      moveActive(-1);
      return;
    }

    if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
      state.keyboardNavActive = false;
      return;
    }

    if (ev.key === " " || ev.code === "Space") {
      if (ev.target?.closest?.("button:not(.cref-item)")) return;
      const inInput = document.activeElement === els.input;
      const shouldToggle =
        !inInput || state.keyboardNavActive || !String(els.input?.value || "");
      if (shouldToggle && state.items.length > 0 && state.activeIndex >= 0) {
        ev.preventDefault();
        ev.stopPropagation();
        toggleSelectionAt(state.activeIndex);
      }
      return;
    }

    if (ev.key === "Enter") {
      if (ev.target?.closest?.("button:not(.cref-item)")) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (state.items.length === 0 || state.activeIndex < 0) {
        if (state.selectedIds.size > 0) close();
        return;
      }
      if (ev.shiftKey) {
        toggleSelectionAt(state.activeIndex);
        return;
      }
      const item = state.items[state.activeIndex];
      if (item && !state.selectedIds.has(item.chatId)) {
        const accepted = toggleSelectionAt(state.activeIndex);
        if (!accepted) return;
      }
      close();
      return;
    }
  }

  function bindDocKeydown() {
    if (state.docKeydownBound || typeof document === "undefined") return;
    document.addEventListener("keydown", handleDocKeydown, true);
    state.docKeydownBound = true;
  }

  function unbindDocKeydown() {
    if (!state.docKeydownBound || typeof document === "undefined") return;
    document.removeEventListener("keydown", handleDocKeydown, true);
    state.docKeydownBound = false;
  }

  function moveActive(delta) {
    const len = state.items.length;
    if (len === 0) return;
    state.ignoreMouseUntilMove = true;
    const cur = state.activeIndex < 0 ? (delta > 0 ? -1 : 0) : state.activeIndex;
    const next = (cur + delta + len) % len;
    setActiveIndex(next, { scroll: true });
  }

  function setActiveIndex(nextIdx, { scroll = false } = {}) {
    if (!els.listWrap) return;
    const prevIdx = state.activeIndex;
    if (prevIdx >= 0 && prevIdx !== nextIdx) {
      const prevEl = els.listWrap.querySelector(`.cref-item[data-idx="${prevIdx}"]`);
      if (prevEl) prevEl.classList.remove("active");
    }
    state.activeIndex = nextIdx;
    if (nextIdx >= 0 && nextIdx < state.items.length) {
      const nextEl = els.listWrap.querySelector(`.cref-item[data-idx="${nextIdx}"]`);
      if (nextEl) {
        nextEl.classList.add("active");
        if (els.input && nextEl.id) {
          els.input.setAttribute("aria-activedescendant", nextEl.id);
        }
        if (scroll) {
          nextEl.scrollIntoView({ block: "nearest" });
        }
      }
    } else if (els.input) {
      els.input.removeAttribute("aria-activedescendant");
    }
  }

  // ==================== Selection Handling ====================

  function toggleSelectionAt(idx) {
    const item = state.items[idx];
    if (!item) return false;

    const wasSelected = state.selectedIds.has(item.chatId);
    const nextSelected = !wasSelected;

    if (typeof state.opts?.onToggleSelect === "function") {
      try {
        const res = state.opts.onToggleSelect({ ...item.ref }, nextSelected);
        if (res === false) return false;
      } catch (err) {
        console.error("[WorkbenchChatRefPicker] onToggleSelect error:", err);
        return false;
      }
    }

    if (nextSelected) {
      state.selectedIds.add(item.chatId);
    } else {
      state.selectedIds.delete(item.chatId);
    }

    // Update row DOM in-place without losing scroll position
    const rowEl = els.listWrap?.querySelector(`.cref-item[data-idx="${idx}"]`);
    if (rowEl) {
      rowEl.classList.toggle("is-selected", nextSelected);
      rowEl.setAttribute("aria-selected", nextSelected ? "true" : "false");
      const badges = rowEl.querySelector("[data-cref-badges]");
      if (badges) {
        const existingSelBadge = badges.querySelector(".cref-badge-selected");
        if (nextSelected && !existingSelBadge) {
          const span = document.createElement("span");
          span.className = "cref-badge cref-badge-selected";
          span.textContent = "已引用";
          badges.appendChild(span);
        } else if (!nextSelected && existingSelBadge) {
          existingSelBadge.remove();
        }
      }
    }

    syncFooterSelectionUI();
    return true;
  }

  // ==================== Async Remote Search & Race Safety ====================

  function cancelPendingRemote() {
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    if (state.spinnerTimer) {
      clearTimeout(state.spinnerTimer);
      state.spinnerTimer = null;
    }
    if (state.abortController) {
      try {
        state.abortController.abort();
      } catch {}
      state.abortController = null;
    }
    state.requestSeq += 1;
    state.remoteLoading = false;
    state.showSpinner = false;
    syncSpinnerUI();
  }

  function refreshResults({ immediateRemote = false } = {}) {
    cancelPendingRemote();

    const prevActiveChatId =
      state.activeIndex >= 0 && state.items[state.activeIndex]
        ? state.items[state.activeIndex].chatId
        : "";

    const localRows = filterLocalChats(state.query);
    state.items = localRows;
    state.remoteUsed = false;
    state.remoteError = "";
    renderList(prevActiveChatId);
    syncToolbarMeta();
    syncWarnBanner();

    const apiFn = typeof state.opts?.apiFn === "function" ? state.opts.apiFn : null;
    const trimmed = state.query.trim();
    const shouldFetchRemote = Boolean(apiFn && (trimmed.length > 0 || typeof state.opts?.getChats !== "function"));

    if (!shouldFetchRemote) return;

    const trigger = () => {
      void executeRemoteSearch(trimmed, localRows);
    };

    if (immediateRemote) {
      trigger();
    } else {
      state.debounceTimer = setTimeout(() => {
        state.debounceTimer = null;
        trigger();
      }, DEBOUNCE_MS);
    }
  }

  async function executeRemoteSearch(trimmedQuery, fallbackLocalRows) {
    if (!state.open) return;
    const apiFn = typeof state.opts?.apiFn === "function" ? state.opts.apiFn : null;
    if (!apiFn) return;

    const seq = ++state.requestSeq;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.abortController = controller;
    state.remoteLoading = true;
    state.remoteError = "";

    state.spinnerTimer = setTimeout(() => {
      state.spinnerTimer = null;
      if (state.requestSeq === seq && state.remoteLoading) {
        state.showSpinner = true;
        syncSpinnerUI();
        syncToolbarMeta();
      }
    }, SPINNER_DELAY_MS);

    const params = new URLSearchParams({
      q: trimmedQuery,
      kind: "collab",
      includeArchived: state.includeArchived ? "true" : "false",
      limit: String(REMOTE_LIMIT),
      maxSnippets: String(REMOTE_MAX_SNIPPETS),
    });

    try {
      const data = await apiFn(`/api/search?${params.toString()}`, {
        method: "GET",
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (seq !== state.requestSeq || !state.open) return;

      const prevActiveChatId =
        state.activeIndex >= 0 && state.items[state.activeIndex]
          ? state.items[state.activeIndex].chatId
          : "";

      const results = Array.isArray(data?.results) ? data.results : [];
      state.items = mergeRemoteSearchResults(results, fallbackLocalRows);
      state.remoteUsed = true;
      state.remoteError = "";
      renderList(prevActiveChatId);
    } catch (err) {
      if (seq !== state.requestSeq || !state.open) return;
      if (err && (err.name === "AbortError" || err.code === 20)) return;
      state.remoteError = "全文搜索暂不可用，已展示本地匹配结果";
    } finally {
      if (seq === state.requestSeq) {
        if (state.spinnerTimer) {
          clearTimeout(state.spinnerTimer);
          state.spinnerTimer = null;
        }
        if (state.abortController === controller) {
          state.abortController = null;
        }
        state.remoteLoading = false;
        state.showSpinner = false;
        syncSpinnerUI();
        syncToolbarMeta();
        syncWarnBanner();
      }
    }
  }

  // ==================== UI Sync & Rendering ====================

  function syncSpinnerUI() {
    if (!els.icon) return;
    if (state.remoteLoading && state.showSpinner) {
      els.icon.innerHTML = '<span class="cref-spinner" aria-hidden="true"></span>';
    } else {
      els.icon.innerHTML = SVG.search;
    }
    if (els.listWrap) {
      els.listWrap.setAttribute("aria-busy", state.remoteLoading ? "true" : "false");
    }
  }

  function syncInputControls() {
    if (!els.clearBtn) return;
    els.clearBtn.classList.toggle("hidden", !state.query);
  }

  function syncArchivedToggleUI() {
    if (!els.archivedBtn) return;
    els.archivedBtn.classList.toggle("active", state.includeArchived);
    els.archivedBtn.setAttribute("aria-pressed", state.includeArchived ? "true" : "false");
  }

  function syncToolbarMeta() {
    if (!els.toolbarMeta) return;
    if (state.remoteLoading && state.showSpinner) {
      els.toolbarMeta.textContent = "正在全文搜索...";
      return;
    }
    const count = state.items.length;
    if (state.query.trim()) {
      els.toolbarMeta.textContent = state.remoteUsed ? `全文命中 ${count} 个` : `匹配 ${count} 个`;
    } else {
      els.toolbarMeta.textContent = count > 0 ? `共 ${count} 个可引用` : "暂无可引用对话";
    }
  }

  function syncWarnBanner() {
    if (!els.warnBanner) return;
    if (state.remoteError) {
      els.warnBanner.textContent = state.remoteError;
      els.warnBanner.classList.remove("hidden");
    } else {
      els.warnBanner.textContent = "";
      els.warnBanner.classList.add("hidden");
    }
  }

  function syncFooterSelectionUI() {
    const n = state.selectedIds.size;
    if (els.selectedCount) {
      els.selectedCount.textContent = `已选 ${n} 个`;
      els.selectedCount.classList.toggle("has-selection", n > 0);
    }
    if (els.doneBtn) {
      els.doneBtn.textContent = n > 0 ? `完成 (${n})` : "完成";
    }
  }

  function renderList(preferredChatId = "") {
    if (!els.listWrap) return;

    if (!state.items.length) {
      state.activeIndex = -1;
      if (els.input) els.input.removeAttribute("aria-activedescendant");

      const hasQuery = Boolean(state.query.trim());
      const actions = [];
      if (!state.includeArchived) {
        actions.push(
          '<button type="button" class="cref-action-btn" data-cref-action="include-archived">包含已归档对话</button>',
        );
      }
      if (hasQuery) {
        actions.push(
          '<button type="button" class="cref-action-btn" data-cref-action="clear-query">清空搜索词</button>',
        );
      }

      els.listWrap.innerHTML = `
        <div class="cref-state">
          <div class="cref-state-icon" aria-hidden="true">${SVG.empty}</div>
          <div class="cref-state-title">${hasQuery ? "未找到匹配的协作对话" : "暂无可引用的其他对话"}</div>
          <div class="cref-state-desc">${
            hasQuery
              ? `没有找到包含「${escapeHtml(state.query.trim())}」的协作对话${state.includeArchived ? "" : "，可尝试开启「含已归档」"}。`
              : state.includeArchived
                ? "创建更多协作对话后，可在此快速引用它们的上下文。"
                : "当前仅显示活跃对话，开启「含已归档」可引用历史归档对话。"
          }</div>
          ${actions.length ? `<div class="cref-state-actions">${actions.join("")}</div>` : ""}
        </div>
      `;
      return;
    }

    const terms = parseQueryTerms(state.query);
    let nextActiveIdx = 0;
    if (preferredChatId) {
      const found = state.items.findIndex((it) => it.chatId === preferredChatId);
      if (found >= 0) nextActiveIdx = found;
    }
    state.activeIndex = nextActiveIdx;

    const rowsHtml = state.items.map((item, idx) => {
      const isSelected = state.selectedIds.has(item.chatId);
      const isActive = idx === nextActiveIdx;
      const titleHtml = terms.length ? renderHighlightedTerms(item.title, terms) : escapeHtml(item.title);
      const ago = formatAgo(item.updatedAt);

      const dotCls = item.archived
        ? "cref-dot is-archived"
        : item.busy
          ? "cref-dot is-busy"
          : "cref-dot";

      const badgeParts = [];
      if (item.archived) {
        badgeParts.push('<span class="cref-badge cref-badge-archived">已归档</span>');
      } else {
        badgeParts.push('<span class="cref-badge cref-badge-active">活跃</span>');
      }
      if (item.contentMatchCount > 0) {
        badgeParts.push(`<span class="cref-badge cref-badge-match">${item.contentMatchCount} 条命中</span>`);
      }
      if (isSelected) {
        badgeParts.push('<span class="cref-badge cref-badge-selected">已引用</span>');
      }

      const metaParts = [];
      if (item.memberCount > 0) {
        metaParts.push(`<span class="cref-meta-item">${item.memberCount} 角色</span>`);
      }
      if (item.messageCount > 0) {
        metaParts.push(`<span class="cref-meta-item">${item.messageCount} 条消息</span>`);
      }
      if (item.defaultCwd) {
        metaParts.push(
          `<span class="cref-cwd" title="${escapeHtml(item.defaultCwd)}">${escapeHtml(shortCwd(item.defaultCwd))}</span>`,
        );
      }

      let snippetHtml = "";
      if (item.snippet && item.snippet.text) {
        const snTextHtml =
          Array.isArray(item.snippet.highlights) && item.snippet.highlights.length > 0
            ? renderHighlightedRanges(item.snippet.text, item.snippet.highlights)
            : renderHighlightedTerms(item.snippet.text, terms);
        const authorHtml = item.snippet.author
          ? `<span class="cref-snippet-author">${escapeHtml(item.snippet.author)}:</span>`
          : "";
        snippetHtml = `<div class="cref-snippet">${authorHtml}${snTextHtml}</div>`;
      } else if (item.previewText) {
        const prevHtml = terms.length
          ? renderHighlightedTerms(item.previewText, terms)
          : escapeHtml(item.previewText);
        snippetHtml = `<div class="cref-snippet is-preview">${prevHtml}</div>`;
      }

      return `
        <button
          type="button"
          id="cref-item-${idx}"
          class="cref-item${isActive ? " active" : ""}${isSelected ? " is-selected" : ""}${item.archived ? " is-archived" : ""}"
          data-idx="${idx}"
          data-chat-id="${escapeHtml(item.chatId)}"
          role="option"
          aria-selected="${isSelected ? "true" : "false"}"
        >
          <span class="cref-check" aria-hidden="true">${SVG.check}</span>
          <div class="cref-item-body">
            <div class="cref-row-top">
              <span class="${dotCls}" aria-hidden="true"></span>
              <span class="cref-title">${titleHtml}</span>
              <span class="cref-badges" data-cref-badges>${badgeParts.join("")}</span>
              <span class="cref-row-right">
                ${ago ? `<span class="cref-time">${escapeHtml(ago)}</span>` : ""}
              </span>
            </div>
            ${
              metaParts.length > 0
                ? `<div class="cref-meta-line">${metaParts.join('<span class="cref-meta-dot" aria-hidden="true">·</span>')}</div>`
                : ""
            }
            ${snippetHtml}
          </div>
        </button>
      `;
    });

    els.listWrap.innerHTML = `<div class="cref-list">${rowsHtml.join("")}</div>`;

    if (els.input && state.activeIndex >= 0) {
      els.input.setAttribute("aria-activedescendant", `cref-item-${state.activeIndex}`);
    }
  }

  // ==================== Public API ====================

  function open(opts = {}) {
    if (!ensureMounted()) return;

    cancelPendingRemote();

    state.prevFocusedEl = typeof document !== "undefined" ? document.activeElement : null;
    state.opts = opts || {};
    state.excludeChatId = String(opts.excludeChatId || "").trim();
    state.includeArchived = typeof opts.includeArchived === "boolean" ? opts.includeArchived : true;
    state.query = String(opts.initialQuery || "");
    state.isComposing = false;
    state.keyboardNavActive = false;
    state.ignoreMouseUntilMove = false;
    state.remoteError = "";
    state.remoteUsed = false;

    const selSet = new Set();
    const rawSel = opts.selectedChatIds;
    if (rawSel && typeof rawSel[Symbol.iterator] === "function" && typeof rawSel !== "string") {
      for (const id of rawSel) {
        const s = String(id || "").trim();
        if (s) selSet.add(s);
      }
    }
    state.selectedIds = selSet;

    if (els.input) els.input.value = state.query;
    syncInputControls();
    syncArchivedToggleUI();
    syncFooterSelectionUI();
    syncWarnBanner();

    els.backdrop.classList.remove("hidden");
    els.backdrop.setAttribute("aria-hidden", "false");
    state.open = true;

    bindDocKeydown();
    refreshResults({ immediateRemote: Boolean(state.query.trim()) });

    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (state.open && els.input) {
          els.input.focus();
          if (state.query) els.input.select();
        }
      });
    } else if (els.input) {
      els.input.focus();
    }
  }

  function close() {
    if (!state.open) return;

    state.open = false;
    cancelPendingRemote();
    unbindDocKeydown();

    if (els.backdrop) {
      els.backdrop.classList.add("hidden");
      els.backdrop.setAttribute("aria-hidden", "true");
    }

    const onClose = state.opts?.onClose;
    const prevEl = state.prevFocusedEl;
    state.prevFocusedEl = null;

    if (typeof onClose === "function") {
      try {
        onClose();
      } catch (err) {
        console.error("[WorkbenchChatRefPicker] onClose error:", err);
      }
    }

    // Restore focus gently only if onClose didn't already move focus elsewhere
    if (
      prevEl &&
      typeof prevEl.focus === "function" &&
      prevEl.isConnected &&
      typeof document !== "undefined" &&
      (!document.activeElement ||
        document.activeElement === document.body ||
        els.backdrop?.contains(document.activeElement))
    ) {
      try {
        prevEl.focus();
      } catch {}
    }
  }

  function isOpen() {
    return Boolean(state.open && els.backdrop && !els.backdrop.classList.contains("hidden"));
  }

  const api = {
    open,
    close,
    isOpen,
    toChatRefAttachment,
    renderComposerChipHtml,
    renderMessageCardHtml,
  };

  if (typeof window !== "undefined") {
    window.WorkbenchChatRefPicker = api;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchChatRefPicker = api;
  }
})();
