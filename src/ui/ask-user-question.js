/* ==========================================================================
   Agent Workbench — AskUserQuestion Interactive Dock Component
   Ultra-minimal ChatGPT + Antigravity prompt docked above the composer.
   Zero-dependency Vanilla JS IIFE exposed on window.WorkbenchAskUserQuestion.
   ========================================================================== */

(function () {
  "use strict";

  const AUTO_ADVANCE_DELAY_MS = 140;
  const REC_PREFIX_RE = /^(?:\(\s*recommended\s*\)|（\s*recommended\s*）|\(\s*推荐\s*\)|（\s*推荐\s*）)\s*/i;
  const REC_SUFFIX_RE = /\s*(?:\(\s*recommended\s*\)|（\s*recommended\s*）|\(\s*推荐\s*\)|（\s*推荐\s*）)$/i;

  const SVG = {
    check:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    checkboxCheck:
      '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    chevronDown:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    chevronLeft:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
    chevronRight:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
    close:
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  };

  // Persistent client state across SSE updates and pane re-renders
  const draftByPromptId = new Map(); // promptId -> DraftState
  const activePromptByChatId = new Map(); // chatId -> promptId
  const activeHosts = new Map(); // hostEl -> HostRecord
  let docKeydownBound = false;

  // ==================== Pure Utilities & Data Normalization ====================

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function normalizeOption(rawOpt, idx) {
    const opt = rawOpt && typeof rawOpt === "object" ? rawOpt : { label: String(rawOpt ?? "") };
    const rawLabel = String(opt.label ?? opt.title ?? opt.value ?? "").trim();
    const id = String(opt.id ?? `opt_${idx + 1}`).trim() || `opt_${idx + 1}`;
    let recommended = Boolean(opt.recommended);
    let displayLabel = rawLabel;

    if (REC_PREFIX_RE.test(displayLabel)) {
      recommended = true;
      const stripped = displayLabel.replace(REC_PREFIX_RE, "").trim();
      if (stripped) displayLabel = stripped;
    }
    if (REC_SUFFIX_RE.test(displayLabel)) {
      recommended = true;
      const stripped = displayLabel.replace(REC_SUFFIX_RE, "").trim();
      if (stripped) displayLabel = stripped;
    }

    return {
      id,
      label: rawLabel || displayLabel || `选项 ${idx + 1}`,
      displayLabel: displayLabel || rawLabel || `选项 ${idx + 1}`,
      description: String(opt.description ?? "").trim(),
      recommended,
    };
  }

  function normalizeQuestion(rawQ, idx) {
    const q = rawQ && typeof rawQ === "object" ? rawQ : {};
    const id = String(q.id ?? `q_${idx + 1}`).trim() || `q_${idx + 1}`;
    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options = rawOptions.map((o, i) => normalizeOption(o, i));
    const allowOther = q.allowOther !== false;
    return {
      id,
      header: String(q.header ?? "").trim(),
      question: String(q.question ?? q.title ?? "").trim(),
      multiSelect: Boolean(q.multiSelect),
      allowOther,
      otherPlaceholder: String(q.otherPlaceholder ?? "").trim() || "其他，直接输入…",
      options,
    };
  }

  function normalizePendingPrompt(raw, fallbackChatId) {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id ?? "").trim();
    if (!id) return null;
    const status = String(raw.status ?? "pending").trim().toLowerCase();
    if (status && status !== "pending") return null;
    const rawQuestions = Array.isArray(raw.questions) ? raw.questions : [];
    if (!rawQuestions.length) return null;
    const questions = rawQuestions.map((q, i) => normalizeQuestion(q, i));
    return {
      id,
      chatId: String(raw.chatId ?? fallbackChatId ?? "").trim(),
      memberId: String(raw.memberId ?? "").trim(),
      memberLabel: String(raw.memberLabel ?? "").trim() || "助手",
      memberRole: String(raw.memberRole ?? "").trim() || "moderator",
      title: String(raw.title ?? "").trim(),
      context: String(raw.context ?? "").trim(),
      status: "pending",
      source: String(raw.source ?? "").trim(),
      createdAt: Number(raw.createdAt || 0) || 0,
      questions,
    };
  }

  function getPendingPrompts(chat, memberId = "") {
    const mid = String(memberId || "").trim(), rawList = Array.isArray(chat?.pendingQuestions) ? chat.pendingQuestions : [], out = [];
    for (let i = 0; i < rawList.length; i++) {
      const norm = normalizePendingPrompt(rawList[i], chat?.id);
      if (norm && (!mid || norm.memberId === mid)) out.push(norm);
    }
    return out;
  }

  function getPendingCount(chat, memberId = "") {
    if (Array.isArray(chat?.pendingQuestions)) return getPendingPrompts(chat, memberId).length;
    const n = Number(chat?.pendingQuestionCount || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function computePendingSignature(chatId, pendingList, memberId = "") {
    const list = Array.isArray(pendingList) ? pendingList : [], mid = String(memberId || "").trim();
    if (!list.length) return "";
    return `${String(chatId || "")}${mid ? `::${mid}` : ""}::${list
      .map((p) => {
        const qs = (p.questions || []).map((q) => `${q.id}^${q.header}^${q.question}^${q.multiSelect ? 1 : 0}^${q.allowOther ? 1 : 0}^${q.otherPlaceholder}^[${(q.options || []).map((o) => `${o.id}~${o.label}~${o.description}~${o.recommended ? 1 : 0}`).join(",")}]`).join(";");
        return `${p.id}|${p.memberId}|${p.memberLabel}|${p.memberRole}|${p.title}|${p.context}|${p.status}|(${qs})`;
      })
      .join("||")}`;
  }

  function ensureDraft(prompt) {
    let draft = draftByPromptId.get(prompt.id);
    if (!draft) {
      draft = {
        promptId: prompt.id,
        chatId: prompt.chatId,
        collapsed: false,
        hasAnimated: false,
        activeStep: 0,
        focusedOptionIndex: -1,
        answers: new Map(), // questionId -> { selectedOptionIds: Set<string>, otherSelected: boolean, otherText: string }
        note: "",
        submitting: false,
        dismissing: false,
        error: "",
        autoAdvanceTimer: null,
      };
      draftByPromptId.set(prompt.id, draft);
    }
    draft.chatId = prompt.chatId || draft.chatId;

    if (draft.activeStep < 0 || draft.activeStep >= prompt.questions.length) {
      draft.activeStep = 0;
    }
    const validQuestionIds = new Set();
    for (const q of prompt.questions) {
      validQuestionIds.add(q.id);
      let ans = draft.answers.get(q.id);
      if (!ans) {
        ans = {
          selectedOptionIds: new Set(),
          otherSelected: q.options.length === 0 && q.allowOther,
          otherText: "",
        };
        draft.answers.set(q.id, ans);
      } else {
        const validOptIds = new Set(q.options.map((o) => o.id));
        for (const oid of [...ans.selectedOptionIds]) {
          if (!validOptIds.has(oid)) ans.selectedOptionIds.delete(oid);
        }
        if (!q.allowOther) ans.otherSelected = false;
        if (q.options.length === 0 && q.allowOther) ans.otherSelected = true;
      }
    }
    for (const qid of [...draft.answers.keys()]) {
      if (!validQuestionIds.has(qid)) draft.answers.delete(qid);
    }

    const activeQ = prompt.questions[draft.activeStep];
    const maxRows = getQuestionRowCount(activeQ);
    if (draft.focusedOptionIndex >= maxRows) {
      draft.focusedOptionIndex = Math.max(0, maxRows - 1);
    }
    return draft;
  }

  function clearAutoAdvanceTimer(draft) {
    if (draft && draft.autoAdvanceTimer) {
      clearTimeout(draft.autoAdvanceTimer);
      draft.autoAdvanceTimer = null;
    }
  }

  function getQuestionRowCount(q) {
    if (!q) return 0;
    return q.options.length + (q.allowOther ? 1 : 0);
  }

  function getQuestionAnswerState(draft, q) {
    let ans = draft.answers.get(q.id);
    if (!ans) {
      ans = {
        selectedOptionIds: new Set(),
        otherSelected: q.options.length === 0 && q.allowOther,
        otherText: "",
      };
      draft.answers.set(q.id, ans);
    }
    return ans;
  }

  function isQuestionAnswered(q, ans) {
    if (!q || !ans) return false;
    if (ans.selectedOptionIds && ans.selectedOptionIds.size > 0) return true;
    if (q.allowOther && ans.otherSelected && String(ans.otherText || "").trim().length > 0) return true;
    return false;
  }

  function countAnsweredQuestions(prompt, draft) {
    if (!prompt || !draft) return 0;
    let count = 0;
    for (const q of prompt.questions) {
      if (isQuestionAnswered(q, draft.answers.get(q.id))) count++;
    }
    return count;
  }

  function isPromptComplete(prompt, draft) {
    if (!prompt || !draft || !prompt.questions.length) return false;
    return countAnsweredQuestions(prompt, draft) === prompt.questions.length;
  }

  function buildAnswerPayload(prompt, draft) {
    const answers = prompt.questions.map((q) => {
      const ans = getQuestionAnswerState(draft, q);
      const selectedOptionIds = [];
      const selectedLabels = [];
      for (const opt of q.options) {
        if (ans.selectedOptionIds.has(opt.id)) {
          selectedOptionIds.push(opt.id);
          selectedLabels.push(opt.displayLabel || opt.label);
        }
      }
      const otherText = q.allowOther && ans.otherSelected ? String(ans.otherText || "").trim() : "";
      return {
        questionId: q.id,
        selectedOptionIds,
        selectedLabels,
        otherText,
      };
    });
    return {
      answers,
      note: String(draft.note || "").trim(),
      async: true,
    };
  }

  function pruneStaleDraftsForChat(chatId, livePromptIds, scopedMemberId = "") {
    const cid = String(chatId || "").trim(), mid = String(scopedMemberId || "").trim();
    if (!cid) return;
    if (!mid) {
      for (const [pid, draft] of draftByPromptId.entries()) {
        if (draft.chatId === cid && !livePromptIds.has(pid)) { clearAutoAdvanceTimer(draft); draftByPromptId.delete(pid); }
      }
      const activePid = activePromptByChatId.get(cid);
      if (activePid && !livePromptIds.has(activePid)) activePromptByChatId.delete(cid);
      return;
    }
    const scopedKey = `${cid}::${mid}`, scopedPid = activePromptByChatId.get(scopedKey);
    if (scopedPid && !livePromptIds.has(scopedPid)) activePromptByChatId.delete(scopedKey);
  }

  function clearChatDrafts(chatId) {
    pruneStaleDraftsForChat(chatId, new Set());
  }

  function defaultApiFetch(url, opts = {}) {
    return fetch(url, {
      ...opts,
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
        ...(opts.headers || {}),
      },
    }).then(async (resp) => {
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.ok === false) {
        const err = new Error(data.error || `HTTP ${resp.status}`);
        err.status = resp.status;
        err.data = data;
        throw err;
      }
      return data;
    });
  }

  // ==================== Rendering ====================

  function resolveActivePrompt(chatId, pendingList) {
    if (!pendingList.length) return { prompt: null, index: -1 };
    const savedId = activePromptByChatId.get(chatId);
    if (savedId) {
      const idx = pendingList.findIndex((p) => p.id === savedId);
      if (idx >= 0) return { prompt: pendingList[idx], index: idx };
    }
    activePromptByChatId.set(chatId, pendingList[0].id);
    return { prompt: pendingList[0], index: 0 };
  }

  function renderCollapsedBarHtml(prompt, draft, queueIndex, queueTotal) {
    const qCount = prompt.questions.length;
    const answered = countAnsweredQuestions(prompt, draft);
    const activeQ = prompt.questions[draft.activeStep] || prompt.questions[0];
    const summaryText = activeQ?.question || activeQ?.header || prompt.title || `${prompt.memberLabel} 待确认`;
    const metaParts = [];
    if (qCount > 1) metaParts.push(`${answered}/${qCount}`);
    if (queueTotal > 1) metaParts.push(`${queueIndex + 1}/${queueTotal}组`);
    const metaHtml = metaParts.length
      ? `<span class="auq-collapsed-meta">${escapeHtml(metaParts.join(" · "))}</span>`
      : "";
    const busy = Boolean(draft.dismissing || draft.submitting);

    return `
      <div class="auq-collapsed-bar" data-auq-collapsed-bar data-auq-prompt-id="${escapeHtml(prompt.id)}" role="region" aria-label="待确认问题（已收起）">
        <button type="button" class="auq-collapsed-main" data-auq-action="expand" title="点击展开">
          <span class="auq-collapsed-dot" aria-hidden="true"></span>
          <span class="auq-collapsed-title">${escapeHtml(summaryText)}</span>
          ${metaHtml}
          <span class="auq-collapsed-expand">展开</span>
        </button>
        <button type="button" class="auq-icon-btn auq-icon-btn-close" data-auq-action="dismiss" title="跳过并关闭" aria-label="跳过并关闭" ${busy ? "disabled" : ""}>
          ${SVG.close}
        </button>
      </div>`;
  }

  function renderExpandedCardHtml(prompt, draft, queueIndex, queueTotal, { animate = false } = {}) {
    const questions = prompt.questions;
    const stepIdx = Math.max(0, Math.min(draft.activeStep, questions.length - 1));
    const q = questions[stepIdx];
    const ans = getQuestionAnswerState(draft, q);
    const allComplete = isPromptComplete(prompt, draft);
    const busy = Boolean(draft.submitting || draft.dismissing);
    const isMultiQ = questions.length > 1;
    const isFirstStep = stepIdx === 0;
    const isLastStep = stepIdx === questions.length - 1;
    const isNextMode = isMultiQ && !isLastStep && !allComplete;

    const questionText = q.question || q.header || prompt.title || "请选择一项";

    const queueInlineHtml =
      queueTotal > 1
        ? `
        <span class="auq-queue-inline" role="group" aria-label="切换待确认提问队列" data-auq-queue-switcher>
          <button type="button" class="auq-mini-nav" data-auq-action="queue-prev" title="上一组提问" aria-label="上一组提问" ${busy ? "disabled" : ""}>${SVG.chevronLeft}</button>
          <span class="auq-queue-count" title="第 ${queueIndex + 1} 组，共 ${queueTotal} 组待确认">${queueIndex + 1}/${queueTotal}</span>
          <button type="button" class="auq-mini-nav" data-auq-action="queue-next" title="下一组提问" aria-label="下一组提问" ${busy ? "disabled" : ""}>${SVG.chevronRight}</button>
        </span>`
        : "";

    const stepPagerHtml = isMultiQ
      ? `
        <div class="auq-step-pager" role="group" aria-label="切换问题" data-auq-step-pager>
          <button type="button" class="auq-pager-btn" data-auq-action="prev-step" title="上一题" aria-label="上一题" ${busy || isFirstStep ? "disabled" : ""}>${SVG.chevronLeft}</button>
          <span class="auq-pager-count" data-auq-step-count>${stepIdx + 1}/${questions.length}</span>
          <button type="button" class="auq-pager-btn" data-auq-action="next-step" title="下一题" aria-label="下一题" ${busy || isLastStep ? "disabled" : ""}>${SVG.chevronRight}</button>
        </div>`
      : "";

    const optionRowsHtml = q.options
      .map((opt, idx) => {
        const selected = ans.selectedOptionIds.has(opt.id);
        const focused = draft.focusedOptionIndex === idx;
        const titleAttr = opt.description ? ` title="${escapeHtml(opt.description)}"` : "";
        return `
        <button
          type="button"
          class="auq-option${selected ? " is-selected" : ""}${focused ? " is-focused" : ""}${q.multiSelect ? " is-multi" : " is-single"}"
          role="${q.multiSelect ? "checkbox" : "radio"}"
          aria-checked="${selected ? "true" : "false"}"
          data-auq-opt-index="${idx}"
          data-auq-opt-id="${escapeHtml(opt.id)}"${titleAttr}
          ${busy ? "disabled" : ""}
        >
          <span class="auq-opt-lead" aria-hidden="true">
            ${
              q.multiSelect
                ? `<span class="auq-checkbox">${selected ? SVG.checkboxCheck : ""}</span>`
                : `<span class="auq-opt-num">${idx + 1}</span>`
            }
          </span>
          <span class="auq-opt-main">
            <span class="auq-option-label">${escapeHtml(opt.displayLabel)}</span>
            ${opt.recommended ? '<span class="auq-rec-tag">推荐</span>' : ""}
          </span>
          ${!q.multiSelect ? `<span class="auq-opt-check" aria-hidden="true">${selected ? SVG.check : ""}</span>` : ""}
        </button>`;
      })
      .join("");

    let otherRowHtml = "";
    if (q.allowOther) {
      const otherIdx = q.options.length;
      const otherSelected = Boolean(ans.otherSelected);
      const otherFocused = draft.focusedOptionIndex === otherIdx;
      otherRowHtml = `
      <div
        class="auq-option auq-option-other${otherSelected ? " is-selected" : ""}${otherFocused ? " is-focused" : ""}${q.multiSelect ? " is-multi" : " is-single"}"
        data-auq-opt-index="${otherIdx}"
        data-auq-other-row="1"
      >
        <button
          type="button"
          class="auq-opt-lead auq-other-lead"
          role="${q.multiSelect ? "checkbox" : "radio"}"
          aria-checked="${otherSelected ? "true" : "false"}"
          aria-label="其他，自定义输入"
          data-auq-action="toggle-other"
          tabindex="-1"
          ${busy ? "disabled" : ""}
        >
          ${
            q.multiSelect
              ? `<span class="auq-checkbox" aria-hidden="true">${otherSelected ? SVG.checkboxCheck : ""}</span>`
              : `<span class="auq-opt-num" aria-hidden="true">${otherIdx + 1}</span>`
          }
        </button>
        <input
          type="text"
          class="auq-other-input"
          data-auq-other-input
          data-auq-question-id="${escapeHtml(q.id)}"
          value="${escapeHtml(ans.otherText || "")}"
          placeholder="${escapeHtml(q.otherPlaceholder)}"
          autocomplete="off"
          ${busy ? "disabled" : ""}
        />
        ${!q.multiSelect ? `<span class="auq-opt-check" aria-hidden="true">${otherSelected ? SVG.check : ""}</span>` : ""}
      </div>`;
    }

    const primaryAction = isNextMode ? "next-step" : "submit";
    const primaryDisabled = isNextMode ? busy : busy || !allComplete;
    const primaryLabel = draft.submitting ? "提交中…" : isNextMode ? "下一题" : "提交";

    return `
      <section
        class="auq-card${animate ? " auq-animate-in" : ""}${busy ? " is-busy" : ""}"
        data-auq-card
        data-auq-prompt-id="${escapeHtml(prompt.id)}"
        data-auq-active-step="${stepIdx}"
        role="region"
        aria-label="${escapeHtml(prompt.title || questionText)}"
      >
        <div class="auq-top">
          <div class="auq-question-heading">
            <span class="auq-question-text">${escapeHtml(questionText)}</span>
            ${q.multiSelect ? '<span class="auq-inline-hint">可多选</span>' : ""}
            ${queueInlineHtml}
          </div>
          <div class="auq-top-actions">
            ${stepPagerHtml}
            <button type="button" class="auq-icon-btn" data-auq-action="collapse" title="收起 (Esc)" aria-label="收起面板" aria-expanded="true">
              ${SVG.chevronDown}
            </button>
            <button type="button" class="auq-icon-btn auq-icon-btn-close" data-auq-action="dismiss" title="跳过并关闭" aria-label="跳过并关闭" ${busy ? "disabled" : ""}>
              ${SVG.close}
            </button>
          </div>
        </div>

        <div class="auq-body" data-auq-body>
          <div class="auq-options" role="${q.multiSelect ? "group" : "radiogroup"}" aria-label="${escapeHtml(questionText)}">
            ${optionRowsHtml}
            ${otherRowHtml}
          </div>
        </div>

        ${draft.error ? `<div class="auq-error-bar" role="alert">${escapeHtml(draft.error)}</div>` : ""}

        <div class="auq-footer">
          <button type="button" class="auq-btn-text" data-auq-action="dismiss" ${busy ? "disabled" : ""}>
            ${draft.dismissing ? "跳过中…" : "跳过"}
          </button>
          <button
            type="button"
            class="auq-btn-primary${draft.submitting ? " is-loading" : ""}"
            data-auq-primary-btn
            data-auq-action="${primaryAction}"
            ${primaryDisabled ? "disabled" : ""}
          >
            ${draft.submitting ? '<span class="auq-spinner" aria-hidden="true"></span>' : ""}
            <span data-auq-primary-label>${escapeHtml(primaryLabel)}</span>
          </button>
        </div>
      </section>`;
  }

  function renderHost(record, { animate = false, focusOtherInput = false, preserveInputSelection = false } = {}) {
    const host = record.host;
    const { pendingList, chatId } = record;
    if (!pendingList.length) {
      host.classList.add("hidden");
      host.innerHTML = "";
      if (host.dataset) host.dataset.auqSig = "";
      return;
    }

    let savedOtherSel = null;
    if (preserveInputSelection && typeof document !== "undefined") {
      const ae = document.activeElement;
      if (ae && host.contains(ae) && ae.matches && ae.matches("[data-auq-other-input]")) {
        savedOtherSel = {
          qid: ae.getAttribute("data-auq-question-id") || "",
          start: typeof ae.selectionStart === "number" ? ae.selectionStart : null,
          end: typeof ae.selectionEnd === "number" ? ae.selectionEnd : null,
        };
      }
    }

    const { prompt, index } = resolveActivePrompt(record.scopeKey || chatId, pendingList);
    if (!prompt) {
      host.classList.add("hidden");
      host.innerHTML = "";
      return;
    }

    const draft = ensureDraft(prompt);
    const shouldAnimate = Boolean(animate && !draft.collapsed && !draft.hasAnimated);
    if (shouldAnimate) draft.hasAnimated = true;
    host.classList.remove("hidden");
    host.classList.toggle("is-collapsed", Boolean(draft.collapsed));
    host.innerHTML = draft.collapsed
      ? renderCollapsedBarHtml(prompt, draft, index, pendingList.length)
      : renderExpandedCardHtml(prompt, draft, index, pendingList.length, { animate: shouldAnimate });

    if (focusOtherInput && !draft.collapsed) {
      const inp = host.querySelector("[data-auq-other-input]");
      if (inp && typeof inp.focus === "function") {
        inp.focus();
        const len = inp.value.length;
        if (typeof inp.setSelectionRange === "function") {
          try {
            inp.setSelectionRange(len, len);
          } catch {}
        }
      }
    } else if (savedOtherSel && !draft.collapsed) {
      const inp = host.querySelector("[data-auq-other-input]");
      if (inp && (inp.getAttribute("data-auq-question-id") || "") === savedOtherSel.qid && typeof inp.focus === "function") {
        inp.focus();
        if (savedOtherSel.start !== null && typeof inp.setSelectionRange === "function") {
          try {
            inp.setSelectionRange(savedOtherSel.start, savedOtherSel.end ?? savedOtherSel.start);
          } catch {}
        }
      }
    }
  }

  // ==================== In-place Interactive Patch Helpers ====================

  function updatePrimaryButtonInPlace(host, prompt, draft) {
    const primaryBtn = host.querySelector("[data-auq-primary-btn]");
    if (!primaryBtn || draft.submitting) return;

    const questions = prompt.questions;
    const allComplete = isPromptComplete(prompt, draft);
    const busy = Boolean(draft.submitting || draft.dismissing);
    const isMultiQ = questions.length > 1;
    const isLastStep = draft.activeStep === questions.length - 1;
    const isNextMode = isMultiQ && !isLastStep && !allComplete;

    primaryBtn.setAttribute("data-auq-action", isNextMode ? "next-step" : "submit");
    primaryBtn.disabled = isNextMode ? busy : busy || !allComplete;
    const labelEl = primaryBtn.querySelector("[data-auq-primary-label]");
    if (labelEl) {
      labelEl.textContent = isNextMode ? "下一题" : "提交";
    }
  }

  function activateOtherRowInPlace(host, record, inp, { syncValue = false } = {}) {
    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    if (draft.submitting || draft.dismissing) return;

    const qid = inp.getAttribute("data-auq-question-id") || prompt.questions[draft.activeStep]?.id;
    const q = prompt.questions.find((item) => item.id === qid);
    if (!q || !q.allowOther) return;

    clearAutoAdvanceTimer(draft);
    const ans = getQuestionAnswerState(draft, q);
    const wasSelected = Boolean(ans.otherSelected);
    ans.otherSelected = true;
    if (!q.multiSelect) ans.selectedOptionIds.clear();
    if (syncValue) ans.otherText = String(inp.value ?? "");
    draft.focusedOptionIndex = q.options.length;

    if (draft.error && (syncValue || !wasSelected)) {
      draft.error = "";
      const errBar = host.querySelector(".auq-error-bar");
      if (errBar) errBar.remove();
    }

    const presetRows = host.querySelectorAll("[data-auq-opt-index]:not([data-auq-other-row])");
    for (const row of presetRows) {
      row.classList.remove("is-focused");
      if (!q.multiSelect) {
        row.classList.remove("is-selected");
        row.setAttribute("aria-checked", "false");
        const checkEl = row.querySelector(".auq-opt-check");
        if (checkEl) checkEl.innerHTML = "";
      }
    }

    const otherRow = host.querySelector('[data-auq-other-row="1"]');
    if (otherRow) {
      otherRow.classList.add("is-selected", "is-focused");
      const leadBtn = otherRow.querySelector('[data-auq-action="toggle-other"]');
      if (leadBtn) leadBtn.setAttribute("aria-checked", "true");
      if (q.multiSelect) {
        const boxEl = otherRow.querySelector(".auq-checkbox");
        if (boxEl) boxEl.innerHTML = SVG.checkboxCheck;
      } else {
        const checkEl = otherRow.querySelector(".auq-opt-check");
        if (checkEl) checkEl.innerHTML = SVG.check;
      }
    }

    updatePrimaryButtonInPlace(host, prompt, draft);
  }

  // ==================== Actions ====================

  function selectOptionByIndex(record, rowIdx, { viaKeyboard = false } = {}) {
    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    if (draft.submitting || draft.dismissing) return;

    const q = prompt.questions[draft.activeStep];
    if (!q) return;
    const totalRows = getQuestionRowCount(q);
    if (rowIdx < 0 || rowIdx >= totalRows) return;

    clearAutoAdvanceTimer(draft);
    draft.error = "";
    draft.focusedOptionIndex = rowIdx;
    const ans = getQuestionAnswerState(draft, q);

    // Case A: "Other / Custom" row
    if (q.allowOther && rowIdx === q.options.length) {
      if (q.multiSelect) {
        ans.otherSelected = !ans.otherSelected;
      } else {
        ans.selectedOptionIds.clear();
        ans.otherSelected = true;
      }
      renderHost(record, { focusOtherInput: ans.otherSelected });
      return;
    }

    // Case B: Preset option row
    const opt = q.options[rowIdx];
    if (!opt) return;

    let shouldAutoAdvance = false;
    if (q.multiSelect) {
      if (ans.selectedOptionIds.has(opt.id)) ans.selectedOptionIds.delete(opt.id);
      else ans.selectedOptionIds.add(opt.id);
    } else {
      ans.selectedOptionIds.clear();
      ans.selectedOptionIds.add(opt.id);
      ans.otherSelected = false;
      if (prompt.questions.length > 1 && draft.activeStep < prompt.questions.length - 1) {
        shouldAutoAdvance = true;
      }
    }

    renderHost(record);

    if (shouldAutoAdvance) {
      const targetStep = draft.activeStep + 1;
      const expectedPromptId = prompt.id;
      draft.autoAdvanceTimer = setTimeout(() => {
        draft.autoAdvanceTimer = null;
        if (draft.submitting || draft.dismissing || draft.collapsed) return;
        const cur = resolveActivePrompt(record.chatId, record.pendingList).prompt;
        if (!cur || cur.id !== expectedPromptId) return;
        if (targetStep < cur.questions.length) {
          draft.activeStep = targetStep;
          draft.focusedOptionIndex = -1;
          renderHost(record);
        }
      }, AUTO_ADVANCE_DELAY_MS);
    } else if (viaKeyboard) {
      const focusedBtn = record.host.querySelector(`[data-auq-opt-index="${rowIdx}"]`);
      if (focusedBtn && typeof focusedBtn.scrollIntoView === "function") {
        try {
          focusedBtn.scrollIntoView({ block: "nearest" });
        } catch {}
      }
    }
  }

  function goToStep(record, nextStep) {
    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    if (draft.submitting || draft.dismissing) return;
    const clamped = Math.max(0, Math.min(Number(nextStep) || 0, prompt.questions.length - 1));
    if (clamped === draft.activeStep) return;
    clearAutoAdvanceTimer(draft);
    draft.activeStep = clamped;
    draft.focusedOptionIndex = -1;
    draft.error = "";
    renderHost(record);
  }

  function switchQueuedPrompt(record, delta) {
    const list = record.pendingList;
    if (list.length <= 1) return;
    const { prompt, index } = resolveActivePrompt(record.scopeKey || record.chatId, list);
    if (prompt) {
      const oldDraft = draftByPromptId.get(prompt.id);
      if (oldDraft?.submitting || oldDraft?.dismissing) return;
      clearAutoAdvanceTimer(oldDraft);
    }
    const nextIdx = (index + delta + list.length) % list.length;
    activePromptByChatId.set(record.scopeKey || record.chatId, list[nextIdx].id);
    renderHost(record);
  }

  function setCollapsed(record, collapsed) {
    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    clearAutoAdvanceTimer(draft);
    draft.collapsed = Boolean(collapsed);
    renderHost(record);
  }

  async function submitActivePrompt(record) {
    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    if (draft.submitting || draft.dismissing) return;
    if (!isPromptComplete(prompt, draft)) {
      const firstUnanswered = prompt.questions.findIndex((q) => !isQuestionAnswered(q, draft.answers.get(q.id)));
      if (firstUnanswered >= 0 && firstUnanswered !== draft.activeStep) {
        draft.activeStep = firstUnanswered;
        draft.focusedOptionIndex = -1;
      }
      draft.error = "请先完成全部问题再提交";
      renderHost(record);
      return;
    }

    clearAutoAdvanceTimer(draft);
    draft.submitting = true;
    draft.error = "";
    renderHost(record);

    const apiFn = typeof record.opts?.api === "function" ? record.opts.api : defaultApiFetch;
    const payload = buildAnswerPayload(prompt, draft);
    const url = `/api/chats/${encodeURIComponent(record.chatId)}/questions/${encodeURIComponent(prompt.id)}/answer`;

    try {
      const res = await apiFn(url, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      draftByPromptId.delete(prompt.id);
      if (activePromptByChatId.get(record.scopeKey || record.chatId) === prompt.id) {
        activePromptByChatId.delete(record.scopeKey || record.chatId);
      }
      if (res?.chat && typeof record.opts?.onChatUpdated === "function") {
        record.opts.onChatUpdated(res.chat);
      } else {
        record.pendingList = record.pendingList.filter((p) => p.id !== prompt.id);
        record.sig = computePendingSignature(record.chatId, record.pendingList, record.memberId);
        if (record.host.dataset) record.host.dataset.auqSig = record.sig;
        renderHost(record);
      }
      record.opts?.showToast?.("已提交回答");
    } catch (err) {
      draft.submitting = false;
      draft.error = err?.message || "提交回答失败，请重试";
      renderHost(record);
    }
  }

  async function dismissActivePrompt(record) {
    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    if (draft.submitting || draft.dismissing) return;

    clearAutoAdvanceTimer(draft);
    draft.dismissing = true;
    draft.error = "";
    renderHost(record);

    const apiFn = typeof record.opts?.api === "function" ? record.opts.api : defaultApiFetch;
    const url = `/api/chats/${encodeURIComponent(record.chatId)}/questions/${encodeURIComponent(prompt.id)}/dismiss`;

    try {
      const res = await apiFn(url, {
        method: "POST",
        body: JSON.stringify({ reason: "user_dismissed", notifyAgent: false }),
      });
      draftByPromptId.delete(prompt.id);
      if (activePromptByChatId.get(record.scopeKey || record.chatId) === prompt.id) {
        activePromptByChatId.delete(record.scopeKey || record.chatId);
      }
      if (res?.chat && typeof record.opts?.onChatUpdated === "function") {
        record.opts.onChatUpdated(res.chat);
      } else {
        record.pendingList = record.pendingList.filter((p) => p.id !== prompt.id);
        record.sig = computePendingSignature(record.chatId, record.pendingList, record.memberId);
        if (record.host.dataset) record.host.dataset.auqSig = record.sig;
        renderHost(record);
      }
      record.opts?.showToast?.("已跳过提问");
    } catch (err) {
      draft.dismissing = false;
      draft.error = err?.message || "跳过失败，请重试";
      renderHost(record);
    }
  }

  // ==================== Event Delegation & Keyboard Handling ====================

  function bindHostEvents(host) {
    if (host._auqBound) return;
    host._auqBound = true;

    host.addEventListener("click", (ev) => {
      const record = activeHosts.get(host);
      if (!record || !record.pendingList.length) return;
      const target = ev.target && typeof ev.target.closest === "function" ? ev.target : null;
      if (!target) return;

      // Clicking directly on the inline custom input activates it in-place without rebuilding DOM
      const directOtherInput = target.closest("[data-auq-other-input]");
      if (directOtherInput) {
        activateOtherRowInPlace(host, record, directOtherInput, { syncValue: false });
        return;
      }

      const actionBtn = target.closest("[data-auq-action]");
      if (actionBtn) {
        const action = actionBtn.getAttribute("data-auq-action");
        if (action === "collapse") {
          setCollapsed(record, true);
        } else if (action === "expand") {
          setCollapsed(record, false);
        } else if (action === "dismiss") {
          void dismissActivePrompt(record);
        } else if (action === "submit") {
          void submitActivePrompt(record);
        } else if (action === "prev-step") {
          const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
          if (prompt) goToStep(record, ensureDraft(prompt).activeStep - 1);
        } else if (action === "next-step") {
          const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
          if (prompt) goToStep(record, ensureDraft(prompt).activeStep + 1);
        } else if (action === "queue-prev") {
          switchQueuedPrompt(record, -1);
        } else if (action === "queue-next") {
          switchQueuedPrompt(record, 1);
        } else if (action === "toggle-other") {
          const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
          if (prompt) {
            const draft = ensureDraft(prompt);
            const q = prompt.questions[draft.activeStep];
            if (q && q.allowOther) selectOptionByIndex(record, q.options.length);
          }
        }
        return;
      }

      // Clicking anywhere else on the inline "Other" row selects & focuses its input cleanly
      const otherRow = target.closest('[data-auq-other-row="1"]');
      if (otherRow) {
        const inp = otherRow.querySelector("[data-auq-other-input]");
        if (inp) {
          activateOtherRowInPlace(host, record, inp, { syncValue: false });
          if (typeof inp.focus === "function") inp.focus();
        }
        return;
      }

      const optBtn = target.closest("[data-auq-opt-index]:not([data-auq-other-row])");
      if (optBtn) {
        const idx = Number(optBtn.getAttribute("data-auq-opt-index"));
        if (Number.isFinite(idx)) selectOptionByIndex(record, idx);
      }
    });

    host.addEventListener("focusin", (ev) => {
      const record = activeHosts.get(host);
      if (!record || !record.pendingList.length) return;
      const inp = ev.target;
      if (!inp || typeof inp.matches !== "function" || !inp.matches("[data-auq-other-input]")) return;
      activateOtherRowInPlace(host, record, inp, { syncValue: false });
    });

    host.addEventListener("input", (ev) => {
      const record = activeHosts.get(host);
      if (!record || !record.pendingList.length) return;
      const inp = ev.target;
      if (!inp || typeof inp.matches !== "function" || !inp.matches("[data-auq-other-input]")) return;
      activateOtherRowInPlace(host, record, inp, { syncValue: true });
    });
  }

  function hasBlockingOverlayOpen(host) {
    if (typeof document === "undefined") return false;
    if (window.WorkbenchGlobalSearch?.isOpen?.()) return true;
    if (window.WorkbenchChatRefPicker?.isOpen?.()) return true;
    if (document.querySelector(".modal-backdrop:not(.hidden)")) return true;
    if (document.querySelector("[data-topbar-more-menu]:not(.hidden)")) return true;
    const lb = document.getElementById("t3ImageLightbox");
    if (lb && !lb.classList.contains("hidden")) return true;
    const openPopovers = "[data-mention-popover]:not(.hidden), [data-slash-popover]:not(.hidden), [data-t3-popover]:not(.hidden), [data-cp-hash-popover]:not(.hidden), [data-queue-popover]:not(.hidden)";
    if (document.querySelector(openPopovers)) return true;
    const composerRoot = host.closest ? host.closest(".t3-composer-container") : null;
    if (composerRoot && composerRoot.querySelector(openPopovers)) return true;
    return false;
  }

  function isEditableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT") return true;
    if (el.isContentEditable) return true;
    return false;
  }

  function pickActiveKeyboardHost() {
    if (typeof document === "undefined") return null;
    const activeEl = document.activeElement;
    const candidates = [];

    for (const [host, record] of [...activeHosts.entries()]) {
      if (!host || (typeof host.isConnected === "boolean" && !host.isConnected)) {
        activeHosts.delete(host);
        continue;
      }
      if (host.classList.contains("hidden") || !record.pendingList.length) continue;
      const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
      if (!prompt) continue;
      const draft = ensureDraft(prompt);
      if (draft.collapsed) continue;
      candidates.push(record);
    }

    if (!candidates.length) return null;
    if (activeEl) {
      for (const rec of candidates) if (rec.host.contains(activeEl)) return rec;
      const activeScope = activeEl.closest ? activeEl.closest(".wb-role-msg-view, .wb-shell, .pane-slot") : null;
      if (activeScope) {
        for (const rec of candidates) if (activeScope.contains(rec.host)) return rec;
        return null;
      }
    }
    return candidates[0];
  }

  function handleDocumentKeydown(ev) {
    if (!ev || ev.defaultPrevented) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.isComposing || ev.keyCode === 229) return;

    const record = pickActiveKeyboardHost();
    if (!record) return;
    if (hasBlockingOverlayOpen(record.host)) return;

    const { prompt } = resolveActivePrompt(record.scopeKey || record.chatId, record.pendingList);
    if (!prompt) return;
    const draft = ensureDraft(prompt);
    if (draft.collapsed || draft.submitting || draft.dismissing) return;

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const inOwnOtherInput = Boolean(
      activeEl &&
        record.host.contains(activeEl) &&
        typeof activeEl.matches === "function" &&
        activeEl.matches("[data-auq-other-input]"),
    );

    if (inOwnOtherInput) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof activeEl.blur === "function") activeEl.blur();
        return;
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        ev.stopPropagation();
        const q = prompt.questions[draft.activeStep];
        const ans = getQuestionAnswerState(draft, q);
        if (!isQuestionAnswered(q, ans)) return;
        if (draft.activeStep < prompt.questions.length - 1) {
          goToStep(record, draft.activeStep + 1);
        } else if (isPromptComplete(prompt, draft)) {
          void submitActivePrompt(record);
        }
      }
      return;
    }

    if (isEditableElement(activeEl)) return;

    const q = prompt.questions[draft.activeStep];
    if (!q) return;
    const rowCount = getQuestionRowCount(q);

    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      setCollapsed(record, true);
      return;
    }

    if (/^[1-9]$/.test(ev.key)) {
      const idx = Number(ev.key) - 1;
      if (idx < rowCount) {
        ev.preventDefault();
        selectOptionByIndex(record, idx, { viaKeyboard: true });
      }
      return;
    }

    if (ev.key === "ArrowDown") {
      if (rowCount > 0) {
        ev.preventDefault();
        draft.focusedOptionIndex = draft.focusedOptionIndex < 0 ? 0 : (draft.focusedOptionIndex + 1) % rowCount;
        renderHost(record);
      }
      return;
    }

    if (ev.key === "ArrowUp") {
      if (rowCount > 0) {
        ev.preventDefault();
        draft.focusedOptionIndex =
          draft.focusedOptionIndex < 0 ? rowCount - 1 : (draft.focusedOptionIndex - 1 + rowCount) % rowCount;
        renderHost(record);
      }
      return;
    }

    if (ev.key === "ArrowLeft" && prompt.questions.length > 1) {
      ev.preventDefault();
      if (draft.activeStep > 0) goToStep(record, draft.activeStep - 1);
      return;
    }

    if (ev.key === "ArrowRight" && prompt.questions.length > 1) {
      ev.preventDefault();
      if (draft.activeStep < prompt.questions.length - 1) goToStep(record, draft.activeStep + 1);
      return;
    }

    if (ev.key === " ") {
      if (activeEl && record.host.contains(activeEl) && activeEl.matches && activeEl.matches("[data-auq-action]")) {
        return;
      }
      if (rowCount > 0) {
        ev.preventDefault();
        const targetIdx = draft.focusedOptionIndex >= 0 && draft.focusedOptionIndex < rowCount ? draft.focusedOptionIndex : 0;
        selectOptionByIndex(record, targetIdx, { viaKeyboard: true });
      }
      return;
    }

    if (ev.key === "Enter" && !ev.shiftKey) {
      if (activeEl && record.host.contains(activeEl) && activeEl.matches && activeEl.matches("[data-auq-action]")) {
        return;
      }
      ev.preventDefault();
      const ans = getQuestionAnswerState(draft, q);
      if (!isQuestionAnswered(q, ans)) {
        if (rowCount > 0) {
          const targetIdx = draft.focusedOptionIndex >= 0 && draft.focusedOptionIndex < rowCount ? draft.focusedOptionIndex : 0;
          selectOptionByIndex(record, targetIdx, { viaKeyboard: true });
        }
        return;
      }
      if (draft.activeStep < prompt.questions.length - 1) {
        goToStep(record, draft.activeStep + 1);
        return;
      }
      if (isPromptComplete(prompt, draft)) {
        void submitActivePrompt(record);
      }
    }
  }

  function ensureGlobalKeydownBound() {
    if (docKeydownBound || typeof document === "undefined") return;
    docKeydownBound = true;
    document.addEventListener("keydown", handleDocumentKeydown, true);
  }

  // ==================== Public Sync Entry ====================

  function resolveHostElement(containerOrHost) {
    if (!containerOrHost) return null;
    if (typeof containerOrHost.matches === "function" && containerOrHost.matches("[data-ask-user-question-host]")) {
      return containerOrHost;
    }
    if (typeof containerOrHost.querySelector === "function") {
      return containerOrHost.querySelector("[data-ask-user-question-host]");
    }
    return null;
  }

  function syncHost(containerOrHost, chat, opts = {}) {
    const host = resolveHostElement(containerOrHost);
    if (!host) return false;

    const chatId = String(chat?.id || "").trim(), memberId = String(opts?.memberId || "").trim();
    const scopeKey = memberId ? `${chatId}::${memberId}` : chatId;
    const pendingList = getPendingPrompts(chat, memberId);
    const liveIds = new Set(pendingList.map((p) => p.id));
    if (chatId) pruneStaleDraftsForChat(chatId, liveIds, memberId);

    if (!pendingList.length) {
      activeHosts.delete(host);
      if (!host.classList.contains("hidden")) host.classList.add("hidden");
      host.classList.remove("is-collapsed");
      if (host.innerHTML) host.innerHTML = "";
      if (host.dataset) host.dataset.auqSig = "";
      return false;
    }

    ensureGlobalKeydownBound();
    bindHostEvents(host);

    const nextSig = computePendingSignature(chatId, pendingList, memberId);
    const prevRecord = activeHosts.get(host);
    const wasHidden = host.classList.contains("hidden") || !host.firstElementChild;

    const record = prevRecord || { host, chatId, memberId, scopeKey, pendingList, sig: "", opts };
    record.chatId = chatId; record.memberId = memberId; record.scopeKey = scopeKey;
    record.pendingList = pendingList; record.opts = opts || record.opts || {};
    activeHosts.set(host, record);

    if (!wasHidden && record.sig === nextSig && host.dataset?.auqSig === nextSig) {
      return false;
    }

    record.sig = nextSig;
    if (host.dataset) host.dataset.auqSig = nextSig;
    renderHost(record, {
      animate: wasHidden,
      preserveInputSelection: !wasHidden,
    });
    return true;
  }

  // ==================== Timeline Answered Card Renderer ====================

  function renderAnsweredCardHtml(resp) {
    if (!resp || typeof resp !== "object") return "";
    const items = Array.isArray(resp.items) ? resp.items : [];
    const note = String(resp.note ?? "").trim();
    if (!items.length && !note) return "";

    const title = String(resp.title ?? "").trim();
    const memberLabel = String(resp.memberLabel ?? "").trim();

    const rowsHtml = items
      .map((item, idx) => {
        if (!item || typeof item !== "object") return "";
        const header = String(item.header ?? "").trim();
        const question = String(item.question ?? "").trim();
        const selectedLabels = Array.isArray(item.selectedLabels)
          ? item.selectedLabels.map((s) => String(s ?? "").trim()).filter(Boolean)
          : [];
        const otherText = String(item.otherText ?? "").trim();

        const parts = [];
        if (selectedLabels.length) {
          parts.push(escapeHtml(selectedLabels.join("、")));
        }
        if (otherText) {
          parts.push(escapeHtml(otherText));
        }

        const qLabel = header || question || `问题 ${idx + 1}`;
        const titleAttr = question && question !== qLabel ? ` title="${escapeHtml(question)}"` : "";
        const answerHtml = parts.length
          ? parts.join('<span class="auq-ans-sep"> · </span>')
          : '<span class="auq-ans-empty">未填写</span>';

        return `
        <div class="auq-ans-row">
          <span class="auq-ans-q"${titleAttr}>${escapeHtml(qLabel)}</span>
          <span class="auq-ans-a">${answerHtml}</span>
        </div>`;
      })
      .filter(Boolean)
      .join("");

    const headHtml =
      title || memberLabel
        ? `
        <div class="auq-ans-head">
          <span class="auq-ans-icon" aria-hidden="true">${SVG.check}</span>
          <span class="auq-ans-title">${escapeHtml(title || "已确认回答")}</span>
          ${memberLabel ? `<span class="auq-ans-target">@${escapeHtml(memberLabel)}</span>` : ""}
        </div>`
        : "";

    const noteHtml = note ? `<div class="auq-ans-note">${escapeHtml(note)}</div>` : "";

    return `
      <div class="auq-answered-card" data-auq-answered-id="${escapeHtml(resp.questionPromptId || "")}">
        ${headHtml}
        ${rowsHtml ? `<div class="auq-ans-list">${rowsHtml}</div>` : ""}
        ${noteHtml}
      </div>`;
  }

  // ==================== Export Public API ====================

  window.WorkbenchAskUserQuestion = {
    syncHost,
    renderAnsweredCardHtml,
    clearChatDrafts,
    getPendingCount,
    computePendingSignature,
    _internal: {
      normalizeOption,
      normalizeQuestion,
      normalizePendingPrompt,
      isQuestionAnswered,
      isPromptComplete,
      buildAnswerPayload,
      draftByPromptId,
      activePromptByChatId,
      activeHosts,
      AUTO_ADVANCE_DELAY_MS,
    },
  };
})();
