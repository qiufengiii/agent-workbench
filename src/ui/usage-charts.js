/* Agent Workbench — Usage Charts (Pure SVG, Zero-Dependency · window.WorkbenchUsageCharts) */
(function () {
  "use strict";

  const ALL_KINDS = ["cacheWrite", "input", "reasoning", "output", "cacheRead"];
  const DEFAULT_KINDS = ["cacheWrite", "input", "reasoning", "output"];
  const KIND_META = {
    cacheWrite: { label: "缓存写入", colorVar: "var(--usage-seg-cache-write, #1b1d24)" },
    input: { label: "输入", colorVar: "var(--usage-seg-input, #4f5565)" },
    reasoning: { label: "推理", colorVar: "var(--usage-seg-reasoning, #82899b)" },
    output: { label: "输出", colorVar: "var(--usage-seg-output, #b4b9c7)" },
    cacheRead: { label: "缓存读取", colorVar: "var(--usage-seg-cache-read, #dde0e8)" },
  };
  const TOKEN_ALIASES = {
    cacheWrite: ["cacheWrite", "cacheWriteTokens", "cache_write_tokens", "cache_creation_input_tokens"],
    input: ["input", "inputTokens", "input_tokens"],
    reasoning: ["reasoning", "reasoningTokens", "reasoning_tokens", "thinkingTokens", "thinking_tokens"],
    output: ["output", "outputTokens", "output_tokens"],
    cacheRead: ["cacheRead", "cacheReadTokens", "cache_read_tokens", "cachedTokens", "cached_tokens"],
  };
  const COST_ALIASES = {
    cacheWrite: ["cacheWriteCostUsd", "cacheWriteCost", "cache_write_cost_usd"],
    input: ["inputCostUsd", "inputCost", "input_cost_usd"],
    reasoning: ["reasoningCostUsd", "reasoningCost", "reasoning_cost_usd"],
    output: ["outputCostUsd", "outputCost", "output_cost_usd"],
    cacheRead: ["cacheReadCostUsd", "cacheReadCost", "cache_read_cost_usd"],
  };
  const DAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  const boundRoots = new WeakMap();

  const esc = (s) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const toNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };

  function formatTokens(n) {
    const num = Math.max(0, Math.round(Number(n) || 0));
    if (num >= 1e9) return `${(num / 1e9).toFixed(2).replace(/\.?0+$/, "")}B`;
    if (num >= 1e6) return `${(num / 1e6).toFixed(num >= 1e8 ? 0 : 2).replace(/\.?0+$/, "")}M`;
    if (num >= 1e3) return `${(num / 1e3).toFixed(num >= 1e5 ? 0 : 1).replace(/\.0$/, "")}K`;
    return String(num);
  }

  function formatUsd(n) {
    const v = Math.max(0, Number(n) || 0);
    if (v === 0) return "$0.00";
    if (v < 0.01) return `$${v.toFixed(4)}`;
    return `$${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)}`;
  }

  function normalizeKinds(kinds) {
    if (!Array.isArray(kinds) || !kinds.length) return [...DEFAULT_KINDS];
    const ok = kinds.map((k) => String(k || "").trim()).filter((k) => KIND_META[k]);
    return ok.length ? ALL_KINDS.filter((k) => ok.includes(k)) : [...DEFAULT_KINDS];
  }

  function readKindValue(bucket, kind, metric) {
    if (!bucket || typeof bucket !== "object") return 0;
    const isCost = metric === "cost";
    const bag = isCost
      ? bucket.costByKind || bucket.costs
      : bucket.byKind || bucket.tokensByKind || (bucket.tokens && typeof bucket.tokens === "object" ? bucket.tokens : null);
    if (bag && bag[kind] !== undefined) return toNum(bag[kind]);
    for (const k of (isCost ? COST_ALIASES : TOKEN_ALIASES)[kind] || []) {
      if (bucket[k] !== undefined) return toNum(bucket[k]);
    }
    return 0;
  }

  function formatBucketLabel(bucket, idx) {
    const raw = bucket?.label ?? bucket?.bucketLabel ?? bucket?.bucket ?? bucket?.time ?? "";
    if (typeof raw === "string" && raw.trim()) {
      const s = raw.trim();
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) return s.slice(5, 16).replace("T", " ");
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s.slice(5);
      return s.length > 14 ? s.slice(0, 14) : s;
    }
    const ts = Number(bucket?.ts || bucket?.startTs || 0);
    if (Number.isFinite(ts) && ts > 0) {
      const d = new Date(ts);
      return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:00`;
    }
    return `#${idx + 1}`;
  }

  function renderTokenLegendHtml(kinds = DEFAULT_KINDS, options = {}) {
    if (options?.metric === "cost") {
      return `<div class="up-chart-legend" role="list"><span class="up-legend-item" role="listitem"><span class="up-legend-swatch" style="background:${KIND_META.input.colorVar}"></span><span>估算 API 费用 (USD)</span></span></div>`;
    }
    return `<div class="up-chart-legend" role="list">${normalizeKinds(kinds)
      .map((k) => `<span class="up-legend-item" role="listitem"><span class="up-legend-swatch" style="background:${KIND_META[k].colorVar}"></span><span>${esc(KIND_META[k].label)}</span></span>`)
      .join("")}</div>`;
  }

  /** Stacked vertical bar chart for token or cost buckets. */
  function renderTokenBarsSvg(series, options = {}) {
    const rows = Array.isArray(series) ? series : [];
    const activeKinds = normalizeKinds(options.kinds);
    const metric = options.metric === "cost" ? "cost" : "tokens";
    const height = Math.max(120, Math.min(360, Number(options.height) || 190));
    if (!rows.length) return `<div class="up-chart-empty">当前筛选范围内暂无趋势数据</div>`;

    const parsed = rows.map((bucket, idx) => {
      const segments = {};
      let sum = 0;
      for (const k of activeKinds) {
        const v = readKindValue(bucket, k, metric);
        segments[k] = v;
        sum += v;
      }
      if (sum === 0) {
        const fb = metric === "cost"
          ? toNum(bucket?.costUsd ?? bucket?.cost ?? bucket?.totalCostUsd ?? bucket?.totalCost)
          : toNum(bucket?.totalTokens ?? (typeof bucket?.tokens === "number" ? bucket.tokens : 0));
        if (fb > 0) { segments.input = fb; sum = fb; }
      }
      return {
        idx,
        label: formatBucketLabel(bucket, idx),
        segments,
        total: sum,
        rawCost: toNum(bucket?.costUsd ?? bucket?.cost ?? bucket?.totalCostUsd ?? bucket?.totalCost),
      };
    });

    const maxVal = parsed.reduce((m, r) => Math.max(m, r.total), 0);
    if (maxVal <= 0) return `<div class="up-chart-empty">当前筛选范围内暂无${metric === "cost" ? "费用" : " Token "}消耗</div>`;

    const width = 680, padL = 52, padR = 22, padT = 14, padB = 28;
    const plotW = width - padL - padR, plotH = height - padT - padB;
    const count = parsed.length, slotW = plotW / count;
    const barW = Math.max(4, Math.min(36, slotW * 0.68));
    const xLabelStep = Math.max(1, Math.ceil(count / 8));
    const fmtVal = metric === "cost" ? formatUsd : formatTokens;
    const xOfBar = (idx) => padL + slotW * idx + slotW / 2;
    const lastIdx = count - 1;
    const tickIndices = [];
    for (let i = 0; i < count; i++) {
      if (i === 0 || i === lastIdx || i % xLabelStep === 0) tickIndices.push(i);
    }
    if (tickIndices.length >= 2 && xOfBar(tickIndices[tickIndices.length - 1]) - xOfBar(tickIndices[tickIndices.length - 2]) < 76) {
      tickIndices.splice(tickIndices.length - 2, 1);
    }
    const tickSet = new Set(tickIndices);

    const gridLines = [0, 0.5, 1].map((ratio) => {
      const y = (padT + plotH * (1 - ratio)).toFixed(1);
      return `<line class="up-grid-line" x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" />`
        + `<text class="up-axis-label" x="${padL - 8}" y="${(Number(y) + 3.5).toFixed(1)}" text-anchor="end">${esc(fmtVal(maxVal * ratio))}</text>`;
    }).join("");

    const bars = parsed.map((r, i) => {
      const cx = padL + slotW * i + slotW / 2;
      const bx = cx - barW / 2;
      let curY = padT + plotH;
      const rects = [];
      for (const k of activeKinds) {
        const val = r.segments[k] || 0;
        if (val <= 0) continue;
        const h = Math.max(1.5, (val / maxVal) * plotH);
        curY -= h;
        rects.push(`<rect class="up-bar-seg" x="${bx.toFixed(1)}" y="${curY.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${KIND_META[k].colorVar}" data-kind="${esc(k)}" />`);
      }
      const tipLines = [`${r.label} · 总计 ${fmtVal(r.total)}`];
      for (const k of [...activeKinds].reverse()) {
        if (r.segments[k] > 0) tipLines.push(`${KIND_META[k].label}: ${fmtVal(r.segments[k])}`);
      }
      if (metric === "tokens" && r.rawCost > 0) tipLines.push(`估算费用: ${formatUsd(r.rawCost)}`);
      const anchor = i === lastIdx && count > 1 ? "end" : "middle";
      const labelX = i === lastIdx && count > 1 ? width - padR : cx;
      const xLabel = tickSet.has(i)
        ? `<text class="up-axis-label" x="${labelX.toFixed(1)}" y="${height - 8}" text-anchor="${anchor}">${esc(r.label)}</text>` : "";
      return `<g class="up-bar-col" tabindex="0" role="graphics-symbol" data-bar-idx="${i}" data-tooltip="${esc(tipLines.join("\n"))}" aria-label="${esc(tipLines.join(" · "))}">`
        + `<rect class="up-bar-hit" x="${(padL + slotW * i).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" />${rects.join("")}${xLabel}</g>`;
    }).join("");

    return `<div class="up-chart-wrap" data-up-chart="bars" data-metric="${metric}">`
      + `<svg class="up-svg up-bars-svg" viewBox="0 0 ${width} ${height}" width="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Token 使用趋势堆叠柱状图">${gridLines}${bars}</svg>`
      + `<div class="up-chart-tooltip" role="tooltip" hidden></div></div>`;
  }

  function normalizeHeatmapMatrix(heatmap) {
    const matrix = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => ({ tokens: 0, costUsd: 0 })));
    let dayLabels = DAY_LABELS;
    if (!heatmap) return { matrix, dayLabels, max: 0 };
    if (Array.isArray(heatmap.days) && heatmap.days.length === 7) dayLabels = heatmap.days.map((d, i) => String(d || DAY_LABELS[i]));
    const cells = Array.isArray(heatmap) ? heatmap : Array.isArray(heatmap.cells) ? heatmap.cells : Array.isArray(heatmap.matrix) ? heatmap.matrix : [];
    if (cells.length === 7 && Array.isArray(cells[0])) {
      for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) {
        const c = cells[d]?.[h];
        matrix[d][h] = c && typeof c === "object"
          ? { tokens: toNum(c.tokens ?? c.value ?? c.totalTokens), costUsd: toNum(c.costUsd ?? c.cost ?? c.totalCostUsd) }
          : { tokens: toNum(c), costUsd: 0 };
      }
    } else {
      for (const it of cells) {
        if (!it || typeof it !== "object") continue;
        const d = Number(it.dayIndex ?? it.day ?? it.weekday ?? it.row), h = Number(it.hour ?? it.col);
        if (!Number.isInteger(d) || d < 0 || d > 6 || !Number.isInteger(h) || h < 0 || h > 23) continue;
        matrix[d][h].tokens += toNum(it.tokens ?? it.value ?? it.totalTokens);
        matrix[d][h].costUsd += toNum(it.costUsd ?? it.cost ?? it.totalCostUsd);
      }
    }
    let max = 0;
    for (let d = 0; d < 7; d++) for (let h = 0; h < 24; h++) if (matrix[d][h].tokens > max) max = matrix[d][h].tokens;
    return { matrix, dayLabels, max };
  }

  /** 7-day x 24-hour activity heatmap with sqrt(ratio) monochrome opacity scale. */
  function renderHeatmapSvg(heatmap) {
    const { matrix, dayLabels, max } = normalizeHeatmapMatrix(heatmap);
    if (max <= 0) return `<div class="up-chart-empty">暂无 7 天活跃时段数据</div>`;
    const cellSize = 18, gap = 3, padL = 36, padT = 10, padB = 22, padR = 10;
    const width = padL + 24 * (cellSize + gap) - gap + padR;
    const height = padT + 7 * (cellSize + gap) - gap + padB;
    const nodes = [];
    for (let d = 0; d < 7; d++) {
      const y = padT + d * (cellSize + gap);
      nodes.push(`<text class="up-axis-label" x="${padL - 8}" y="${(y + cellSize * 0.72).toFixed(1)}" text-anchor="end">${esc(dayLabels[d])}</text>`);
      for (let h = 0; h < 24; h++) {
        const x = padL + h * (cellSize + gap), cell = matrix[d][h];
        const opacity = cell.tokens <= 0 ? 0.055 : Math.min(1, 0.14 + 0.86 * Math.sqrt(cell.tokens / max));
        const tip = `${dayLabels[d]} ${String(h).padStart(2, "0")}:00\nToken: ${formatTokens(cell.tokens)}${cell.costUsd > 0 ? `\n成本: ${formatUsd(cell.costUsd)}` : ""}`;
        nodes.push(`<rect class="up-heat-cell" x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" rx="3" fill="var(--usage-heat-fill)" fill-opacity="${opacity.toFixed(3)}" tabindex="${cell.tokens > 0 ? "0" : "-1"}" data-heat-cell="1" data-day="${d}" data-hour="${h}" data-tooltip="${esc(tip)}" aria-label="${esc(tip.replace(/\n/g, " · "))}" />`);
      }
    }
    const hourLabels = [0, 6, 12, 18, 23]
      .map((h) => `<text class="up-axis-label" x="${(padL + h * (cellSize + gap) + cellSize / 2).toFixed(1)}" y="${height - 5}" text-anchor="middle">${String(h).padStart(2, "0")}</text>`)
      .join("");
    return `<div class="up-chart-wrap" data-up-chart="heatmap">`
      + `<svg class="up-svg up-heatmap-svg" viewBox="0 0 ${width} ${height}" width="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label="7 天 24 小时活跃热力图">${nodes.join("")}${hourLabels}</svg>`
      + `<div class="up-chart-tooltip" role="tooltip" hidden></div></div>`;
  }

  /** Single-chat context watermark line chart; breaks on `compacted === true` with 80% alert line. */
  function renderContextLineSvg(turns) {
    const list = Array.isArray(turns) ? turns : [];
    if (!list.length) return `<div class="up-chart-empty">暂无单轮上下文水位记录</div>`;
    const pts = list.map((t, i) => {
      const tokens = toNum(t?.contextTokens ?? t?.tokens ?? t?.inputTokens);
      const winMax = toNum(t?.contextWindowMax ?? t?.windowMax) || 200_000;
      const pctRaw = Number.isFinite(Number(t?.contextPct ?? t?.pct ?? t?.contextUsagePct))
        ? Number(t.contextPct ?? t.pct ?? t.contextUsagePct)
        : (tokens / winMax) * 100;
      return { idx: i, label: String(t?.label || `T${t?.turn ?? i + 1}`), tokens, winMax, pct: Math.max(0, Math.min(100, Math.round(pctRaw * 10) / 10)), compacted: Boolean(t?.compacted) };
    });
    const width = 560, height = 132, padL = 38, padR = 16, padT = 18, padB = 22;
    const plotW = width - padL - padR, plotH = height - padT - padB;
    const denom = Math.max(1, pts.length - 1);
    const xOf = (i) => (pts.length === 1 ? padL + plotW / 2 : padL + (plotW * i) / denom);
    const yOf = (pct) => padT + plotH * (1 - pct / 100);

    const segments = [];
    let cur = [];
    for (const p of pts) {
      if (p.compacted && cur.length) { segments.push(cur); cur = []; }
      cur.push(p);
    }
    if (cur.length) segments.push(cur);

    const pathEls = segments.filter((s) => s.length >= 2)
      .map((s) => `<path class="up-ctx-line" d="${s.map((p, idx) => `${idx === 0 ? "M" : "L"}${xOf(p.idx).toFixed(1)},${yOf(p.pct).toFixed(1)}`).join(" ")}" fill="none" />`)
      .join("");
    const marks = pts.filter((p) => p.compacted).map((p) => {
      const x = xOf(p.idx).toFixed(1);
      return `<g class="up-ctx-compact-mark" data-compacted="true"><line x1="${x}" y1="${padT - 2}" x2="${x}" y2="${padT + plotH}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="2 2" /><text class="up-ctx-compact-label" x="${x}" y="${padT - 6}" text-anchor="middle">已压缩</text></g>`;
    }).join("");
    const dots = pts.map((p) => {
      const tip = `${p.label}${p.compacted ? " (已压缩)" : ""}\n水位: ${p.pct}% (${formatTokens(p.tokens)} / ${formatTokens(p.winMax)})`;
      return `<circle class="up-ctx-dot${p.compacted ? " is-compacted" : ""}${p.pct >= 80 ? " is-warn" : ""}" cx="${xOf(p.idx).toFixed(1)}" cy="${yOf(p.pct).toFixed(1)}" r="3.2" tabindex="0" data-tooltip="${esc(tip)}" aria-label="${esc(tip.replace(/\n/g, " · "))}" />`;
    }).join("");
    const warnY = yOf(80).toFixed(1);
    const grid = [0, 50, 100].map((pct) => `<line class="up-grid-line" x1="${padL}" y1="${yOf(pct).toFixed(1)}" x2="${width - padR}" y2="${yOf(pct).toFixed(1)}" /><text class="up-axis-label" x="${padL - 6}" y="${(yOf(pct) + 3.5).toFixed(1)}" text-anchor="end">${pct}%</text>`).join("");

    return `<div class="up-chart-wrap" data-up-chart="context">`
      + `<svg class="up-svg up-ctx-svg" viewBox="0 0 ${width} ${height}" width="100%" preserveAspectRatio="xMidYMid meet" role="img" aria-label="会话上下文水位折线图">`
      + `${grid}<line class="up-ctx-warn-line" x1="${padL}" y1="${warnY}" x2="${width - padR}" y2="${warnY}" stroke="var(--amber)" stroke-opacity="0.55" stroke-width="1" stroke-dasharray="4 3" />`
      + `<text class="up-ctx-warn-label" x="${padL + 4}" y="${(Number(warnY) - 4).toFixed(1)}" text-anchor="start" style="paint-order:stroke;stroke:var(--surface-raised, var(--surface, #141518));stroke-width:3px;stroke-linejoin:round">80% 警戒</text>${marks}${pathEls}${dots}</svg>`
      + `<div class="up-chart-tooltip" role="tooltip" hidden></div></div>`;
  }

  /** Horizontal proportion bar comparing Main Manager vs Sub-role Workers tokens. */
  function renderSplitBarHtml(ownTokens, workerTokens) {
    const own = toNum(ownTokens), worker = toNum(workerTokens), total = own + worker;
    const ownPct = total > 0 ? Math.round((own / total) * 1000) / 10 : 0;
    const workerPct = total > 0 ? Math.max(0, Math.round((100 - ownPct) * 10) / 10) : 0;
    return `<div class="up-split" data-up-split="1">`
      + `<div class="up-split-head"><span class="up-split-label">主管理 ${esc(formatTokens(own))} (${ownPct.toFixed(1)}%)</span><span class="up-split-label">子角色 ${esc(formatTokens(worker))} (${workerPct.toFixed(1)}%)</span></div>`
      + `<div class="up-split-track" role="img" aria-label="主管理占比 ${ownPct}%，子角色占比 ${workerPct}%"><span class="up-split-own" style="width:${total > 0 ? ownPct : 0}%"></span><span class="up-split-worker" style="width:${total > 0 ? workerPct : 0}%"></span></div></div>`;
  }

  function showTooltip(wrap, target) {
    const tipEl = wrap?.querySelector?.(".up-chart-tooltip");
    if (!tipEl || !target) return;
    const text = target.getAttribute?.("data-tooltip") || "";
    tipEl.textContent = text;
    tipEl.hidden = !text;
  }

  function bindChartInteractions(rootEl) {
    if (!rootEl || typeof rootEl.addEventListener !== "function" || boundRoots.has(rootEl)) return;
    const find = (ev) => ev?.target?.closest?.(".up-bar-col, .up-heat-cell, .up-ctx-dot") || null;
    const onOver = (ev) => { const it = find(ev); if (it) showTooltip(it.closest?.(".up-chart-wrap"), it); };
    const onOut = (ev) => { const it = find(ev); const tip = it?.closest?.(".up-chart-wrap")?.querySelector?.(".up-chart-tooltip"); if (tip) tip.hidden = true; };
    const onKey = (ev) => {
      if (ev?.key !== "ArrowLeft" && ev?.key !== "ArrowRight") return;
      const col = ev?.target?.closest?.(".up-bar-col");
      const wrap = col?.closest?.(".up-chart-wrap");
      const cols = wrap ? Array.from(wrap.querySelectorAll(".up-bar-col")) : [];
      const idx = cols.indexOf(col);
      if (idx < 0 || cols.length <= 1) return;
      ev.preventDefault?.();
      const next = cols[ev.key === "ArrowRight" ? Math.min(cols.length - 1, idx + 1) : Math.max(0, idx - 1)];
      next?.focus?.();
      showTooltip(wrap, next);
    };
    rootEl.addEventListener("mouseover", onOver);
    rootEl.addEventListener("mouseout", onOut);
    rootEl.addEventListener("focusin", onOver);
    rootEl.addEventListener("focusout", onOut);
    rootEl.addEventListener("keydown", onKey);
    boundRoots.set(rootEl, { onOver, onOut, onKey });
  }

  const publicApi = { ALL_KINDS, DEFAULT_KINDS, KIND_META, formatTokens, formatUsd, renderTokenLegendHtml, renderTokenBarsSvg, renderHeatmapSvg, renderContextLineSvg, renderSplitBarHtml, bindChartInteractions };
  if (typeof window !== "undefined") window.WorkbenchUsageCharts = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchUsageCharts = publicApi;
})();
