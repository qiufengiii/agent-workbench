/* ==========================================================================
   Agent Workbench — Context Window & Token Usage Meter Component
   Minimal inline indicator · Zero-dependency Vanilla JS (window.WorkbenchContextMeter)
   ========================================================================== */

(function () {
  "use strict";

  const WARN_THRESHOLD_PCT = 75;
  const DANGER_THRESHOLD_PCT = 90;

  // Track delegated listeners per rootEl so repeated bindEvents calls stay idempotent
  const boundRoots = new WeakMap(); // rootEl -> { handler, onCompact }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toNum(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function formatTokens(n) {
    const num = Math.max(0, Math.round(Number(n) || 0));
    if (num >= 1_000_000) {
      const m = num / 1_000_000;
      return `${m >= 10 ? m.toFixed(0) : m.toFixed(2).replace(/\.?0+$/, "")}M`;
    }
    if (num >= 1_000) {
      const k = num / 1_000;
      return `${k >= 100 ? k.toFixed(0) : k.toFixed(1).replace(/\.0$/, "")}K`;
    }
    return String(num);
  }

  function formatDuration(ms) {
    const n = toNum(ms);
    if (!n) return "";
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = n / 1000;
    if (sec < 60) return `${sec.toFixed(1).replace(/\.0$/, "")}s`;
    const mins = Math.floor(sec / 60);
    const remSec = Math.round(sec % 60);
    return `${mins}m${remSec > 0 ? `${remSec}s` : ""}`;
  }

  function normalizeUsage(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const inputTokens = toNum(src.inputTokens ?? src.input_tokens);
    const outputTokens = toNum(src.outputTokens ?? src.output_tokens);
    const cachedTokens = toNum(src.cachedTokens ?? src.cached_tokens ?? src.cache_read_tokens);
    const thinkingTokens = toNum(src.thinkingTokens ?? src.thinking_tokens ?? src.reasoning_tokens);
    const totalTokens = toNum(src.totalTokens ?? src.total_tokens) || inputTokens + outputTokens + thinkingTokens;
    const contextWindowMax = toNum(src.contextWindowMax ?? src.context_window_max) || 200_000;
    const durationMs = toNum(src.durationMs ?? src.duration_ms);
    const model = String(src.model || "").trim();
    const rawReliable =
      src.contextUsageReliable !== undefined
        ? src.contextUsageReliable
        : src.context_usage_reliable !== undefined
          ? src.context_usage_reliable
          : undefined;
    let contextUsageReliable = rawReliable !== false;
    const rawContextTokens = toNum(src.contextTokens ?? src.context_tokens);
    // Never backfill contextTokens from cumulative totalTokens when contextUsageReliable === false
    const contextTokens = contextUsageReliable ? rawContextTokens || totalTokens : rawContextTokens;
    if (contextWindowMax > 0 && contextTokens > contextWindowMax * 1.5) {
      contextUsageReliable = false;
    }
    const compacting = Boolean(src.compacting);
    const compactingMode = String(src.compactingMode ?? src.compacting_mode ?? "")
      .trim()
      .toLowerCase();

    let pct = 0;
    if (contextUsageReliable && contextTokens > 0) {
      if (Number.isFinite(Number(src.contextUsagePct ?? src.context_usage_pct))) {
        pct = Number(src.contextUsagePct ?? src.context_usage_pct);
      } else {
        pct = contextWindowMax > 0 ? (contextTokens / contextWindowMax) * 100 : 0;
      }
      pct = Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
    }

    return {
      inputTokens,
      outputTokens,
      cachedTokens,
      thinkingTokens,
      totalTokens,
      contextTokens,
      contextWindowMax,
      contextUsagePct: pct,
      contextUsageReliable,
      compacting,
      compactingMode,
      durationMs,
      model,
    };
  }

  function computeLevel(pct) {
    const n = Number(pct) || 0;
    if (n >= DANGER_THRESHOLD_PCT) return "danger";
    if (n >= WARN_THRESHOLD_PCT) return "warn";
    return "normal";
  }

  function buildPlainTitle(u, { compactLoading = false, compactMode = "" } = {}) {
    const parts = [];
    if (compactLoading) {
      parts.push(compactMode === "auto" ? "自动压缩中" : "压缩中");
    }
    if (u.contextUsageReliable === false) {
      parts.push(
        `仅累计统计，无单步上下文水位 (累计 ${formatTokens(u.totalTokens)} · 窗口 ${formatTokens(u.contextWindowMax)})`,
      );
    } else {
      parts.push(`上下文水位 ${u.contextUsagePct}% (${formatTokens(u.contextTokens)} / ${formatTokens(u.contextWindowMax)})`);
    }
    parts.push(
      `Input: ${u.inputTokens.toLocaleString()}`,
      `Output: ${u.outputTokens.toLocaleString()}`,
      `Cached: ${u.cachedTokens.toLocaleString()}`,
      `Thinking: ${u.thinkingTokens.toLocaleString()}`,
    );
    if (u.durationMs > 0) parts.push(`耗时: ${formatDuration(u.durationMs)}`);
    if (u.model) parts.push(`模型: ${u.model}`);
    return parts.join(" · ");
  }

  function renderHtml(usage, opts = {}) {
    const u = normalizeUsage(usage);
    const isUnreliable = u.contextUsageReliable === false;
    const level = isUnreliable ? "normal" : computeLevel(u.contextUsagePct);
    const pctDisplay = isUnreliable ? "--" : `${Math.round(u.contextUsagePct)}%`;
    const barWidth = isUnreliable ? "0%" : `${Math.min(100, Math.max(0, u.contextUsagePct))}%`;
    const tokensDisplay = isUnreliable
      ? u.totalTokens > 0
        ? `累计 ${formatTokens(u.totalTokens)}`
        : `--/${formatTokens(u.contextWindowMax)}`
      : `${formatTokens(u.contextTokens)}/${formatTokens(u.contextWindowMax)}`;

    const compactLoading =
      opts?.compactLoading !== undefined ? Boolean(opts.compactLoading) : Boolean(u.compacting);
    const rawCompactMode = String(
      opts?.compactMode !== undefined ? opts.compactMode : u.compactingMode || "",
    )
      .trim()
      .toLowerCase();
    const compactMode = compactLoading ? (rawCompactMode === "auto" ? "auto" : "manual") : "";

    const showCompactPref = opts?.showCompactButton ?? "auto";
    const showCompact =
      compactLoading ||
      showCompactPref === true ||
      (showCompactPref === "auto" && !isUnreliable && u.contextUsagePct >= WARN_THRESHOLD_PCT);
    const compactDisabled = Boolean(opts?.compactDisabled || compactLoading);
    const chatId = String(opts?.chatId || "").trim();
    const memberId = String(opts?.memberId || "").trim();
    const extraCls = String(opts?.className || "").trim();
    const labelText = String(opts?.label || "").trim();

    const cacheBase = u.inputTokens + u.cachedTokens;
    const cacheRate = cacheBase > 0 && u.cachedTokens > 0 ? Math.round((u.cachedTokens / cacheBase) * 100) : 0;
    const plainTitle = buildPlainTitle(u, { compactLoading, compactMode });

    const compactBtnText = compactLoading
      ? compactMode === "auto"
        ? "自动压缩中…"
        : "压缩中…"
      : "压缩 /compact";
    const compactBtnTitle = compactLoading
      ? compactMode === "auto"
        ? "正在自动压缩当前上下文并重置会话窗口"
        : "正在压缩当前上下文"
      : "执行 /compact 压缩当前上下文";
    const compactBtnCls = [
      "ctx-compact-btn",
      `level-${level}`,
      compactLoading ? "is-compacting" : "",
      compactMode === "auto" ? "is-auto-compacting" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const compactBtnHtml = showCompact
      ? `
        <button
          type="button"
          class="${compactBtnCls}"
          data-ctx-action="compact"
          data-ctx-chat-id="${escapeHtml(chatId)}"
          data-ctx-member-id="${escapeHtml(memberId)}"
          data-ctx-pct="${escapeHtml(String(u.contextUsagePct))}"
          data-ctx-compacting="${escapeHtml(compactMode)}"
          aria-busy="${compactLoading ? "true" : "false"}"
          ${compactDisabled ? "disabled" : ""}
          title="${escapeHtml(compactBtnTitle)}"
        >${escapeHtml(compactBtnText)}</button>`
      : "";

    const levelBadgeText = compactLoading
      ? compactMode === "auto"
        ? "正在自动压缩上下文"
        : "正在压缩上下文"
      : isUnreliable
        ? "仅累计统计，无单步上下文水位"
        : level === "danger"
          ? "上下文即将耗尽"
          : level === "warn"
            ? "高水位建议压缩"
            : "上下文窗口";

    const tooltipPctDisplay = isUnreliable ? "--" : `${u.contextUsagePct}%`;

    const meterCls = [
      "ctx-meter",
      `level-${level}`,
      isUnreliable ? "is-unreliable" : "",
      compactLoading ? "is-compacting" : "",
      compactMode === "auto" ? "is-auto-compacting" : "",
      extraCls,
    ]
      .filter(Boolean)
      .join(" ");

    return `
      <div
        class="${escapeHtml(meterCls)}"
        data-ctx-meter="1"
        data-ctx-level="${level}"
        data-ctx-pct="${escapeHtml(String(u.contextUsagePct))}"
        data-ctx-reliable="${u.contextUsageReliable ? "1" : "0"}"
        data-ctx-compacting="${escapeHtml(compactMode)}"
        data-ctx-chat-id="${escapeHtml(chatId)}"
        data-ctx-member-id="${escapeHtml(memberId)}"
      >
        <div class="ctx-meter-pill level-${level}" tabindex="0" title="${escapeHtml(plainTitle)}" aria-label="${escapeHtml(plainTitle)}">
          ${labelText ? `<span class="ctx-meter-label">${escapeHtml(labelText)}</span>` : ""}
          <span class="ctx-meter-track" aria-hidden="true">
            <span class="ctx-meter-fill level-${level}" style="width: ${barWidth}"></span>
          </span>
          <span class="ctx-meter-pct">${escapeHtml(pctDisplay)}</span>
          <span class="ctx-meter-tokens">${escapeHtml(tokensDisplay)}</span>

          <div class="ctx-meter-tooltip" role="tooltip">
            <div class="ctx-tt-head">
              <span class="ctx-tt-title">${escapeHtml(levelBadgeText)}</span>
              <span class="ctx-tt-pct level-${level}">${escapeHtml(tooltipPctDisplay)}</span>
            </div>
            ${u.model ? `<div class="ctx-tt-model">${escapeHtml(u.model)}</div>` : ""}
            <div class="ctx-tt-grid">
              <span class="ctx-tt-k">Input</span>
              <span class="ctx-tt-v">${escapeHtml(u.inputTokens.toLocaleString())}</span>
              <span class="ctx-tt-k">Output</span>
              <span class="ctx-tt-v">${escapeHtml(u.outputTokens.toLocaleString())}</span>
              <span class="ctx-tt-k">Cached</span>
              <span class="ctx-tt-v">${escapeHtml(u.cachedTokens.toLocaleString())}${cacheRate > 0 ? ` (${cacheRate}%)` : ""}</span>
              <span class="ctx-tt-k">Thinking</span>
              <span class="ctx-tt-v">${escapeHtml(u.thinkingTokens.toLocaleString())}</span>
              <span class="ctx-tt-k">Total</span>
              <span class="ctx-tt-v">${escapeHtml(u.totalTokens.toLocaleString())}</span>
              ${
                u.durationMs > 0
                  ? `<span class="ctx-tt-k">Duration</span><span class="ctx-tt-v">${escapeHtml(formatDuration(u.durationMs))}</span>`
                  : ""
              }
            </div>
          </div>
        </div>
        ${compactBtnHtml}
      </div>`;
  }

  function bindEvents(rootEl, { onCompact } = {}) {
    if (!rootEl || typeof rootEl.addEventListener !== "function") {
      return () => {};
    }

    const existing = boundRoots.get(rootEl);
    if (existing) {
      existing.onCompact = typeof onCompact === "function" ? onCompact : null;
      return existing.unbind;
    }

    const state = {
      onCompact: typeof onCompact === "function" ? onCompact : null,
      handler: null,
      unbind: null,
    };

    state.handler = (ev) => {
      const btn =
        ev.target && typeof ev.target.closest === "function"
          ? ev.target.closest('[data-ctx-action="compact"]')
          : null;
      if (!btn || !rootEl.contains(btn)) return;
      if (btn.disabled) return;
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (typeof state.onCompact === "function") {
        state.onCompact({
          chatId: btn.getAttribute("data-ctx-chat-id") || "",
          memberId: btn.getAttribute("data-ctx-member-id") || "",
          pct: Number(btn.getAttribute("data-ctx-pct") || 0) || 0,
          button: btn,
          event: ev,
        });
      }
    };

    state.unbind = () => {
      rootEl.removeEventListener("click", state.handler);
      boundRoots.delete(rootEl);
    };

    rootEl.addEventListener("click", state.handler);
    boundRoots.set(rootEl, state);
    return state.unbind;
  }

  window.WorkbenchContextMeter = {
    renderHtml,
    bindEvents,
    formatTokens,
    computeLevel,
    WARN_THRESHOLD_PCT,
    DANGER_THRESHOLD_PCT,
    _internal: {
      normalizeUsage,
      escapeHtml,
      formatDuration,
      buildPlainTitle,
    },
  };
})();
