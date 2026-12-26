/* Agent Workbench — Composer Snippets, Drafts, History & Focus Editor (window.WorkbenchComposerSnippets) */
(function () {
  "use strict";

  const DRAFT_KEY = "workbench_composer_drafts_v1";
  const HISTORY_KEY = "workbench_composer_history_v1";
  const TEMPLATE_KEY = "workbench_composer_templates_v1";
  const MAX_HISTORY = 200;
  const WRAP_PAIRS = { "`": "`", "'": "'", '"': '"', "(": ")", "[": "]", "{": "}" };

  const BUILTIN_TEMPLATES = [
    { id: "builtin:root-cause", builtin: true, title: "深度排查根因", desc: "先复现取证再修根因，禁止打表面补丁", content: "请基于当前仓库（分支 {{branch}}，目录 {{cwd}}）先复现问题并定位根因，对比相关调用方（如 {{file}}），给出治本修复方案与定向回归验证。" },
    { id: "builtin:plan-only", builtin: true, title: "只给方案不改码", desc: "仅做调研、设计取舍与估量，禁止修改文件", content: "仅讨论方案，不要修改任何文件。请结合 {{cwd}} 现状与 {{file}}，说明可选方案、权衡、风险与预期验证方式。" },
    { id: "builtin:audit-diff", builtin: true, title: "严格自审 Diff", desc: "审查边界、回归风险与遗漏单测", content: "请对分支 {{branch}} 当前改动执行对抗式自审，重点检查默认路径回归、并发/异常边界、类型安全与缺失测试，并给出逐条结论。" },
    { id: "builtin:regression-test", builtin: true, title: "补齐回归单测", desc: "围绕缺陷反例与主路径补写定向测试", content: "请为 {{file}} 补齐能复现本次问题反例及主路径不回归的定向单元测试，并实跑确认全部通过。" },
  ];

  const memStore = new Map();
  const draftTimers = new Map();
  const draftSeq = new Map();

  const esc = (s) =>
    String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  function getStore(custom) {
    if (custom) return custom;
    if (typeof localStorage !== "undefined") return localStorage;
    return { getItem: (k) => (memStore.has(k) ? memStore.get(k) : null), setItem: (k, v) => memStore.set(k, String(v)) };
  }

  function readJson(key, fallback, store) {
    try {
      const raw = getStore(store)?.getItem?.(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  }

  function writeJsonSafe(key, value, store, trimFn) {
    const s = getStore(store);
    try {
      s?.setItem?.(key, JSON.stringify(value));
      return true;
    } catch {
      if (typeof trimFn === "function") {
        try { s?.setItem?.(key, JSON.stringify(trimFn(value))); return true; } catch { /* ignore */ }
      }
      memStore.set(key, JSON.stringify(value));
      return false;
    }
  }

  function saveDraft(draftKey, text, { immediate = false, delayMs = 200, storage = null } = {}) {
    const k = String(draftKey || "default");
    const seq = (draftSeq.get(k) || 0) + 1;
    draftSeq.set(k, seq);
    const flush = () => {
      if (draftSeq.get(k) !== seq) return;
      draftTimers.delete(k);
      const map = readJson(DRAFT_KEY, {}, storage);
      const next = map && typeof map === "object" ? { ...map } : {};
      const val = String(text ?? "");
      if (val) next[k] = val;
      else delete next[k];
      writeJsonSafe(DRAFT_KEY, next, storage, (obj) => {
        const entries = Object.entries(obj).slice(-20);
        return Object.fromEntries(entries);
      });
    };
    if (draftTimers.has(k)) { clearTimeout(draftTimers.get(k)); draftTimers.delete(k); }
    if (immediate) flush();
    else draftTimers.set(k, setTimeout(flush, delayMs));
  }

  function loadDraft(draftKey, storage = null) {
    const map = readJson(DRAFT_KEY, {}, storage);
    return map && typeof map === "object" ? String(map[String(draftKey || "default")] || "") : "";
  }
  function clearDraft(draftKey, storage = null) {
    saveDraft(draftKey, "", { immediate: true, storage });
  }

  function getHistory(storage = null) {
    const arr = readJson(HISTORY_KEY, [], storage);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x.trim()) : [];
  }

  function pushHistory(text, storage = null) {
    const clean = String(text || "").trim();
    if (!clean) return getHistory(storage);
    const prev = getHistory(storage);
    const next = [clean, ...prev.filter((item) => item !== clean)].slice(0, MAX_HISTORY);
    writeJsonSafe(HISTORY_KEY, next, storage, (arr) => arr.slice(0, 50));
    return next;
  }

  function fuzzyMatchScore(text, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return 1;
    const t = String(text || "").toLowerCase();
    const idx = t.indexOf(q);
    if (idx >= 0) return 100 - Math.min(80, idx);
    let qi = 0, score = 0;
    for (let i = 0; i < t.length && qi < q.length; i++) {
      if (t[i] === q[qi]) { qi += 1; score += 2; }
    }
    return qi === q.length ? score : 0;
  }

  function searchHistory(query, storage = null) {
    return getHistory(storage)
      .map((text, idx) => ({ text, score: fuzzyMatchScore(text, query), idx }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.idx - b.idx)
      .map((x) => x.text);
  }

  function getCustomTemplates(storage = null) {
    const arr = readJson(TEMPLATE_KEY, [], storage);
    return Array.isArray(arr) ? arr.filter((t) => t && t.id && t.title && t.content) : [];
  }
  function getTemplates(storage = null) {
    return [...BUILTIN_TEMPLATES, ...getCustomTemplates(storage)];
  }
  function addTemplate({ title, content, desc = "" } = {}, storage = null) {
    const t = String(title || "").trim(), c = String(content || "").trim();
    if (!t || !c) throw new Error("模板标题与内容不能为空");
    const tpl = { id: `custom:${Date.now().toString(36)}`, builtin: false, title: t, desc: String(desc || "").trim(), content: c };
    const next = [tpl, ...getCustomTemplates(storage)].slice(0, 60);
    writeJsonSafe(TEMPLATE_KEY, next, storage);
    return tpl;
  }
  function removeTemplate(id, storage = null) {
    if (!id || String(id).startsWith("builtin:")) return false;
    const prev = getCustomTemplates(storage);
    const next = prev.filter((t) => t.id !== id);
    if (next.length === prev.length) return false;
    writeJsonSafe(TEMPLATE_KEY, next, storage);
    return true;
  }
  function applyTemplateVariables(templateText, vars = {}) {
    return String(templateText || "").replace(/\{\{\s*(branch|cwd|file)\s*\}\}/g, (match, key) => {
      const v = vars && vars[key] !== undefined && vars[key] !== null ? String(vars[key]).trim() : "";
      return v || match;
    });
  }

  function renderSafeMarkdownPreview(raw) {
    let html = esc(String(raw || ""));
    const blocks = [];
    html = html.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const idx = blocks.push(`<pre class="cp-md-pre"><code data-lang="${esc(lang)}">${code.replace(/\n$/, "")}</code></pre>`) - 1;
      return `\u0000BLK${idx}\u0000`;
    });
    html = html
      .replace(/^### (.+)$/gm, "<h4>$1</h4>")
      .replace(/^## (.+)$/gm, "<h3>$1</h3>")
      .replace(/^# (.+)$/gm, "<h2>$1</h2>")
      .replace(/^&gt; (.+)$/gm, "<blockquote>$1</blockquote>")
      .replace(/`([^`\n]+)`/g, '<code class="cp-md-code">$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
      .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
        const safe = /^(?:https?:\/\/|\/|#)/i.test(url) ? url : "#";
        return `<a href="${safe}" target="_blank" rel="noopener noreferrer">${label}</a>`;
      })
      .replace(/^- (.+)$/gm, "<li>$1</li>")
      .replace(/(?:<li>[\s\S]*?<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`)
      .replace(/\n/g, "<br />");
    return html.replace(/\u0000BLK(\d+)\u0000/g, (_, i) => blocks[Number(i)] || "");
  }

  function looksLikeCodeOrStack(text) {
    const lines = String(text || "").split(/\r?\n/);
    if (lines.length < 3) return false;
    const signals = lines.filter((l) => /^\s*(?:at\s+|Traceback|Error:|TypeError:|const |let |function |import |export |class |def |if\s*\(|return\s|\}|\{)/.test(l) || /[;{}()=>]/.test(l));
    return signals.length >= 2;
  }
  function wrapFencedCodeBlock(text, lang = "") {
    return `\`\`\`${lang}\n${String(text || "").replace(/\s+$/, "")}\n\`\`\``;
  }

  function handleSmartKeyDown(textarea, ev, opts = {}) {
    if (!textarea || !ev) return false;
    const start = Number(textarea.selectionStart ?? 0);
    const end = Number(textarea.selectionEnd ?? start);
    const val = String(textarea.value || "");

    // Pair wrapping when text is selected
    if (end > start && WRAP_PAIRS[ev.key] && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
      ev.preventDefault?.();
      const close = WRAP_PAIRS[ev.key];
      const wrapped = `${ev.key}${val.slice(start, end)}${close}`;
      textarea.value = `${val.slice(0, start)}${wrapped}${val.slice(end)}`;
      textarea.selectionStart = start + 1;
      textarea.selectionEnd = end + 1;
      opts.onChange?.(textarea.value);
      return true;
    }
    // Tab / Shift+Tab indentation
    if (ev.key === "Tab" && !ev.metaKey && !ev.ctrlKey) {
      ev.preventDefault?.();
      const lineStart = val.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      if (end > start || ev.shiftKey) {
        const block = val.slice(lineStart, end);
        const updated = ev.shiftKey
          ? block.replace(/^ {1,2}/gm, "")
          : block.replace(/^/gm, "  ");
        textarea.value = `${val.slice(0, lineStart)}${updated}${val.slice(end)}`;
        textarea.selectionStart = lineStart;
        textarea.selectionEnd = lineStart + updated.length;
      } else {
        textarea.value = `${val.slice(0, start)}  ${val.slice(end)}`;
        textarea.selectionStart = textarea.selectionEnd = start + 2;
      }
      opts.onChange?.(textarea.value);
      return true;
    }
    // Auto-continue Markdown bullet / numbered list on Enter
    if (ev.key === "Enter" && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey && start === end) {
      const lineStart = val.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
      const line = val.slice(lineStart, start);
      const m = /^(\s*)(?:([-*])\s+|(\d+)\.\s+)(.*)$/.exec(line);
      if (m) {
        ev.preventDefault?.();
        const indent = m[1], rest = m[4];
        if (!rest.trim()) {
          textarea.value = `${val.slice(0, lineStart)}${val.slice(end)}`;
          textarea.selectionStart = textarea.selectionEnd = lineStart;
        } else {
          const marker = m[2] ? `${m[2]} ` : `${Number(m[3]) + 1}. `;
          const insert = `\n${indent}${marker}`;
          textarea.value = `${val.slice(0, start)}${insert}${val.slice(end)}`;
          textarea.selectionStart = textarea.selectionEnd = start + insert.length;
        }
        opts.onChange?.(textarea.value);
        return true;
      }
    }
    return false;
  }

  function attachSmartEditor(textarea, opts = {}) {
    if (!textarea || typeof textarea.addEventListener !== "function") return () => {};
    const onKey = (ev) => handleSmartKeyDown(textarea, ev, opts);
    const onPaste = (ev) => {
      const pasted = ev?.clipboardData?.getData?.("text/plain") || "";
      if (pasted && !/^```/.test(pasted.trim()) && looksLikeCodeOrStack(pasted)) {
        opts.onPasteHint?.({ text: pasted, applyWrap: () => {
          const cur = String(textarea.value || "");
          const idx = cur.indexOf(pasted);
          if (idx >= 0) {
            textarea.value = `${cur.slice(0, idx)}${wrapFencedCodeBlock(pasted)}${cur.slice(idx + pasted.length)}`;
            opts.onChange?.(textarea.value);
          }
        }});
      }
    };
    textarea.addEventListener("keydown", onKey);
    textarea.addEventListener("paste", onPaste);
    return () => { textarea.removeEventListener?.("keydown", onKey); textarea.removeEventListener?.("paste", onPaste); };
  }

  let activeOverlayClose = null;
  function createOverlay(className = "cp-overlay") {
    if (typeof activeOverlayClose === "function") {
      const prev = activeOverlayClose;
      activeOverlayClose = null;
      try { prev(); } catch { /* ignore */ }
    }
    for (const el of document.querySelectorAll?.(".cp-overlay") || []) {
      try { el.remove?.(); } catch { /* ignore */ }
    }
    const overlay = document.createElement("div");
    overlay.className = className;
    let closed = false;
    let onCloseCb = null;
    const onDocKey = (ev) => { if (ev.key === "Escape") { ev.preventDefault?.(); close(); } };
    const close = (cb = onCloseCb) => {
      if (closed) return;
      closed = true;
      document.removeEventListener?.("keydown", onDocKey);
      if (activeOverlayClose === close) activeOverlayClose = null;
      overlay.remove?.();
      cb?.();
    };
    document.addEventListener?.("keydown", onDocKey);
    overlay.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") { ev.preventDefault?.(); ev.stopPropagation?.(); close(); }
    });
    activeOverlayClose = close;
    return { overlay, close, setOnClose: (cb) => { onCloseCb = cb; } };
  }

  function openHistorySearch({ initialQuery = "", onSelect, onClose, storage = null } = {}) {
    if (typeof document === "undefined" || !document.body) return null;
    const { overlay, close, setOnClose } = createOverlay();
    setOnClose(onClose);
    let query = String(initialQuery || ""), activeIdx = 0, matches = searchHistory(query, storage);
    overlay.innerHTML = `<div class="cp-modal" role="dialog" aria-label="检索历史输入">`
      + `<div class="cp-modal-head"><span>历史输入</span><button type="button" class="cp-pv-close" data-cp-close="1" aria-label="关闭">×</button></div>`
      + `<input class="cp-input" type="text" data-cp-hist-input placeholder="搜索历史输入…" value="${esc(query)}" />`
      + `<div class="cp-hist-list" data-cp-hist-list="1"></div></div>`;
    const inputEl = overlay.querySelector?.("[data-cp-hist-input]");
    const listEl = overlay.querySelector?.("[data-cp-hist-list]");
    const renderList = () => {
      matches = searchHistory(query, storage);
      activeIdx = Math.min(Math.max(0, activeIdx), Math.max(0, matches.length - 1));
      if (!listEl) return;
      listEl.innerHTML = matches.length
        ? matches.slice(0, 30).map((m, i) => `<button type="button" class="cp-hist-item${i === activeIdx ? " active" : ""}" data-cp-hist-idx="${i}">${esc(m.slice(0, 140))}</button>`).join("")
        : `<div class="cp-menu-empty">无匹配历史输入</div>`;
    };
    const selectActive = () => { const hit = matches[activeIdx]; if (hit) { onSelect?.(hit); close(); } };
    overlay.addEventListener("input", (ev) => {
      if (ev.target?.getAttribute?.("data-cp-hist-input") !== null) { query = String(ev.target.value || ""); activeIdx = 0; renderList(); }
    });
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay || ev.target?.closest?.("[data-cp-close]")) return close();
      const idx = ev.target?.closest?.("[data-cp-hist-idx]")?.getAttribute("data-cp-hist-idx");
      if (idx !== undefined && idx !== null) { activeIdx = Number(idx); selectActive(); }
    });
    overlay.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowDown") { ev.preventDefault?.(); activeIdx = Math.min(matches.length - 1, activeIdx + 1); renderList(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault?.(); activeIdx = Math.max(0, activeIdx - 1); renderList(); }
      else if (ev.key === "Enter") { ev.preventDefault?.(); selectActive(); }
    });
    renderList();
    document.body.appendChild(overlay);
    inputEl?.focus?.();
    return { close, selectActive, getMatches: () => [...matches], updateQuery: (q) => { query = String(q || ""); if (inputEl) inputEl.value = query; activeIdx = 0; renderList(); } };
  }

  function openTemplateLibrary({ vars = {}, onInsert, onClose, storage = null } = {}) {
    if (typeof document === "undefined" || !document.body) return null;
    const { overlay, close, setOnClose } = createOverlay();
    setOnClose(onClose);
    let showForm = false;
    const focusFirst = () => (showForm ? overlay.querySelector?.('[name="title"]') : overlay.querySelector?.("[data-cp-tpl-use], [data-cp-close]"))?.focus?.();
    const render = () => {
      const cards = getTemplates(storage).map((t) => `<div class="cp-tpl-row"><div class="cp-tpl-main">`
        + `<div class="cp-tpl-title">${esc(t.title)}${t.builtin ? "" : '<span class="cp-chip-kind">自定义</span>'}</div>`
        + (t.desc ? `<div class="cp-menu-desc">${esc(t.desc)}</div>` : "")
        + `<div class="cp-tpl-preview">${esc(applyTemplateVariables(t.content, vars).slice(0, 120))}</div></div>`
        + `<div class="cp-tpl-actions"><button type="button" class="cp-qpill active" data-cp-tpl-use="${esc(t.id)}">插入</button>`
        + (t.builtin ? "" : `<button type="button" class="cp-qpill" data-cp-tpl-del="${esc(t.id)}">删除</button>`) + `</div></div>`).join("");
      const form = showForm
        ? `<form class="cp-tpl-form" data-cp-tpl-form="1"><input class="cp-input" name="title" placeholder="模板标题" required />`
          + `<textarea class="cp-textarea-sm" name="content" placeholder="支持 {{branch}} / {{cwd}} / {{file}} 变量" required></textarea>`
          + `<div class="cp-modal-foot"><button type="button" class="cp-qpill" data-cp-tpl-toggle="0">取消</button><button type="submit" class="cp-qpill active">保存模板</button></div></form>` : "";
      overlay.innerHTML = `<div class="cp-modal cp-modal-wide" role="dialog" aria-label="Prompt 模板库">`
        + `<div class="cp-modal-head"><span>Prompt 模板库</span><div class="cp-tpl-actions">`
        + `<button type="button" class="cp-qpill" data-cp-tpl-toggle="${showForm ? "0" : "1"}">${showForm ? "收起" : "新增模板"}</button>`
        + `<button type="button" class="cp-pv-close" data-cp-close="1" aria-label="关闭">×</button></div></div>${form}<div class="cp-tpl-list">${cards}</div></div>`;
      focusFirst();
    };
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay || ev.target?.closest?.("[data-cp-close]")) return close();
      const tog = ev.target?.closest?.("[data-cp-tpl-toggle]")?.getAttribute("data-cp-tpl-toggle");
      if (tog !== undefined && tog !== null) { showForm = tog === "1"; render(); return; }
      const useId = ev.target?.closest?.("[data-cp-tpl-use]")?.getAttribute("data-cp-tpl-use");
      if (useId) {
        const hit = getTemplates(storage).find((t) => t.id === useId);
        if (hit) { onInsert?.(applyTemplateVariables(hit.content, vars), hit); close(); }
        return;
      }
      const delId = ev.target?.closest?.("[data-cp-tpl-del]")?.getAttribute("data-cp-tpl-del");
      if (delId && removeTemplate(delId, storage)) render();
    });
    overlay.addEventListener("submit", (ev) => {
      const form = ev.target?.closest?.("[data-cp-tpl-form]");
      if (!form) return;
      ev.preventDefault?.();
      const title = form.querySelector?.('[name="title"]')?.value || "";
      const content = form.querySelector?.('[name="content"]')?.value || "";
      if (title.trim() && content.trim()) { addTemplate({ title, content }, storage); showForm = false; render(); }
    });
    render();
    document.body.appendChild(overlay);
    focusFirst();
    return { close };
  }

  function openFocusEditor({ initialValue = "", title = "专注编辑", onApply, onCancel } = {}) {
    if (typeof document === "undefined" || !document.body) return null;
    const { overlay, close, setOnClose } = createOverlay();
    setOnClose(onCancel);
    overlay.innerHTML = `<div class="cp-modal cp-focus-modal" role="dialog" aria-label="${esc(title)}">`
      + `<div class="cp-modal-head"><span>${esc(title)}</span><div class="cp-tpl-actions">`
      + `<button type="button" class="cp-qpill" data-cp-cancel="1">取消</button>`
      + `<button type="button" class="cp-qpill active" data-cp-apply="1">应用</button>`
      + `<button type="button" class="cp-pv-close" data-cp-cancel="1" aria-label="关闭">×</button></div></div>`
      + `<div class="cp-focus-grid"><textarea class="cp-focus-input" data-cp-focus-input>${esc(initialValue)}</textarea>`
      + `<div class="cp-focus-preview" data-cp-focus-preview>${renderSafeMarkdownPreview(initialValue)}</div></div></div>`;
    const syncPreview = (val) => { const pv = overlay.querySelector?.("[data-cp-focus-preview]"); if (pv) pv.innerHTML = renderSafeMarkdownPreview(val); };
    const apply = () => { const val = String(overlay.querySelector?.("[data-cp-focus-input]")?.value ?? ""); close(() => onApply?.(val)); };
    overlay.addEventListener("input", (ev) => { if (ev.target?.getAttribute?.("data-cp-focus-input") !== null) syncPreview(ev.target.value); });
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay || ev.target?.closest?.("[data-cp-cancel]")) close(onCancel);
      else if (ev.target?.closest?.("[data-cp-apply]")) apply();
    });
    overlay.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") { ev.preventDefault?.(); apply(); }
    });
    document.body.appendChild(overlay);
    overlay.querySelector?.("[data-cp-focus-input]")?.focus?.();
    return { close: () => close(onCancel), apply, syncPreview };
  }

  const publicApi = {
    BUILTIN_TEMPLATES, MAX_HISTORY,
    saveDraft, loadDraft, clearDraft,
    getHistory, pushHistory, searchHistory,
    getTemplates, addTemplate, removeTemplate, applyTemplateVariables,
    renderSafeMarkdownPreview, looksLikeCodeOrStack, wrapFencedCodeBlock,
    handleSmartKeyDown, attachSmartEditor,
    openHistorySearch, openTemplateLibrary, openFocusEditor,
  };
  if (typeof window !== "undefined") window.WorkbenchComposerSnippets = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchComposerSnippets = publicApi;
})();
