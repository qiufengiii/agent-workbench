/* Agent Workbench — Standard Event Hooks & Local MCP Panel (window.WorkbenchHooksPanel) */
(function () {
  "use strict";

  const EVENT_LABELS = {
    "session.created": "会话创建",
    "session.turn.started": "轮次开始",
    "session.turn.completed": "轮次完成",
    "session.turn.failed": "轮次失败",
    "session.turn.interrupted": "轮次中断",
    "session.request.opened": "待处理请求打开",
    "session.request.closed": "待处理请求关闭",
    "session.context.compacted": "上下文压缩",
    "session.message.sending": "消息发送中",
    "session.message.delivered": "消息已投递",
    "session.message.failed": "消息发送失败",
    "quota.low": "配额偏低",
    "quota.reset": "配额已重置",
    "hook.test": "测试事件",
  };
  const DEFAULT_EVENTS = [
    "session.turn.completed",
    "session.turn.failed",
    "session.request.opened",
    "session.request.closed",
    "session.context.compacted",
    "quota.low",
    "quota.reset",
    "session.message.delivered",
    "session.message.failed",
  ].map((id) => ({ id, label: EVENT_LABELS[id] || id }));

  const COPY_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const CHECK_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  let deps = { api: null, showToast: () => {} };
  const createEmptyForm = () => ({ name: "", url: "", secret: "", events: ["session.turn.completed", "session.request.opened"], contentGranted: false, error: "" });
  const state = {
    hostEl: null, loading: false, loadedOnce: false, refreshing: false, error: "",
    hooks: [], availableEvents: DEFAULT_EVENTS, mcp: null, busyIds: new Set(),
    showAddForm: false, creating: false, form: createEmptyForm(), boundListener: null,
    requestSeq: 0, copiedKey: "", copiedTimer: null,
  };

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const toNum = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0; };

  async function requestApi(url, opts = {}) {
    if (typeof deps.api === "function") return await deps.api(url, opts);
    const resp = await fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data?.ok === false) throw new Error(data?.error || `HTTP ${resp.status}`);
    return data;
  }

  function normalizeEventItems(rawEvents) {
    if (!Array.isArray(rawEvents) || !rawEvents.length) return null;
    const out = rawEvents
      .map((ev) => {
        if (typeof ev === "string") return { id: ev, label: EVENT_LABELS[ev] || ev };
        const id = String(ev?.id || "");
        return { id, label: String(ev?.label || EVENT_LABELS[id] || id) };
      })
      .filter((ev) => ev.id && ev.id !== "hook.test");
    return out.length ? out : null;
  }

  function applyHooksPayload(payload, { preserveMissingMeta = false } = {}) {
    const src = payload && typeof payload === "object" ? payload : {};
    state.hooks = Array.isArray(src.hooks) ? src.hooks.filter(Boolean) : [];
    const nextEvents = normalizeEventItems(src.supportedEvents || src.availableEvents);
    if (nextEvents) state.availableEvents = nextEvents;
    else if (!preserveMissingMeta) state.availableEvents = DEFAULT_EVENTS;

    if (src.mcp && typeof src.mcp === "object") state.mcp = src.mcp;
    else if (src.mcpSocket && typeof src.mcpSocket === "object") state.mcp = src.mcpSocket;
    else if (!preserveMissingMeta) state.mcp = null;

    state.loadedOnce = true;
    state.error = "";
  }

  function stringifySnippet(val, fallback = "") {
    if (!val) return fallback;
    if (typeof val === "string") return val;
    if (typeof val === "object") {
      if (val.config && typeof val.config === "object") return JSON.stringify(val.config, null, 2);
      if (typeof val.toml === "string") return val.toml;
      if (typeof val.cli === "string") return val.cli;
      return JSON.stringify(val, null, 2);
    }
    return fallback;
  }

  function buildMcpSnippets() {
    const mcp = state.mcp || {};
    const snippets = mcp.clientSnippets || mcp.configs || {};
    const fallbackNote = mcp.socketPath
      ? `# Socket: ${mcp.socketPath}`
      : "# MCP Socket 未启用";
    return {
      claude: stringifySnippet(snippets.claudeCode || snippets.claude, fallbackNote),
      codex: stringifySnippet(snippets.codex, fallbackNote),
      agy: stringifySnippet(snippets.agy, fallbackNote),
    };
  }

  async function copyText(text, key) {
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      } else if (typeof document !== "undefined" && typeof document.createElement === "function") {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body?.appendChild?.(ta);
        ta.select?.();
        ok = Boolean(document.execCommand?.("copy"));
        ta.remove?.();
      }
    } catch { ok = false; }
    if (ok) {
      if (state.copiedTimer) clearTimeout(state.copiedTimer);
      state.copiedKey = key;
      state.copiedTimer = setTimeout(() => { state.copiedKey = ""; state.copiedTimer = null; render(); }, 1500);
      render();
      deps.showToast?.(`已复制 ${key} 接入配置`);
    } else {
      deps.showToast?.(`复制 ${key} 配置失败，请手动复制`, true);
    }
    return ok;
  }

  function renderMcpSectionHtml() {
    const mcp = state.mcp || {};
    const st = String(mcp.status || "").toLowerCase();
    const isOnline = Boolean(
      mcp.enabled === true || mcp.listening || mcp.connected ||
      st === "listening" || st === "online" || st === "connected" || st === "active",
    );
    const statusLabel = isOnline ? "已连接" : st === "disabled" || mcp.enabled === false ? "未启用" : "未连接";
    const toolsCount = Number.isFinite(Number(mcp.toolsCount)) ? Number(mcp.toolsCount) : Array.isArray(mcp.tools) ? mcp.tools.length : 0;
    const snippets = buildMcpSnippets();
    const copyBtn = (key, label) => {
      const copied = state.copiedKey === key;
      return `<button type="button" class="hp-btn hp-copy-btn${copied ? " is-copied" : ""}" data-hp-copy="${key}">${copied ? CHECK_ICON : COPY_ICON}<span>${copied ? `已复制 ${label}` : label}</span></button>`;
    };
    return `<section class="hp-section" aria-label="本地 MCP Socket"><div class="hp-section-head">`
      + `<h3 class="hp-section-title">本地 MCP Socket</h3>`
      + `<span class="hp-status-inline"><span class="hp-dot${isOnline ? " is-online" : ""}" aria-hidden="true"></span><span>${esc(statusLabel)}</span></span></div>`
      + `<div class="hp-surface-card"><div class="hp-mcp-row"><span class="hp-kv-label">Socket 路径</span><code class="hp-code">${esc(mcp.socketPath || mcp.path || "未配置")}</code></div>`
      + (toolsCount > 0 ? `<div class="hp-mcp-row"><span class="hp-kv-label">注册工具</span><span class="hp-kv-val">${toolsCount} 个</span></div>` : "")
      + (mcp.error ? `<div class="hp-inline-alert is-error" role="alert">${esc(mcp.error)}</div>` : "")
      + `<div class="hp-copy-bar"><span class="hp-kv-label">接入配置</span><div class="hp-copy-actions">`
      + copyBtn("claude", "Claude") + copyBtn("codex", "Codex") + copyBtn("agy", "agy") + `</div></div>`
      + `<div class="hp-snippet-preview"><pre class="hp-pre">${esc(snippets.claude)}</pre></div></div></section>`;
  }

  function renderAddFormHtml() {
    if (!state.showAddForm) return "";
    const checks = state.availableEvents
      .map((ev) => `<label class="hp-check"><input type="checkbox" data-hp-form-event="${esc(ev.id)}"${state.form.events.includes(ev.id) ? " checked" : ""} /><span>${esc(ev.label)}</span></label>`)
      .join("");
    return `<form class="hp-surface-card hp-form" data-hp-add-form="1"><div class="hp-form-grid">`
      + `<label class="hp-field"><span class="hp-field-label">名称</span><input class="hp-input" type="text" name="name" placeholder="例如：构建通知 Webhook" value="${esc(state.form.name)}" /></label>`
      + `<label class="hp-field"><span class="hp-field-label">回调地址 (URL)</span><input class="hp-input" type="url" name="url" placeholder="https://example.com/hook" value="${esc(state.form.url)}" required /></label>`
      + `<label class="hp-field hp-field-wide"><span class="hp-field-label">签名密钥（可选）</span><input class="hp-input" type="password" name="secret" placeholder="用于 HMAC-SHA256 签名校验" value="${esc(state.form.secret)}" /></label></div>`
      + `<div class="hp-field"><span class="hp-field-label">订阅事件</span><div class="hp-check-grid">${checks}</div></div>`
      + `<label class="hp-check hp-check-warn" title="勾选后下发事件正文 (content)"><input type="checkbox" name="contentGranted" data-hp-form-content="1"${state.form.contentGranted ? " checked" : ""} /><span>允许正文内容访问</span></label>`
      + (state.form.error ? `<div class="hp-inline-alert is-error" role="alert">${esc(state.form.error)}</div>` : "")
      + `<div class="hp-form-actions"><button type="button" class="hp-btn" data-hp-action="cancel-add">取消</button>`
      + `<button type="submit" class="hp-btn is-primary"${state.creating ? " disabled" : ""}>${state.creating ? "保存中…" : "创建订阅"}</button></div></form>`;
  }

  function renderHookRowHtml(hook) {
    const id = String(hook.id || ""), enabled = hook.enabled !== false, busy = state.busyIds.has(id);
    const events = Array.isArray(hook.events) ? hook.events.map(String) : [];
    const reqContent = Boolean(hook.requestsContent || hook.contentRequested || hook.permissions?.includes?.("content") || hook.scopes?.includes?.("content"));
    const contentGranted = Boolean(hook.contentGranted ?? hook.contentAuthorized ?? hook.allowContent ?? false);
    const stats = hook.stats && typeof hook.stats === "object" ? hook.stats : {};
    const delivered = toNum(stats.delivered ?? hook.deliveredCount ?? 0);
    const dropped = toNum(stats.dropped ?? hook.droppedCount ?? 0);
    const failed = toNum(stats.failed ?? hook.failedCount ?? 0);
    const evChecks = state.availableEvents
      .map((ev) => `<label class="hp-check"><input type="checkbox" data-hp-hook-event="${esc(ev.id)}" data-hp-hook-id="${esc(id)}"${events.includes(ev.id) ? " checked" : ""}${busy ? " disabled" : ""} /><span>${esc(ev.label)}</span></label>`)
      .join("");
    const contentBlock = reqContent
      ? `<div class="hp-content-perm"><div class="hp-inline-alert is-warn">请求正文权限（content），未授权仅投递元数据。</div>`
        + `<div class="hp-perm-controls"><label class="hp-switch-row"><input type="checkbox" data-hp-toggle-content="${esc(id)}"${contentGranted ? " checked" : ""}${busy ? " disabled" : ""} /><span>允许正文内容访问</span></label>`
        + `<button type="button" class="hp-btn is-danger" data-hp-revoke="${esc(id)}"${busy ? " disabled" : ""}>禁用并撤销</button></div></div>`
      : "";

    return `<div class="hp-hook-row${enabled ? "" : " is-disabled"}" data-hp-hook-row="${esc(id)}">`
      + `<div class="hp-hook-top"><div class="hp-hook-title-wrap"><span class="hp-dot${enabled ? " is-online" : ""}" aria-hidden="true"></span>`
      + `<span class="hp-hook-name">${esc(hook.name || hook.url || id || "未命名钩子")}</span><span class="hp-hook-kind">${esc(hook.source || hook.type || hook.kind || "webhook")}</span></div>`
      + `<div class="hp-hook-actions"><label class="hp-switch-row"><input type="checkbox" data-hp-toggle-enabled="${esc(id)}"${enabled ? " checked" : ""}${busy ? " disabled" : ""} /><span>${enabled ? "已启用" : "已禁用"}</span></label>`
      + `<button type="button" class="hp-btn" data-hp-test="${esc(id)}"${busy ? " disabled" : ""}>测试</button>`
      + `<button type="button" class="hp-btn is-danger" data-hp-delete="${esc(id)}"${busy ? " disabled" : ""}>删除</button></div></div>`
      + (hook.url ? `<div class="hp-hook-url">${esc(hook.url)}</div>` : "")
      + `<div class="hp-hook-stats"><span>投递 ${delivered}</span><span class="hp-sep">·</span><span>丢弃 ${dropped}</span><span class="hp-sep">·</span><span${failed > 0 ? ' class="hp-stat-err"' : ""}>失败 ${failed}</span></div>`
      + `<div class="hp-check-grid">${evChecks}</div>${contentBlock}</div>`;
  }

  function render() {
    if (!state.hostEl) return;
    state.hostEl.innerHTML = `<div class="hp-panel"><header class="hp-header"><h2 class="hp-title">事件钩子与 MCP</h2>`
      + `<div class="hp-head-actions"><button type="button" class="hp-btn" data-hp-action="toggle-add">${state.showAddForm ? "收起表单" : "新增 Webhook"}</button>`
      + `<button type="button" class="hp-btn" data-hp-action="refresh"${state.loading || state.refreshing ? " disabled" : ""}>${state.refreshing ? "刷新中…" : "刷新"}</button></div></header>`
      + (state.error ? `<div class="hp-inline-alert is-error" role="alert">${esc(state.error)}</div>` : "")
      + `<section class="hp-section" aria-label="事件钩子与 Webhook 列表"><div class="hp-section-head"><h3 class="hp-section-title">事件订阅 (${state.hooks.length})</h3></div>`
      + renderAddFormHtml()
      + (state.hooks.length ? `<div class="hp-hook-list">${state.hooks.map(renderHookRowHtml).join("")}</div>` : `<div class="hp-empty">暂无订阅</div>`)
      + `</section>${renderMcpSectionHtml()}</div>`;
  }

  async function refresh({ forcePost = false, silent = false } = {}) {
    const seq = ++state.requestSeq;
    if (!silent) { if (forcePost) state.refreshing = true; else state.loading = true; render(); }
    try {
      const data = forcePost
        ? await requestApi("/api/hooks/refresh", { method: "POST", body: "{}" })
        : await requestApi("/api/hooks", { method: "GET" });
      if (seq !== state.requestSeq) return state.hooks;
      applyHooksPayload(data, { preserveMissingMeta: forcePost });
      if (forcePost && !data?.mcp) {
        try {
          const full = await requestApi("/api/hooks", { method: "GET" });
          if (seq === state.requestSeq) applyHooksPayload(full, { preserveMissingMeta: true });
        } catch { /* keep previous mcp status */ }
      }
    } catch (err) {
      if (seq !== state.requestSeq) return state.hooks;
      state.error = err?.message || String(err || "加载钩子配置失败");
      if (!silent) deps.showToast?.(`刷新钩子失败: ${state.error}`, true);
    } finally {
      if (seq === state.requestSeq) { state.loading = false; state.refreshing = false; render(); }
    }
    return state.hooks;
  }

  async function mutateHook(id, action, successMsg) {
    if (!id || state.busyIds.has(id)) return;
    state.busyIds.add(id); render();
    try {
      await action();
      if (successMsg) deps.showToast?.(successMsg);
    } catch (err) {
      deps.showToast?.(`操作失败: ${err?.message || err}`, true);
    } finally { state.busyIds.delete(id); render(); }
  }

  const updateHook = (id, patch, msg) => mutateHook(id, async () => {
    const res = await requestApi(`/api/hooks/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(patch) });
    if (Array.isArray(res?.hooks)) applyHooksPayload(res, { preserveMissingMeta: true });
    else if (res?.hook && typeof res.hook === "object") state.hooks = state.hooks.map((h) => (h.id === id ? res.hook : h));
    else state.hooks = state.hooks.map((h) => (h.id === id ? { ...h, ...patch } : h));
  }, msg);

  const deleteHook = (id) => mutateHook(id, async () => {
    await requestApi(`/api/hooks/${encodeURIComponent(id)}`, { method: "DELETE" });
    state.hooks = state.hooks.filter((h) => h.id !== id);
  }, "已删除订阅");

  const testHook = (id) => mutateHook(id, async () => {
    const res = await requestApi(`/api/hooks/${encodeURIComponent(id)}/test`, { method: "POST", body: "{}" });
    if (res?.hook && typeof res.hook === "object") state.hooks = state.hooks.map((h) => (h.id === id ? res.hook : h));
    deps.showToast?.(res?.message || (res?.ok === false ? `测试失败: ${res?.error || ""}` : "已发送测试事件"), res?.ok === false);
  });

  async function submitNewWebhook() {
    if (state.creating) return;
    const url = state.form.url.trim();
    if (!url || !/^https?:\/\//i.test(url)) { state.form.error = "请填写有效的 http:// 或 https:// 回调地址"; render(); return; }
    if (!state.form.events.length) { state.form.error = "请至少选择一个订阅事件"; render(); return; }
    state.creating = true; state.form.error = ""; render();
    try {
      const res = await requestApi("/api/hooks/webhook", {
        method: "POST",
        body: JSON.stringify({
          name: state.form.name.trim() || url,
          url,
          secret: state.form.secret.trim() || undefined,
          events: [...state.form.events],
          contentGranted: Boolean(state.form.contentGranted),
        }),
      });
      if (Array.isArray(res?.hooks)) applyHooksPayload(res, { preserveMissingMeta: true });
      else if (res?.hook && typeof res.hook === "object") state.hooks = [res.hook, ...state.hooks];
      state.form = createEmptyForm(); state.showAddForm = false;
      deps.showToast?.("已创建 Webhook 订阅");
    } catch (err) {
      state.form.error = err?.message || String(err || "创建失败");
    } finally { state.creating = false; render(); }
  }

  function handleClick(ev) {
    const t = ev?.target;
    if (!t || typeof t.closest !== "function") return;
    const act = t.closest("[data-hp-action]")?.getAttribute("data-hp-action");
    if (act === "refresh") return void refresh({ forcePost: true, silent: false });
    if (act === "toggle-add") { state.showAddForm = !state.showAddForm; state.form.error = ""; render(); return; }
    if (act === "cancel-add") { state.showAddForm = false; state.form = createEmptyForm(); render(); return; }
    const copyKey = t.closest("[data-hp-copy]")?.getAttribute("data-hp-copy");
    if (copyKey) { const s = buildMcpSnippets(); if (s[copyKey]) void copyText(s[copyKey], copyKey); return; }
    const revokeId = t.closest("[data-hp-revoke]")?.getAttribute("data-hp-revoke");
    if (revokeId) return void updateHook(revokeId, { enabled: false, contentGranted: false }, "已禁用并撤销正文权限");
    const testId = t.closest("[data-hp-test]")?.getAttribute("data-hp-test");
    if (testId) return void testHook(testId);
    const delId = t.closest("[data-hp-delete]")?.getAttribute("data-hp-delete");
    if (delId) return void deleteHook(delId);
  }

  function handleChange(ev) {
    const el = ev?.target;
    if (!el || typeof el.getAttribute !== "function") return;
    const enabledId = el.getAttribute("data-hp-toggle-enabled");
    if (enabledId) return void updateHook(enabledId, { enabled: Boolean(el.checked) }, el.checked ? "已启用钩子" : "已禁用钩子");
    const contentId = el.getAttribute("data-hp-toggle-content");
    if (contentId) return void updateHook(contentId, { contentGranted: Boolean(el.checked) }, el.checked ? "已允许正文内容访问" : "已撤回正文内容访问");
    const hookEv = el.getAttribute("data-hp-hook-event");
    if (hookEv) {
      const id = el.getAttribute("data-hp-hook-id"), hook = state.hooks.find((h) => h.id === id);
      if (!hook) return;
      const next = new Set(Array.isArray(hook.events) ? hook.events : []);
      if (el.checked) next.add(hookEv); else next.delete(hookEv);
      return void updateHook(id, { events: [...next] });
    }
    const formEv = el.getAttribute("data-hp-form-event");
    if (formEv) {
      const set = new Set(state.form.events);
      if (el.checked) set.add(formEv); else set.delete(formEv);
      state.form.events = [...set];
      return;
    }
    if (el.getAttribute("data-hp-form-content") === "1") state.form.contentGranted = Boolean(el.checked);
  }

  function handleInput(ev) {
    const el = ev?.target;
    if (!el?.closest?.("[data-hp-add-form]")) return;
    const name = el.getAttribute?.("name");
    if (name === "name" || name === "url" || name === "secret") state.form[name] = String(el.value || "");
  }

  function handleSubmit(ev) {
    if (ev?.target?.closest?.("[data-hp-add-form]")) { ev.preventDefault?.(); void submitNewWebhook(); }
  }

  function unbindHost() {
    if (state.hostEl && state.boundListener) {
      for (const [e, fn] of [["click", state.boundListener.onClick], ["change", state.boundListener.onChange], ["input", state.boundListener.onInput], ["submit", state.boundListener.onSubmit]]) {
        state.hostEl.removeEventListener?.(e, fn);
      }
    }
    state.boundListener = null;
  }

  function init(nextDeps = {}) { deps = { ...deps, ...(nextDeps || {}) }; return publicApi; }

  function mount(hostEl) {
    if (!hostEl) return publicApi;
    if (state.hostEl && state.hostEl !== hostEl) unbindHost();
    state.hostEl = hostEl;
    if (!state.boundListener) {
      state.boundListener = { onClick: handleClick, onChange: handleChange, onInput: handleInput, onSubmit: handleSubmit };
      for (const [e, fn] of [["click", handleClick], ["change", handleChange], ["input", handleInput], ["submit", handleSubmit]]) {
        hostEl.addEventListener?.(e, fn);
      }
    }
    render();
    if (!state.loadedOnce && !state.loading) refresh({ forcePost: false, silent: false });
    return publicApi;
  }

  function unmount() {
    unbindHost();
    if (state.copiedTimer) { clearTimeout(state.copiedTimer); state.copiedTimer = null; }
    state.requestSeq += 1;
    state.hostEl = null;
    return publicApi;
  }

  const publicApi = { init, mount, renderInto: mount, unmount, refresh };
  if (typeof window !== "undefined") window.WorkbenchHooksPanel = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchHooksPanel = publicApi;
})();
