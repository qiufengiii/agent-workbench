/* Agent Workbench — Composer Pro (window.WorkbenchComposerPro) */
(function () {
  "use strict";

  const CATALOG_TTL_MS = 30_000;
  const SEND_KEY_STORAGE = "workbench_send_key_mode";
  const DELIVERY_STORAGE = "workbench_delivery_mode";
  const PERMISSION_OPTIONS = [
    { id: "readonly", label: "只读", desc: "拦截写文件与非只读命令" },
    { id: "safe_auto", label: "安全", desc: "常规操作放行，高危需审批" },
    { id: "full_auto", label: "全自动", desc: "放行全部操作并记录审计" },
  ];
  const CHEVRON_SVG = '<svg class="chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
  const CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  const HASH_BUILTINS = [
    { ref: "diff", label: "#diff", desc: "未提交的工作区改动", chatOnly: false },
    { ref: "staged", label: "#staged", desc: "暂存区改动 (git diff --cached)", chatOnly: false },
    { ref: "branch", label: "#branch", desc: "当前分支与近期提交", chatOnly: false },
    { ref: "terminal", label: "#terminal", desc: "关联终端最近输出", chatOnly: true },
    { ref: "browser", label: "#browser", desc: "关联浏览器控制台与网络报错", chatOnly: true },
    { ref: "file", label: "#file", desc: "指定文件与行号片段 (#file:path:1-40)", chatOnly: false },
  ];

  let deps = { api: null, showToast: () => {} };
  const catalogCache = new Map(); // cwd -> { ts, data }
  const draftContexts = new Map(); // draftKey -> ContextItem[]
  const boundQuickBars = new WeakMap();
  const boundChipStrips = new WeakMap();

  const esc = (s) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  function readStorage(storage, key, fallback) {
    const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    try { return store?.getItem?.(key) || fallback; } catch { return fallback; }
  }
  function writeStorage(storage, key, val) {
    const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
    try { store?.setItem?.(key, String(val)); } catch { /* ignore */ }
  }

  function getSendKeyMode(storage) {
    return readStorage(storage, SEND_KEY_STORAGE, "enter") === "cmd_enter" ? "cmd_enter" : "enter";
  }
  function setSendKeyMode(mode, storage) {
    const next = mode === "cmd_enter" ? "cmd_enter" : "enter";
    writeStorage(storage, SEND_KEY_STORAGE, next);
    return next;
  }
  function getDeliveryMode(storage) {
    return readStorage(storage, DELIVERY_STORAGE, "queue") === "steer" ? "steer" : "queue";
  }
  function setDeliveryMode(mode, storage) {
    const next = mode === "steer" ? "steer" : "queue";
    writeStorage(storage, DELIVERY_STORAGE, next);
    return next;
  }

  function estimateTextTokens(text) {
    const s = String(text || "");
    if (!s) return 0;
    const cjk = (s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    return Math.ceil(cjk * 1.4 + (s.length - cjk) / 4);
  }
  function estimateTokens(text, contexts = []) {
    let total = estimateTextTokens(text);
    for (const ctx of Array.isArray(contexts) ? contexts : []) {
      const n = Number(ctx?.estimatedTokens ?? ctx?.tokens);
      total += Number.isFinite(n) && n > 0 ? Math.round(n) : estimateTextTokens(ctx?.content || ctx?.desc || ctx?.label || "");
    }
    return total;
  }
  function fmtTokens(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1).replace(/\.0$/, "")}k` : String(v);
  }
  function formatTokenEstimateLabel(n, hasContexts = false) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    return !hasContexts && v < 200 ? "" : `~${fmtTokens(v)} tok`;
  }

  function fuzzyScore(text, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return 1;
    const t = String(text || "").toLowerCase();
    if (!t) return 0;
    if (t === q) return 100;
    if (t.startsWith(q)) return 80;
    const subIdx = t.indexOf(q);
    if (subIdx >= 0) return Math.max(30, 70 - subIdx);
    let qi = 0, streak = 0, score = 0;
    for (let i = 0; i < t.length && qi < q.length; i++) {
      if (t[i] === q[qi]) { qi += 1; streak += 1; score += 2 + streak; } else streak = 0;
    }
    return qi === q.length ? score : 0;
  }

  async function requestApi(url, opts = {}, apiOverride = null) {
    const fn = apiOverride || deps.api;
    if (typeof fn === "function") return await fn(url, opts);
    const resp = await fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${resp.status}`);
    return data;
  }

  function normalizeCatalog(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const normArr = (arr, kind) => (Array.isArray(arr) ? arr : []).filter(Boolean).map((it) => ({
      name: String(it.name || it.id || it.title || "").trim(),
      description: String(it.description || it.desc || "").trim(),
      source: String(it.source || it.scope || kind),
      path: String(it.path || it.filePath || ""),
      toolsCount: Number(it.toolsCount || (Array.isArray(it.tools) ? it.tools.length : 0)) || 0,
      command: String(it.command || it.url || ""),
    })).filter((it) => it.name);
    return {
      cwd: String(src.cwd || ""),
      skills: normArr(src.skills, "skill"),
      mcpServers: normArr(src.mcpServers || src.mcp, "mcp"),
      rules: normArr(src.rules, "rule"),
      templates: Array.isArray(src.templates) ? src.templates : [],
    };
  }

  async function fetchCatalog({ cwd = "", force = false, api = null } = {}) {
    const key = String(cwd || "").trim();
    const cached = catalogCache.get(key);
    if (!force && cached && Date.now() - cached.ts < CATALOG_TTL_MS) return cached.data;
    const qs = key ? `?cwd=${encodeURIComponent(key)}` : "";
    const raw = await requestApi(`/api/composer/catalog${qs}`, { method: "GET" }, api);
    const data = normalizeCatalog(raw);
    catalogCache.set(key, { ts: Date.now(), data });
    return data;
  }
  function clearCatalogCache(cwd) {
    if (cwd === undefined) catalogCache.clear();
    else catalogCache.delete(String(cwd || "").trim());
  }

  function descMatchScore(text, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return 1;
    const t = String(text || "").toLowerCase();
    const idx = t.indexOf(q);
    return idx >= 0 ? Math.max(15, 45 - Math.min(30, idx)) : 0;
  }

  function getSkillSlashItems(catalog, query = "") {
    const q = String(query || "").replace(/^\/+/, "").trim();
    const cat = normalizeCatalog(catalog);
    return cat.skills
      .map((s) => {
        const sc = Math.max(fuzzyScore(s.name, q), descMatchScore(s.description, q));
        return sc > 0 ? {
          score: sc,
          kind: "skill",
          group: "Skills",
          id: `skill:${s.path || s.name}`,
          cmd: `/${s.name}`,
          title: s.name,
          label: s.name,
          desc: s.description || "",
          source: s.source,
          path: s.path,
        } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
      .map(({ score, ...item }) => item);
  }

  function getExtendedMentionItems(catalog, query = "") {
    const raw = String(query || "").replace(/^@+/, "").trim();
    const prefixMatch = /^(skill|mcp|rule)s?(?:[:：\s]+(.*))?$/i.exec(raw);
    const filterKind = prefixMatch ? prefixMatch[1].toLowerCase() : "";
    const kw = prefixMatch ? String(prefixMatch[2] || "").trim() : raw;
    const cat = normalizeCatalog(catalog);
    const pools = [
      { kind: "skill", group: "Skills", list: cat.skills },
      { kind: "mcp", group: "MCP", list: cat.mcpServers },
      { kind: "rule", group: "Rules", list: cat.rules },
    ];
    const out = [];
    for (const pool of pools) {
      if (filterKind && pool.kind !== filterKind) continue;
      for (const it of pool.list) {
        const sc = Math.max(fuzzyScore(it.name, kw), descMatchScore(it.description || it.command, kw));
        if (sc <= 0) continue;
        out.push({
          score: sc,
          kind: pool.kind,
          group: pool.group,
          id: `${pool.kind}:${it.path || it.name}`,
          label: it.name,
          title: it.name,
          desc: it.description || (it.toolsCount ? `${it.toolsCount} 个工具` : it.command || ""),
          source: it.source,
          path: it.path,
          toolsCount: it.toolsCount,
        });
      }
    }
    return out.sort((a, b) => b.score - a.score || a.group.localeCompare(b.group) || a.title.localeCompare(b.title)).map(({ score, ...item }) => item);
  }

  function parseHashFileQuery(rawQuery) {
    const s = String(rawQuery || "").replace(/^#+/, "").trim();
    const m = /^file[:：\s]+(.+)$/i.exec(s);
    if (!m?.[1]) return null;
    const target = m[1].trim();
    const rangeMatch = /^(.+?):(\d+)(?:-(\d+))?$/.exec(target);
    if (rangeMatch) {
      const startLine = Math.max(1, Number(rangeMatch[2]));
      const endLine = rangeMatch[3] ? Math.max(startLine, Number(rangeMatch[3])) : startLine;
      return { filePath: rangeMatch[1].trim(), startLine, endLine, label: `#file:${rangeMatch[1].trim()}:${startLine}${endLine > startLine ? `-${endLine}` : ""}` };
    }
    return { filePath: target, startLine: null, endLine: null, label: `#file:${target}` };
  }

  function getHashContextItems(query = "", { hasChatId = true } = {}) {
    const q = String(query || "").replace(/^#+/, "").trim();
    const fileSpec = parseHashFileQuery(q);
    if (fileSpec?.filePath) {
      return [{
        kind: "context",
        group: "实时上下文",
        contextType: "file",
        id: `ctx:${fileSpec.label}`,
        ref: "file",
        label: fileSpec.label,
        title: fileSpec.label,
        desc: fileSpec.startLine ? `抓取第 ${fileSpec.startLine}-${fileSpec.endLine} 行` : "抓取文件内容片段",
        filePath: fileSpec.filePath,
        startLine: fileSpec.startLine,
        endLine: fileSpec.endLine,
        disabled: false,
      }];
    }
    return HASH_BUILTINS
      .map((b) => {
        const sc = Math.max(fuzzyScore(b.ref, q), fuzzyScore(b.desc, q) * 0.6);
        if (sc <= 0) return null;
        const disabled = Boolean(b.chatOnly && !hasChatId);
        return {
          score: sc,
          kind: "context",
          group: "实时上下文",
          contextType: b.ref,
          id: `ctx:#${b.ref}`,
          ref: b.ref,
          label: b.label,
          title: b.label,
          desc: disabled ? `${b.desc}（需先进入会话）` : b.desc,
          disabled,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score)
      .map(({ score, ...item }) => item);
  }

  function getDraftContexts(draftKey) {
    return [...(draftContexts.get(String(draftKey || "default")) || [])];
  }
  function addDraftContext(draftKey, item) {
    if (!item || typeof item !== "object") return getDraftContexts(draftKey);
    const key = String(draftKey || "default");
    const list = draftContexts.get(key) || [];
    const id = String(item.id || `${item.kind || "context"}:${item.path || item.label || item.title || ""}`);
    const entry = {
      ...item,
      id,
      kind: String(item.kind || "context"),
      label: String(item.label || item.title || id),
      estimatedTokens: Number.isFinite(Number(item.estimatedTokens ?? item.tokens))
        ? Math.max(0, Math.round(Number(item.estimatedTokens ?? item.tokens)))
        : estimateTextTokens(item.content || item.desc || ""),
    };
    const idx = list.findIndex((x) => x.id === id);
    const next = idx >= 0 ? list.map((x, i) => (i === idx ? { ...x, ...entry } : x)) : [...list, entry];
    draftContexts.set(key, next);
    return [...next];
  }
  function removeDraftContext(draftKey, id) {
    const key = String(draftKey || "default");
    const next = (draftContexts.get(key) || []).filter((x) => x.id !== id);
    draftContexts.set(key, next);
    return [...next];
  }
  function clearDraftContexts(draftKey) {
    draftContexts.delete(String(draftKey || "default"));
    return [];
  }

  function applySkillSlashSelection(draftKey, item, currentText = "", cursorPos = null) {
    const contexts = addDraftContext(draftKey, { ...item, kind: "skill", label: item?.title || item?.label || "" });
    const src = String(currentText || "");
    const pos = Number.isInteger(cursorPos) && cursorPos >= 0 ? cursorPos : src.length;
    const before = src.slice(0, pos).replace(/(?:^|\s)\/[^\s]*$/, (m) => (m.startsWith(" ") || m.startsWith("\n") ? m[0] : ""));
    const after = src.slice(pos).replace(/^\s+/, before.endsWith(" ") || !before ? "" : " ");
    return { text: `${before}${after}`.replace(/^\s+/, ""), contexts, added: true };
  }

  async function fetchAndMountHashContext({ draftKey, chatId, item, cwd = "", api = null } = {}) {
    if (!item || item.disabled) return null;
    const rawRef = String(item.contextType || item.ref || "").trim().toLowerCase();
    const isFile = rawRef === "file" || rawRef === "file_range";
    const kind = isFile ? "file_range" : rawRef;
    if (!chatId && !isFile && kind !== "diff" && kind !== "staged" && kind !== "branch") {
      throw new Error("当前上下文需要关联会话");
    }
    const params = isFile
      ? {
          path: item.filePath || item.path || undefined,
          startLine: item.startLine || undefined,
          endLine: item.endLine || undefined,
        }
      : {};
    const endpoint = chatId
      ? `/api/chats/${encodeURIComponent(chatId)}/composer/context`
      : "/api/composer/context";
    const res = await requestApi(endpoint, {
      method: "POST",
      body: JSON.stringify({ kind, params, cwd: cwd || undefined }),
    }, api);
    const data = res?.item && typeof res.item === "object" ? res.item : res;
    const content = String(data?.content || data?.text || "");
    const mounted = {
      ...item,
      id: String(data?.id || item.id),
      kind: String(data?.kind || kind || "context"),
      label: String(data?.label || item.label),
      desc: String(data?.summary || item.desc || ""),
      summary: String(data?.summary || ""),
      path: String(data?.path || item.filePath || item.path || ""),
      content,
      truncated: Boolean(data?.truncated),
      meta: data?.meta && typeof data.meta === "object" ? data.meta : undefined,
      estimatedTokens: Number(data?.estimatedTokens ?? data?.tokens) || estimateTextTokens(content),
    };
    const contexts = addDraftContext(draftKey, mounted);
    return { context: mounted, contexts };
  }

  function renderGroupedMenuHtml(items, { activeIndex = 0, heading = "选择调用项" } = {}) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return `<div class="cp-menu-empty">无匹配项</div>`;
    const uniqueGroups = new Set(list.map((it) => String(it?.group || "").trim()).filter(Boolean));
    const skipGroup = uniqueGroups.size === 1 && String(heading || "").includes([...uniqueGroups][0]);
    let lastGroup = "";
    const rows = list.map((it, idx) => {
      const grp = !skipGroup && it.group && it.group !== lastGroup ? `<div class="cp-menu-group">${esc(it.group)}</div>` : "";
      lastGroup = it.group || lastGroup;
      const prefix = it.cmd ? it.cmd : it.kind === "context" ? "" : `@${it.kind}`;
      return `${grp}<button type="button" class="cp-menu-opt${idx === activeIndex ? " active" : ""}${it.disabled ? " is-disabled" : ""}" role="option" data-cp-menu-idx="${idx}"${it.disabled ? " disabled" : ""}>`
        + (prefix ? `<span class="cp-menu-tag">${esc(prefix)}</span>` : "")
        + `<span class="cp-menu-body"><span class="cp-menu-title">${esc(it.title || it.label)}</span>`
        + (it.desc ? `<span class="cp-menu-desc">${esc(it.desc)}</span>` : "") + `</span></button>`;
    }).join("");
    return `<div class="cp-menu-head">${esc(heading)}</div><div class="cp-menu-list">${rows}</div>`;
  }

  function renderContextChipsHtml(items = []) {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return "";
    return `<div class="cp-chip-strip" role="list" aria-label="已挂载上下文">${list.map((it) => {
      const tok = Number(it.estimatedTokens) > 0 ? `<span class="cp-chip-tok">~${fmtTokens(it.estimatedTokens)}</span>` : "";
      const tag = it.kind === "skill" || it.kind === "mcp" || it.kind === "rule" ? `<span class="cp-chip-kind">${esc(it.kind)}</span>` : "";
      return `<span class="cp-chip" role="listitem" data-cp-chip-id="${esc(it.id)}">`
        + `<button type="button" class="cp-chip-open" data-cp-chip-preview="${esc(it.id)}" title="${esc(it.path || it.desc || it.label)}">${tag}<span class="cp-chip-label">${esc(it.label)}</span>${tok}</button>`
        + `<button type="button" class="cp-chip-del" data-cp-chip-remove="${esc(it.id)}" aria-label="移除 ${esc(it.label)}">×</button></span>`;
    }).join("")}<div class="cp-chip-preview hidden" data-cp-chip-popover role="dialog" aria-label="上下文预览"></div></div>`;
  }

  function bindContextChips(stripEl, draftKey, opts = {}) {
    if (!stripEl || typeof stripEl.addEventListener !== "function" || boundChipStrips.has(stripEl)) return;
    const onClick = (ev) => {
      const t = ev?.target;
      if (!t || typeof t.closest !== "function") return;
      const rmId = t.closest("[data-cp-chip-remove]")?.getAttribute("data-cp-chip-remove");
      if (rmId) {
        const next = removeDraftContext(draftKey, rmId);
        opts.onChange?.(next);
        return;
      }
      const inlineId = t.closest("[data-cp-chip-inline]")?.getAttribute("data-cp-chip-inline");
      if (inlineId) {
        const it = getDraftContexts(draftKey).find((x) => x.id === inlineId);
        if (it) opts.onInlineContext?.(it);
        return;
      }
      const pvId = t.closest("[data-cp-chip-preview]")?.getAttribute("data-cp-chip-preview");
      if (pvId) {
        const pop = stripEl.querySelector?.("[data-cp-chip-popover]");
        const it = getDraftContexts(draftKey).find((x) => x.id === pvId);
        if (!pop || !it) return;
        pop.classList?.remove("hidden");
        pop.innerHTML = `<div class="cp-pv-head"><span>${esc(it.label)}</span><button type="button" class="cp-pv-close" data-cp-pv-close="1">×</button></div>`
          + (it.path ? `<div class="cp-pv-meta">${esc(it.path)}</div>` : "")
          + (it.desc ? `<div class="cp-pv-desc">${esc(it.desc)}</div>` : "")
          + (it.content ? `<pre class="cp-pv-pre">${esc(it.content.slice(0, 800))}</pre>` : "")
          + `<div class="cp-pv-actions">${it.content ? `<button type="button" class="cp-qpill" data-cp-chip-inline="${esc(it.id)}">转内联</button>` : ""}`
          + `<button type="button" class="cp-qpill" data-cp-chip-remove="${esc(it.id)}">移除</button></div>`;
        return;
      }
      if (t.closest("[data-cp-pv-close]")) stripEl.querySelector?.("[data-cp-chip-popover]")?.classList?.add("hidden");
    };
    stripEl.addEventListener("click", onClick);
    boundChipStrips.set(stripEl, onClick);
  }

  function getPermissionOption(mode) {
    const key = String(mode || "safe_auto").trim().toLowerCase();
    return PERMISSION_OPTIONS.find((p) => p.id === key) || PERMISSION_OPTIONS[1];
  }

  function renderPermissionTriggerHtml(permissionMode = "safe_auto") {
    const opt = getPermissionOption(permissionMode);
    return `<button type="button" class="t3-pill cp-perm-trigger" data-cp-perm-btn data-cp-perm-mode="${esc(opt.id)}" aria-haspopup="menu" aria-expanded="false" title="权限模式：${esc(opt.label)}（点击切换）">`
      + `<span class="t3-pill-label">${esc(opt.label)}</span>${CHEVRON_SVG}</button>`;
  }

  function renderPermissionMenuHtml(permissionMode = "safe_auto") {
    const cur = getPermissionOption(permissionMode);
    return `<div class="t3-pop-list cp-perm-menu" role="menu" aria-label="切换权限模式">${PERMISSION_OPTIONS.map((p) => {
      const active = p.id === cur.id;
      return `<button type="button" class="t3-pop-item cp-perm-opt${active ? " active" : ""}" role="menuitemradio" aria-checked="${active}" data-cp-perm="${esc(p.id)}">`
        + `<div class="t3-pop-item-main"><div class="t3-pop-item-title">${esc(p.label)}</div>`
        + `<div class="t3-pop-item-desc">${esc(p.desc)}</div></div>`
        + (active ? `<span class="cp-perm-check" aria-hidden="true">${CHECK_SVG}</span>` : "")
        + `</button>`;
    }).join("")}</div>`;
  }

  function renderBusyDeliveryPillHtml({ busy = false, deliveryMode = null } = {}) {
    if (!busy) return "";
    const cur = deliveryMode === "steer" || deliveryMode === "queue" ? deliveryMode : getDeliveryMode();
    const isSteer = cur === "steer";
    const next = isSteer ? "queue" : "steer";
    const tip = isSteer
      ? "当前忙碌：发送后即时纠偏打断当前方向（点击切换为排队）"
      : "当前忙碌：发送后排队等待本轮结束（点击切换为即时纠偏）";
    return `<button type="button" class="cp-deliv-pill${isSteer ? " is-steer" : ""}" data-cp-delivery-toggle="${next}" data-cp-delivery="${next}" aria-pressed="${isSteer}" title="${tip}">${isSteer ? "纠偏" : "排队"}</button>`;
  }

  function renderQuickBarHtml(opts = {}) {
    const curPerm = opts.permissionMode || opts.executionMode || "safe_auto";
    const busy = Boolean(opts.busy);
    const estTokens = Number.isFinite(Number(opts.estimatedTokens)) ? Math.max(0, Math.round(Number(opts.estimatedTokens))) : 0;
    const tokLabel = formatTokenEstimateLabel(estTokens, Boolean(opts.hasContexts));
    return renderPermissionTriggerHtml(curPerm)
      + renderBusyDeliveryPillHtml({ busy, deliveryMode: opts.deliveryMode })
      + (tokLabel ? `<span class="cp-token-est" data-cp-token-est title="正文与已挂载上下文预估 Token">${esc(tokLabel)}</span>` : "");
  }

  function bindQuickBar(container, callbacks = {}) {
    if (!container || typeof container.addEventListener !== "function" || boundQuickBars.has(container)) return;
    const onClick = (ev) => {
      const t = ev?.target;
      if (!t || typeof t.closest !== "function") return;
      const eff = t.closest("[data-cp-effort]")?.getAttribute("data-cp-effort");
      if (eff) return void callbacks.onEffortChange?.(eff);
      const perm = t.closest("[data-cp-perm]")?.getAttribute("data-cp-perm");
      if (perm) return void callbacks.onPermissionChange?.(perm);
      const deliv = t.closest("[data-cp-delivery-toggle],[data-cp-delivery]")?.getAttribute("data-cp-delivery-toggle")
        || t.closest("[data-cp-delivery]")?.getAttribute("data-cp-delivery");
      if (deliv) { const next = setDeliveryMode(deliv, callbacks.storage); return void callbacks.onDeliveryModeChange?.(next); }
      const sk = t.closest("[data-cp-send-key]")?.getAttribute("data-cp-send-key");
      if (sk) { const next = setSendKeyMode(sk, callbacks.storage); return void callbacks.onSendKeyChange?.(next); }
    };
    container.addEventListener("click", onClick);
    boundQuickBars.set(container, onClick);
  }

  function init(nextDeps = {}) { deps = { ...deps, ...(nextDeps || {}) }; return publicApi; }

  const publicApi = {
    init, fetchCatalog, clearCatalogCache,
    PERMISSION_OPTIONS, getPermissionOption,
    fuzzyScore, estimateTokens, formatTokenEstimateLabel,
    getSkillSlashItems, applySkillSlashSelection,
    getExtendedMentionItems, parseHashFileQuery, getHashContextItems, fetchAndMountHashContext,
    getDraftContexts, addDraftContext, removeDraftContext, clearDraftContexts,
    renderGroupedMenuHtml, renderContextChipsHtml, bindContextChips,
    getSendKeyMode, setSendKeyMode, getDeliveryMode, setDeliveryMode,
    renderPermissionTriggerHtml, renderPermissionMenuHtml, renderBusyDeliveryPillHtml,
    renderQuickBarHtml, bindQuickBar,
  };
  if (typeof window !== "undefined") window.WorkbenchComposerPro = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchComposerPro = publicApi;
})();
