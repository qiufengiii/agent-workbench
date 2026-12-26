import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "src", "ui");

function decodeEntities(s) {
  return String(s ?? "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  let rest = sel.trim();
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m;
  while ((m = attrRe.exec(rest)) !== null) {
    const val = el.getAttribute(m[1]);
    if (val === null) return false;
    const expected = m[2] ?? m[3] ?? m[4];
    if (expected !== undefined && val !== expected) return false;
  }
  rest = rest.replace(attrRe, "");
  for (const c of rest.match(/\.([a-zA-Z0-9_-]+)/g) || []) {
    if (!el.classList.contains(c.slice(1))) return false;
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
  return !rest || rest === "*" || el.tagName.toLowerCase() === rest.toLowerCase();
}

class MiniClassList {
  constructor(el) { this._el = el; this._set = new Set(); }
  _sync(v) { this._set = new Set(String(v || "").split(/\s+/).filter(Boolean)); }
  contains(n) { return this._set.has(n); }
  add(n) { this._set.add(n); this._el._attrs.set("class", [...this._set].join(" ")); }
  remove(n) { this._set.delete(n); this._el._attrs.set("class", [...this._set].join(" ")); }
}

class MiniElement {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = String(tag || "div").toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._listeners = new Map();
    this.classList = new MiniClassList(this);
    this._innerHTML = "";
    this.value = "";
    this.selectionStart = 0;
    this.selectionEnd = 0;
  }
  setAttribute(k, v) {
    const str = String(v);
    this._attrs.set(k, str);
    if (k === "class") this.classList._sync(str);
    if (k === "value") this.value = str;
  }
  get className() { return this.getAttribute("class") || ""; }
  set className(v) { this.setAttribute("class", v); }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  appendChild(ch) { ch.parentNode = this; this.childNodes.push(ch); return ch; }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this); }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const event = { ...ev, target: ev.target || this, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this._listeners.get(ev.type) || []) fn(event);
    return event;
  }
  closest(sel) {
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (parts.some((p) => matchesSimple(cur, p))) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelectorAll(sel) {
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (n) => {
      for (const ch of n.childNodes || []) {
        if (ch.nodeType === 1) {
          if (parts.some((p) => matchesSimple(ch, p))) out.push(ch);
          walk(ch);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(html) {
    this._innerHTML = String(html || "");
    this.childNodes = [];
    const stack = [this];
    const voidTags = new Set(["input", "br", "hr"]);
    const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(this._innerHTML)) !== null) {
      const cur = stack[stack.length - 1];
      if (m[0].startsWith("<!--")) continue;
      if (m[1]) {
        const close = m[1].toUpperCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === close) { stack.length = i; break; }
        }
        continue;
      }
      if (m[2]) {
        const el = new MiniElement(m[2]);
        const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
        let am;
        while ((am = attrRe.exec(m[3] || "")) !== null) {
          el.setAttribute(am[1], am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : am[4] !== undefined ? decodeEntities(am[4]) : "");
        }
        cur.appendChild(el);
        if (!m[4] && !voidTags.has(m[2].toLowerCase())) {
          stack.push(el);
        }
        continue;
      }
      if (m[5]) cur.childNodes.push({ nodeType: 3, textContent: decodeEntities(m[5]), parentNode: cur });
    }
    for (const ta of this.querySelectorAll("textarea")) {
      ta.value = ta.childNodes.map((c) => c.textContent || "").join("");
    }
  }
}

function createSandbox({ timerFns = null } = {}) {
  const storeMap = new Map();
  const body = new MiniElement("body");
  const docListeners = new Map();
  const win = {};
  const ctx = {
    window: win,
    globalThis: win,
    console,
    setTimeout: timerFns?.setTimeout || setTimeout,
    clearTimeout: timerFns?.clearTimeout || clearTimeout,
    localStorage: {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
    },
    document: {
      body,
      createElement: (t) => new MiniElement(t),
      querySelectorAll: (s) => body.querySelectorAll(s),
      addEventListener: (t, fn) => { if (!docListeners.has(t)) docListeners.set(t, new Set()); docListeners.get(t).add(fn); },
      removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
      dispatchEvent: (ev) => { for (const fn of docListeners.get(ev.type) || []) fn(ev); },
    },
  };
  win.window = win;
  vm.createContext(ctx);
  for (const name of ["composer-pro.js", "composer-snippets.js"]) {
    vm.runInContext(fs.readFileSync(path.join(UI_DIR, name), "utf8"), ctx, { filename: name });
  }
  return { win, body, storeMap };
}

const SAMPLE_CATALOG = {
  skills: [
    { name: "db-debugger", description: "Diagnose slow SQL queries", source: "global", path: "/skills/db-debugger/SKILL.md" },
    { name: "ui-audit", description: "Check Calm Monochrome contrast", source: "project", path: "/skills/ui-audit/SKILL.md" },
  ],
  mcpServers: [
    { name: "postgres-mcp", description: "Readonly DB inspector", toolsCount: 5, source: "global" },
  ],
  rules: [
    { name: "no-force-push", description: "Always push HEAD:<branch>", source: "project", path: "/rules/git.md" },
  ],
};

test("ComposerPro handles catalog caching, /skill mounting, @skill/@mcp/@rule, and #file parsing", async () => {
  const { win } = createSandbox();
  const pro = win.WorkbenchComposerPro;
  let fetchCount = 0;
  const ctxRequests = [];
  pro.init({
    api: async (url, opts) => {
      fetchCount += 1;
      if (url.startsWith("/api/composer/catalog")) return SAMPLE_CATALOG;
      if (url.includes("/composer/context")) {
        const body = JSON.parse(opts.body);
        ctxRequests.push({ url, body });
        return {
          ok: true,
          item: {
            kind: body.kind,
            label: body.kind === "file_range" ? `#file:${body.params.path}:${body.params.startLine}-${body.params.endLine}` : `#${body.kind}`,
            summary: "ok",
            content: "line1\nline2",
            estimatedTokens: 42,
          },
        };
      }
      return {};
    },
  });

  await pro.fetchCatalog({ cwd: "/repo" });
  await pro.fetchCatalog({ cwd: "/repo" });
  assert.equal(fetchCount, 1, "catalog should hit 30s cache");
  await pro.fetchCatalog({ cwd: "/repo", force: true });
  assert.equal(fetchCount, 2, "force:true should bypass cache");

  const skillItems = pro.getSkillSlashItems(SAMPLE_CATALOG, "dbd");
  assert.equal(skillItems.length, 1);
  assert.equal(skillItems[0].cmd, "/db-debugger");
  assert.equal(skillItems[0].kind, "skill");

  const applied = pro.applySkillSlashSelection("d1", skillItems[0], "/dbd 请帮我分析", 4);
  assert.equal(applied.text, "请帮我分析");
  assert.equal(pro.getDraftContexts("d1").length, 1);
  // Dedup check
  pro.addDraftContext("d1", skillItems[0]);
  assert.equal(pro.getDraftContexts("d1").length, 1);

  assert.equal(pro.getExtendedMentionItems(SAMPLE_CATALOG, "@skill ui").length, 1);
  assert.equal(pro.getExtendedMentionItems(SAMPLE_CATALOG, "@mcp").length, 1);
  assert.equal(pro.getExtendedMentionItems(SAMPLE_CATALOG, "@rule").length, 1);
  assert.equal(pro.getExtendedMentionItems(SAMPLE_CATALOG, "db").length, 2, "plain keyword matches skill + mcp");

  const noChatHash = pro.getHashContextItems("", { hasChatId: false });
  assert.equal(noChatHash.find((x) => x.ref === "terminal").disabled, true);
  assert.equal(noChatHash.find((x) => x.ref === "diff").disabled, false);

  const fileItems = pro.getHashContextItems("#file:a.js:1-20", { hasChatId: true });
  assert.equal(fileItems[0].filePath, "a.js");
  assert.equal(fileItems[0].startLine, 1);
  assert.equal(fileItems[0].endLine, 20);

  const mounted = await pro.fetchAndMountHashContext({ draftKey: "d1", chatId: "chat_9", item: fileItems[0], cwd: "/repo" });
  assert.equal(mounted.context.estimatedTokens, 42);
  assert.equal(ctxRequests[0].url, "/api/chats/chat_9/composer/context");
  assert.deepEqual(ctxRequests[0].body, { kind: "file_range", params: { path: "a.js", startLine: 1, endLine: 20 }, cwd: "/repo" });
  assert.equal(pro.getDraftContexts("d1").length, 2);

  // New-chat page (no chatId) posts to /api/composer/context with { kind, params, cwd }
  const diffItem = noChatHash.find((x) => x.ref === "diff");
  await pro.fetchAndMountHashContext({ draftKey: "d-new", chatId: "", item: diffItem, cwd: "/repo" });
  assert.equal(ctxRequests[1].url, "/api/composer/context");
  assert.deepEqual(ctxRequests[1].body, { kind: "diff", params: {}, cwd: "/repo" });

  // Quick chip strip preview & removal
  const stripWrap = new MiniElement("div");
  stripWrap.innerHTML = pro.renderContextChipsHtml(pro.getDraftContexts("d1"));
  let removedLen = -1;
  pro.bindContextChips(stripWrap, "d1", { onChange: (next) => { removedLen = next.length; } });
  stripWrap.dispatchEvent({ type: "click", target: stripWrap.querySelector("[data-cp-chip-preview]") });
  assert.equal(stripWrap.querySelector("[data-cp-chip-popover]").classList.contains("hidden"), false);
  stripWrap.dispatchEvent({ type: "click", target: stripWrap.querySelector("[data-cp-chip-remove]") });
  assert.equal(removedLen, 1);
});

test("ComposerPro minimal single-row helpers handle permission menu, busy-only delivery toggle, conditional tokens, and backwards-compat quick bar", () => {
  const { win } = createSandbox();
  const pro = win.WorkbenchComposerPro;
  const est = pro.estimateTokens("你好 world", [{ estimatedTokens: 100 }]);
  assert.ok(est > 100);

  // Conditional token estimate: hidden under 200 tokens with no contexts
  assert.equal(pro.formatTokenEstimateLabel(0, false), "");
  assert.equal(pro.formatTokenEstimateLabel(199, false), "");
  assert.equal(pro.formatTokenEstimateLabel(200, false), "~200 tok");
  assert.equal(pro.formatTokenEstimateLabel(1200, false), "~1.2k tok");
  assert.equal(pro.formatTokenEstimateLabel(42, true), "~42 tok");

  // Single borderless permission trigger + 3-option menu
  const trigHtml = pro.renderPermissionTriggerHtml("safe_auto");
  assert.ok(trigHtml.includes("data-cp-perm-btn") && trigHtml.includes("cp-perm-trigger") && trigHtml.includes("安全"));
  assert.ok(!trigHtml.includes("全自动"), "trigger must show single active label only");
  const menuWrap = new MiniElement("div");
  menuWrap.innerHTML = pro.renderPermissionMenuHtml("readonly");
  assert.equal(menuWrap.querySelectorAll("[data-cp-perm]").length, 3);
  assert.equal(menuWrap.querySelector('[data-cp-perm="readonly"]').getAttribute("aria-checked"), "true");
  assert.ok(menuWrap.querySelector(".cp-perm-check"));

  // Delivery pill: 100% hidden when idle, compact 2-char Chinese only when busy
  assert.equal(pro.renderBusyDeliveryPillHtml({ busy: false }), "");
  const qHtml = pro.renderBusyDeliveryPillHtml({ busy: true, deliveryMode: "queue" });
  assert.ok(qHtml.includes("排队") && !qHtml.includes("Queue") && !qHtml.includes("is-steer"));
  const sHtml = pro.renderBusyDeliveryPillHtml({ busy: true, deliveryMode: "steer" });
  assert.ok(sHtml.includes("纠偏") && !sHtml.includes("Steer") && sHtml.includes("is-steer"));

  // renderQuickBarHtml backwards-compat: no second bar, no effort strip, no send-key button, no ~0 tok
  const idleHtml = pro.renderQuickBarHtml({ permissionMode: "safe_auto", busy: false, estimatedTokens: 0 });
  assert.ok(!idleHtml.includes("cp-quick-bar") && !idleHtml.includes("data-cp-effort") && !idleHtml.includes("data-cp-send-key") && !idleHtml.includes("~0 tok"));
  assert.ok(!idleHtml.includes("data-cp-delivery"), "idle render must hide delivery toggle");

  const events = [];
  const bar = new MiniElement("div");
  bar.innerHTML = pro.renderQuickBarHtml({ permissionMode: "safe_auto", busy: true, deliveryMode: "queue", estimatedTokens: 1200 });
  assert.ok(bar.querySelector("[data-cp-token-est]") && bar.innerHTML.includes("~1.2k tok"));
  pro.bindQuickBar(bar, {
    onPermissionChange: (v) => events.push(["perm", v]),
    onDeliveryModeChange: (v) => events.push(["delivery", v]),
    onSendKeyChange: (v) => events.push(["sendKey", v]),
  });

  bar.dispatchEvent({ type: "click", target: bar.querySelector("[data-cp-delivery-toggle]") });
  pro.bindQuickBar(menuWrap, { onPermissionChange: (v) => events.push(["perm", v]) });
  menuWrap.dispatchEvent({ type: "click", target: menuWrap.querySelector('[data-cp-perm="readonly"]') });

  assert.equal(pro.getDeliveryMode(), "steer");
  assert.equal(pro.setSendKeyMode("cmd_enter"), "cmd_enter");
  assert.equal(pro.getSendKeyMode(), "cmd_enter");
  assert.deepEqual(events, [["delivery", "steer"], ["perm", "readonly"]]);
});

test("ComposerSnippets handles drafts, history Ctrl+R search, templates, smart edit, and XSS-safe focus preview", () => {
  const { win, body } = createSandbox();
  const sn = win.WorkbenchComposerSnippets;

  sn.saveDraft("k1", "hello draft", { immediate: true });
  assert.equal(sn.loadDraft("k1"), "hello draft");
  sn.clearDraft("k1");
  assert.equal(sn.loadDraft("k1"), "");

  // Debounced saveDraft cancelled by clearDraft must never resurrect (even if a stale timer callback fires late)
  const scheduled = [];
  const clearedIds = [];
  const raceBox = createSandbox({
    timerFns: {
      setTimeout: (fn) => { const id = scheduled.length + 1; scheduled.push({ id, fn }); return id; },
      clearTimeout: (id) => { clearedIds.push(id); },
    },
  });
  const rsn = raceBox.win.WorkbenchComposerSnippets;
  rsn.saveDraft("k-race", "stale draft", { delayMs: 200 });
  assert.equal(scheduled.length, 1);
  rsn.clearDraft("k-race");
  assert.ok(clearedIds.includes(1), "clearDraft must cancel pending debounce timer");
  assert.equal(rsn.loadDraft("k-race"), "");
  scheduled[0].fn();
  assert.equal(rsn.loadDraft("k-race"), "", "stale debounce callback must never resurrect cleared draft");

  for (let i = 0; i < 210; i++) sn.pushHistory(`cmd_${i}`);
  assert.equal(sn.getHistory().length, 200, "history capped at 200");
  sn.pushHistory("fix race condition in worker");
  assert.ok(sn.searchHistory("rcw")[0].includes("race condition"));

  let picked = "";
  const histCtrl = sn.openHistorySearch({ initialQuery: "race", onSelect: (v) => { picked = v; } });
  const histInputNode = body.querySelector("[data-cp-hist-input]");
  histInputNode.value = "cond";
  body.querySelector(".cp-overlay").dispatchEvent({ type: "input", target: histInputNode });
  assert.equal(body.querySelector("[data-cp-hist-input]"), histInputNode, "history input must not lose DOM identity on typing");
  assert.ok(histCtrl.getMatches().length >= 1);
  histCtrl.selectActive();
  assert.ok(picked.includes("race condition"));

  // Single-overlay mutual exclusion & Esc closing across history -> templates -> focus editor
  let histClosed = false, tplClosed = false, focusCanceled = false;
  sn.openHistorySearch({ onClose: () => { histClosed = true; } });
  sn.openTemplateLibrary({ onClose: () => { tplClosed = true; } });
  assert.equal(body.querySelectorAll(".cp-overlay").length, 1);
  assert.equal(histClosed, true);
  sn.openFocusEditor({ initialValue: "# a", onCancel: () => { focusCanceled = true; } });
  assert.equal(body.querySelectorAll(".cp-overlay").length, 1);
  assert.equal(tplClosed, true);
  assert.ok(body.querySelector(".cp-pv-close[data-cp-cancel]"), "focus editor must include close X button");
  body.querySelector(".cp-overlay").dispatchEvent({ type: "keydown", key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(focusCanceled, true);
  assert.equal(body.querySelectorAll(".cp-overlay").length, 0);

  const builtCount = sn.BUILTIN_TEMPLATES.length;
  assert.equal(builtCount, 4);
  assert.equal(sn.removeTemplate("builtin:root-cause"), false);
  const custom = sn.addTemplate({ title: "Custom", content: "Check {{branch}} in {{cwd}} ({{file}})" });
  assert.equal(sn.applyTemplateVariables(custom.content, { branch: "main", cwd: "/app", file: "index.js" }), "Check main in /app (index.js)");
  assert.equal(sn.removeTemplate(custom.id), true);

  // Smart pair wrapping, Tab indent, Enter list continuation
  const ta = new MiniElement("textarea");
  ta.value = "foo";
  ta.selectionStart = 0;
  ta.selectionEnd = 3;
  assert.equal(sn.handleSmartKeyDown(ta, { key: "`", preventDefault() {} }), true);
  assert.equal(ta.value, "`foo`");

  ta.value = "- item 1";
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  assert.equal(sn.handleSmartKeyDown(ta, { key: "Enter", preventDefault() {} }), true);
  assert.equal(ta.value, "- item 1\n- ");

  ta.value = "line1\nline2";
  ta.selectionStart = 0;
  ta.selectionEnd = ta.value.length;
  assert.equal(sn.handleSmartKeyDown(ta, { key: "Tab", preventDefault() {} }), true);
  assert.equal(ta.value, "  line1\n  line2");

  // XSS-safe Markdown preview
  const rendered = sn.renderSafeMarkdownPreview('<script>alert(1)</script> [bad](javascript:alert(1)) **ok**');
  assert.ok(!rendered.includes("<script>"));
  assert.ok(rendered.includes("&lt;script&gt;"));
  assert.ok(!rendered.includes('href="javascript:'));
  assert.ok(rendered.includes("<strong>ok</strong>"));

  // Focus editor apply via Cmd+Enter
  let appliedVal = "";
  const fe = sn.openFocusEditor({ initialValue: "# hi", onApply: (v) => { appliedVal = v; } });
  const overlay = body.querySelector(".cp-overlay");
  overlay.querySelector("[data-cp-focus-input]").value = "# updated";
  overlay.dispatchEvent({ type: "keydown", key: "Enter", metaKey: true });
  assert.equal(appliedVal, "# updated");
  assert.ok(fe);
});

test("composer-pro.css obeys Calm Monochrome redlines and all new source files fit line budgets", () => {
  for (const [rel, max] of [
    ["src/ui/composer-pro.js", 500],
    ["src/ui/composer-snippets.js", 450],
    ["src/ui/composer-pro.css", 450],
  ]) {
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/).length;
    assert.ok(lines <= max, `${rel} has ${lines} lines (limit ${max})`);
  }
  const css = fs.readFileSync(path.join(UI_DIR, "composer-pro.css"), "utf8");
  assert.ok(css.includes("html.dark"), "composer-pro.css must include html.dark rules");
  assert.ok(css.includes("--amber-fg") && css.includes("--red-fg") && css.includes("--green"), "must preserve semantic tokens");
  assert.ok(!/border-left\s*:/i.test(css), "must not use border-left rails");
  assert.ok(!/\bdashed\b/i.test(css), "must not use dashed borders");
  assert.ok(!/@keyframes|animation\s*:/i.test(css), "must not use spin/pulse/glow animations");
  assert.ok(!/border(?:-color)?\s*:\s*[^;]*var\(--(?:red|amber|blue)\)/i.test(css), "must not use colored outer borders");
  assert.ok(css.includes("white-space: nowrap; flex-shrink: 0"), "source badge must stay single-line");
  assert.ok(!css.includes("-webkit-line-clamp: 2"), "menu descriptions must use single-line ellipsis instead of 2-line clamp");
  assert.ok(css.includes(".t3-slash-desc") && css.includes(".gc-mention-opt-sub") && css.includes(".cp-menu-desc"), "must style slash, mention, and hash descriptions");
  assert.ok(!/\.t3-slash-popover\s*\{[^}]*overflow-y\s*:\s*auto/i.test(css), ".t3-slash-popover shell must not scroll");
  assert.ok(!/\.cp-hash-popover\s*\{[^}]*overflow-y\s*:\s*auto/i.test(css), ".cp-hash-popover shell must not scroll");
  assert.ok(!css.includes("--accent-surface") && !css.includes("var(--blue)"), "composer-pro.css must stay Calm Monochrome without blue fills");
  assert.ok(css.includes("width: 248px") && css.includes(".t3-popover.is-plus-popover"), "+ menu must use compact 248px width");
  assert.ok(css.includes(".cp-hash-popover .cp-menu-list") && css.includes("max-height: 296px"), "# menu list must allow full 6 built-in items");
  assert.ok(!css.includes(".cp-quick-bar") && !css.includes(".cp-qgroup"), "legacy second quick bar & boxed groups must be removed");
  assert.ok(!css.includes(".cp-menu-hint"), "composer-pro.css must omit .cp-menu-hint");
  const menuHtml = fs.readFileSync(path.join(UI_DIR, "composer-pro.js"), "utf8");
  assert.ok(!menuHtml.includes("cp-menu-hint") && !menuHtml.includes("↑↓ 切换 · Enter 挂载"), "composer-pro.js must omit .cp-menu-hint");
  for (const sel of [".cp-perm-trigger", ".cp-deliv-pill", ".cp-deliv-pill.is-steer", ".t3-pop-divider"]) {
    assert.ok(css.includes(sel), `composer-pro.css must style ${sel}`);
  }
});

test("renderGroupedMenuHtml deduplicates single group header already present in heading", () => {
  const { win } = createSandbox();
  const pro = win.WorkbenchComposerPro;
  const hashItems = pro.getHashContextItems("", { hasChatId: true });
  const hashHtml = pro.renderGroupedMenuHtml(hashItems, { activeIndex: 0, heading: "实时上下文 (#)" });
  assert.equal(hashItems.length, 6, "all 6 built-in # items should be returned");
  assert.ok(!hashHtml.includes("cp-menu-group"), "must omit redundant .cp-menu-group when heading already contains group name");
  assert.ok(hashHtml.includes("#file"), "last built-in item #file must be rendered");

  const multiHtml = pro.renderGroupedMenuHtml([
    { kind: "skill", group: "Skills", title: "db-debugger", desc: "SQL" },
    { kind: "mcp", group: "MCP", title: "pg", desc: "DB" },
  ], { activeIndex: 0, heading: "扩展能力" });
  assert.equal((multiHtml.match(/class="cp-menu-group"/g) || []).length, 2, "multi-group menu must keep distinct group headings");
});
