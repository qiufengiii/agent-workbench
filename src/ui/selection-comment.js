/* ==========================================================================
   Agent Workbench — Selection Comment Module
   Text selection floating popover + per-draftKey editable composer comment list.
   Zero-dependency Vanilla JS IIFE exposed on window.WorkbenchSelectionComment.
   ========================================================================== */

(function () {
  "use strict";

  const DEFAULT_MIN_CHARS = 2;
  const DEFAULT_MAX_QUOTE_CHARS = 1600;
  const VIEWPORT_PAD = 12;
  const POPOVER_GAP = 8;
  const FLASH_DURATION_MS = 700;

  const ALLOWED_CONTENT_SELECTOR = [
    ".prose",
    ".gc-msg-body",
    ".gc-bubble",
    ".ar-msg-body",
    ".gc-worker-card-body",
    ".gc-worker-card-preview",
    ".gc-row",
  ].join(", ");

  const DISALLOWED_ANCESTOR_SELECTOR = [
    "textarea",
    "input",
    "select",
    "button",
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[contenteditable="plaintext-only"]',
    ".t3-composer-box",
    ".composer-dock",
    ".composer-container",
    ".auq-dock-host",
    ".sc-popover",
    "[data-t3-selection-comments]",
    ".modal-backdrop",
    '[role="dialog"]',
    ".popover-menu",
    ".gc-mention-popover",
    ".t3-slash-popover",
    ".t3-popover",
    ".gc-queue-popover",
    ".sidebar",
    ".gc-hover-actions",
    ".gc-msg-more-btn",
    ".gc-msg-head",
    ".gc-worker-card-head",
    ".md-code-head",
  ].join(", ");

  const SVG = {
    comment:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    quote:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5"/><path d="M19 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v6c0 2.5-1.5 4.2-4 5"/></svg>',
    edit:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>',
    close:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  };

  // ==================== Internal State ====================

  const draftCommentsByKey = new Map(); // draftKey -> CommentItem[]
  const editingIdByDraftKey = new Map(); // draftKey -> itemId currently in inline edit mode
  const boundStrips = new WeakSet();
  const flashTimers = new Map(); // itemId -> timerId

  let seqCounter = 0;
  let initialized = false;
  let globalOptions = {
    minChars: DEFAULT_MIN_CHARS,
    maxQuoteChars: DEFAULT_MAX_QUOTE_CHARS,
    focusComposerOnAdd: true,
    onDraftChange: null,
    showToast: null,
    getDraftKeyForPane: null,
  };

  let popoverEl = null;
  let popoverImeComposing = false;
  let inlineImeComposing = false;
  let selectionTimer = null;
  let suppressNextBlurCommit = false;
  let globalListeners = null;

  const popoverState = {
    open: false,
    mode: "bar", // "bar" | "input"
    draftKey: "",
    quote: "",
    author: "",
    msgId: "",
    rect: null, // { left, top, right, bottom, width, height }
    pane: null,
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

  function normalizeDraftKey(draftKey) {
    return String(draftKey ?? "").trim();
  }

  function normalizeQuoteText(rawText, maxChars = globalOptions.maxQuoteChars) {
    const cleaned = String(rawText ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/\u0000/g, "")
      .trim();
    if (!cleaned) return "";
    const limit = Number(maxChars) > 0 ? Number(maxChars) : DEFAULT_MAX_QUOTE_CHARS;
    if (cleaned.length <= limit) return cleaned;
    return `${cleaned.slice(0, limit).trimEnd()}…`;
  }

  function normalizeCommentText(rawText) {
    return String(rawText ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/\u0000/g, "")
      .trim();
  }

  function singleLinePreview(text, maxLen = 140) {
    const flat = String(text ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (flat.length <= maxLen) return flat;
    return `${flat.slice(0, maxLen).trimEnd()}…`;
  }

  function generateCommentId() {
    seqCounter += 1;
    return `sc_${Date.now().toString(36)}_${seqCounter}`;
  }

  function isImeEvent(ev, composingFlag) {
    return Boolean(ev?.isComposing || ev?.keyCode === 229 || composingFlag);
  }

  function cloneItem(item) {
    return {
      id: item.id,
      quote: item.quote,
      comment: item.comment,
      author: item.author || "",
      msgId: item.msgId || "",
      createdAt: item.createdAt,
    };
  }

  function computeStripSignature(draftKey, items, editingId) {
    if (!items.length) return `${draftKey}::empty`;
    const body = items
      .map((it) => `${it.id}|${it.quote}|${it.comment}|${it.author || ""}|${it.msgId || ""}`)
      .join(";;");
    return `${draftKey}::${editingId || ""}::${body}`;
  }

  function findByDataAttr(root, attrName, attrValue) {
    if (!root || typeof root.querySelectorAll !== "function") return null;
    const nodes = root.querySelectorAll(`[${attrName}]`);
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute(attrName) === attrValue) return nodes[i];
    }
    return null;
  }

  // ==================== Draft Store API ====================

  function getDraftComments(draftKey) {
    const key = normalizeDraftKey(draftKey);
    if (!key) return [];
    const list = draftCommentsByKey.get(key);
    return Array.isArray(list) ? list.map(cloneItem) : [];
  }

  function hasDraftComments(draftKey) {
    const key = normalizeDraftKey(draftKey);
    if (!key) return false;
    const list = draftCommentsByKey.get(key);
    return Boolean(Array.isArray(list) && list.length > 0);
  }

  function notifyDraftChange(draftKey) {
    if (typeof globalOptions.onDraftChange === "function") {
      try {
        globalOptions.onDraftChange(draftKey, getDraftComments(draftKey));
      } catch {}
    }
  }

  function findComposerBoxesForDraftKey(draftKey) {
    const out = [];
    if (typeof document === "undefined" || !draftKey) return out;
    const inputs = document.querySelectorAll("[data-composer-input]");
    for (let i = 0; i < inputs.length; i++) {
      const inp = inputs[i];
      if (inp.getAttribute("data-draft-key") !== draftKey) continue;
      const box = inp.closest ? inp.closest("[data-t3-box]") || inp.closest(".chat-pane") || inp.parentNode : null;
      if (box && !out.includes(box)) out.push(box);
    }
    return out;
  }

  function syncMatchingComposers(draftKey, { flashId = "", fallbackPane = null } = {}) {
    const boxes = findComposerBoxesForDraftKey(draftKey);
    if (boxes.length) {
      for (let i = 0; i < boxes.length; i++) {
        syncComposerComments(boxes[i], draftKey, { flashId, force: true });
      }
      return boxes;
    }
    if (fallbackPane) {
      syncComposerComments(fallbackPane, draftKey, { flashId, force: true });
      return [fallbackPane];
    }
    return [];
  }

  function addDraftComment(draftKey, entry = {}, { fallbackPane = null } = {}) {
    const key = normalizeDraftKey(draftKey);
    const quote = normalizeQuoteText(entry?.quote);
    if (!key || !quote) return null;

    const item = {
      id: String(entry?.id || "").trim() || generateCommentId(),
      quote,
      comment: normalizeCommentText(entry?.comment ?? ""),
      author: String(entry?.author ?? "").trim(),
      msgId: String(entry?.msgId ?? "").trim(),
      createdAt: Number(entry?.createdAt) || Date.now(),
    };

    let list = draftCommentsByKey.get(key);
    if (!list) {
      list = [];
      draftCommentsByKey.set(key, list);
    }
    list.push(item);

    syncMatchingComposers(key, { flashId: item.id, fallbackPane });
    notifyDraftChange(key);
    return cloneItem(item);
  }

  function updateDraftComment(draftKey, id, nextComment) {
    const key = normalizeDraftKey(draftKey);
    const targetId = String(id ?? "").trim();
    if (!key || !targetId) return null;
    const list = draftCommentsByKey.get(key);
    if (!list || !list.length) return null;
    const item = list.find((it) => it.id === targetId);
    if (!item) return null;

    item.comment = normalizeCommentText(nextComment);
    if (editingIdByDraftKey.get(key) === targetId) {
      editingIdByDraftKey.delete(key);
    }

    syncMatchingComposers(key);
    notifyDraftChange(key);
    return cloneItem(item);
  }

  function removeDraftComment(draftKey, id) {
    const key = normalizeDraftKey(draftKey);
    const targetId = String(id ?? "").trim();
    if (!key || !targetId) return false;
    const list = draftCommentsByKey.get(key);
    if (!list || !list.length) return false;
    const idx = list.findIndex((it) => it.id === targetId);
    if (idx < 0) return false;

    list.splice(idx, 1);
    if (!list.length) {
      draftCommentsByKey.delete(key);
    }
    if (editingIdByDraftKey.get(key) === targetId) {
      editingIdByDraftKey.delete(key);
    }

    syncMatchingComposers(key);
    notifyDraftChange(key);
    return true;
  }

  function setDraftComments(draftKey, items = []) {
    const key = normalizeDraftKey(draftKey);
    if (!key) return [];
    const normalized = [];
    if (Array.isArray(items)) {
      for (let i = 0; i < items.length; i++) {
        const raw = items[i];
        const quote = normalizeQuoteText(raw?.quote);
        if (!quote) continue;
        normalized.push({
          id: String(raw?.id || "").trim() || generateCommentId(),
          quote,
          comment: normalizeCommentText(raw?.comment ?? ""),
          author: String(raw?.author ?? "").trim(),
          msgId: String(raw?.msgId ?? "").trim(),
          createdAt: Number(raw?.createdAt) || Date.now(),
        });
      }
    }
    editingIdByDraftKey.delete(key);
    if (normalized.length) {
      draftCommentsByKey.set(key, normalized);
    } else {
      draftCommentsByKey.delete(key);
    }
    syncMatchingComposers(key);
    notifyDraftChange(key);
    return normalized.map(cloneItem);
  }

  function clearDraftComments(draftKey) {
    const key = normalizeDraftKey(draftKey);
    if (!key) return;
    const had = draftCommentsByKey.has(key);
    draftCommentsByKey.delete(key);
    editingIdByDraftKey.delete(key);
    syncMatchingComposers(key);
    if (had) notifyDraftChange(key);
  }

  // ==================== Message Formatting & Send Consumption ====================

  function formatSingleQuoteBlock(quote) {
    const clean = normalizeQuoteText(quote);
    if (!clean) return "";
    const lines = clean.split("\n").map((l) => l.trimEnd());
    if (lines.length === 1) {
      return `> 「${lines[0]}」`;
    }
    return lines
      .map((line, idx) => {
        if (idx === 0) return `> 「${line}`;
        if (idx === lines.length - 1) return `> ${line}」`;
        return `> ${line}`;
      })
      .join("\n");
  }

  function formatCommentsForMessage(comments, mainText = "") {
    const list = Array.isArray(comments) ? comments : [];
    const blocks = [];

    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (!item || typeof item !== "object") continue;
      const quoteBlock = formatSingleQuoteBlock(item.quote);
      if (!quoteBlock) continue;
      const comment = normalizeCommentText(item.comment ?? "");
      if (comment) {
        blocks.push(`${quoteBlock}\n评论：${comment}`);
      } else {
        blocks.push(quoteBlock);
      }
    }

    const cleanMain = String(mainText ?? "").replace(/\r\n?/g, "\n").trim();
    if (!blocks.length) return cleanMain;
    if (!cleanMain) return blocks.join("\n\n");
    return `${blocks.join("\n\n")}\n\n${cleanMain}`;
  }

  function flushActiveInlineEditForDraft(draftKey, { silent = false } = {}) {
    const key = normalizeDraftKey(draftKey);
    if (!key || typeof document === "undefined") return;
    const activeEditId = editingIdByDraftKey.get(key);
    if (!activeEditId) return;
    const boxes = findComposerBoxesForDraftKey(key);
    for (let i = 0; i < boxes.length; i++) {
      const editorInput = findByDataAttr(boxes[i], "data-sc-edit-input", activeEditId);
      if (editorInput) {
        const list = draftCommentsByKey.get(key);
        const item = list?.find((it) => it.id === activeEditId);
        if (item) {
          const nextVal = normalizeCommentText(editorInput.value);
          const changed = item.comment !== nextVal;
          item.comment = nextVal;
          editingIdByDraftKey.delete(key);
          if (changed && !silent) notifyDraftChange(key);
          return;
        }
      }
    }
    editingIdByDraftKey.delete(key);
  }

  function consumeDraftCommentsForSend(draftKey, mainText = "") {
    const key = normalizeDraftKey(draftKey);
    if (!key) return formatCommentsForMessage([], mainText);
    flushActiveInlineEditForDraft(key, { silent: true });
    const items = getDraftComments(key);
    const formatted = formatCommentsForMessage(items, mainText);
    if (items.length) {
      clearDraftComments(key);
    }
    return formatted;
  }

  // ==================== Composer Inline Comments Rendering & Interaction ====================

  function renderComposerCommentsHtml(draftKey, { editingId = "", flashId = "" } = {}) {
    const key = normalizeDraftKey(draftKey);
    const list = draftCommentsByKey.get(key);
    if (!list || !list.length) return "";
    const activeEditId = editingId || editingIdByDraftKey.get(key) || "";

    return list
      .map((item) => {
        const isEditing = activeEditId === item.id;
        const isFlash = flashId === item.id;
        const quotePreview = singleLinePreview(item.quote, 120);
        const authorHtml = item.author
          ? `<span class="sc-item-author" title="来自 ${escapeHtml(item.author)}">${escapeHtml(item.author)}</span>`
          : "";

        const bodyHtml = isEditing
          ? `<div class="sc-item-editor" data-sc-editor="${escapeHtml(item.id)}">
               <textarea
                 class="sc-edit-input"
                 data-sc-edit-input="${escapeHtml(item.id)}"
                 rows="1"
                 placeholder="输入评论内容…"
                 aria-label="编辑评论内容"
               >${escapeHtml(item.comment)}</textarea>
               <div class="sc-edit-actions">
                 <button type="button" class="sc-mini-btn" data-sc-edit-cancel="${escapeHtml(item.id)}">取消</button>
                 <button type="button" class="sc-mini-btn sc-mini-btn-primary" data-sc-edit-save="${escapeHtml(item.id)}">保存</button>
               </div>
             </div>`
          : `<div
               class="sc-item-comment-wrap"
               data-sc-start-edit="${escapeHtml(item.id)}"
               role="button"
               tabindex="0"
               title="点击编辑评论"
             >
               <span class="sc-item-comment${item.comment ? "" : " is-empty"}">${
                 item.comment ? escapeHtml(item.comment) : "点击添加评论…"
               }</span>
             </div>`;

        return `
          <div
            class="sc-item${isEditing ? " is-editing" : ""}${isFlash ? " is-just-added" : ""}"
            data-sc-item-id="${escapeHtml(item.id)}"
          >
            <div class="sc-item-head">
              <span class="sc-item-quote-icon" aria-hidden="true">${SVG.quote}</span>
              <span class="sc-item-quote" title="${escapeHtml(item.quote)}">${escapeHtml(quotePreview)}</span>
              ${authorHtml}
              <div class="sc-item-actions">
                ${
                  isEditing
                    ? ""
                    : `<button type="button" class="sc-icon-btn" data-sc-edit="${escapeHtml(item.id)}" title="编辑评论" aria-label="编辑评论">${SVG.edit}</button>`
                }
                <button type="button" class="sc-icon-btn sc-icon-btn-remove" data-sc-remove="${escapeHtml(item.id)}" title="删除评论" aria-label="删除评论">${SVG.close}</button>
              </div>
            </div>
            ${bodyHtml}
          </div>`;
      })
      .join("");
  }

  function autoResizeEditTextarea(el) {
    if (!el || !el.style) return;
    el.style.height = "auto";
    const sh = Number(el.scrollHeight || 0);
    if (sh > 0) {
      el.style.height = `${Math.min(120, Math.max(24, sh))}px`;
    }
  }

  function resolveStripHost(container, createIfMissing) {
    if (!container) return null;
    let strip =
      container.matches && container.matches("[data-t3-selection-comments]")
        ? container
        : container.querySelector
          ? container.querySelector("[data-t3-selection-comments]")
          : null;
    if (strip || !createIfMissing) return strip;

    const box =
      container.matches && container.matches("[data-t3-box]")
        ? container
        : container.querySelector
          ? container.querySelector("[data-t3-box]") || container.querySelector(".t3-composer-box")
          : null;
    if (!box || typeof document === "undefined") return null;

    strip = document.createElement("div");
    strip.className = "sc-composer-strip hidden";
    strip.setAttribute("data-t3-selection-comments", "");

    const textareaWrap = box.querySelector ? box.querySelector("[data-t3-textarea-wrap]") : null;
    if (textareaWrap && textareaWrap.parentNode === box && typeof box.insertBefore === "function") {
      box.insertBefore(strip, textareaWrap);
    } else {
      const attachStrip = box.querySelector ? box.querySelector("[data-t3-attach-strip]") : null;
      if (attachStrip && attachStrip.parentNode === box && typeof box.insertBefore === "function") {
        box.insertBefore(strip, attachStrip.nextSibling || null);
      } else if (typeof box.appendChild === "function") {
        box.appendChild(strip);
      }
    }
    return strip;
  }

  function enterInlineEdit(strip, draftKey, itemId) {
    const key = normalizeDraftKey(draftKey);
    const id = String(itemId ?? "").trim();
    if (!key || !id) return;
    const list = draftCommentsByKey.get(key);
    if (!list || !list.some((it) => it.id === id)) return;
    const prevEditId = editingIdByDraftKey.get(key);
    if (prevEditId && prevEditId !== id) {
      // Commit previous active edit cleanly before switching to another item
      const prevInp = findByDataAttr(strip, "data-sc-edit-input", prevEditId);
      if (prevInp) {
        const prevItem = list.find((it) => it.id === prevEditId);
        if (prevItem) {
          const nextVal = normalizeCommentText(prevInp.value);
          if (prevItem.comment !== nextVal) {
            prevItem.comment = nextVal;
            notifyDraftChange(key);
          }
        }
      }
    }
    editingIdByDraftKey.set(key, id);
    syncComposerComments(strip, key, { force: true, focusEditId: id });
  }

  function cancelInlineEdit(strip, draftKey) {
    const key = normalizeDraftKey(draftKey);
    if (!key) return;
    editingIdByDraftKey.delete(key);
    syncComposerComments(strip, key, { force: true });
  }

  function bindStripEvents(strip) {
    if (!strip || boundStrips.has(strip)) return;
    boundStrips.add(strip);

    strip.addEventListener("mousedown", (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      if (
        target.closest(
          "[data-sc-edit-cancel], [data-sc-edit-save], [data-sc-remove], [data-sc-edit], [data-sc-start-edit]",
        )
      ) {
        // Prevent premature blur-rebuild from detaching the clicked button before click fires
        ev.preventDefault();
      }
    });

    strip.addEventListener("click", (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      const draftKey = normalizeDraftKey(strip.getAttribute("data-draft-key") || strip.dataset?.draftKey || "");
      if (!draftKey) return;

      const removeBtn = target.closest("[data-sc-remove]");
      if (removeBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        suppressNextBlurCommit = false;
        removeDraftComment(draftKey, removeBtn.getAttribute("data-sc-remove"));
        return;
      }

      const cancelBtn = target.closest("[data-sc-edit-cancel]");
      if (cancelBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        suppressNextBlurCommit = false;
        cancelInlineEdit(strip, draftKey);
        return;
      }

      const saveBtn = target.closest("[data-sc-edit-save]");
      if (saveBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        suppressNextBlurCommit = false;
        const id = saveBtn.getAttribute("data-sc-edit-save");
        const inp = findByDataAttr(strip, "data-sc-edit-input", id);
        updateDraftComment(draftKey, id, inp ? inp.value : "");
        return;
      }

      const editBtn = target.closest("[data-sc-edit]");
      if (editBtn) {
        ev.preventDefault();
        ev.stopPropagation();
        enterInlineEdit(strip, draftKey, editBtn.getAttribute("data-sc-edit"));
        return;
      }

      const startEditEl = target.closest("[data-sc-start-edit]");
      if (startEditEl) {
        ev.preventDefault();
        ev.stopPropagation();
        enterInlineEdit(strip, draftKey, startEditEl.getAttribute("data-sc-start-edit"));
      }
    });

    strip.addEventListener("compositionstart", (ev) => {
      if (ev.target?.matches?.("[data-sc-edit-input]")) {
        inlineImeComposing = true;
      }
    });

    strip.addEventListener("compositionend", (ev) => {
      if (ev.target?.matches?.("[data-sc-edit-input]")) {
        inlineImeComposing = false;
      }
    });

    strip.addEventListener("input", (ev) => {
      if (ev.target?.matches?.("[data-sc-edit-input]")) {
        autoResizeEditTextarea(ev.target);
      }
    });

    strip.addEventListener("keydown", (ev) => {
      const target = ev.target;
      if (!target) return;
      const draftKey = normalizeDraftKey(strip.getAttribute("data-draft-key") || strip.dataset?.draftKey || "");
      if (!draftKey) return;

      if (target.matches && target.matches("[data-sc-edit-input]")) {
        const id = target.getAttribute("data-sc-edit-input");
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          suppressNextBlurCommit = true;
          cancelInlineEdit(strip, draftKey);
          suppressNextBlurCommit = false;
          return;
        }
        if (ev.key === "Enter" && !ev.shiftKey) {
          if (isImeEvent(ev, inlineImeComposing)) return;
          ev.preventDefault();
          ev.stopPropagation();
          suppressNextBlurCommit = true;
          updateDraftComment(draftKey, id, target.value);
          suppressNextBlurCommit = false;
          return;
        }
        return;
      }

      if (target.matches && target.matches("[data-sc-start-edit]")) {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          enterInlineEdit(strip, draftKey, target.getAttribute("data-sc-start-edit"));
        }
      }
    });

    const handleEditBlur = (ev) => {
      const target = ev.target;
      if (!target || !target.matches || !target.matches("[data-sc-edit-input]")) return;
      if (suppressNextBlurCommit) {
        suppressNextBlurCommit = false;
        return;
      }
      const related = ev.relatedTarget;
      if (related && typeof related.closest === "function") {
        if (related.closest("[data-sc-edit-cancel], [data-sc-edit-save], [data-sc-remove]")) {
          return;
        }
      }
      const draftKey = normalizeDraftKey(strip.getAttribute("data-draft-key") || strip.dataset?.draftKey || "");
      const id = target.getAttribute("data-sc-edit-input");
      if (!draftKey || !id) return;
      if (editingIdByDraftKey.get(draftKey) !== id) return;
      updateDraftComment(draftKey, id, target.value);
    };

    strip.addEventListener("focusout", handleEditBlur, true);
    strip.addEventListener("blur", handleEditBlur, true);
  }

  function scheduleClearFlash(strip, itemId) {
    if (!itemId) return;
    if (flashTimers.has(itemId)) {
      clearTimeout(flashTimers.get(itemId));
      flashTimers.delete(itemId);
    }
    const timer = setTimeout(() => {
      flashTimers.delete(itemId);
      const row = findByDataAttr(strip, "data-sc-item-id", itemId);
      if (row) row.classList.remove("is-just-added");
    }, FLASH_DURATION_MS);
    flashTimers.set(itemId, timer);
  }

  function syncComposerComments(container, draftKey, { flashId = "", force = false, focusEditId = "" } = {}) {
    const key = normalizeDraftKey(draftKey);
    const items = key ? draftCommentsByKey.get(key) || [] : [];
    const strip = resolveStripHost(container, items.length > 0);
    if (!strip) return false;

    bindStripEvents(strip);
    strip.setAttribute("data-draft-key", key);

    if (!items.length) {
      strip.classList.add("hidden");
      if (strip.innerHTML) strip.innerHTML = "";
      if (strip.dataset) strip.dataset.scSig = "";
      return true;
    }

    const editingId = editingIdByDraftKey.get(key) || "";
    const sig = computeStripSignature(key, items, editingId);
    if (!force && !flashId && !focusEditId && strip.dataset?.scSig === sig && !strip.classList.contains("hidden")) {
      return false;
    }

    strip.classList.remove("hidden");
    strip.innerHTML = renderComposerCommentsHtml(key, { editingId, flashId });
    if (strip.dataset) strip.dataset.scSig = sig;

    if (flashId) {
      const addedEl = findByDataAttr(strip, "data-sc-item-id", flashId);
      if (addedEl && typeof addedEl.scrollIntoView === "function") {
        try {
          addedEl.scrollIntoView({ block: "nearest" });
        } catch {}
      }
      scheduleClearFlash(strip, flashId);
    }

    if (focusEditId) {
      const inp = findByDataAttr(strip, "data-sc-edit-input", focusEditId);
      if (inp) {
        autoResizeEditTextarea(inp);
        if (typeof inp.focus === "function") inp.focus();
        const len = String(inp.value || "").length;
        if (typeof inp.setSelectionRange === "function") {
          try {
            inp.setSelectionRange(len, len);
          } catch {}
        }
      }
    }

    return true;
  }

  // ==================== Selection Validation & Context Extraction ====================

  function toElement(node) {
    if (!node) return null;
    if (node.nodeType === 1) return node;
    return node.parentNode && node.parentNode.nodeType === 1 ? node.parentNode : null;
  }

  function isElementDisallowed(el) {
    if (!el || typeof el.closest !== "function") return true;
    if (el.isContentEditable) return true;
    return Boolean(el.closest(DISALLOWED_ANCESTOR_SELECTOR));
  }

  function extractDraftKeyFromPane(pane, el) {
    if (typeof globalOptions.getDraftKeyForPane === "function") {
      try {
        const customKey = normalizeDraftKey(globalOptions.getDraftKeyForPane(pane, el));
        if (customKey) return customKey;
      } catch {}
    }
    if (pane && typeof pane.querySelector === "function") {
      const inp = pane.querySelector("[data-composer-input]");
      const attrKey = normalizeDraftKey(inp?.getAttribute?.("data-draft-key"));
      if (attrKey) return attrKey;
    }
    const timelineEl = el?.closest?.("[data-timeline-key]");
    const timelineKey = normalizeDraftKey(timelineEl?.getAttribute?.("data-timeline-key"));
    if (timelineKey) {
      // Only use timeline key fallback if a matching composer exists in the pane
      if (!pane || pane.querySelector?.("[data-composer-input]")) {
        return timelineKey;
      }
    }
    return "";
  }

  function extractMessageMeta(el) {
    const row = el?.closest?.(".gc-row, [data-msg-id], [data-audit-id]") || null;
    if (!row) return { author: "", msgId: "" };

    const msgId = String(row.getAttribute?.("data-msg-id") || row.getAttribute?.("data-audit-id") || "").trim();
    let author = "";

    const directSender = row.querySelector?.(".gc-sender-name")?.textContent?.trim();
    if (directSender) {
      author = directSender;
    } else if (row.classList?.contains?.("gc-row-owner") || row.classList?.contains?.("is-owner")) {
      author = "我";
    } else {
      const quoteAuthor = row.querySelector?.("[data-quote-author]")?.getAttribute?.("data-quote-author")?.trim();
      if (quoteAuthor) {
        author = quoteAuthor;
      } else if (row.classList?.contains?.("gc-grouped")) {
        // Walk previous sibling rows within the same compact sender group
        let prev = row.previousElementSibling;
        let steps = 0;
        while (prev && steps < 12) {
          const prevSender = prev.querySelector?.(".gc-sender-name")?.textContent?.trim();
          if (prevSender) {
            author = prevSender;
            break;
          }
          if (!prev.classList?.contains?.("gc-grouped")) break;
          prev = prev.previousElementSibling;
          steps += 1;
        }
      }
    }

    return { author, msgId };
  }

  function getSelectionRect(range) {
    if (!range) return null;
    let rect = typeof range.getBoundingClientRect === "function" ? range.getBoundingClientRect() : null;
    if ((!rect || (rect.width === 0 && rect.height === 0)) && typeof range.getClientRects === "function") {
      const rects = range.getClientRects();
      if (rects && rects.length > 0) rect = rects[0];
    }
    if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0)) {
      return null;
    }
    return {
      left: Number(rect.left) || 0,
      top: Number(rect.top) || 0,
      right: Number(rect.right) || (Number(rect.left) || 0) + (Number(rect.width) || 0),
      bottom: Number(rect.bottom) || (Number(rect.top) || 0) + (Number(rect.height) || 0),
      width: Number(rect.width) || 0,
      height: Number(rect.height) || 0,
    };
  }

  function inspectSelection(selection) {
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;

    const minChars = Math.max(1, Number(globalOptions.minChars) || DEFAULT_MIN_CHARS);
    const quote = normalizeQuoteText(selection.toString());
    if (quote.length < minChars) return null;

    let range;
    try {
      range = selection.getRangeAt(0);
    } catch {
      return null;
    }
    if (!range) return null;

    const startEl = toElement(range.startContainer || selection.anchorNode);
    const endEl = toElement(range.endContainer || selection.focusNode);
    const commonEl = toElement(range.commonAncestorContainer) || startEl;
    if (!startEl || !endEl || !commonEl) return null;

    // Reject disallowed regions (inputs, buttons, composer, modals, popovers, message headers)
    if (isElementDisallowed(startEl) || isElementDisallowed(endEl) || isElementDisallowed(commonEl)) {
      return null;
    }

    // Must be inside a chat message scroll container
    const startScroll = startEl.closest(".chat-scroll");
    const endScroll = endEl.closest(".chat-scroll");
    if (!startScroll || !endScroll || startScroll !== endScroll) return null;

    // Must be inside recognized chat message content containers
    const startContent = startEl.closest(ALLOWED_CONTENT_SELECTOR);
    const endContent = endEl.closest(ALLOWED_CONTENT_SELECTOR);
    if (!startContent || !endContent) return null;

    const pane = startScroll.closest(".wb-role-msg-view") || startScroll.closest(".chat-pane") || startScroll.closest(".pane-slot");
    const draftKey = extractDraftKeyFromPane(pane, startEl);
    if (!draftKey) return null;

    const rect = getSelectionRect(range);
    if (!rect) return null;

    const { author, msgId } = extractMessageMeta(startEl);

    return {
      draftKey,
      quote,
      author,
      msgId,
      rect,
      pane,
    };
  }

  // ==================== Floating Popover Rendering & Positioning ====================

  function ensurePopoverElement() {
    if (popoverEl && popoverEl.isConnected) return popoverEl;
    if (typeof document === "undefined" || !document.body) return null;

    popoverEl = document.createElement("div");
    popoverEl.className = "sc-popover hidden";
    popoverEl.setAttribute("data-sc-popover", "");
    popoverEl.setAttribute("role", "dialog");
    popoverEl.setAttribute("aria-label", "划词评论");
    document.body.appendChild(popoverEl);

    popoverEl.addEventListener("mousedown", (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      // Preserve text selection while clicking bar buttons
      if (target.closest("[data-sc-action]") && popoverState.mode === "bar") {
        ev.preventDefault();
      }
    });

    popoverEl.addEventListener("click", (ev) => {
      const target = ev.target;
      if (!target || typeof target.closest !== "function") return;
      const btn = target.closest("[data-sc-action]");
      if (!btn || btn.disabled) return;
      const action = btn.getAttribute("data-sc-action");
      ev.preventDefault();
      ev.stopPropagation();

      if (action === "open-input") {
        openPopoverInputMode();
      } else if (action === "quick-quote") {
        commitPopoverComment("");
      } else if (action === "cancel") {
        hidePopover();
      } else if (action === "submit") {
        const inp = popoverEl.querySelector("[data-sc-input]");
        commitPopoverComment(inp ? inp.value : "");
      }
    });

    popoverEl.addEventListener("compositionstart", (ev) => {
      if (ev.target?.matches?.("[data-sc-input]")) {
        popoverImeComposing = true;
      }
    });

    popoverEl.addEventListener("compositionend", (ev) => {
      if (ev.target?.matches?.("[data-sc-input]")) {
        popoverImeComposing = false;
      }
    });

    popoverEl.addEventListener("input", (ev) => {
      const target = ev.target;
      if (!target || !target.matches || !target.matches("[data-sc-input]")) return;
      autoResizeEditTextarea(target);
      const submitBtn = popoverEl.querySelector('[data-sc-action="submit"]');
      if (submitBtn) {
        submitBtn.disabled = normalizeCommentText(target.value).length === 0;
      }
      positionPopover();
    });

    popoverEl.addEventListener("keydown", (ev) => {
      const target = ev.target;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        hidePopover();
        return;
      }
      if (target && target.matches && target.matches("[data-sc-input]")) {
        if (ev.key === "Enter" && !ev.shiftKey) {
          if (isImeEvent(ev, popoverImeComposing)) return;
          ev.preventDefault();
          ev.stopPropagation();
          const trimmed = normalizeCommentText(target.value);
          if (!trimmed) return;
          commitPopoverComment(trimmed);
        }
      }
    });

    return popoverEl;
  }

  function renderPopoverContent() {
    const el = ensurePopoverElement();
    if (!el) return;

    el.classList.remove("hidden", "is-bar-mode", "is-input-mode");
    el.setAttribute("data-sc-mode", popoverState.mode);

    if (popoverState.mode === "bar") {
      el.classList.add("is-bar-mode");
      el.innerHTML = `
        <div class="sc-bar" role="toolbar" aria-label="划词操作">
          <button type="button" class="sc-bar-btn sc-bar-btn-primary" data-sc-action="open-input" title="为选中内容添加评论">
            ${SVG.comment}
            <span>评论</span>
          </button>
          <span class="sc-bar-sep" aria-hidden="true"></span>
          <button type="button" class="sc-bar-btn" data-sc-action="quick-quote" title="直接引用到输入框">
            ${SVG.quote}
            <span>引用</span>
          </button>
        </div>`;
      return;
    }

    el.classList.add("is-input-mode");
    const preview = singleLinePreview(popoverState.quote, 100);
    const authorHtml = popoverState.author
      ? `<span class="sc-pop-author">${escapeHtml(popoverState.author)}</span>`
      : "";

    el.innerHTML = `
      <div class="sc-pop-card">
        <div class="sc-pop-quote-row">
          <span class="sc-pop-quote-icon" aria-hidden="true">${SVG.quote}</span>
          <span class="sc-pop-quote-text" title="${escapeHtml(popoverState.quote)}">${escapeHtml(preview)}</span>
          ${authorHtml}
        </div>
        <textarea
          class="sc-pop-textarea"
          data-sc-input
          rows="2"
          placeholder="输入评论内容…"
          aria-label="评论内容"
        ></textarea>
        <div class="sc-pop-footer">
          <button type="button" class="sc-btn-text" data-sc-action="cancel">取消</button>
          <button type="button" class="sc-btn-primary" data-sc-action="submit" disabled title="添加到输入框 (Enter)">添加到输入框</button>
        </div>
      </div>`;
  }

  function positionPopover() {
    if (!popoverEl || !popoverState.open || !popoverState.rect) return;
    const rect = popoverState.rect;
    const vw = typeof window !== "undefined" && Number(window.innerWidth) > 0 ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" && Number(window.innerHeight) > 0 ? window.innerHeight : 800;

    const boxRect = typeof popoverEl.getBoundingClientRect === "function" ? popoverEl.getBoundingClientRect() : null;
    const estWidth =
      (boxRect && boxRect.width > 0 ? boxRect.width : popoverEl.offsetWidth) ||
      (popoverState.mode === "input" ? 340 : 148);
    const estHeight =
      (boxRect && boxRect.height > 0 ? boxRect.height : popoverEl.offsetHeight) ||
      (popoverState.mode === "input" ? 136 : 36);

    const anchorCenterX = rect.left + rect.width / 2;
    let left = anchorCenterX - estWidth / 2;
    const maxLeft = Math.max(VIEWPORT_PAD, vw - estWidth - VIEWPORT_PAD);
    left = Math.min(Math.max(VIEWPORT_PAD, left), maxLeft);

    let top = rect.top - estHeight - POPOVER_GAP;
    let placedBelow = false;
    if (top < VIEWPORT_PAD) {
      top = rect.bottom + POPOVER_GAP;
      placedBelow = true;
    }
    const maxTop = Math.max(VIEWPORT_PAD, vh - estHeight - VIEWPORT_PAD);
    top = Math.min(Math.max(VIEWPORT_PAD, top), maxTop);

    popoverEl.classList.toggle("is-below", placedBelow);
    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
  }

  function showPopoverForSelection(info) {
    popoverState.open = true;
    popoverState.mode = "bar";
    popoverState.draftKey = info.draftKey;
    popoverState.quote = info.quote;
    popoverState.author = info.author || "";
    popoverState.msgId = info.msgId || "";
    popoverState.rect = info.rect;
    popoverState.pane = info.pane || null;

    renderPopoverContent();
    positionPopover();
  }

  function openPopoverInputMode() {
    if (!popoverState.open) return;
    popoverState.mode = "input";
    popoverImeComposing = false;
    renderPopoverContent();
    positionPopover();

    const inp = popoverEl?.querySelector?.("[data-sc-input]");
    if (inp && typeof inp.focus === "function") {
      inp.focus();
    }
  }

  function clearBrowserSelection() {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return;
    try {
      const sel = window.getSelection();
      if (sel && typeof sel.removeAllRanges === "function") {
        sel.removeAllRanges();
      }
    } catch {}
  }

  function focusComposerForDraft(draftKey, fallbackPane) {
    if (globalOptions.focusComposerOnAdd === false) return;
    if (typeof document === "undefined") return;
    let targetInput = null;
    if (fallbackPane && typeof fallbackPane.querySelector === "function") {
      const candidate = fallbackPane.querySelector("[data-composer-input]");
      if (candidate && candidate.getAttribute("data-draft-key") === draftKey) {
        targetInput = candidate;
      }
    }
    if (!targetInput) {
      const inputs = document.querySelectorAll("[data-composer-input]");
      for (let i = 0; i < inputs.length; i++) {
        if (inputs[i].getAttribute("data-draft-key") === draftKey) {
          targetInput = inputs[i];
          break;
        }
      }
    }
    if (targetInput && typeof targetInput.focus === "function") {
      targetInput.focus();
    }
  }

  function commitPopoverComment(rawComment) {
    if (!popoverState.open || !popoverState.draftKey || !popoverState.quote) {
      hidePopover();
      return null;
    }
    const draftKey = popoverState.draftKey;
    const pane = popoverState.pane;
    const created = addDraftComment(
      draftKey,
      {
        quote: popoverState.quote,
        comment: rawComment,
        author: popoverState.author,
        msgId: popoverState.msgId,
      },
      { fallbackPane: pane },
    );
    hidePopover();
    clearBrowserSelection();
    if (created) {
      focusComposerForDraft(draftKey, pane);
    }
    return created;
  }

  function hidePopover() {
    popoverState.open = false;
    popoverState.mode = "bar";
    popoverState.draftKey = "";
    popoverState.quote = "";
    popoverState.author = "";
    popoverState.msgId = "";
    popoverState.rect = null;
    popoverState.pane = null;
    popoverImeComposing = false;
    if (popoverEl) {
      popoverEl.classList.add("hidden");
      popoverEl.classList.remove("is-bar-mode", "is-input-mode", "is-below");
      popoverEl.innerHTML = "";
    }
  }

  // ==================== Global Selection Event Handling ====================

  function evaluateCurrentSelection() {
    if (popoverState.open && popoverState.mode === "input") return;
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return;
    const sel = window.getSelection();
    const info = inspectSelection(sel);
    if (!info) {
      if (popoverState.open && popoverState.mode === "bar") {
        hidePopover();
      }
      return;
    }
    showPopoverForSelection(info);
  }

  function scheduleSelectionEvaluation(delayMs = 10) {
    if (selectionTimer) {
      clearTimeout(selectionTimer);
      selectionTimer = null;
    }
    selectionTimer = setTimeout(() => {
      selectionTimer = null;
      evaluateCurrentSelection();
    }, delayMs);
  }

  function init(options = {}) {
    globalOptions = {
      ...globalOptions,
      ...(options && typeof options === "object" ? options : {}),
    };

    if (initialized || typeof document === "undefined" || typeof window === "undefined") {
      return api;
    }
    initialized = true;

    const onMouseUp = (ev) => {
      if (popoverEl && ev?.target && popoverEl.contains(ev.target)) return;
      scheduleSelectionEvaluation(10);
    };

    const onTouchEnd = (ev) => {
      if (popoverEl && ev?.target && popoverEl.contains(ev.target)) return;
      scheduleSelectionEvaluation(80);
    };

    const onKeyUp = (ev) => {
      if (popoverState.open && popoverState.mode === "input") return;
      if (ev?.shiftKey || (ev?.key && (ev.key.startsWith("Arrow") || ev.key === "Home" || ev.key === "End"))) {
        scheduleSelectionEvaluation(10);
      }
    };

    const onSelectionChange = () => {
      if (!popoverState.open || popoverState.mode === "input") return;
      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || normalizeQuoteText(sel.toString()).length < (Number(globalOptions.minChars) || DEFAULT_MIN_CHARS)) {
        hidePopover();
      }
    };

    const onMouseDown = (ev) => {
      if (!popoverState.open) return;
      if (popoverEl && ev?.target && popoverEl.contains(ev.target)) return;
      hidePopover();
    };

    const onScroll = (ev) => {
      if (!popoverState.open) return;
      if (popoverEl && ev?.target && popoverEl.contains(ev.target)) return;
      if (popoverState.mode === "bar") {
        hidePopover();
      }
    };

    const onKeyDown = (ev) => {
      if (!popoverState.open) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        hidePopover();
      }
    };

    const onResize = () => {
      if (!popoverState.open) return;
      if (popoverState.mode === "bar") hidePopover();
      else positionPopover();
    };

    document.addEventListener("mouseup", onMouseUp, true);
    document.addEventListener("touchend", onTouchEnd, true);
    document.addEventListener("keyup", onKeyUp, true);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mousedown", onMouseDown, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onResize);

    globalListeners = {
      onMouseUp,
      onTouchEnd,
      onKeyUp,
      onSelectionChange,
      onMouseDown,
      onScroll,
      onKeyDown,
      onResize,
    };

    return api;
  }

  function destroy() {
    if (selectionTimer) {
      clearTimeout(selectionTimer);
      selectionTimer = null;
    }
    for (const timer of flashTimers.values()) {
      clearTimeout(timer);
    }
    flashTimers.clear();
    hidePopover();
    if (popoverEl && popoverEl.parentNode) {
      popoverEl.remove();
    }
    popoverEl = null;

    if (initialized && globalListeners && typeof document !== "undefined" && typeof window !== "undefined") {
      document.removeEventListener("mouseup", globalListeners.onMouseUp, true);
      document.removeEventListener("touchend", globalListeners.onTouchEnd, true);
      document.removeEventListener("keyup", globalListeners.onKeyUp, true);
      document.removeEventListener("selectionchange", globalListeners.onSelectionChange);
      document.removeEventListener("mousedown", globalListeners.onMouseDown, true);
      document.removeEventListener("scroll", globalListeners.onScroll, true);
      document.removeEventListener("keydown", globalListeners.onKeyDown, true);
      window.removeEventListener("resize", globalListeners.onResize);
    }
    globalListeners = null;
    initialized = false;
  }

  // ==================== Export Public API ====================

  const api = {
    init,
    destroy,
    getDraftComments,
    hasDraftComments,
    addDraftComment,
    updateDraftComment,
    removeDraftComment,
    setDraftComments,
    clearDraftComments,
    formatCommentsForMessage,
    consumeDraftCommentsForSend,
    renderComposerCommentsHtml,
    syncComposerComments,
    hidePopover,
    _internal: {
      inspectSelection,
      evaluateCurrentSelection,
      extractMessageMeta,
      extractDraftKeyFromPane,
      formatSingleQuoteBlock,
      singleLinePreview,
      normalizeQuoteText,
      normalizeCommentText,
      isImeEvent,
      popoverState,
      draftCommentsByKey,
      editingIdByDraftKey,
      ALLOWED_CONTENT_SELECTOR,
      DISALLOWED_ANCESTOR_SELECTOR,
    },
  };

  window.WorkbenchSelectionComment = api;
})();
