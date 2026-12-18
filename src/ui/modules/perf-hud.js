/**
 * Zero-build native ESM Calm Monochrome performance monitor HUD for
 * Settings -> Runtime Monitor tab.
 *
 * Displays:
 * - Warm pool hit rate (预热命中率)
 * - Average TTFT (平均 TTFT)
 * - Prompt token savings rate (Prompt Token 节省率)
 * - SSE delta compression ratio (SSE 增量压缩比)
 * - Per-engine average latency table (各引擎平均耗时)
 *
 * Strict monochrome styling: neutral surface cards & hairline table only.
 */

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toFiniteNumber(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function pctToRatio(val) {
  const n = toFiniteNumber(val);
  if (n === null) return null;
  return n / 100;
}

function formatPercent(rate) {
  const n = toFiniteNumber(rate);
  if (n === null) return "--";
  const pct = n <= 1 && n >= 0 ? n * 100 : n;
  return `${pct.toFixed(pct >= 100 || pct === 0 ? 0 : 1)}%`;
}

function formatDurationMs(ms) {
  const n = toFiniteNumber(ms);
  if (n === null || n < 0) return "--";
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(2)} s`;
  const mins = Math.floor(n / 60_000);
  const secs = Math.round((n % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

function formatCompactCount(num) {
  const n = toFiniteNumber(num);
  if (n === null) return "--";
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatBytes(bytes) {
  const n = toFiniteNumber(bytes);
  if (n === null || n < 0) return "--";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(ts) {
  const n = toFiniteNumber(ts);
  if (!n || n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/**
 * Normalize varied backend performance metric payload shapes into a stable view model.
 */
export function normalizePerfSummary(raw) {
  const src = raw && typeof raw === "object" ? (raw.summary && typeof raw.summary === "object" ? raw.summary : raw) : {};

  // 1. Warm pool hit rate (supports fractional hitRate and PerfMetricsCollector *Pct/hits)
  const poolObj = src.pool || src.warmPool || src.sessionPool || {};
  const hitsObj = src.hits && typeof src.hits === "object" ? src.hits : {};
  const warmPlusStandby =
    toFiniteNumber(hitsObj.warm) !== null || toFiniteNumber(hitsObj.standby) !== null
      ? (toFiniteNumber(hitsObj.warm) || 0) + (toFiniteNumber(hitsObj.standby) || 0)
      : null;
  const poolHits = toFiniteNumber(poolObj.hits ?? src.poolHits) ?? warmPlusStandby;
  const poolMisses = toFiniteNumber(poolObj.misses ?? src.poolMisses ?? hitsObj.cold);
  const poolTotal =
    toFiniteNumber(poolObj.total ?? src.poolTotal ?? hitsObj.total) ??
    (poolHits !== null && poolMisses !== null ? poolHits + poolMisses : null);
  let poolHitRate =
    toFiniteNumber(poolObj.hitRate ?? src.poolHitRate ?? src.warmPoolHitRate) ??
    pctToRatio(hitsObj.prewarmHitRatePct ?? src.prewarmHitRatePct ?? hitsObj.warmHitRatePct ?? src.warmHitRatePct);
  if (poolHitRate === null && poolHits !== null && poolTotal && poolTotal > 0) {
    poolHitRate = poolHits / poolTotal;
  }

  // 2. Average TTFT
  const ttftObj = src.ttft || {};
  const avgTtftMs = toFiniteNumber(
    ttftObj.avgMs ?? ttftObj.meanMs ?? ttftObj.avg ?? src.avgTtftMs ?? src.ttftAvgMs ?? src.ttftMs,
  );
  const p50TtftMs = toFiniteNumber(ttftObj.p50Ms ?? ttftObj.p50 ?? src.p50TtftMs ?? src.ttftP50Ms);
  const p95TtftMs = toFiniteNumber(ttftObj.p95Ms ?? ttftObj.p95 ?? src.p95TtftMs ?? src.ttftP95Ms);

  // 3. Prompt token savings rate
  const tokenObj = src.tokens || src.prompt || src.promptTokens || {};
  const savedTokens = toFiniteNumber(
    tokenObj.savedTokens ?? tokenObj.saved ?? tokenObj.savedTotal ?? src.savedPromptTokens,
  );
  const baselineTokens = toFiniteNumber(
    tokenObj.baselineTokens ?? tokenObj.baseline ?? tokenObj.rawTokens ?? tokenObj.legacyTotal ?? src.baselinePromptTokens,
  );
  const actualTokens = toFiniteNumber(
    tokenObj.actualTokens ?? tokenObj.sentTokens ?? tokenObj.compiledTokens ?? tokenObj.estimatedTotal ?? src.actualPromptTokens,
  );
  let tokenSavingsRate =
    toFiniteNumber(tokenObj.savingsRate ?? tokenObj.savedRate ?? src.promptTokenSavingsRate ?? src.tokenSavingsRate) ??
    pctToRatio(tokenObj.savedPct ?? src.promptTokenSavedPct ?? src.avgTurnPromptSavedPct);
  if (tokenSavingsRate === null && baselineTokens && baselineTokens > 0) {
    if (savedTokens !== null) {
      tokenSavingsRate = Math.max(0, Math.min(1, savedTokens / baselineTokens));
    } else if (actualTokens !== null) {
      tokenSavingsRate = Math.max(0, Math.min(1, (baselineTokens - actualTokens) / baselineTokens));
    }
  }

  // 4. SSE delta compression ratio
  const sseObj = src.sse || src.sseBandwidth || src.delta || {};
  const fullBytes = toFiniteNumber(
    sseObj.fullBytes ?? sseObj.baselineBytes ?? sseObj.rawBytes ?? sseObj.equivalentFullBytesTotal ?? src.sseFullBytes,
  );
  const deltaBytes = toFiniteNumber(
    sseObj.deltaBytes ?? sseObj.sentBytes ?? sseObj.deltaBytesTotal ?? src.sseDeltaBytes,
  );
  let sseCompressionRatio = toFiniteNumber(
    sseObj.compressionRatio ?? sseObj.savingsRate ?? src.sseCompressionRatio ?? src.sseSavingsRate,
  );
  if (sseCompressionRatio === 0 && !fullBytes && !deltaBytes) {
    sseCompressionRatio = null;
  }
  let sseSavingsRate =
    toFiniteNumber(sseObj.savingsRate ?? src.sseSavingsRate) ??
    pctToRatio(sseObj.savedPct ?? src.sseBandwidthSavedPct);
  if (sseSavingsRate === null && fullBytes && fullBytes > 0 && deltaBytes !== null) {
    sseSavingsRate = Math.max(0, Math.min(1, 1 - deltaBytes / fullBytes));
  }
  if (sseCompressionRatio === null && fullBytes && fullBytes > 0 && deltaBytes !== null && deltaBytes > 0) {
    sseCompressionRatio = fullBytes / deltaBytes;
  }

  // 5. Per-engine average duration rows
  const rawEngines = src.engines || src.byEngine || src.providers || src.byProvider || [];
  const normalizeEngineRow = (name, e) => ({
    engine: String(e.engine || e.provider || name),
    count: toFiniteNumber(e.count ?? e.samples ?? e.turns ?? e.runs),
    avgDurationMs: toFiniteNumber(
      e.avgDurationMs ?? e.avgMs ?? e.meanDurationMs ?? e.totalAvgMs ?? e.total?.avg ?? e.durationMs,
    ),
    p95DurationMs: toFiniteNumber(e.p95DurationMs ?? e.p95Ms ?? e.totalP95Ms ?? e.total?.p95),
    avgTtftMs: toFiniteNumber(e.avgTtftMs ?? e.ttftAvgMs ?? e.ttft?.avg ?? e.ttftMs),
    hitRate:
      toFiniteNumber(e.hitRate ?? e.warmHitRate) ??
      pctToRatio(e.prewarmHitRatePct ?? e.warmHitRatePct ?? e.hits?.prewarmHitRatePct),
  });
  const engines = [];
  if (Array.isArray(rawEngines)) {
    for (let i = 0; i < rawEngines.length; i++) {
      const e = rawEngines[i];
      if (!e || typeof e !== "object") continue;
      engines.push(normalizeEngineRow(e.name || `engine-${i + 1}`, e));
    }
  } else if (rawEngines && typeof rawEngines === "object") {
    const keys = Object.keys(rawEngines);
    for (let i = 0; i < keys.length; i++) {
      const name = keys[i];
      const e = rawEngines[name];
      if (!e || typeof e !== "object") continue;
      engines.push(normalizeEngineRow(name, e));
    }
  }

  return {
    updatedAt: toFiniteNumber(src.updatedAt ?? src.generatedAt ?? src.ts),
    pool: {
      hitRate: poolHitRate,
      hits: poolHits,
      total: poolTotal,
    },
    ttft: {
      avgMs: avgTtftMs,
      p50Ms: p50TtftMs,
      p95Ms: p95TtftMs,
    },
    tokens: {
      savingsRate: tokenSavingsRate,
      savedTokens,
      baselineTokens,
      actualTokens,
    },
    sse: {
      compressionRatio: sseCompressionRatio,
      savingsRate: sseSavingsRate,
      fullBytes,
      deltaBytes,
    },
    engines,
  };
}

/**
 * Render Calm Monochrome HTML overview for Settings -> Runtime Monitor tab.
 * Pure neutral monochrome surface cells and hairline table — zero flashy colored cards.
 *
 * @param {object} summary
 * @param {{ showHeader?: boolean, error?: string|null, loading?: boolean }} [options]
 * @returns {string}
 */
export function renderPerfMetricsHtml(summary, options = {}) {
  const { showHeader = true, error = null, loading = false } = options || {};
  const model = normalizePerfSummary(summary);

  const poolValue = formatPercent(model.pool.hitRate);
  const poolMeta =
    model.pool.hits !== null && model.pool.total !== null
      ? `命中 ${formatCompactCount(model.pool.hits)} / ${formatCompactCount(model.pool.total)}`
      : "会话常驻池命中情况";

  const ttftValue = formatDurationMs(model.ttft.avgMs);
  const ttftMetaParts = [];
  if (model.ttft.p50Ms !== null) ttftMetaParts.push(`P50 ${formatDurationMs(model.ttft.p50Ms)}`);
  if (model.ttft.p95Ms !== null) ttftMetaParts.push(`P95 ${formatDurationMs(model.ttft.p95Ms)}`);
  const ttftMeta = ttftMetaParts.length > 0 ? ttftMetaParts.join(" · ") : "首字响应延迟";

  const tokenValue = formatPercent(model.tokens.savingsRate);
  const tokenMeta =
    model.tokens.savedTokens !== null && model.tokens.baselineTokens !== null
      ? `节省 ${formatCompactCount(model.tokens.savedTokens)} / ${formatCompactCount(model.tokens.baselineTokens)}`
      : model.tokens.savedTokens !== null
        ? `累计节省 ${formatCompactCount(model.tokens.savedTokens)} tokens`
        : "分层编译与增量上下文";

  let sseValue = "--";
  if (model.sse.compressionRatio !== null) {
    sseValue =
      model.sse.compressionRatio > 1
        ? `${model.sse.compressionRatio.toFixed(1)}×`
        : formatPercent(model.sse.compressionRatio);
  } else if (model.sse.savingsRate !== null) {
    sseValue = formatPercent(model.sse.savingsRate);
  }
  const sseMeta =
    model.sse.deltaBytes !== null && model.sse.fullBytes !== null
      ? `增量 ${formatBytes(model.sse.deltaBytes)} / 全量 ${formatBytes(model.sse.fullBytes)}`
      : model.sse.savingsRate !== null && model.sse.compressionRatio !== null && model.sse.compressionRatio > 1
        ? `体积减少 ${formatPercent(model.sse.savingsRate)}`
        : "细粒度增量事件总线";

  const updatedLabel = formatTimestamp(model.updatedAt);

  const engineRowsHtml =
    model.engines.length > 0
      ? `<table class="perf-hud-table" aria-label="各引擎平均耗时">
          <thead>
            <tr>
              <th>引擎</th>
              <th class="is-num">样本</th>
              <th class="is-num">平均耗时</th>
              <th class="is-num">平均 TTFT</th>
              <th class="is-num">预热命中</th>
              <th class="is-num">P95 耗时</th>
            </tr>
          </thead>
          <tbody>
            ${model.engines
              .map(
                (row) => `<tr data-engine="${escapeHtml(row.engine)}">
                  <td class="perf-hud-engine-name">${escapeHtml(row.engine)}</td>
                  <td class="is-num">${escapeHtml(formatCompactCount(row.count))}</td>
                  <td class="is-num">${escapeHtml(formatDurationMs(row.avgDurationMs))}</td>
                  <td class="is-num">${escapeHtml(formatDurationMs(row.avgTtftMs))}</td>
                  <td class="is-num">${escapeHtml(formatPercent(row.hitRate))}</td>
                  <td class="is-num">${escapeHtml(formatDurationMs(row.p95DurationMs))}</td>
                </tr>`,
              )
              .join("")}
          </tbody>
        </table>`
      : `<div class="perf-hud-empty">${loading ? "正在读取性能指标..." : "暂无引擎耗时采样数据"}</div>`;

  const headerHtml = showHeader
    ? `<div class="perf-hud-head">
         <h3 class="perf-hud-title">性能与节省概览</h3>
         <div class="perf-hud-head-meta">
           ${updatedLabel ? `<span class="perf-hud-updated">更新于 ${escapeHtml(updatedLabel)}</span>` : ""}
           <button type="button" class="perf-hud-refresh-btn" data-perf-hud-refresh${loading ? " disabled" : ""}>${loading ? "刷新中" : "刷新"}</button>
         </div>
       </div>`
    : "";

  const errorHtml = error
    ? `<div class="perf-hud-error" role="alert">${escapeHtml(error)}</div>`
    : "";

  return `<section class="perf-hud" data-perf-hud>
    ${headerHtml}
    ${errorHtml}
    <div class="perf-hud-grid">
      <div class="perf-hud-cell" data-metric="pool-hit-rate">
        <div class="perf-hud-label">预热命中率</div>
        <div class="perf-hud-value">${escapeHtml(poolValue)}</div>
        <div class="perf-hud-meta">${escapeHtml(poolMeta)}</div>
      </div>
      <div class="perf-hud-cell" data-metric="avg-ttft">
        <div class="perf-hud-label">平均 TTFT</div>
        <div class="perf-hud-value">${escapeHtml(ttftValue)}</div>
        <div class="perf-hud-meta">${escapeHtml(ttftMeta)}</div>
      </div>
      <div class="perf-hud-cell" data-metric="prompt-token-savings">
        <div class="perf-hud-label">Prompt Token 节省率</div>
        <div class="perf-hud-value">${escapeHtml(tokenValue)}</div>
        <div class="perf-hud-meta">${escapeHtml(tokenMeta)}</div>
      </div>
      <div class="perf-hud-cell" data-metric="sse-compression">
        <div class="perf-hud-label">SSE 增量压缩比</div>
        <div class="perf-hud-value">${escapeHtml(sseValue)}</div>
        <div class="perf-hud-meta">${escapeHtml(sseMeta)}</div>
      </div>
    </div>
    <div class="perf-hud-table-wrap">
      ${engineRowsHtml}
    </div>
  </section>`;
}

/**
 * Mount the Calm Monochrome performance HUD into `container`, wire refresh controls,
 * and fetch initial metrics via `fetchMetricsFn`.
 *
 * @param {HTMLElement} container
 * @param {{
 *   fetchMetricsFn?: () => Promise<object>,
 *   endpoint?: string,
 *   pollIntervalMs?: number,
 *   autoFetch?: boolean,
 *   initialSummary?: object|null,
 *   onError?: (err: Error) => void,
 * }} [options]
 */
export function mountPerfHud(container, options = {}) {
  if (!container) {
    throw new Error("mountPerfHud requires a container element");
  }

  const {
    fetchMetricsFn = null,
    endpoint = "/api/metrics/perf",
    pollIntervalMs = 0,
    autoFetch = true,
    initialSummary = null,
    onError = null,
  } = options || {};

  const resolvedFetch =
    typeof fetchMetricsFn === "function"
      ? fetchMetricsFn
      : async () => {
          if (typeof fetch !== "function") {
            throw new Error("fetch is unavailable in current environment");
          }
          const res = await fetch(endpoint, { headers: { Accept: "application/json" } });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          return res.json();
        };

  let lastSummary = initialSummary;
  let lastError = null;
  let isLoading = false;
  let disposed = false;
  let reqSeq = 0;
  let pollTimer = null;

  function render() {
    if (disposed) return;
    container.innerHTML = renderPerfMetricsHtml(lastSummary, {
      showHeader: true,
      error: lastError,
      loading: isLoading,
    });
  }

  async function refresh() {
    if (disposed) return null;
    const seq = ++reqSeq;
    isLoading = true;
    lastError = null;
    render();
    try {
      const data = await resolvedFetch();
      if (disposed || seq !== reqSeq) return null;
      lastSummary = data;
      isLoading = false;
      lastError = null;
      render();
      return normalizePerfSummary(data);
    } catch (err) {
      if (disposed || seq !== reqSeq) return null;
      isLoading = false;
      lastError = `读取性能指标失败：${err?.message || String(err)}`;
      render();
      if (typeof onError === "function") onError(err);
      return null;
    }
  }

  function update(summary) {
    if (disposed) return null;
    reqSeq++;
    isLoading = false;
    lastError = null;
    lastSummary = summary;
    render();
    return normalizePerfSummary(summary);
  }

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling(intervalMs) {
    stopPolling();
    const ms = Number(intervalMs);
    if (!Number.isFinite(ms) || ms <= 0 || disposed) return;
    pollTimer = setInterval(() => {
      void refresh();
    }, ms);
  }

  const handleClick = (ev) => {
    if (disposed) return;
    const target = ev?.target;
    const refreshBtn =
      target && typeof target.closest === "function"
        ? target.closest("[data-perf-hud-refresh]")
        : target && typeof target.getAttribute === "function" && target.getAttribute("data-perf-hud-refresh") !== null
          ? target
          : null;
    if (refreshBtn) {
      void refresh();
    }
  };

  if (typeof container.addEventListener === "function") {
    container.addEventListener("click", handleClick);
  }

  render();

  if (autoFetch) {
    void refresh();
  }
  if (Number(pollIntervalMs) > 0) {
    startPolling(pollIntervalMs);
  }

  function destroy() {
    disposed = true;
    stopPolling();
    if (typeof container.removeEventListener === "function") {
      container.removeEventListener("click", handleClick);
    }
  }

  return {
    refresh,
    update,
    startPolling,
    stopPolling,
    destroy,
  };
}

if (typeof window !== "undefined") {
  const ns = (window.WorkbenchModules = window.WorkbenchModules || {});
  const exportsObj = {
    normalizePerfSummary,
    renderPerfMetricsHtml,
    mountPerfHud,
  };
  Object.assign(ns, exportsObj);
  ns.perfHud = exportsObj;
}
