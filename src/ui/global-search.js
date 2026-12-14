/* ==========================================================================
   Agent Workbench — Global Conversation Search Modal
   Zero-dependency Vanilla JS module exposed on window.WorkbenchGlobalSearch
   ========================================================================== */

(function () {
  "use strict";

  const MODAL_ID = "globalSearchModal";
  const ROOT_ID = "globalSearchRoot";
  const DEBOUNCE_MS = 140;
  const SPINNER_DELAY_MS = 90;
  const DEFAULT_LIMIT = 30;
  const DEFAULT_MAX_SNIPPETS = 3;

  const SCOPES = ["all", "title", "content"];
  const SCOPE_LABELS = {
    all: "全部",
    title: "仅标题",
    content: "仅内容",
  };

  const KINDS = ["all", "collab", "autoreply"];
  const KIND_LABELS = {
    all: "全部",
    collab: "协作对话",
    autoreply: "自动回复",
  };

  const ROLE_META = {
    reply: { label: "回复", cls: "gs-role-reply" },
    incoming: { label: "来信", cls: "gs-role-incoming" },
    owner: { label: "我", cls: "gs-role-owner" },
    system: { label: "系统", cls: "gs-role-system" },
  };

  const SVG = {
    search:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
    clear:
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    check:
      '<svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    empty:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8.5" y1="11" x2="13.5" y2="11"/></svg>',
    alert:
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  };

  let deps = {
    api: defaultApi,
    openModal: defaultOpenModal,
    closeModal: defaultCloseModal,
    fmtShortAgo: defaultFmtShortAgo,
    onSelectResult: null,
  };

  const state = {
    mounted: false,
    query: "",
    scope: "all",
    kind: "all",
    includeArchived: true,
    isComposing: false,
    loading: false,
    showSpinner: false,
    hasLoadedOnce: false,
    error: "",
    response: null,
    flatItems: [],
    activeIndex: -1,
    requestSeq: 0,
    debounceTimer: null,
    spinnerTimer: null,
    abortController: null,
    ignoreMouseUntilMove: false,
    lastPointerX: -1,
    lastPointerY: -1,
    lastFetchedKey: "",
    docKeydownBound: false,
  };

  const els = {
    root: null,
    icon: null,
    input: null,
    clearBtn: null,
    escBtn: null,
    scopeGroup: null,
    kindGroup: null,
    archivedBtn: null,
    results: null,
    footerStatus: null,
  };

  // ==================== Built-in Fallbacks & Utils ====================

  async function defaultApi(url, opts = {}) {
    const resp = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${resp.status}`);
    }
    return data;
  }

  function defaultOpenModal(modalId) {
    document.getElementById(modalId)?.classList.remove("hidden");
  }

  function defaultCloseModal(modalId) {
    document.getElementById(modalId)?.classList.add("hidden");
  }

  function defaultFmtShortAgo(ts) {
    if (!ts) return "";
    const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (sec < 60) return "刚刚";
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}h`;
    return `${Math.round(hr / 24)}d`;
  }

  function formatAgo(ts) {
    if (!ts) return "";
    try {
      const fn = typeof deps.fmtShortAgo === "function" ? deps.fmtShortAgo : defaultFmtShortAgo;
      return String(fn(ts) || "");
    } catch {
      return defaultFmtShortAgo(ts);
    }
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function normalizeRanges(rawRanges, maxLen) {
    if (!Array.isArray(rawRanges) || rawRanges.length === 0 || maxLen <= 0) return [];
    const valid = [];
    for (const pair of rawRanges) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      const start = Math.max(0, Math.min(maxLen, Math.floor(Number(pair[0]))));
      const end = Math.max(0, Math.min(maxLen, Math.floor(Number(pair[1]))));
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        valid.push([start, end]);
      }
    }
    if (valid.length === 0) return [];
    valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [valid[0]];
    for (let i = 1; i < valid.length; i++) {
      const cur = valid[i];
      const prev = merged[merged.length - 1];
      if (cur[0] <= prev[1]) {
        if (cur[1] > prev[1]) prev[1] = cur[1];
      } else {
        merged.push(cur);
      }
    }
    return merged;
  }

  function renderHighlightedRanges(text, rawRanges) {
    const str = String(text ?? "");
    if (!str) return "";
    const ranges = normalizeRanges(rawRanges, str.length);
    if (ranges.length === 0) return escapeHtml(str);
    let out = "";
    let cursor = 0;
    for (const [start, end] of ranges) {
      if (start > cursor) {
        out += escapeHtml(str.slice(cursor, start));
      }
      out += `<mark class="gs-mark">${escapeHtml(str.slice(start, end))}</mark>`;
      cursor = end;
    }
    if (cursor < str.length) {
      out += escapeHtml(str.slice(cursor));
    }
    return out;
  }

  function findTermRanges(text, terms) {
    const str = String(text ?? "");
    if (!str || !Array.isArray(terms) || terms.length === 0) return [];
    const cleaned = Array.from(
      new Set(
        terms
          .map((t) => String(t ?? "").trim())
          .filter(Boolean),
      ),
    )
      .sort((a, b) => b.length - a.length)
      .slice(0, 12);
    if (cleaned.length === 0) return [];
    const pattern = cleaned.map(escapeRegExp).join("|");
    let re;
    try {
      re = new RegExp(pattern, "gi");
    } catch {
      return [];
    }
    const ranges = [];
    let match;
    let guard = 0;
    while ((match = re.exec(str)) !== null && guard < 200) {
      guard += 1;
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      ranges.push([match.index, match.index + match[0].length]);
    }
    return normalizeRanges(ranges, str.length);
  }

  function renderHighlightedTerms(text, terms) {
    const str = String(text ?? "");
    if (!str) return "";
    const ranges = findTermRanges(str, terms);
    return renderHighlightedRanges(str, ranges);
  }

  function getActiveTerms() {
    if (Array.isArray(state.response?.terms) && state.response.terms.length > 0) {
      return state.response.terms;
    }
    const q = state.query.trim();
    return q ? q.split(/\s+/).filter(Boolean) : [];
  }

  function dotClass(dotColor, busy) {
    const allowed = new Set(["green", "blue", "amber", "red", "gray"]);
    const color = allowed.has(dotColor) ? dotColor : "gray";
    return `gs-dot gs-dot-${color}${busy ? " is-busy" : ""}`;
  }

  function isOpen() {
    const modal = document.getElementById(MODAL_ID);
    return Boolean(modal && !modal.classList.contains("hidden"));
  }

  function currentRequestKey() {
    return `${state.query.trim()}|${state.scope}|${state.kind}|${state.includeArchived ? "1" : "0"}`;
  }

  // ==================== Mounting & Static Shell ====================

  function ensureMounted() {
    const root = document.getElementById(ROOT_ID);
    if (!root) return false;
    if (state.mounted && els.root === root && root.childElementCount > 0) {
      return true;
    }

    root.innerHTML = `
      <div class="gs-header">
        <span class="gs-input-icon" data-gs-icon aria-hidden="true">${SVG.search}</span>
        <input
          type="text"
          class="gs-input"
          data-gs-input
          autocomplete="off"
          autocorrect="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder="搜索对话标题或聊天内容..."
          aria-label="搜索对话标题或聊天内容"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls="gsResultsList"
        />
        <div class="gs-header-actions">
          <button type="button" class="gs-clear-btn hidden" data-gs-clear title="清空搜索" aria-label="清空搜索">
            ${SVG.clear}
          </button>
          <button type="button" class="gs-esc-btn" data-gs-esc title="关闭 (Esc)" aria-label="关闭搜索">Esc</button>
        </div>
      </div>

      <div class="gs-filters">
        <div class="gs-seg-group" data-gs-scope-group role="tablist" aria-label="匹配范围">
          ${SCOPES.map(
            (s) => `
              <button type="button" class="gs-seg-btn${s === state.scope ? " active" : ""}" data-gs-scope="${s}" role="tab" aria-selected="${s === state.scope ? "true" : "false"}">
                <span>${SCOPE_LABELS[s]}</span>
                <span class="gs-filter-count" data-gs-scope-count="${s}"></span>
              </button>
            `,
          ).join("")}
        </div>

        <span class="gs-filter-sep" aria-hidden="true"></span>

        <div class="gs-kind-tabs" data-gs-kind-group role="tablist" aria-label="对话分类">
          ${KINDS.map(
            (k) => `
              <button type="button" class="gs-tab-btn${k === state.kind ? " active" : ""}" data-gs-kind="${k}" role="tab" aria-selected="${k === state.kind ? "true" : "false"}">
                <span>${KIND_LABELS[k]}</span>
                <span class="gs-filter-count" data-gs-kind-count="${k}"></span>
              </button>
            `,
          ).join("")}
        </div>

        <button type="button" class="gs-toggle-chip${state.includeArchived ? " active" : ""}" data-gs-archived aria-pressed="${state.includeArchived ? "true" : "false"}" title="切换是否包含已归档对话">
          <span class="gs-toggle-check" aria-hidden="true">${SVG.check}</span>
          <span>含已归档</span>
        </button>
      </div>

      <div class="gs-results" data-gs-results id="gsResultsList" role="listbox" aria-label="搜索结果"></div>

      <div class="gs-footer">
        <div class="gs-hints">
          <span class="gs-hint"><kbd class="gs-kbd">↑↓</kbd><span>选择</span></span>
          <span class="gs-hint"><kbd class="gs-kbd">↵</kbd><span>跳转</span></span>
          <span class="gs-hint"><kbd class="gs-kbd">Tab</kbd><span>切换范围</span></span>
          <span class="gs-hint"><kbd class="gs-kbd">Esc</kbd><span>关闭</span></span>
        </div>
        <span class="gs-footer-status" data-gs-footer-status></span>
      </div>
    `;

    els.root = root;
    els.icon = root.querySelector("[data-gs-icon]");
    els.input = root.querySelector("[data-gs-input]");
    els.clearBtn = root.querySelector("[data-gs-clear]");
    els.escBtn = root.querySelector("[data-gs-esc]");
    els.scopeGroup = root.querySelector("[data-gs-scope-group]");
    els.kindGroup = root.querySelector("[data-gs-kind-group]");
    els.archivedBtn = root.querySelector("[data-gs-archived]");
    els.results = root.querySelector("[data-gs-results]");
    els.footerStatus = root.querySelector("[data-gs-footer-status]");

    bindEvents();
    state.mounted = true;
    return true;
  }

  function handleModalKeydown(ev) {
    // Never hijack keys during CJK IME composition
    if (state.isComposing || ev.isComposing || ev.keyCode === 229) {
      if (ev.key === "Escape") {
        ev.stopPropagation();
      }
      return;
    }

    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      return;
    }

    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

    if (ev.key === "Tab") {
      ev.preventDefault();
      cycleScope(ev.shiftKey ? -1 : 1);
      focusInputEnd();
      return;
    }

    if (ev.key === "ArrowDown") {
      if (state.flatItems.length > 0) {
        ev.preventDefault();
        moveActive(1);
      }
      return;
    }

    if (ev.key === "ArrowUp") {
      if (state.flatItems.length > 0) {
        ev.preventDefault();
        moveActive(-1);
      }
      return;
    }

    if (ev.key === "Enter") {
      // Only handle Enter if not activating an explicit non-item button (like reset/retry/filter)
      const targetBtn = ev.target instanceof Element ? ev.target.closest("button") : null;
      if (targetBtn && !targetBtn.classList.contains("gs-item")) {
        return;
      }
      ev.preventDefault();
      if (state.debounceTimer) {
        // Input changed within debounce window: fetch immediately instead of opening stale item
        scheduleSearch({ immediate: true });
        return;
      }
      if (state.loading && state.lastFetchedKey !== currentRequestKey()) {
        // Wait for the in-flight request matching current input/filters rather than jumping to stale results
        return;
      }
      if (state.activeIndex >= 0 && state.activeIndex < state.flatItems.length) {
        selectFlatIndex(state.activeIndex);
        return;
      }
      // Retry / force search if list is empty or errored
      scheduleSearch({ immediate: true });
    }
  }

  function bindEvents() {
    if (!els.root || !els.input) return;

    els.input.addEventListener("compositionstart", () => {
      state.isComposing = true;
    });

    els.input.addEventListener("compositionend", () => {
      state.isComposing = false;
      const next = els.input.value;
      state.query = next;
      syncClearButton();
      scheduleSearch({ immediate: next.trim() === "" });
    });

    els.input.addEventListener("input", (ev) => {
      const next = els.input.value;
      state.query = next;
      syncClearButton();
      if (state.isComposing || ev.isComposing) return;
      scheduleSearch({ immediate: next.trim() === "" });
    });

    // Keyboard navigation scoped to the modal root (fires before document Escape handlers)
    els.root.addEventListener("keydown", handleModalKeydown);

    // Fallback document handler if focus slips to scrollbar/body while modal is open
    if (!state.docKeydownBound) {
      state.docKeydownBound = true;
      document.addEventListener("keydown", (ev) => {
        if (!isOpen()) return;
        if (els.root && ev.target instanceof Node && els.root.contains(ev.target)) return;
        handleModalKeydown(ev);
      });
    }

    els.clearBtn.addEventListener("click", () => {
      state.query = "";
      if (els.input) els.input.value = "";
      syncClearButton();
      focusInputEnd();
      scheduleSearch({ immediate: true });
    });

    els.escBtn.addEventListener("click", () => {
      close();
    });

    els.scopeGroup.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-gs-scope]");
      if (!btn) return;
      const next = btn.getAttribute("data-gs-scope");
      if (!SCOPES.includes(next)) return;
      if (state.scope !== next) {
        state.scope = next;
        syncFilterUI();
        scheduleSearch({ immediate: true });
      }
      focusInputEnd();
    });

    els.kindGroup.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-gs-kind]");
      if (!btn) return;
      const next = btn.getAttribute("data-gs-kind");
      if (!KINDS.includes(next)) return;
      if (state.kind !== next) {
        state.kind = next;
        syncFilterUI();
        scheduleSearch({ immediate: true });
      }
      focusInputEnd();
    });

    els.archivedBtn.addEventListener("click", () => {
      state.includeArchived = !state.includeArchived;
      syncFilterUI();
      scheduleSearch({ immediate: true });
      focusInputEnd();
    });

    // Click delegation on results (items + empty/error action buttons)
    els.results.addEventListener("click", (ev) => {
      const resetBtn = ev.target.closest("[data-gs-action='reset-filters']");
      if (resetBtn) {
        state.scope = "all";
        state.kind = "all";
        state.includeArchived = true;
        syncFilterUI();
        focusInputEnd();
        scheduleSearch({ immediate: true });
        return;
      }

      const clearActionBtn = ev.target.closest("[data-gs-action='clear-query']");
      if (clearActionBtn) {
        state.query = "";
        if (els.input) els.input.value = "";
        syncClearButton();
        focusInputEnd();
        scheduleSearch({ immediate: true });
        return;
      }

      const retryBtn = ev.target.closest("[data-gs-action='retry']");
      if (retryBtn) {
        focusInputEnd();
        scheduleSearch({ immediate: true });
        return;
      }

      const itemEl = ev.target.closest(".gs-item[data-flat-idx]");
      if (!itemEl) return;
      const idx = Number(itemEl.getAttribute("data-flat-idx"));
      if (Number.isInteger(idx) && idx >= 0 && idx < state.flatItems.length) {
        selectFlatIndex(idx);
      }
    });

    // Pointer hover sync without scroll jitter
    els.results.addEventListener("mousemove", (ev) => {
      const moved =
        Math.abs(ev.clientX - state.lastPointerX) > 2 ||
        Math.abs(ev.clientY - state.lastPointerY) > 2;
      if (!moved && state.ignoreMouseUntilMove) return;
      state.lastPointerX = ev.clientX;
      state.lastPointerY = ev.clientY;
      state.ignoreMouseUntilMove = false;

      const itemEl = ev.target.closest(".gs-item[data-flat-idx]");
      if (!itemEl) return;
      const idx = Number(itemEl.getAttribute("data-flat-idx"));
      if (Number.isInteger(idx) && idx >= 0 && idx < state.flatItems.length && idx !== state.activeIndex) {
        setActiveIndex(idx, { scroll: false });
      }
    });
  }

  // ==================== State Sync & Controls ====================

  function focusInputEnd() {
    if (!els.input) return;
    try {
      els.input.focus({ preventScroll: true });
    } catch {
      els.input.focus();
    }
  }

  function syncClearButton() {
    if (!els.clearBtn) return;
    els.clearBtn.classList.toggle("hidden", !state.query);
  }

  function syncSpinnerUI() {
    if (!els.icon) return;
    els.icon.innerHTML = state.showSpinner ? '<span class="gs-spinner" aria-hidden="true"></span>' : SVG.search;
    if (els.results) {
      els.results.setAttribute("aria-busy", state.loading ? "true" : "false");
    }
    syncFooterStatus();
  }

  function syncFilterUI() {
    if (!els.scopeGroup || !els.kindGroup || !els.archivedBtn) return;
    const counts = state.response?.counts || null;
    const isSearchMode = Boolean(state.query.trim()) && state.response?.mode === "search";

    els.scopeGroup.querySelectorAll("[data-gs-scope]").forEach((btn) => {
      const s = btn.getAttribute("data-gs-scope");
      const active = s === state.scope;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      const countEl = btn.querySelector("[data-gs-scope-count]");
      if (countEl) {
        if (isSearchMode && counts && s === "title" && typeof counts.titleMatches === "number") {
          countEl.textContent = String(counts.titleMatches);
        } else if (isSearchMode && counts && s === "content" && typeof counts.contentMatches === "number") {
          countEl.textContent = String(counts.contentMatches);
        } else {
          countEl.textContent = "";
        }
      }
    });

    els.kindGroup.querySelectorAll("[data-gs-kind]").forEach((btn) => {
      const k = btn.getAttribute("data-gs-kind");
      const active = k === state.kind;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      const countEl = btn.querySelector("[data-gs-kind-count]");
      if (countEl) {
        if (counts && typeof counts[k] === "number") {
          countEl.textContent = String(counts[k]);
        } else {
          countEl.textContent = "";
        }
      }
    });

    els.archivedBtn.classList.toggle("active", state.includeArchived);
    els.archivedBtn.setAttribute("aria-pressed", state.includeArchived ? "true" : "false");
  }

  function syncFooterStatus() {
    if (!els.footerStatus) return;
    if (state.loading && !state.hasLoadedOnce) {
      els.footerStatus.textContent = "加载中...";
      return;
    }
    if (state.loading && state.showSpinner) {
      els.footerStatus.textContent = "搜索中...";
      return;
    }
    if (state.error) {
      els.footerStatus.textContent = "请求失败";
      return;
    }
    const resp = state.response;
    if (!resp) {
      els.footerStatus.textContent = "";
      return;
    }
    const shown = Array.isArray(resp.results) ? resp.results.length : 0;
    const total = typeof resp.total === "number" ? resp.total : shown;
    if (resp.mode === "recent") {
      els.footerStatus.textContent = total > 0 ? `最近 ${shown} 个对话` : "暂无对话";
    } else if (total > shown) {
      els.footerStatus.textContent = `显示前 ${shown} / ${total} 个对话`;
    } else {
      els.footerStatus.textContent = `共 ${total} 个匹配对话`;
    }
  }

  function cycleScope(delta) {
    const idx = SCOPES.indexOf(state.scope);
    const nextIdx = (idx + delta + SCOPES.length) % SCOPES.length;
    state.scope = SCOPES[nextIdx];
    syncFilterUI();
    scheduleSearch({ immediate: true });
  }

  function moveActive(delta) {
    const len = state.flatItems.length;
    if (len === 0) return;
    state.ignoreMouseUntilMove = true;
    const cur = state.activeIndex < 0 ? (delta > 0 ? -1 : 0) : state.activeIndex;
    const next = (cur + delta + len) % len;
    setActiveIndex(next, { scroll: true });
  }

  function setActiveIndex(nextIdx, { scroll = false } = {}) {
    if (!els.results) return;
    const prevIdx = state.activeIndex;
    if (prevIdx >= 0) {
      const prevEl = els.results.querySelector(`.gs-item[data-flat-idx="${prevIdx}"]`);
      if (prevEl) {
        prevEl.classList.remove("active");
        prevEl.setAttribute("aria-selected", "false");
      }
    }
    state.activeIndex = nextIdx;
    if (nextIdx >= 0) {
      const nextEl = els.results.querySelector(`.gs-item[data-flat-idx="${nextIdx}"]`);
      if (nextEl) {
        nextEl.classList.add("active");
        nextEl.setAttribute("aria-selected", "true");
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

  function selectFlatIndex(idx) {
    const item = state.flatItems[idx];
    if (!item) return;
    const payload = {
      kind: item.kind,
      id: item.id,
      messageId: item.messageId || "",
      entryId: item.entryId || "",
      role: item.role || "",
      query: item.query || "",
    };
    close();
    if (typeof deps.onSelectResult === "function") {
      try {
        deps.onSelectResult(payload);
      } catch (err) {
        console.error("[WorkbenchGlobalSearch] onSelectResult error:", err);
      }
    }
  }

  // ==================== Networking & Race Safety ====================

  function cancelPendingWork() {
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
    state.loading = false;
    state.showSpinner = false;
  }

  function scheduleSearch({ immediate = false } = {}) {
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    if (immediate) {
      void executeSearch();
      return;
    }
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      void executeSearch();
    }, DEBOUNCE_MS);
  }

  async function executeSearch() {
    if (!isOpen()) return;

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

    const seq = ++state.requestSeq;
    const reqKey = currentRequestKey();
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.abortController = controller;
    state.loading = true;
    state.error = "";

    // Show initial skeleton if no data yet
    if (!state.hasLoadedOnce) {
      renderResults();
    }

    state.spinnerTimer = setTimeout(() => {
      state.spinnerTimer = null;
      if (state.requestSeq === seq && state.loading) {
        state.showSpinner = true;
        syncSpinnerUI();
      }
    }, SPINNER_DELAY_MS);
    syncSpinnerUI();

    const params = new URLSearchParams({
      q: state.query.trim(),
      scope: state.scope,
      kind: state.kind,
      includeArchived: state.includeArchived ? "true" : "false",
      limit: String(DEFAULT_LIMIT),
      maxSnippets: String(DEFAULT_MAX_SNIPPETS),
    });

    try {
      const apiFn = typeof deps.api === "function" ? deps.api : defaultApi;
      const data = await apiFn(`/api/search?${params.toString()}`, {
        method: "GET",
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (seq !== state.requestSeq || !isOpen()) return;

      state.response = data;
      state.lastFetchedKey = reqKey;
      state.hasLoadedOnce = true;
      state.error = "";
    } catch (err) {
      if (seq !== state.requestSeq || !isOpen()) return;
      if (err && (err.name === "AbortError" || err.code === 20)) return;
      state.error = err?.message || "无法连接搜索服务";
      state.hasLoadedOnce = true;
    } finally {
      if (seq === state.requestSeq) {
        if (state.spinnerTimer) {
          clearTimeout(state.spinnerTimer);
          state.spinnerTimer = null;
        }
        if (state.abortController === controller) {
          state.abortController = null;
        }
        state.loading = false;
        state.showSpinner = false;
        syncSpinnerUI();
        syncFilterUI();
        renderResults();
      }
    }
  }

  // ==================== Results Rendering ====================

  function renderBadgesHtml(r, { isSearch }) {
    const parts = [];

    if (isSearch) {
      const matchedIn = Array.isArray(r.matchedIn) ? r.matchedIn : [];
      if (r.titleMatch || matchedIn.includes("title")) {
        parts.push('<span class="gs-pill gs-pill-match-title">标题</span>');
      }
      const cmc = Number(r.contentMatchCount || 0);
      if (cmc > 0) {
        parts.push(`<span class="gs-pill gs-pill-match-content">${cmc} 条内容</span>`);
      }
    }

    if (r.kind === "collab") {
      parts.push(`<span class="gs-pill gs-pill-collab">${isSearch ? "协作对话" : "协作"}</span>`);
    } else if (r.kind === "autoreply") {
      parts.push('<span class="gs-pill gs-pill-autoreply">自动回复</span>');
    }

    if (Array.isArray(r.mrBadges) && r.mrBadges.length > 0) {
      for (const mr of r.mrBadges.slice(0, 2)) {
        const label = String(mr ?? "").trim();
        if (label) {
          parts.push(`<span class="gs-pill gs-pill-mr">${escapeHtml(label)}</span>`);
        }
      }
    }

    const hasLinkedExternal = Boolean(
      r.hasLinkedSession ||
        r.hasLinkedChannel ||
        Object.keys(r).some((k) => /^hasLinked[A-Z]/.test(k) && Boolean(r[k])),
    );
    if (hasLinkedExternal && r.kind === "collab") {
      parts.push('<span class="gs-pill gs-pill-channel">通道</span>');
    }

    if (r.archived || r.status === "archived") {
      parts.push('<span class="gs-pill gs-pill-archived">已归档</span>');
    }

    return parts.join("");
  }

  function renderRecentList(results) {
    const htmlParts = [];
    for (const r of results) {
      const flatIdx = state.flatItems.length;
      state.flatItems.push({
        type: "conversation",
        kind: r.kind,
        id: r.id,
        messageId: "",
        entryId: "",
        role: "",
        query: "",
      });

      const isArchived = Boolean(r.archived || r.status === "archived");
      const titleText = r.title || r.id || "未命名对话";
      const previewText = r.lastPreview || r.subtitle || "";
      const ago = formatAgo(r.updatedAt);
      const memberMeta = r.kind === "collab" && Number(r.memberCount) > 0 ? `${r.memberCount} 角色` : "";
      const active = flatIdx === 0;

      htmlParts.push(`
        <button
          type="button"
          id="gs-item-${flatIdx}"
          class="gs-item gs-recent-row${active ? " active" : ""}${isArchived ? " gs-is-archived" : ""}"
          data-flat-idx="${flatIdx}"
          role="option"
          aria-selected="${active ? "true" : "false"}"
        >
          <span class="${dotClass(r.dotColor, r.busy)}" aria-hidden="true"></span>
          <div class="gs-item-body">
            <div class="gs-row-top">
              <span class="gs-title">${escapeHtml(titleText)}</span>
              <span class="gs-badges">${renderBadgesHtml(r, { isSearch: false })}</span>
              <span class="gs-row-right">
                ${ago ? `<span class="gs-time">${escapeHtml(ago)}</span>` : ""}
                <span class="gs-enter-hint">↵ 打开</span>
              </span>
            </div>
            ${
              previewText || memberMeta
                ? `
                  <div class="gs-preview-line">
                    <span class="gs-preview">${escapeHtml(previewText)}</span>
                    ${memberMeta ? `<span class="gs-meta-sub">${escapeHtml(memberMeta)}</span>` : ""}
                  </div>
                `
                : ""
            }
          </div>
        </button>
      `);
    }

    return `
      <div class="gs-section-head">
        <span>最近对话</span>
        <span class="gs-section-meta">${results.length} 个</span>
      </div>
      <div class="gs-list">${htmlParts.join("")}</div>
    `;
  }

  function renderSearchList(results, resp) {
    const terms = getActiveTerms();
    const effectiveQuery = String(resp.query ?? state.query.trim());
    const total = typeof resp.total === "number" ? resp.total : results.length;
    const cardsHtml = [];

    for (const r of results) {
      const convIdx = state.flatItems.length;
      state.flatItems.push({
        type: "conversation",
        kind: r.kind,
        id: r.id,
        messageId: "",
        entryId: "",
        role: "",
        query: effectiveQuery,
      });

      const isArchived = Boolean(r.archived || r.status === "archived");
      const titleText = r.title || r.id || "未命名对话";
      const titleHtml = renderHighlightedTerms(titleText, terms);
      const ago = formatAgo(r.updatedAt);
      const snippets = Array.isArray(r.snippets) ? r.snippets : [];
      const convActive = convIdx === 0;

      // Show subtitle when useful (and distinct from title), or lastPreview if no snippets shown
      let secondaryHtml = "";
      const subText = String(r.subtitle || "").trim();
      const previewText = String(r.lastPreview || "").trim();
      if (subText && subText !== titleText) {
        secondaryHtml = renderHighlightedTerms(subText, terms);
      } else if (snippets.length === 0 && previewText) {
        secondaryHtml = renderHighlightedTerms(previewText, terms);
      }

      const memberMeta = r.kind === "collab" && Number(r.memberCount) > 0 ? `${r.memberCount} 角色` : "";

      let snippetsHtml = "";
      if (snippets.length > 0) {
        const snippetRows = [];
        for (const sn of snippets) {
          const snIdx = state.flatItems.length;
          state.flatItems.push({
            type: "snippet",
            kind: r.kind,
            id: r.id,
            messageId: sn.messageId || "",
            entryId: sn.entryId || "",
            role: sn.role || "",
            query: effectiveQuery,
          });

          const author = sn.author || (sn.role === "owner" ? "我" : sn.role === "system" ? "系统" : "消息");
          const roleInfo = ROLE_META[sn.role] || null;
          const showRoleTag = Boolean(roleInfo && roleInfo.label !== String(author).trim());
          const snAgo = formatAgo(sn.ts);
          const hasExplicitRanges = Array.isArray(sn.highlights) && sn.highlights.length > 0;
          const textHtml = hasExplicitRanges
            ? renderHighlightedRanges(sn.text || "", sn.highlights)
            : renderHighlightedTerms(sn.text || "", terms);

          snippetRows.push(`
            <button
              type="button"
              id="gs-item-${snIdx}"
              class="gs-item gs-snippet-row"
              data-flat-idx="${snIdx}"
              role="option"
              aria-selected="false"
            >
              <div class="gs-snippet-body">
                <div class="gs-snippet-meta">
                  <span class="gs-snippet-author">${escapeHtml(author)}</span>
                  ${showRoleTag ? `<span class="gs-role-tag ${roleInfo.cls}">${roleInfo.label}</span>` : ""}
                  <span class="gs-row-right">
                    ${snAgo ? `<span class="gs-time">${escapeHtml(snAgo)}</span>` : ""}
                    <span class="gs-enter-hint">↵ 定位</span>
                  </span>
                </div>
                <div class="gs-snippet-text">${textHtml}</div>
              </div>
            </button>
          `);
        }

        const extraCount = Math.max(0, Number(r.contentMatchCount || 0) - snippets.length);
        snippetsHtml = `
          <div class="gs-snippets">
            ${snippetRows.join("")}
            ${extraCount > 0 ? `<div class="gs-more-matches">另有 ${extraCount} 条匹配消息</div>` : ""}
          </div>
        `;
      }

      cardsHtml.push(`
        <div class="gs-card${isArchived ? " gs-is-archived" : ""}">
          <button
            type="button"
            id="gs-item-${convIdx}"
            class="gs-item gs-conv-row${convActive ? " active" : ""}"
            data-flat-idx="${convIdx}"
            role="option"
            aria-selected="${convActive ? "true" : "false"}"
          >
            <span class="${dotClass(r.dotColor, r.busy)}" aria-hidden="true"></span>
            <div class="gs-item-body">
              <div class="gs-row-top">
                <span class="gs-title">${titleHtml}</span>
                <span class="gs-badges">${renderBadgesHtml(r, { isSearch: true })}</span>
                <span class="gs-row-right">
                  ${ago ? `<span class="gs-time">${escapeHtml(ago)}</span>` : ""}
                  <span class="gs-enter-hint">↵ 打开</span>
                </span>
              </div>
              ${
                secondaryHtml || memberMeta
                  ? `
                    <div class="gs-preview-line">
                      <span class="gs-preview">${secondaryHtml}</span>
                      ${memberMeta ? `<span class="gs-meta-sub">${escapeHtml(memberMeta)}</span>` : ""}
                    </div>
                  `
                  : ""
              }
            </div>
          </button>
          ${snippetsHtml}
        </div>
      `);
    }

    const headMeta = total > results.length ? `显示前 ${results.length} / ${total} 个` : `${total} 个结果`;
    return `
      <div class="gs-section-head">
        <span>匹配结果</span>
        <span class="gs-section-meta">${headMeta}</span>
      </div>
      <div class="gs-list is-search">${cardsHtml.join("")}</div>
    `;
  }

  function renderSkeleton() {
    return `
      <div class="gs-skeleton-list" aria-hidden="true">
        <div class="gs-skeleton-row">
          <div class="gs-skeleton-bar w-60"></div>
          <div class="gs-skeleton-bar w-85"></div>
        </div>
        <div class="gs-skeleton-row">
          <div class="gs-skeleton-bar w-45"></div>
          <div class="gs-skeleton-bar w-75"></div>
        </div>
        <div class="gs-skeleton-row">
          <div class="gs-skeleton-bar w-60"></div>
          <div class="gs-skeleton-bar w-85"></div>
        </div>
      </div>
    `;
  }

  function renderErrorState(message) {
    return `
      <div class="gs-state">
        <span class="gs-state-icon is-error" aria-hidden="true">${SVG.alert}</span>
        <div class="gs-state-title">搜索请求失败</div>
        <div class="gs-state-desc">${escapeHtml(message)}</div>
        <div class="gs-state-actions">
          <button type="button" class="gs-action-btn primary" data-gs-action="retry">重试</button>
        </div>
      </div>
    `;
  }

  function renderEmptyState(mode) {
    const restricted = state.scope !== "all" || state.kind !== "all" || !state.includeArchived;
    if (mode === "search") {
      const q = state.query.trim();
      const filterDescParts = [];
      if (state.scope !== "all") filterDescParts.push(`范围：${SCOPE_LABELS[state.scope]}`);
      if (state.kind !== "all") filterDescParts.push(`分类：${KIND_LABELS[state.kind]}`);
      if (!state.includeArchived) filterDescParts.push("不含已归档");
      const desc = restricted
        ? `当前已启用筛选（${filterDescParts.join(" · ")}），可以尝试放宽范围或更换关键词`
        : "可以尝试输入更简短的关键词、MR 编号（如 !506）或对话成员名";

      return `
        <div class="gs-state">
          <span class="gs-state-icon" aria-hidden="true">${SVG.empty}</span>
          <div class="gs-state-title">未找到与「${escapeHtml(q)}」匹配的对话或内容</div>
          <div class="gs-state-desc">${escapeHtml(desc)}</div>
          <div class="gs-state-actions">
            ${restricted ? '<button type="button" class="gs-action-btn primary" data-gs-action="reset-filters">重置筛选条件</button>' : ""}
            <button type="button" class="gs-action-btn" data-gs-action="clear-query">清空搜索</button>
          </div>
        </div>
      `;
    }

    return `
      <div class="gs-state">
        <span class="gs-state-icon" aria-hidden="true">${SVG.empty}</span>
        <div class="gs-state-title">${restricted ? "当前筛选下暂无对话" : "暂无最近对话"}</div>
        <div class="gs-state-desc">${restricted ? "可以切换分类或包含已归档对话查看全部记录" : "输入关键词可随时搜索协作对话与自动回复记录"}</div>
        ${
          restricted
            ? '<div class="gs-state-actions"><button type="button" class="gs-action-btn primary" data-gs-action="reset-filters">重置筛选条件</button></div>'
            : ""
        }
      </div>
    `;
  }

  function renderResults() {
    if (!els.results) return;
    state.flatItems = [];
    state.activeIndex = -1;

    if (state.loading && !state.hasLoadedOnce) {
      els.results.innerHTML = renderSkeleton();
      if (els.input) els.input.removeAttribute("aria-activedescendant");
      syncFooterStatus();
      return;
    }

    if (state.error) {
      els.results.innerHTML = renderErrorState(state.error);
      if (els.input) els.input.removeAttribute("aria-activedescendant");
      syncFooterStatus();
      return;
    }

    const resp = state.response;
    if (!resp) {
      els.results.innerHTML = renderSkeleton();
      if (els.input) els.input.removeAttribute("aria-activedescendant");
      syncFooterStatus();
      return;
    }

    const results = Array.isArray(resp.results) ? resp.results : [];
    const mode = resp.mode === "search" || Boolean(state.query.trim()) ? "search" : "recent";

    if (results.length === 0) {
      els.results.innerHTML = renderEmptyState(mode);
      if (els.input) els.input.removeAttribute("aria-activedescendant");
      syncFooterStatus();
      return;
    }

    els.results.innerHTML = mode === "recent" ? renderRecentList(results) : renderSearchList(results, resp);
    els.results.scrollTop = 0;

    if (state.flatItems.length > 0) {
      state.activeIndex = 0;
      if (els.input) {
        els.input.setAttribute("aria-activedescendant", "gs-item-0");
      }
    } else if (els.input) {
      els.input.removeAttribute("aria-activedescendant");
    }

    syncFooterStatus();
  }

  // ==================== Public API ====================

  function init(customDeps = {}) {
    deps = {
      api: typeof customDeps.api === "function" ? customDeps.api : defaultApi,
      openModal: typeof customDeps.openModal === "function" ? customDeps.openModal : defaultOpenModal,
      closeModal: typeof customDeps.closeModal === "function" ? customDeps.closeModal : defaultCloseModal,
      fmtShortAgo: typeof customDeps.fmtShortAgo === "function" ? customDeps.fmtShortAgo : defaultFmtShortAgo,
      onSelectResult: typeof customDeps.onSelectResult === "function" ? customDeps.onSelectResult : null,
    };
    ensureMounted();
    syncClearButton();
    syncFilterUI();
  }

  function open({ initialQuery = "" } = {}) {
    if (!ensureMounted()) return;

    cancelPendingWork();
    state.isComposing = false;
    state.query = typeof initialQuery === "string" ? initialQuery : "";
    state.scope = "all";
    state.kind = "all";
    state.includeArchived = true;
    state.error = "";
    state.response = null;
    state.lastFetchedKey = "";
    state.hasLoadedOnce = false;
    state.flatItems = [];
    state.activeIndex = -1;
    state.ignoreMouseUntilMove = false;

    if (els.input) {
      els.input.value = state.query;
    }
    syncClearButton();
    syncFilterUI();

    const openFn = typeof deps.openModal === "function" ? deps.openModal : defaultOpenModal;
    openFn(MODAL_ID);

    if (els.input) {
      try {
        els.input.focus({ preventScroll: true });
        els.input.select();
      } catch {}
      requestAnimationFrame(() => {
        if (!isOpen() || !els.input) return;
        try {
          els.input.focus({ preventScroll: true });
          els.input.select();
        } catch {}
      });
    }

    renderResults();
    void executeSearch();
  }

  function onClosed() {
    cancelPendingWork();
    state.isComposing = false;
    syncSpinnerUI();
  }

  function close() {
    onClosed();
    const closeFn = typeof deps.closeModal === "function" ? deps.closeModal : defaultCloseModal;
    closeFn(MODAL_ID);
  }

  window.WorkbenchGlobalSearch = {
    init,
    open,
    close,
    onClosed,
    isOpen,
  };
})();
