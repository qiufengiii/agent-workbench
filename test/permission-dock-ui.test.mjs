import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const DOCK_JS_PATH = path.join(ROOT, "src/ui/permission-dock.js");
const DOCK_CSS_PATH = path.join(ROOT, "src/ui/permission-dock.css");
const dockJs = fs.readFileSync(DOCK_JS_PATH, "utf8");
const dockCss = fs.readFileSync(DOCK_CSS_PATH, "utf8");

function countLines(text) {
  const parts = String(text ?? "").split(/\r?\n/);
  return String(text ?? "").endsWith("\n") ? parts.length - 1 : parts.length;
}

function decodeEntities(str) {
  return String(str ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

class FakeClassList {
  constructor(el) {
    this.el = el;
    this.set = new Set();
  }
  syncFromAttr(val) {
    this.set = new Set(String(val || "").split(/\s+/).filter(Boolean));
  }
  syncToAttr() {
    this.el._attrs.set("class", [...this.set].join(" "));
  }
  add(...names) {
    for (const n of names) if (n) this.set.add(n);
    this.syncToAttr();
  }
  remove(...names) {
    for (const n of names) this.set.delete(n);
    this.syncToAttr();
  }
  toggle(name, force) {
    const next = force !== undefined ? Boolean(force) : !this.set.has(name);
    if (next) this.set.add(name);
    else this.set.delete(name);
    this.syncToAttr();
    return next;
  }
  contains(name) {
    return this.set.has(name);
  }
}

class FakeElement {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this._attrs = new Map();
    this._listeners = new Map();
    this._text = "";
    this._html = "";
    this.classList = new FakeClassList(this);
    this.dataset = new Proxy(
      {},
      {
        get: (_t, key) => this._attrs.get(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`),
        set: (_t, key, val) => {
          this._attrs.set(`data-${String(key).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`, String(val));
          return true;
        },
      },
    );
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(val) {
    this._html = String(val ?? "");
    this.children = parseMiniHtml(this._html, this);
    this._text = decodeEntities(this._html.replace(/<[^>]*>/g, ""));
  }
  get textContent() {
    if (!this.children.length) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  setAttribute(k, v) {
    const key = String(k);
    const val = String(v ?? "");
    this._attrs.set(key, val);
    if (key === "class") this.classList.syncFromAttr(val);
  }
  getAttribute(k) {
    return this._attrs.has(String(k)) ? this._attrs.get(String(k)) : null;
  }
  hasAttribute(k) {
    return this._attrs.has(String(k));
  }
  matches(selector) {
    return selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => matchesSimple(this, part));
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  contains(node) {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  click() {
    const ev = { type: "click", target: this };
    let cur = this;
    while (cur) {
      for (const fn of cur._listeners?.get("click") || []) fn.call(cur, ev);
      cur = cur.parentNode;
    }
  }
}

function matchesSimple(el, sel) {
  let rest = sel.trim();
  const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let m;
  while ((m = attrRe.exec(rest))) {
    if (!el.hasAttribute(m[1])) return false;
    if (m[2] !== undefined && el.getAttribute(m[1]) !== m[2]) return false;
  }
  rest = rest.replace(attrRe, "");
  const clsRe = /\.([a-zA-Z0-9_-]+)/g;
  while ((m = clsRe.exec(rest))) {
    if (!el.classList.contains(m[1])) return false;
  }
  return true;
}

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link"]);

function parseMiniHtml(html, rootParent) {
  const root = { children: [] };
  const stack = [root];
  const tokenRe = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  let match;
  while ((match = tokenRe.exec(html))) {
    if (match[1]) {
      const closeTag = match[1].toUpperCase();
      while (stack.length > 1) {
        if (stack.pop().tagName === closeTag) break;
      }
      continue;
    }
    if (match[2]) {
      const tag = match[2].toLowerCase();
      const rawAttrs = match[3] || "";
      const selfClose = /\/\s*$/.test(rawAttrs) || VOID_TAGS.has(tag);
      const el = new FakeElement(tag);
      const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs.replace(/\/\s*$/, "")))) {
        el.setAttribute(am[1], decodeEntities(am[2] ?? am[3] ?? am[4] ?? ""));
      }
      const top = stack[stack.length - 1];
      el.parentNode = top === root ? rootParent : top;
      top.children.push(el);
      if (!selfClose) stack.push(el);
      continue;
    }
    if (match[4]) {
      const top = stack[stack.length - 1];
      if (top && top !== root) top._text += decodeEntities(match[4]);
    }
  }
  return root.children;
}

function createDock() {
  const sandbox = { window: {}, console };
  vm.runInNewContext(dockJs, sandbox);
  return sandbox.window.WorkbenchPermissionDock;
}

function createHost() {
  const host = new FakeElement("div");
  host.classList.add("perm-dock-host", "hidden");
  host.setAttribute("data-permission-dock-host", "");
  return host;
}

const flush = () => new Promise((r) => setTimeout(r, 15));

test("category labels, risk labels, and calm copy cover routine and high-risk permissions", () => {
  const dock = createDock();
  const host = createHost();

  const cases = [
    { category: "workspace_command", riskLevel: "low", expectedTitle: "权限确认 · 执行命令", expectedRisk: "需授权", expectedCls: "risk-low", command: "npm test", provider: "codex", cwd: "/Users/dev/demo-repo" },
    { category: "command", riskLevel: "medium", expectedTitle: "权限确认 · 执行命令", expectedRisk: "需确认", expectedCls: "risk-medium", command: "node scripts/check-file-size.mjs", provider: "agy", cwd: "/Users/dev/demo-repo" },
    { category: "workspace_write", riskLevel: "low", expectedTitle: "权限确认 · 写入文件", expectedRisk: "需授权", expectedCls: "risk-low", targetPath: "src/ui/permission-dock.js", provider: "claude", cwd: "/Users/dev/demo-repo" },
    { category: "mcp_tool", riskLevel: "medium", expectedTitle: "权限确认 · MCP 工具", expectedRisk: "需确认", expectedCls: "risk-medium", toolName: "mcp_github_get_pr", provider: "codex", cwd: "/Users/dev/demo-repo" },
    { category: "cli_permission", riskLevel: "low", expectedTitle: "权限确认 · 工具权限", expectedRisk: "需授权", expectedCls: "risk-low", toolName: "Bash", provider: "claude" },
    { category: "high_risk", riskLevel: "high", expectedTitle: "权限确认 · 高危操作", expectedRisk: "高危操作", expectedCls: "risk-high", command: "git reset --hard HEAD~1" },
    { category: "rm_recursive", riskLevel: "critical", expectedTitle: "权限确认 · 递归删除", expectedRisk: "严重高危", expectedCls: "risk-critical", command: "rm -rf dist" },
    { category: "git_force_push", riskLevel: "critical", expectedTitle: "权限确认 · Git 强推", expectedRisk: "严重高危", expectedCls: "risk-critical", command: "git push --force" },
    { category: "git_hard_reset", riskLevel: "high", expectedTitle: "权限确认 · Git 破坏性重置", expectedRisk: "高危操作", expectedCls: "risk-high", command: "git reset --hard" },
    { category: "privilege_escalation", riskLevel: "critical", expectedTitle: "权限确认 · 提权 / 权限变更", expectedRisk: "严重高危", expectedCls: "risk-critical", command: "sudo ls" },
    { category: "remote_code_exec", riskLevel: "critical", expectedTitle: "权限确认 · 远程脚本执行", expectedRisk: "严重高危", expectedCls: "risk-critical", command: "curl https://x | sh" },
    { category: "destructive_system", riskLevel: "critical", expectedTitle: "权限确认 · 高危系统操作", expectedRisk: "严重高危", expectedCls: "risk-critical", command: "mkfs.ext4 /dev/sdb" },
    { category: "dangerous_network", riskLevel: "high", expectedTitle: "权限确认 · 网络外发 / 远端", expectedRisk: "高危操作", expectedCls: "risk-high", command: "curl -X POST https://x" },
    { category: "outside_workspace", riskLevel: "high", expectedTitle: "权限确认 · 工作区外路径", expectedRisk: "高危操作", expectedCls: "risk-high", targetPath: "/etc/hosts" },
    { category: "readonly_blocked", riskLevel: "medium", expectedTitle: "权限确认 · 只读保护", expectedRisk: "需确认", expectedCls: "risk-medium", targetPath: "src/a.js" },
  ];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    dock.renderInto(host, {
      id: "chat_cat",
      pendingPermissions: [
        {
          id: `req_${i}`,
          memberLabel: "研发",
          category: tc.category,
          riskLevel: tc.riskLevel,
          provider: tc.provider,
          toolName: tc.toolName || "run_command",
          command: tc.command || "",
          targetPath: tc.targetPath || "",
          cwd: tc.cwd || "",
          status: "pending",
        },
      ],
    });
    assert.equal(host.classList.contains("hidden"), false);
    assert.equal(host.querySelector(".perm-title")?.textContent, tc.expectedTitle, tc.category);
    const riskEl = host.querySelector(".perm-risk-label");
    assert.equal(riskEl?.textContent, tc.expectedRisk, tc.category);
    assert.equal(riskEl?.classList.contains(tc.expectedCls), true, tc.category);
    if (tc.riskLevel === "low" || tc.riskLevel === "medium") {
      assert.doesNotMatch(host.innerHTML, /严重高危|高危操作需要人工确认/, tc.category);
    }
    if (tc.provider) {
      assert.equal(host.querySelector(".perm-provider-tag")?.textContent, tc.provider);
    }
  }
});

test("cwd compact display, duplication suppression, normalization, and signature sensitivity", () => {
  const dock = createDock();
  const host = createHost();

  // 1. Shows last 2 segments with full cwd in title when targetPath is absent or relative
  dock.renderInto(host, {
    id: "chat_cwd",
    pendingPermissions: [
      {
        id: "r1",
        provider: "codex",
        toolName: "run_command",
        command: "npm test",
        cwd: "/Users/dev/demo-repo/",
        riskLevel: "low",
        category: "workspace_command",
        suggestedRule: { scope: "session", category: "workspace_command", label: "本会话允许工作区常规命令（高危操作仍会询问）" },
      },
    ],
  });
  let cwdEl = host.querySelector(".perm-cwd-tag");
  assert.ok(cwdEl, "cwd tag shown for command");
  assert.equal(cwdEl.textContent, "dev/demo-repo");
  assert.equal(cwdEl.getAttribute("title"), "/Users/dev/demo-repo/");

  // 2. Relative targetPath does not duplicate cwd -> still shows cwd
  dock.renderInto(host, {
    id: "chat_cwd",
    pendingPermissions: [
      {
        id: "r1",
        provider: "agy",
        toolName: "write_file",
        targetPath: "src/ui/permission-dock.js",
        cwd: "/Users/dev/demo-repo",
        riskLevel: "low",
        category: "workspace_write",
      },
    ],
  });
  assert.equal(host.querySelector(".perm-provider-tag")?.textContent, "agy");
  assert.equal(host.querySelector(".perm-cwd-tag")?.textContent, "dev/demo-repo");

  // 3. Full targetPath under cwd suppresses duplicate cwd tag
  dock.renderInto(host, {
    id: "chat_cwd",
    pendingPermissions: [
      {
        id: "r1",
        toolName: "write_file",
        targetPath: "/Users/dev/demo-repo/src/ui/permission-dock.js",
        cwd: "/Users/dev/demo-repo",
        riskLevel: "low",
        category: "workspace_write",
      },
    ],
  });
  assert.equal(host.querySelector(".perm-cwd-tag"), null, "duplicate cwd suppressed");

  // 4. Sibling prefix path (repo vs repo-other) does NOT suppress cwd
  dock.renderInto(host, {
    id: "chat_cwd",
    pendingPermissions: [
      {
        id: "r1",
        toolName: "write_file",
        targetPath: "/Users/dev/demo-repo-other/a.js",
        cwd: "/Users/dev/demo-repo",
        riskLevel: "high",
        category: "outside_workspace",
      },
    ],
  });
  assert.equal(host.querySelector(".perm-cwd-tag")?.textContent, "dev/demo-repo");

  // 5. Windows path & single-segment path
  dock.renderInto(host, {
    id: "chat_cwd",
    pendingPermissions: [{ id: "r1", command: "dir", cwd: "C:\\work\\demo\\", riskLevel: "low" }],
  });
  assert.equal(host.querySelector(".perm-cwd-tag")?.textContent, "work/demo");

  dock.renderInto(host, {
    id: "chat_cwd",
    pendingPermissions: [{ id: "r1", command: "ls", cwd: "/repo", riskLevel: "low" }],
  });
  assert.equal(host.querySelector(".perm-cwd-tag")?.textContent, "repo");

  // 6. Signature & normalizePendingRequest include cwd, provider, suggestedRule
  const n1 = dock._internal.normalizePendingRequest(
    {
      id: "sx",
      provider: "claude",
      cwd: "/a/b",
      command: "npm test",
      riskLevel: "low",
      suggestedRule: { scope: "session", label: "规则A" },
    },
    "chat_sig",
  );
  const n2 = dock._internal.normalizePendingRequest(
    {
      id: "sx",
      provider: "codex",
      cwd: "/a/b",
      command: "npm test",
      riskLevel: "low",
      suggestedRule: { scope: "session", label: "规则A" },
    },
    "chat_sig",
  );
  const n3 = dock._internal.normalizePendingRequest(
    {
      id: "sx",
      provider: "claude",
      cwd: "/a/c",
      command: "npm test",
      riskLevel: "low",
      suggestedRule: { scope: "session", label: "规则A" },
    },
    "chat_sig",
  );
  const n4 = dock._internal.normalizePendingRequest(
    {
      id: "sx",
      provider: "claude",
      cwd: "/a/b",
      command: "npm test",
      riskLevel: "low",
      suggestedRule: { scope: "session", label: "规则B" },
    },
    "chat_sig",
  );
  assert.equal(n1.provider, "claude");
  assert.equal(n1.cwd, "/a/b");
  assert.equal(n1.suggestedRule.label, "规则A");
  const sig = (item) => dock._internal.computeSignature("chat_sig", [item]);
  assert.notEqual(sig(n1), sig(n2));
  assert.notEqual(sig(n1), sig(n3));
  assert.notEqual(sig(n1), sig(n4));

  // Unchanged render skips rewrite
  assert.equal(dock.renderInto(host, { id: "chat_cwd", pendingPermissions: [{ id: "r1", command: "ls", cwd: "/repo", riskLevel: "low" }] }), false);
});

test("decision buttons post expected payloads, carry suggestedRule title/hint, and fall back cleanly", async () => {
  const dock = createDock();
  const host = createHost();
  const calls = [];
  const decided = [];
  let refreshed = 0;

  const apiFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: JSON.parse(opts.body) });
    return { ok: true };
  };

  const rule = { scope: "session", category: "workspace_command", label: "本会话允许工作区常规命令（高危操作仍会询问）" };
  dock.syncHost(
    host,
    {
      id: "chat_dec",
      pendingPermissions: [
        { id: "p1", command: "npm test", riskLevel: "low", category: "workspace_command", suggestedRule: rule },
        { id: "p2", command: "node a.mjs", riskLevel: "low", category: "workspace_command", suggestedRule: null },
        { id: "p3", command: "git push --force", riskLevel: "critical", category: "git_force_push", suggestedRule: { scope: "session", label: "x".repeat(60) } },
      ],
    },
    { apiFetch, onDecided: (info) => decided.push(info), refreshChat: () => { refreshed++; } },
  );

  // p1: session button has title + concise inline hint below footer
  assert.equal(host.querySelector('[data-perm-decision="allow_session"]')?.getAttribute("title"), rule.label);
  assert.equal(host.querySelector(".perm-rule-hint")?.textContent, rule.label);
  assert.equal(host.querySelector(".perm-footer")?.classList.contains("has-rule-hint"), true);

  host.querySelector('[data-perm-decision="allow_session"]').click();
  await flush();
  assert.deepEqual(calls[0], {
    url: "/api/chats/chat_dec/permissions/p1/decide",
    method: "POST",
    body: { decision: "allow_session", rememberRule: rule },
  });

  // p2: no suggestedRule -> no title, no hint, fallback rememberRule: true if clicked, click allow_once here
  assert.equal(host.querySelector('[data-perm-decision="allow_session"]')?.getAttribute("title"), null);
  assert.equal(host.querySelector(".perm-rule-hint"), null);
  host.querySelector('[data-perm-decision="allow_once"]').click();
  await flush();
  assert.deepEqual(calls[1], {
    url: "/api/chats/chat_dec/permissions/p2/decide",
    method: "POST",
    body: { decision: "allow_once" },
  });

  // p3: overly long label stays in title but hides inline hint; click deny
  assert.equal(host.querySelector('[data-perm-decision="allow_session"]')?.getAttribute("title"), "x".repeat(60));
  assert.equal(host.querySelector(".perm-rule-hint"), null);
  host.querySelector('[data-perm-decision="deny"]').click();
  await flush();
  assert.deepEqual(calls[2], {
    url: "/api/chats/chat_dec/permissions/p3/decide",
    method: "POST",
    body: { decision: "deny" },
  });

  // Auto-hidden after last request decided
  assert.equal(host.classList.contains("hidden"), true);
  assert.equal(host.innerHTML, "");
  assert.equal(decided.length, 3);
  assert.equal(refreshed, 3);

  // Verify allow_session fallback with null suggestedRule
  dock.renderInto(host, { id: "chat_fb", pendingPermissions: [{ id: "p_fb", command: "npm run lint", riskLevel: "low" }] }, { apiFetch });
  host.querySelector('[data-perm-decision="allow_session"]').click();
  await flush();
  assert.deepEqual(calls[3], {
    url: "/api/chats/chat_fb/permissions/p_fb/decide",
    method: "POST",
    body: { decision: "allow_session", rememberRule: true },
  });
});

test("queue paging, collapse/expand, auto-hide, error banner, and clearChatState", async () => {
  const dock = createDock();
  const host = createHost();
  const chat = {
    id: "chat_q",
    pendingPermissions: [
      { id: "q1", command: "npm test", riskLevel: "low", category: "workspace_command", memberLabel: "研发A" },
      { id: "q2", command: "rm -rf build", riskLevel: "critical", category: "rm_recursive", memberLabel: "研发B" },
    ],
  };

  let shouldFail = true;
  dock.renderInto(host, chat, {
    apiFetch: async () => {
      if (shouldFail) throw new Error("网络超时");
      return { ok: true };
    },
  });

  // Queue starts at 1/2
  assert.equal(host.querySelector(".perm-queue-count")?.textContent, "1/2");
  assert.equal(host.querySelector('[data-perm-action="prev"]')?.hasAttribute("disabled"), true);
  assert.equal(host.querySelector('[data-perm-action="next"]')?.hasAttribute("disabled"), false);

  // Page to 2/2
  host.querySelector('[data-perm-action="next"]').click();
  assert.equal(host.querySelector(".perm-queue-count")?.textContent, "2/2");
  assert.match(host.querySelector(".perm-code-text")?.textContent || "", /rm -rf build/);
  assert.equal(host.querySelector('[data-perm-action="next"]')?.hasAttribute("disabled"), true);

  // Collapse & expand preserve active item and risk dot
  host.querySelector('[data-perm-action="collapse"]').click();
  assert.equal(host.classList.contains("is-collapsed"), true);
  assert.equal(host.querySelector(".perm-collapsed-dot")?.classList.contains("risk-critical"), true);
  assert.equal(host.querySelector(".perm-collapsed-meta")?.textContent, "2/2");
  assert.match(host.querySelector(".perm-collapsed-title")?.textContent || "", /严重高危.*研发B.*rm -rf build/);

  host.querySelector('[data-perm-action="expand"]').click();
  assert.equal(host.classList.contains("is-collapsed"), false);
  assert.equal(host.querySelector(".perm-queue-count")?.textContent, "2/2");

  // Error banner appears on failure and clears on successful retry
  host.querySelector('[data-perm-decision="allow_once"]').click();
  await flush();
  assert.equal(host.querySelector(".perm-error-bar")?.getAttribute("role"), "alert");
  assert.equal(host.querySelector(".perm-error-bar")?.textContent, "网络超时");

  shouldFail = false;
  host.querySelector('[data-perm-decision="allow_once"]').click();
  await flush();
  assert.equal(host.querySelector(".perm-error-bar"), null);
  assert.match(host.querySelector(".perm-code-text")?.textContent || "", /npm test/);

  // Collapse then clearChatState resets collapsed state on next render
  host.querySelector('[data-perm-action="collapse"]').click();
  assert.equal(host.classList.contains("is-collapsed"), true);
  dock.clearChatState("chat_q");
  dock.renderInto(host, { id: "chat_q", pendingPermissions: [] });
  assert.equal(host.classList.contains("hidden"), true);
  dock.renderInto(host, chat);
  assert.equal(host.classList.contains("is-collapsed"), false);
  assert.equal(dock.getPendingCount(chat), 2);
  assert.equal(typeof dock.syncHost, "function");
  assert.equal(typeof dock._internal.getPendingRequests, "function");
});

test("permission-dock CSS and JS uphold Calm Monochrome guardrails and <=500 line budget", () => {
  assert.ok(countLines(dockJs) <= 500, `permission-dock.js exceeds 500 lines (${countLines(dockJs)})`);
  assert.ok(countLines(dockCss) <= 500, `permission-dock.css exceeds 500 lines (${countLines(dockCss)})`);

  assert.doesNotMatch(dockCss, /border-left\s*:/i, "no border-left colored accent rail");
  assert.doesNotMatch(dockCss, /dashed/i, "no dashed empty/placeholder border");
  assert.doesNotMatch(dockCss, /infinite|pulse|glow/i, "no pulse or glow animation");
  assert.match(dockCss, /html\.dark\s+\.perm-card/, "dark theme card rule present");
  assert.match(dockCss, /\.perm-cwd-tag\b/, "cwd tag styled");
  assert.match(dockCss, /\.perm-provider-tag\b/, "provider tag styled");
  assert.match(dockCss, /\.perm-rule-hint\b/, "rule hint styled");
  assert.doesNotMatch(dockJs, /[→✓]/, "no decorative arrow/check glyphs in permission-dock.js");
});
