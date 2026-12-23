/* Agent Workbench — Usage & Quota Panel (window.WorkbenchUsagePanel) */
(function () {
  "use strict";

  const RANGES = [
    { id: "24h", label: "24 小时", defaultBucket: "1h" },
    { id: "7d", label: "7 天", defaultBucket: "1h" },
    { id: "30d", label: "30 天", defaultBucket: "1d" },
  ];
  const BUCKETS = [
    { id: "15m", label: "15 分钟" },
    { id: "30m", label: "30 分钟" },
    { id: "1h", label: "按小时" },
    { id: "1d", label: "按天" },
  ];
  const DEFAULT_KINDS = "cacheWrite,input,reasoning,output";
  const ALL_KINDS = "cacheWrite,input,reasoning,output,cacheRead";

  let deps = { api: null, onOpenChat: () => {}, showToast: () => {} };
  const state = {
    hostEl: null, loading: false, quotaRefreshing: false, loadedOnce: false, error: "",
    quotaMode: "remaining", quotas: [], quotaProviders: [], quotaError: "",
    range: "7d", bucket: "1h", includeCacheRead: false, metric: "tokens",
    provider: "all", project: "all", summary: null,
    expandedChatId: "", chatDetails: new Map(), requestSeq: 0, boundListener: null,
  };

  const getCharts = () => (typeof window !== "undefined" && window.WorkbenchUsageCharts) || globalThis.WorkbenchUsageCharts || null;
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const toNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  const fmtTokens = (n) => getCharts()?.formatTokens?.(n) ?? String(Math.round(toNum(n)));
  const fmtUsd = (n) => getCharts()?.formatUsd?.(n) ?? `$${toNum(n).toFixed(2)}`;
  const fmtCny = (n) => { const v = toNum(n); return v > 100 ? `¥${Math.round(v)}` : `¥${v.toFixed(2)}`; };
  const fmtPct = (n) => {
    const val = Number(n);
    if (!Number.isFinite(val)) return "—";
    const clamped = Math.max(0, Math.min(100, val));
    return `${(Math.round(clamped * 10) / 10).toFixed(1).replace(/\.0$/, "")}%`;
  };

  const QUOTA_NOTICE_MAP = [
    ["No Claude Code usage cache or signed-in config found", "未检测到本地登录或配额缓存"],
    ["Claude Code config found without cachedUsageUtilization", "本地配置暂无配额缓存"],
    ["No Codex home directory found", "未检测到 Codex 本地目录"],
    ["No rate_limits records found in recent Codex sessions", "近期会话暂无配额记录"],
    ["No Codex session rollouts found", "暂无 Codex 会话记录"],
    ["Quota read failed", "配额读取失败"],
  ];

  function localizeQuotaNotice(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return "";
    const exact = QUOTA_NOTICE_MAP.find(([en]) => en === text);
    if (exact) return exact[1];
    if (/^Manual refresh required(?:\s*\([^)]*\))?$/i.test(text)) return "点击「刷新配额」手动采集";
    if (/^Reused fresh cachedUsageUtilization\b/i.test(text)) return "已复用本地缓存";
    const cachedMatch = text.match(/^Cached\b.*?\((\d+)\s*m\s*old\)/i);
    if (cachedMatch) return `缓存数据（${cachedMatch[1]}m 前），点击刷新更新`;
    const graceMatch = text.match(/^Retaining previous reading \(grace window\):\s*(.+)$/i);
    if (graceMatch) return `保留上次读数（宽限期内）：${graceMatch[1].trim()}`;
    return text;
  }

  function fmtDurationFromMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return "";
    const mins = Math.ceil(n / 60000);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60), remM = mins % 60;
    if (hours < 24) return remM > 0 ? `${hours}h ${remM}m` : `${hours}h`;
    const days = Math.floor(hours / 24), remH = hours % 24;
    return remH > 0 ? `${days}d ${remH}h` : `${days}d`;
  }

  async function requestApi(url, opts = {}) {
    if (typeof deps.api === "function") return await deps.api(url, opts);
    const resp = await fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${resp.status}`);
    return data;
  }

  function normalizeQuotasPayload(payload) {
    const src = payload && typeof payload === "object" ? payload : {};
    const mode = src.displayMode || src.preferences?.displayMode || src.preferences?.mode || src.mode;
    if (mode === "used" || mode === "remaining") state.quotaMode = mode;

    const providers = Array.isArray(src.providers) ? src.providers.filter(Boolean) : [];
    state.quotaProviders = providers;
    const rows = [];
    for (const p of providers) {
      const providerId = String(p.id || p.provider || "unknown");
      const providerName = String(p.name || providerId);
      const svcIndicator = String(p.serviceStatus?.indicator || "").toLowerCase();
      const svcMsg = svcIndicator && svcIndicator !== "none" ? String(p.serviceStatus?.description || svcIndicator) : "";
      const accounts = Array.isArray(p.accounts) ? p.accounts.filter(Boolean) : [];
      if (!accounts.length) {
        rows.push({
          provider: providerId,
          providerName,
          label: providerName,
          usedPct: null,
          remainingPct: null,
          status: String(p.status || "unavailable"),
          notice: String(p.notice || svcMsg || ""),
          lastReadAt: p.lastReadAt || null,
          isSummaryOnly: true,
        });
        continue;
      }
      for (const acct of accounts) {
        const acctLabel = String(acct.label || acct.id || "").trim();
        const plan = String(acct.plan || "").trim();
        const windows = Array.isArray(acct.windows) ? acct.windows.filter(Boolean) : [];
        if (!windows.length) {
          rows.push({
            provider: providerId,
            providerName,
            accountLabel: acctLabel,
            plan,
            isCurrent: Boolean(acct.isCurrent),
            label: [providerName, acctLabel].filter(Boolean).join(" · "),
            usedPct: null,
            status: String(p.status || "unavailable"),
            notice: String(p.notice || svcMsg || ""),
            lastReadAt: p.lastReadAt || null,
            isSummaryOnly: true,
          });
          continue;
        }
        for (const w of windows) {
          rows.push({
            provider: providerId,
            providerName,
            accountLabel: acctLabel,
            plan,
            isCurrent: Boolean(acct.isCurrent),
            label: [providerName, acctLabel && acctLabel !== "default" ? acctLabel : "", w.label || w.window || w.id].filter(Boolean).join(" · "),
            usedPct: w.usedPct,
            remainingPct: w.remainingPct,
            resetAt: w.resetAt ?? w.resetsAt ?? null,
            resetInMs: w.resetInMs ?? null,
            burnRatePerHour: w.burnRatePerHour ?? w.burnRatePctPerHour ?? w.burnRate ?? null,
            exhaustsAt: w.exhaustsAt ?? null,
            exhaustInMs: w.exhaustInMs ?? w.timeToExhaustMs ?? null,
            status: String(p.status || w.status || "ok"),
            error: String(w.error || ""),
            notice: String(w.error || (p.status === "error" || p.status === "stale" ? p.notice : svcMsg) || ""),
            lastReadAt: p.lastReadAt || null,
          });
        }
      }
    }
    if (rows.length) return rows;

    const legacy = Array.isArray(src.quotas) ? src.quotas : Array.isArray(src.accounts) ? src.accounts : Array.isArray(src.items) ? src.items : [];
    return legacy.filter(Boolean);
  }

  function renderQuotaRowHtml(q) {
    const provider = String(q.provider || q.vendor || "unknown");
    const providerName = String(q.providerName || provider);
    const label = String(q.label || q.windowLabel || q.window || q.plan || providerName);
    const status = String(q.status || "");
    const hasError = Boolean(String(q.error || "").trim());
    const isError = status === "error" || hasError;
    const isWarnStatus = status === "stale" || status === "degraded";
    const isAlertStatus = isError || isWarnStatus;

    if (q.isSummaryOnly && !isAlertStatus) {
      const note = localizeQuotaNotice(q.error || q.notice) || (status === "signed_out" ? "未检测到本地登录" : "未采集");
      return `<div class="up-quota-row is-compact" data-quota-provider="${esc(provider)}">`
        + `<div class="up-quota-top"><div class="up-quota-title-wrap"><span class="up-quota-dot is-muted" aria-hidden="true"></span><span class="up-quota-title">${esc(label)}</span></div>`
        + `<span class="up-quota-status-text">${esc(note)}</span></div></div>`;
    }

    const usedPct = Number.isFinite(Number(q.usedPct)) && q.usedPct !== null
      ? Math.max(0, Math.min(100, Number(q.usedPct)))
      : Number.isFinite(Number(q.remainingPct)) && q.remainingPct !== null
        ? Math.max(0, Math.min(100, 100 - Number(q.remainingPct)))
        : null;
    const displayPct = usedPct === null ? null : state.quotaMode === "used" ? usedPct : Math.max(0, Math.min(100, 100 - usedPct));
    const levelClass = usedPct === null
      ? (isError ? "is-danger" : isWarnStatus ? "is-warn" : "is-muted")
      : usedPct >= 95 ? "is-danger" : usedPct >= 80 ? "is-warn" : "is-normal";
    const rightText = displayPct !== null
      ? `${state.quotaMode === "used" ? "已用" : "剩余"} ${fmtPct(displayPct)}`
      : (isError ? "采集异常" : status === "stale" ? "数据已过期" : status === "degraded" ? "状态降级" : "");

    const now = Date.now();
    const resetMs = Number(q.resetInMs) || (q.resetAt ? Number(new Date(q.resetAt).getTime()) - now : 0);
    const burnRate = Number(q.burnRatePerHour ?? q.burnRatePctPerHour ?? q.burnRate);
    const exhaustMs = Number(q.exhaustInMs ?? q.timeToExhaustMs) || (q.exhaustsAt ? Number(new Date(q.exhaustsAt).getTime()) - now : 0);
    const meta = [];
    if (providerName && !label.includes(providerName)) meta.push(providerName);
    if (q.plan) meta.push(q.plan);
    if (q.isCurrent) meta.push("当前账号");
    if (resetMs > 0) meta.push(`重置于 ${fmtDurationFromMs(resetMs)}`);
    else if (q.resetText) meta.push(String(q.resetText));
    if (Number.isFinite(burnRate) && burnRate > 0) meta.push(`燃烧率 ${burnRate.toFixed(1).replace(/\.0$/, "")}%/h`);
    if (exhaustMs > 0) meta.push(`预计 ${fmtDurationFromMs(exhaustMs)} 后耗尽`);
    else if (q.exhaustText) meta.push(String(q.exhaustText));
    if (!isAlertStatus && q.notice) meta.push(localizeQuotaNotice(q.notice));
    const alertText = isAlertStatus ? localizeQuotaNotice(q.error || q.notice || q.statusMessage || "配额采集异常") : "";

    return `<div class="up-quota-row" data-quota-provider="${esc(provider)}">`
      + `<div class="up-quota-top"><div class="up-quota-title-wrap"><span class="up-quota-dot ${levelClass}" aria-hidden="true"></span><span class="up-quota-title">${esc(label)}</span></div>`
      + (rightText ? `<span class="up-quota-pct ${levelClass}">${esc(rightText)}</span>` : "") + `</div>`
      + (displayPct !== null ? `<div class="up-quota-track"><span class="up-quota-fill ${levelClass}" style="width:${displayPct.toFixed(1)}%"></span></div>` : "")
      + (meta.length ? `<div class="up-quota-meta">${meta.map((m) => `<span>${esc(m)}</span>`).join('<span class="up-sep">·</span>')}</div>` : "")
      + (alertText ? `<div class="up-inline-alert ${isError ? "is-error" : "is-warn"}" role="alert">${esc(alertText)}</div>` : "")
      + `</div>`;
  }

  function renderQuotasSectionHtml() {
    const modeRem = state.quotaMode !== "used";
    const body = state.quotaError
      ? `<div class="up-inline-alert is-error" role="alert">${esc(state.quotaError)}</div>`
      : state.quotas.length ? `<div class="up-quota-list">${state.quotas.map(renderQuotaRowHtml).join("")}</div>` : `<div class="up-empty-inline">暂无配额数据</div>`;
    return `<section class="up-section" aria-label="账号配额与燃烧率"><div class="up-section-head">`
      + `<h3 class="up-section-title">账号配额与燃烧率</h3><div class="up-head-controls">`
      + `<div class="up-segmented" role="group" aria-label="配额显示口径">`
      + `<button type="button" class="up-seg-btn${modeRem ? " active" : ""}" data-up-quota-mode="remaining" aria-pressed="${modeRem}">剩余</button>`
      + `<button type="button" class="up-seg-btn${!modeRem ? " active" : ""}" data-up-quota-mode="used" aria-pressed="${!modeRem}">已用</button></div>`
      + `<button type="button" class="up-ghost-btn" data-up-action="refresh-quotas"${state.quotaRefreshing ? " disabled" : ""}>${state.quotaRefreshing ? "刷新中…" : "刷新配额"}</button>`
      + `</div></div>${body}</section>`;
  }

  function renderFiltersHtml() {
    const filters = state.summary?.availableFilters || state.summary?.facets || {};
    const providers = Array.isArray(filters.providers) ? filters.providers : Array.isArray(state.summary?.providers) ? state.summary.providers : [];
    const projects = Array.isArray(filters.projects) ? filters.projects : Array.isArray(state.summary?.projects) ? state.summary.projects : [];
    const rangeTabs = RANGES.map((r) => `<button type="button" class="up-tab${state.range === r.id ? " active" : ""}" role="tab" data-up-range="${esc(r.id)}" aria-selected="${state.range === r.id}">${esc(r.label)}</button>`).join("");
    const bucketOpts = BUCKETS.map((b) => `<option value="${esc(b.id)}"${state.bucket === b.id ? " selected" : ""}>${esc(b.label)}</option>`).join("");
    const optList = (arr, cur, allLabel, idKey, lblKey) =>
      [`<option value="all"${cur === "all" ? " selected" : ""}>${allLabel}</option>`, ...arr.map((p) => {
        const val = typeof p === "object" ? String(p[idKey] || p.id || "") : String(p || "");
        const lbl = typeof p === "object" ? String(p[lblKey] || p.label || val) : val;
        return val ? `<option value="${esc(val)}"${cur === val ? " selected" : ""}>${esc(lbl)}</option>` : "";
      })].join("");

    return `<div class="up-toolbar"><div class="up-tabs" role="tablist" aria-label="统计时间范围">${rangeTabs}</div>`
      + `<div class="up-filter-controls"><select class="up-select" data-up-select="bucket" aria-label="分桶粒度">${bucketOpts}</select>`
      + `<div class="up-segmented" role="group" aria-label="缓存读取口径">`
      + `<button type="button" class="up-seg-btn${!state.includeCacheRead ? " active" : ""}" data-up-cache-read="0" aria-pressed="${!state.includeCacheRead}">不含缓存读取</button>`
      + `<button type="button" class="up-seg-btn${state.includeCacheRead ? " active" : ""}" data-up-cache-read="1" aria-pressed="${state.includeCacheRead}">全部 Token</button></div>`
      + `<div class="up-segmented" role="group" aria-label="指标单位">`
      + `<button type="button" class="up-seg-btn${state.metric === "tokens" ? " active" : ""}" data-up-metric="tokens" aria-pressed="${state.metric === "tokens"}">Token</button>`
      + `<button type="button" class="up-seg-btn${state.metric === "cost" ? " active" : ""}" data-up-metric="cost" aria-pressed="${state.metric === "cost"}">费用</button></div>`
      + `<select class="up-select" data-up-select="provider" aria-label="筛选 Provider">${optList(providers, state.provider, "全部模型源", "provider", "label")}</select>`
      + `<select class="up-select" data-up-select="project" aria-label="筛选项目">${optList(projects, state.project, "全部项目", "projectId", "projectLabel")}</select></div></div>`;
  }

  function renderStatsStripHtml() {
    const t = state.summary?.totals || state.summary || {};
    const hitPct = Number(t.cacheHitRatePct ?? (t.cacheHitRate !== undefined ? Number(t.cacheHitRate) * 100 : NaN));
    const cwTokens = toNum(t.cacheWriteTokens ?? 0);
    const totalTokens = state.includeCacheRead ? (t.totalTokens ?? t.tokens ?? 0) : (t.effectiveTokens ?? t.totalTokens ?? t.tokens ?? 0);
    const recacheCost = t.recacheCostUsd ?? t.cacheWriteCostUsd ?? t.cacheRewriteCostUsd ?? 0;
    const costCny = toNum(t.estimatedCostCny ?? 0);
    const recacheSub = cwTokens > 0
      ? `<div class="up-stat-sub">${esc(fmtTokens(cwTokens))} 写入</div>`
      : toNum(recacheCost) === 0 && toNum(t.turns) > 0
        ? `<div class="up-stat-sub">0 次重写</div>`
        : "";
    return `<div class="up-stats-strip" role="region" aria-label="用量概览指标">`
      + `<div class="up-stat-cell"><div class="up-stat-label">总消耗</div><div class="up-stat-value">${esc(fmtTokens(totalTokens))}</div></div>`
      + `<div class="up-stat-cell"><div class="up-stat-label">API 估算</div><div class="up-stat-value">≈${esc(fmtUsd(t.estimatedCostUsd ?? t.costUsd ?? t.totalCostUsd ?? 0))}</div>${costCny > 0 ? `<div class="up-stat-sub">≈${esc(fmtCny(costCny))}</div>` : ""}</div>`
      + `<div class="up-stat-cell"><div class="up-stat-label">缓存命中率</div><div class="up-stat-value">${Number.isFinite(hitPct) ? esc(fmtPct(hitPct)) : "—"}</div></div>`
      + `<div class="up-stat-cell"><div class="up-stat-label">缓存重写成本</div><div class="up-stat-value">≈${esc(fmtUsd(recacheCost))}</div>${recacheSub}</div></div>`;
  }

  function renderChatDetailHtml(chatId, summaryRow) {
    const ds = state.chatDetails.get(chatId), charts = getCharts();
    if (ds?.loading) return `<div class="up-chat-detail-inner"><div class="up-empty-inline">加载中…</div></div>`;
    if (ds?.error) return `<div class="up-chat-detail-inner"><div class="up-inline-alert is-error">${esc(ds.error)}</div></div>`;
    const d = ds?.data || summaryRow || {};
    const ownTok = d.ownVsWorkers?.ownTokens ?? d.ownTokens ?? d.managerTokens ?? d.breakdown?.ownTokens ?? summaryRow?.ownTokens;
    const workerTok = d.ownVsWorkers?.workerTokens ?? d.workerTokens ?? d.subagentTokens ?? d.breakdown?.workerTokens ?? summaryRow?.workerTokens;
    const members = Array.isArray(d.ownVsWorkers?.members) ? d.ownVsWorkers.members : Array.isArray(d.members) ? d.members : [];
    const turns = Array.isArray(d.turns) ? d.turns : Array.isArray(d.contextTurns) ? d.contextTurns : [];
    const compactions = toNum(d.compactions ?? turns.filter((t) => t?.compacted).length);
    const membersHtml = members.length
      ? `<div class="up-member-list">${members.slice(0, 6).map((m) => `<span class="up-member-chip">${esc(m.label || m.role || m.memberId)} · ${esc(fmtTokens(m.tokens))}</span>`).join("")}</div>`
      : "";
    return `<div class="up-chat-detail-inner">`
      + (charts ? charts.renderSplitBarHtml(ownTok, workerTok) : "")
      + membersHtml
      + `<div class="up-detail-meta"><span>轮次 ${turns.length || toNum(d.turnCount)}</span><span class="up-sep">·</span><span>压缩次数 ${compactions}</span>${d.projectId || d.projectLabel ? `<span class="up-sep">·</span><span>${esc(d.projectLabel || d.projectId)}</span>` : ""}</div>`
      + (charts ? charts.renderContextLineSvg(turns) : "")
      + `<div class="up-detail-actions"><button type="button" class="up-ghost-btn is-jump" data-up-open-chat="${esc(chatId)}">跳转对话</button></div></div>`;
  }

  function renderTopChatsHtml() {
    const list = Array.isArray(state.summary?.topChats) ? state.summary.topChats : [];
    if (!list.length) return `<div class="up-empty-inline">暂无排行数据</div>`;
    return `<div class="up-chat-list">${list.map((row) => {
      const id = String(row.chatId || row.id || ""), isOpen = Boolean(id && state.expandedChatId === id);
      const hitVal = row.cacheHitRatePct ?? (row.cacheHitRate !== undefined ? Number(row.cacheHitRate) * 100 : undefined);
      const meta = [row.projectLabel || row.projectId, row.provider, Number.isFinite(Number(hitVal)) ? `命中 ${fmtPct(hitVal)}` : ""].filter(Boolean);
      return `<div class="up-chat-item${isOpen ? " is-expanded" : ""}" data-up-chat-item="${esc(id)}">`
        + `<button type="button" class="up-chat-row" data-up-toggle-chat="${esc(id)}" aria-expanded="${isOpen}">`
        + `<div class="up-chat-main"><div class="up-chat-title">${esc(row.title || row.chatTitle || id || "未命名对话")}</div>${meta.length ? `<div class="up-chat-meta">${esc(meta.join(" · "))}</div>` : ""}</div>`
        + `<div class="up-chat-metrics"><span class="up-chat-tokens">${esc(fmtTokens(row.totalTokens ?? row.tokens))}</span><span class="up-chat-cost">≈${esc(fmtUsd(row.costUsd ?? row.cost))}</span></div></button>`
        + (isOpen ? `<div class="up-chat-detail">${renderChatDetailHtml(id, row)}</div>` : "") + `</div>`;
    }).join("")}</div>`;
  }

  function render() {
    if (!state.hostEl) return;
    const charts = getCharts();
    const kinds = (state.includeCacheRead ? ALL_KINDS : DEFAULT_KINDS).split(",");
    state.hostEl.innerHTML = `<div class="up-panel">`
      + renderQuotasSectionHtml()
      + `<section class="up-section" aria-label="Token 与费用统计">`
      + `<div class="up-section-head"><h3 class="up-section-title">Token 与费用统计</h3><div class="up-head-controls">`
      + `<button type="button" class="up-ghost-btn" data-up-action="refresh"${state.loading ? " disabled" : ""}>${state.loading ? "刷新中…" : "刷新统计"}</button>`
      + `</div></div>`
      + renderFiltersHtml()
      + (state.error ? `<div class="up-inline-alert is-error" role="alert">${esc(state.error)}</div>` : "")
      + renderStatsStripHtml()
      + `<div class="up-block"><div class="up-block-head"><span class="up-block-title">趋势分布</span>${charts ? charts.renderTokenLegendHtml(kinds, { metric: state.metric }) : ""}</div>${charts ? charts.renderTokenBarsSvg(state.summary?.series || [], { kinds, metric: state.metric, height: 190 }) : ""}</div>`
      + `<div class="up-block"><div class="up-block-head"><span class="up-block-title">7 天活跃热力图</span></div>${charts ? charts.renderHeatmapSvg(state.summary?.heatmap || null) : ""}</div>`
      + `<div class="up-block"><div class="up-block-head"><span class="up-block-title">高消耗对话</span></div>${renderTopChatsHtml()}</div></section></div>`;
    charts?.bindChartInteractions(state.hostEl);
  }

  async function refreshSummary({ silent = false } = {}) {
    const seq = ++state.requestSeq;
    if (!silent) { state.loading = true; render(); }
    const qs = new URLSearchParams({
      range: state.range,
      bucket: state.bucket,
      kinds: state.includeCacheRead ? ALL_KINDS : DEFAULT_KINDS,
    });
    if (state.provider && state.provider !== "all") qs.set("provider", state.provider);
    if (state.project && state.project !== "all") qs.set("project", state.project);
    try {
      const data = await requestApi(`/api/usage/summary?${qs.toString()}`, { method: "GET" });
      if (seq !== state.requestSeq) return;
      state.summary = data && typeof data === "object" ? data : null;
      state.error = "";
      state.loadedOnce = true;
    } catch (err) {
      if (seq !== state.requestSeq) return;
      state.error = err?.message || String(err || "加载用量汇总失败");
      if (!silent) deps.showToast?.(`加载用量失败: ${state.error}`, true);
    } finally {
      if (seq === state.requestSeq) { state.loading = false; render(); }
    }
  }

  async function refreshQuotas({ forcePost = false, silent = false } = {}) {
    state.quotaRefreshing = true;
    if (!silent) render();
    try {
      const data = forcePost ? await requestApi("/api/quotas/refresh", { method: "POST", body: "{}" }) : await requestApi("/api/quotas", { method: "GET" });
      state.quotas = normalizeQuotasPayload(data);
      state.quotaError = "";
    } catch (err) {
      state.quotaError = err?.message || String(err || "获取配额失败");
      if (forcePost) deps.showToast?.(`刷新配额失败: ${state.quotaError}`, true);
    } finally {
      state.quotaRefreshing = false;
      render();
    }
  }

  async function fetchChatDetail(chatId) {
    if (!chatId) return;
    state.chatDetails.set(chatId, { loading: true, error: "", data: null });
    render();
    try {
      const data = await requestApi(`/api/usage/chats/${encodeURIComponent(chatId)}`, { method: "GET" });
      state.chatDetails.set(chatId, { loading: false, error: "", data });
    } catch (err) {
      state.chatDetails.set(chatId, { loading: false, error: err?.message || "加载明细失败", data: null });
    }
    render();
  }

  async function refresh({ silent = false } = {}) {
    const reopenChatId = state.expandedChatId;
    state.chatDetails.clear();
    const tasks = [refreshQuotas({ forcePost: false, silent }), refreshSummary({ silent })];
    if (reopenChatId) tasks.push(fetchChatDetail(reopenChatId));
    await Promise.all(tasks);
    return { quotas: state.quotas, summary: state.summary };
  }

  async function setQuotaMode(nextMode) {
    const mode = nextMode === "used" ? "used" : "remaining";
    if (state.quotaMode === mode) return;
    const prev = state.quotaMode;
    state.quotaMode = mode;
    render();
    try {
      await requestApi("/api/quotas/preferences", { method: "PUT", body: JSON.stringify({ displayMode: mode, mode }) });
    } catch (err) {
      state.quotaMode = prev;
      render();
      deps.showToast?.(`保存配额偏好失败: ${err?.message || err}`, true);
    }
  }

  async function toggleChatDetail(chatId) {
    if (!chatId) return;
    if (state.expandedChatId === chatId) { state.expandedChatId = ""; render(); return; }
    state.expandedChatId = chatId;
    if (!state.chatDetails.has(chatId)) { await fetchChatDetail(chatId); return; }
    render();
  }

  function handleClick(ev) {
    const t = ev?.target;
    if (!t || typeof t.closest !== "function") return;
    const modeBtn = t.closest("[data-up-quota-mode]");
    if (modeBtn) return void setQuotaMode(modeBtn.getAttribute("data-up-quota-mode"));
    const act = t.closest("[data-up-action]")?.getAttribute("data-up-action");
    if (act === "refresh") return void refresh({ silent: false });
    if (act === "refresh-quotas") return void refreshQuotas({ forcePost: true, silent: false });
    const rangeBtn = t.closest("[data-up-range]");
    if (rangeBtn) {
      const meta = RANGES.find((r) => r.id === rangeBtn.getAttribute("data-up-range"));
      if (meta && state.range !== meta.id) { state.range = meta.id; state.bucket = meta.defaultBucket; refreshSummary({ silent: false }); }
      return;
    }
    const cacheBtn = t.closest("[data-up-cache-read]");
    if (cacheBtn) {
      const include = cacheBtn.getAttribute("data-up-cache-read") === "1";
      if (state.includeCacheRead !== include) { state.includeCacheRead = include; refreshSummary({ silent: false }); }
      return;
    }
    const metricBtn = t.closest("[data-up-metric]");
    if (metricBtn) {
      const metric = metricBtn.getAttribute("data-up-metric") === "cost" ? "cost" : "tokens";
      if (state.metric !== metric) { state.metric = metric; render(); }
      return;
    }
    const toggleChat = t.closest("[data-up-toggle-chat]")?.getAttribute("data-up-toggle-chat");
    if (toggleChat) return void toggleChatDetail(toggleChat);
    const openChat = t.closest("[data-up-open-chat]")?.getAttribute("data-up-open-chat");
    if (openChat) deps.onOpenChat?.(openChat);
  }

  function handleChange(ev) {
    const sel = ev?.target?.closest?.("[data-up-select]");
    if (!sel) return;
    const key = sel.getAttribute("data-up-select"), val = String(sel.value || "");
    if (key === "bucket" && BUCKETS.some((b) => b.id === val)) { state.bucket = val; refreshSummary({ silent: false }); }
    else if (key === "provider") { state.provider = val || "all"; refreshSummary({ silent: false }); }
    else if (key === "project") { state.project = val || "all"; refreshSummary({ silent: false }); }
  }

  function unbindHost() {
    if (state.hostEl && state.boundListener) {
      state.hostEl.removeEventListener?.("click", state.boundListener.onClick);
      state.hostEl.removeEventListener?.("change", state.boundListener.onChange);
    }
    state.boundListener = null;
  }

  function init(nextDeps = {}) { deps = { ...deps, ...(nextDeps || {}) }; return publicApi; }

  function mount(hostEl) {
    if (!hostEl) return publicApi;
    if (state.hostEl && state.hostEl !== hostEl) unbindHost();
    state.hostEl = hostEl;
    if (!state.boundListener) {
      state.boundListener = { onClick: handleClick, onChange: handleChange };
      hostEl.addEventListener?.("click", state.boundListener.onClick);
      hostEl.addEventListener?.("change", state.boundListener.onChange);
    }
    render();
    if (!state.loadedOnce && !state.loading) refresh({ silent: false });
    return publicApi;
  }

  function unmount() { unbindHost(); state.requestSeq += 1; state.hostEl = null; return publicApi; }

  const publicApi = { init, mount, renderInto: mount, unmount, refresh };
  if (typeof window !== "undefined") window.WorkbenchUsagePanel = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchUsagePanel = publicApi;
})();
