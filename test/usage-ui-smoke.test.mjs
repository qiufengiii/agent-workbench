import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "src", "ui");

const decodeEntities = (s) =>
  String(s ?? "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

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
  for (const c of rest.match(/\.([a-zA-Z0-9_-]+)/g) || []) if (!el.classList.contains(c.slice(1))) return false;
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
  return !rest || rest === "*" || el.tagName.toLowerCase() === rest.toLowerCase();
}

class MiniClassList {
  constructor(el) { this._el = el; this._set = new Set(); }
  _syncFrom(val) { this._set = new Set(String(val || "").split(/\s+/).filter(Boolean)); }
  contains(name) { return this._set.has(name); }
  add(name) { this._set.add(name); this._el._attrs.set("class", [...this._set].join(" ")); }
  remove(name) { this._set.delete(name); this._el._attrs.set("class", [...this._set].join(" ")); }
}

class MiniElement {
  constructor(tag) {
    this.nodeType = 1; this.tagName = String(tag || "div").toUpperCase();
    this.parentNode = null; this.childNodes = []; this._attrs = new Map();
    this._listeners = new Map(); this.classList = new MiniClassList(this);
    this._innerHTML = ""; this.value = ""; this.checked = false; this.hidden = false; this.focused = false;
  }
  setAttribute(k, v) {
    const str = String(v); this._attrs.set(k, str);
    if (k === "class") this.classList._syncFrom(str);
    if (k === "value") this.value = str;
    if (k === "checked") this.checked = true;
    if (k === "hidden") this.hidden = true;
  }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  appendChild(child) { child.parentNode = this; this.childNodes.push(child); return child; }
  addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, new Set()); this._listeners.get(type).add(fn); }
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const event = { type: ev.type, key: ev.key, target: ev.target || this, preventDefault() { this.defaultPrevented = true; } };
    for (const fn of this._listeners.get(ev.type) || []) fn(event);
    return event;
  }
  focus() { this.focused = true; }
  closest(sel) {
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur && cur.nodeType === 1) { if (parts.some((p) => matchesSimple(cur, p))) return cur; cur = cur.parentNode; }
    return null;
  }
  querySelectorAll(sel) {
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    const out = [];
    const walk = (node) => { for (const ch of node.childNodes || []) if (ch.nodeType === 1) { if (parts.some((p) => matchesSimple(ch, p))) out.push(ch); walk(ch); } };
    walk(this); return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(html) {
    this._innerHTML = String(html || ""); this.childNodes = [];
    const stack = [this], voidTags = new Set(["input", "br", "hr", "line", "rect", "circle", "path"]);
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = tokenRe.exec(this._innerHTML)) !== null) {
      const cur = stack[stack.length - 1];
      if (m[0].startsWith("<!--")) continue;
      if (m[1]) {
        const closeTag = m[1].toUpperCase();
        for (let i = stack.length - 1; i > 0; i--) if (stack[i].tagName === closeTag) { stack.length = i; break; }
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
        if (!m[4] && !voidTags.has(m[2].toLowerCase())) stack.push(el);
        continue;
      }
      if (m[5]) cur.childNodes.push({ nodeType: 3, textContent: decodeEntities(m[5]), parentNode: cur });
    }
  }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(v) { this.childNodes = [{ nodeType: 3, textContent: String(v ?? ""), parentNode: this }]; }
}

function createSandbox() {
  const storageMap = new Map(), copied = [], win = {};
  const ctx = {
    window: win, globalThis: win, console, URLSearchParams, setTimeout, clearTimeout,
    localStorage: { getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null), setItem: (k, v) => storageMap.set(k, String(v)) },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    document: { createElement: (t) => new MiniElement(t), body: new MiniElement("body"), execCommand: () => false },
  };
  win.window = win;
  vm.createContext(ctx);
  for (const name of ["usage-charts.js", "usage-panel.js", "hooks-panel.js", "project-group-helper.js"]) {
    vm.runInContext(fs.readFileSync(path.join(UI_DIR, name), "utf8"), ctx, { filename: name });
  }
  return { win, copied };
}

test("WorkbenchUsageCharts supports dayIndex heatmap, cost legend, contextPct line, and keyboard nav", () => {
  const { win } = createSandbox();
  const charts = win.WorkbenchUsageCharts;
  const series = [
    { label: "10:00", byKind: { cacheWrite: 200, input: 1000, reasoning: 300, output: 400, cacheRead: 5000 }, costUsd: 0.12 },
    { label: "11:00", byKind: { cacheWrite: 100, input: 800, reasoning: 200, output: 500, cacheRead: 4000 }, costUsd: 0.09 },
  ];
  const barsDefault = charts.renderTokenBarsSvg(series, { height: 180 });
  assert.ok(!barsDefault.includes('data-kind="cacheRead"'));
  assert.ok(charts.renderTokenLegendHtml(charts.DEFAULT_KINDS, { metric: "cost" }).includes("估算 API 费用 (USD)"));
  assert.ok(!charts.renderTokenLegendHtml(charts.DEFAULT_KINDS, { metric: "cost" }).includes("缓存写入"));

  const host = new MiniElement("div");
  host.innerHTML = barsDefault;
  charts.bindChartInteractions(host);
  const cols = host.querySelectorAll(".up-bar-col");
  host.dispatchEvent({ type: "keydown", key: "ArrowRight", target: cols[0] });
  assert.equal(cols[1].focused, true);

  // Backend heatmap schema uses `dayIndex` (not `day`)
  const heatHtml = charts.renderHeatmapSvg({ days: ["12-17", "12-18", "12-19", "12-20", "12-21", "12-22", "12-23"], cells: [{ dayIndex: 3, hour: 9, tokens: 12000, costUsd: 0.25 }] });
  const heatHost = new MiniElement("div");
  heatHost.innerHTML = heatHtml;
  assert.equal(heatHost.querySelectorAll(".up-heat-cell").length, 168);

  // Backend chat detail turns use `contextPct`
  const ctxHtml = charts.renderContextLineSvg([
    { turn: 1, contextPct: 32, contextTokens: 64000, contextWindowMax: 200000 },
    { turn: 2, contextPct: 84, contextTokens: 168000, contextWindowMax: 200000 },
    { turn: 3, contextPct: 22, contextTokens: 44000, contextWindowMax: 200000, compacted: true },
    { turn: 4, contextPct: 48, contextTokens: 96000, contextWindowMax: 200000 },
  ]);
  assert.equal((ctxHtml.match(/class="up-ctx-line"/g) || []).length, 2);
  assert.ok(ctxHtml.includes("84%"));
  assert.ok(ctxHtml.includes("已压缩"));
  assert.ok(ctxHtml.includes('x="42"') && ctxHtml.includes('text-anchor="start"') && ctxHtml.includes("paint-order:stroke"), "80% warning label avoids right-side point overlap");

  // Dense 24-bucket bar chart skips penultimate colliding tick & right-aligns last tick
  const denseSeries = Array.from({ length: 24 }, (_, i) => ({ label: `${String(i).padStart(2, "0")}:00`, input: 1000 + i * 10 }));
  const denseHtml = charts.renderTokenBarsSvg(denseSeries, { height: 180 });
  assert.ok(denseHtml.includes('text-anchor="end">23:00</text>'), "last X-axis tick must be end-aligned");
  assert.ok(!denseHtml.includes(">21:00</text>"), "penultimate tick colliding within 76px must be skipped");
  assert.ok(denseHtml.includes('x2="658"'), "bar chart must keep padR=22 right breathing room");
  assert.ok(charts.renderSplitBarHtml(3000, 7000).includes("30.0%"));
});

test("WorkbenchUsagePanel aligns real backend schemas, omits all-filters, and re-fetches expanded detail on refresh", async () => {
  const { win } = createSandbox();
  const panel = win.WorkbenchUsagePanel;
  const calls = [];
  const opened = [];
  let detailFetches = 0;

  panel.init({
    onOpenChat: (id) => opened.push(id),
    showToast: () => {},
    api: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || "GET", body: opts.body });
      if (url === "/api/quotas" || url === "/api/quotas/refresh") {
        return {
          ok: true,
          displayMode: "used",
          providers: [
            {
              id: "claude",
              name: "Claude Code",
              status: "ok",
              notice: "",
              accounts: [
                {
                  id: "acc1",
                  label: "work",
                  plan: "Pro",
                  isCurrent: true,
                  windows: [
                    { id: "five_hour", label: "5-hour", usedPct: 3.0, remainingPct: 97.0, resetAt: Date.now() + 3600000, burnRatePerHour: 12.0, exhaustsAt: Date.now() + 7200000 },
                  ],
                },
              ],
            },
            { id: "agy", name: "Antigravity", status: "unavailable", notice: "Manual refresh required", accounts: [] },
          ],
        };
      }
      if (url.startsWith("/api/usage/summary")) {
        return {
          ok: true,
          totals: { effectiveTokens: 48000, totalTokens: 52000, estimatedCostUsd: 1.42, cacheHitRate: 0.68, recacheCostUsd: 0.21, cacheWriteTokens: 4000 },
          availableFilters: { providers: ["claude", "codex"], projects: ["~/demo-app"] },
          series: [{ label: "10:00", byKind: { input: 30000, output: 12000, reasoning: 6000, cacheWrite: 4000 }, costUsd: 1.42 }],
          heatmap: { days: ["12-17", "12-18", "12-19", "12-20", "12-21", "12-22", "12-23"], cells: [{ dayIndex: 2, hour: 14, tokens: 52000, costUsd: 1.42 }] },
          topChats: [{ chatId: "chat_1", title: "Refactoring task", projectId: "~/demo-app", totalTokens: 52000, costUsd: 1.42 }],
        };
      }
      if (url === "/api/usage/chats/chat_1") {
        detailFetches += 1;
        return {
          ok: true,
          ownVsWorkers: { ownTokens: 12000, workerTokens: 40000, members: [{ memberId: "m1", label: "主管理", role: "moderator", tokens: 12000 }] },
          turns: [{ turnId: "t1", contextPct: 35, contextTokens: 70000, contextWindowMax: 200000 }, { turnId: "t2", contextPct: 20, contextTokens: 40000, contextWindowMax: 200000, compacted: true }],
        };
      }
      return { ok: true };
    },
  });

  const host = new MiniElement("div");
  panel.mount(host);
  await new Promise((r) => setTimeout(r, 25));

  const sumUrl = calls.find((c) => c.url.startsWith("/api/usage/summary")).url;
  assert.ok(!sumUrl.includes("provider=all") && !sumUrl.includes("project=all"), `must omit all filters: ${sumUrl}`);
  assert.ok(sumUrl.includes("bucket=1h"), `7d default bucket must be 1h: ${sumUrl}`);
  assert.ok(!host.innerHTML.includes('<h2 class="up-title">用量与配额</h2>'), "duplicate top heading removed");
  assert.ok(host.innerHTML.includes("Claude Code · work · 5-hour"));
  assert.ok(host.innerHTML.includes("已用 3%"), "displayMode=used restored & 3.0 formatted as 3%");
  assert.ok(host.innerHTML.includes("Antigravity") && host.innerHTML.includes("点击「刷新配额」手动采集"));
  assert.ok(!host.innerHTML.includes("Manual refresh required"), "English notice must be localized");
  assert.ok(host.innerHTML.includes("燃烧率 12%/h"));
  assert.ok(host.innerHTML.includes("≈$1.42") && host.innerHTML.includes("≈$0.21"), "both cost KPIs must share ≈ prefix");
  assert.ok(host.innerHTML.includes("~/demo-app"), "availableFilters populated");
  const quotaSec = host.querySelector('section[aria-label="账号配额与燃烧率"]');
  const statsSec = host.querySelector('section[aria-label="Token 与费用统计"]');
  assert.ok(quotaSec.querySelector('[data-up-action="refresh-quotas"]') && !quotaSec.querySelector('[data-up-action="refresh"]'), "refresh stats button moved out of quota section");
  assert.ok(statsSec.querySelector('[data-up-action="refresh"]'), "refresh stats button placed in stats section");

  // Expand chat detail and verify ownVsWorkers + member chip
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-up-toggle-chat="chat_1"]') });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(detailFetches, 1);
  assert.ok(host.innerHTML.includes("主管理") && host.innerHTML.includes("已压缩"));

  // Calling refresh() must re-fetch expanded chat detail instead of wiping to 0 turns
  await panel.refresh();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(detailFetches, 2, "refresh() must re-fetch expanded chat detail");
  assert.ok(host.innerHTML.includes("轮次 2"));

  // Switching to cost mode updates legend
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-up-metric="cost"]') });
  assert.ok(host.innerHTML.includes("估算 API 费用 (USD)"));

  host.dispatchEvent({ type: "click", target: host.querySelector('[data-up-open-chat="chat_1"]') });
  assert.deepEqual(opened, ["chat_1"]);
  panel.unmount();
});

test("WorkbenchHooksPanel aligns supportedEvents, mcp.enabled, clientSnippets, refresh preservation, and contentGranted", async () => {
  const { win, copied } = createSandbox();
  const panel = win.WorkbenchHooksPanel;
  const calls = [];

  panel.init({
    showToast: () => {},
    api: async (url, opts = {}) => {
      calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      if (url === "/api/hooks") {
        return {
          ok: true,
          supportedEvents: ["session.turn.completed", "session.turn.failed", "session.request.opened", "quota.low"],
          hooks: [
            { id: "hk_1", source: "webhook", name: "Audit Logger", url: "https://example.com/audit", enabled: true, events: ["session.turn.completed"], permissions: ["content"], contentGranted: false, stats: { delivered: 12, dropped: 2, failed: 1 } },
          ],
          mcp: {
            enabled: true,
            socketPath: "/tmp/wb-mcp.sock",
            tools: ["list_chats", "read_chat"],
            clientSnippets: {
              claudeCode: { config: { mcpServers: { "agent-workbench": { command: "node", args: ["/abs/mcp.mjs", "--socket", "/tmp/wb-mcp.sock"] } } }, cli: "claude mcp add ..." },
              codex: { toml: '[mcp_servers.agent_workbench]\ncommand = "node"' },
              agy: { config: { mcpServers: { "agent-workbench": { command: "node", args: ["/abs/mcp.mjs"] } } } },
            },
          },
        };
      }
      if (url === "/api/hooks/refresh") return { ok: true, hooks: [] };
      if (url === "/api/hooks/webhook" && opts.method === "POST") {
        return { ok: true, hook: { id: "hk_2", source: "webhook", name: "Build Hook", url: "https://example.com/b", enabled: true, events: ["session.turn.completed"], contentGranted: false } };
      }
      return { ok: true };
    },
  });

  const host = new MiniElement("div");
  panel.mount(host);
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(host.innerHTML.includes("已连接"), "mcp.enabled === true renders online status");
  assert.ok(!host.innerHTML.includes("agent-workbench-mcp"), "must not hardcode nonexistent npx package");
  assert.ok(host.innerHTML.includes("/abs/mcp.mjs"), "renders backend clientSnippets.claudeCode");

  // Revoke sends contentGranted: false
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-hp-revoke="hk_1"]') });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(calls.find((c) => c.url === "/api/hooks/hk_1" && c.method === "PUT")?.body, { enabled: false, contentGranted: false });

  // Copy snippets & verify active feedback
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-hp-copy="claude"]') });
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-hp-copy="codex"]') });
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-hp-copy="agy"]') });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(copied.length, 3);
  assert.ok(copied[0].includes("/abs/mcp.mjs"));
  assert.ok(copied[1].includes("[mcp_servers.agent_workbench]"));
  assert.ok(host.innerHTML.includes("is-copied"));

  // Add webhook sends legal events & contentGranted
  host.dispatchEvent({ type: "click", target: host.querySelector('[data-hp-action="toggle-add"]') });
  const urlInput = host.querySelector('input[name="url"]');
  urlInput.value = "https://example.com/b";
  host.dispatchEvent({ type: "input", target: urlInput });
  const secretInput = host.querySelector('input[name="secret"]');
  secretInput.value = "s3cr3t";
  host.dispatchEvent({ type: "input", target: secretInput });
  host.dispatchEvent({ type: "submit", target: host.querySelector("[data-hp-add-form]") });
  await new Promise((r) => setTimeout(r, 15));
  const postBody = calls.find((c) => c.url === "/api/hooks/webhook" && c.method === "POST")?.body;
  assert.deepEqual(postBody.events, ["session.turn.completed", "session.request.opened"]);
  assert.equal(postBody.contentGranted, false);
  assert.equal(postBody.secret, "s3cr3t");

  // Refresh preserves mcp status even when POST /api/hooks/refresh omits mcp
  await panel.refresh({ forcePost: true });
  assert.ok(host.innerHTML.includes("已连接") && host.innerHTML.includes("/tmp/wb-mcp.sock"));

  panel.unmount();
});

test("WorkbenchProjectGrouping groups worktrees, filters, and persists mode toggle", () => {
  const { win } = createSandbox();
  const pg = win.WorkbenchProjectGrouping;
  const chats = [
    { id: "a", defaultCwd: "~/alpha-repo", updatedAt: 10 },
    { id: "b", defaultCwd: "~/alpha-repo/state/worktrees/alpha-repo-123456_2", updatedAt: 20 },
    { id: "c", defaultCwd: "~/beta-repo", updatedAt: 5 },
  ];
  const grouped = pg.groupChatsByProject(chats);
  assert.equal(grouped.projectCount, 2);
  assert.equal(grouped.groups[0].projectId, "~/alpha-repo");
  assert.equal(grouped.groups[0].count, 2);
  assert.equal(grouped.groups[0].hasWorktree, true);
  assert.equal(pg.filterChatsByProject(chats, "~/alpha-repo").length, 2);
  assert.equal(pg.getGroupMode(), "flat");
  pg.setGroupMode("project");
  assert.equal(pg.getGroupMode(), "project");
  assert.ok(pg.renderGroupModeToggleHtml("project").includes("按项目"));
});

test("WorkbenchUsagePanel localizes quota notices, uses compact uncollected rows, and restricts inline alerts", async () => {
  const { win } = createSandbox();
  const panel = win.WorkbenchUsagePanel;
  panel.init({
    showToast: () => {},
    api: async (url) => {
      if (url === "/api/quotas") {
        return {
          ok: true,
          providers: [
            { id: "claude", name: "Claude Code", status: "signed_out", notice: "No Claude Code usage cache or signed-in config found", accounts: [] },
            { id: "claude_cfg", name: "Claude Config", status: "unavailable", notice: "Claude Code config found without cachedUsageUtilization", accounts: [] },
            { id: "codex", name: "Codex", status: "signed_out", notice: "No Codex home directory found", accounts: [] },
            { id: "codex_rl", name: "Codex RL", status: "unavailable", notice: "No rate_limits records found in recent Codex sessions", accounts: [] },
            { id: "codex_ro", name: "Codex Rollout", status: "unavailable", notice: "No Codex session rollouts found", accounts: [] },
            { id: "agy", name: "Antigravity", status: "unavailable", notice: "Manual refresh required (background polling disabled)", accounts: [] },
            { id: "ok_cached", name: "Claude Fresh", status: "ok", notice: "Reused fresh cachedUsageUtilization", accounts: [{ id: "a1", label: "work", windows: [{ id: "5h", label: "5h", usedPct: 10 }] }] },
            { id: "reused_sum", name: "Claude Reused", status: "ok", notice: "Reused fresh cachedUsageUtilization (<60s)", accounts: [] },
            { id: "stale_p", name: "Codex Cached", status: "stale", notice: "Cached codex reading (12m old); click refresh for live update", accounts: [] },
            { id: "err_p", name: "Broken API", status: "error", notice: "Quota read failed", accounts: [] },
          ],
        };
      }
      return { ok: true, totals: {}, series: [], topChats: [] };
    },
  });

  const host = new MiniElement("div");
  panel.mount(host);
  await new Promise((r) => setTimeout(r, 25));

  const compactExpect = [
    ["claude", "Claude Code", "未检测到本地登录或配额缓存"],
    ["claude_cfg", "Claude Config", "本地配置暂无配额缓存"],
    ["codex", "Codex", "未检测到 Codex 本地目录"],
    ["codex_rl", "Codex RL", "近期会话暂无配额记录"],
    ["codex_ro", "Codex Rollout", "暂无 Codex 会话记录"],
    ["agy", "Antigravity", "点击「刷新配额」手动采集"],
    ["reused_sum", "Claude Reused", "已复用本地缓存"],
  ];
  for (const [id, name, expectedText] of compactExpect) {
    const row = host.querySelector(`[data-quota-provider="${id}"]`);
    assert.ok(row && row.classList.contains("is-compact"), `${id} must render compact row`);
    assert.ok(!row.querySelector(".up-inline-alert"), `${id} must not render inline alert`);
    assert.ok(!row.querySelector(".up-quota-meta"), `${id} must not render second meta row`);
    assert.ok(!row.textContent.includes("—"), `${id} must not render isolated dash`);
    assert.equal(row.querySelectorAll(".up-quota-title").length, 1, `${id} must render exactly one title`);
    assert.equal(row.querySelector(".up-quota-title").textContent, name, `${id} title must match provider name`);
    assert.equal(row.querySelector(".up-quota-status-text")?.textContent, expectedText, `${id} should show localized text: ${expectedText}`);
  }
  const staleRow = host.querySelector('[data-quota-provider="stale_p"]');
  assert.ok(staleRow.querySelector(".up-inline-alert.is-warn")?.textContent.includes("缓存数据（12m 前），点击刷新更新"));
  assert.ok(!staleRow.textContent.includes("—"));
  const errRow = host.querySelector('[data-quota-provider="err_p"]');
  assert.ok(errRow.querySelector(".up-inline-alert.is-error")?.textContent.includes("配额读取失败"));
  assert.ok(!host.querySelector('[data-quota-provider="ok_cached"] .up-inline-alert'), "ok row must not show inline alert");
  panel.unmount();
});

test("New CSS files comply with Calm Monochrome redlines and all source files obey line budgets", () => {
  for (const [rel, maxLines] of [
    ["src/ui/usage-charts.js", 500],
    ["src/ui/usage-panel.js", 500],
    ["src/ui/usage-panel.css", 450],
    ["src/ui/hooks-panel.js", 500],
    ["src/ui/hooks-panel.css", 350],
    ["src/project-grouping.mjs", 300],
    ["src/ui/project-group-helper.js", 250],
  ]) {
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} has ${lines} lines (limit ${maxLines})`);
  }
  for (const cssName of ["usage-panel.css", "hooks-panel.css"]) {
    const css = fs.readFileSync(path.join(UI_DIR, cssName), "utf8");
    assert.ok(css.includes("html.dark"));
    assert.ok(css.includes("--amber-fg") && css.includes("--red-fg") && css.includes("--green"));
    assert.ok(!/border-left\s*:/i.test(css));
    assert.ok(!/\bdashed\b/i.test(css));
    assert.ok(!/@keyframes|animation\s*:/i.test(css));
    assert.ok(!/border(?:-color)?\s*:\s*[^;]*var\(--(?:red|amber|blue)\)/i.test(css));
  }
  const hooksCss = fs.readFileSync(path.join(UI_DIR, "hooks-panel.css"), "utf8");
  assert.ok(hooksCss.includes('input[type="checkbox"]') && hooksCss.includes("appearance: none") && hooksCss.includes("var(--ink-inverse)"), "hooks-panel.css must style custom monochrome checkboxes");
  const usageCss = fs.readFileSync(path.join(UI_DIR, "usage-panel.css"), "utf8");
  for (const hex of ["#1b1d24", "#4f5565", "#82899b", "#b4b9c7", "#dde0e8", "#f5f7fb", "#bcc2d0", "#808799", "#4f5666", "#2d323e"]) {
    assert.ok(usageCss.includes(hex), `usage-panel.css must include gray-scale token ${hex}`);
  }
  assert.ok(usageCss.includes("inset 0 0 0 0.5px rgba(128, 128, 128, 0.28)"), "legend swatch must have subtle inner stroke");
  assert.match(usageCss, /\.up-inline-alert\s*\{[^}]*border:\s*none;/);
  assert.match(usageCss, /\.up-select\s*\{[^}]*border:\s*none;[^}]*background:\s*var\(--surface-subtle\);/);
  assert.match(usageCss, /html\.dark \.up-select\s*\{\s*background:\s*var\(--surface-raised\);\s*\}/);
});

test("Settings, modals, hooks panel, and usage panel omit noisy helper copy while preserving controls", async () => {
  const indexHtml = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
  for (const cls of ["toggle-desc", "cli-providers-desc", "delivery-hint", "ws-modal-hint", "rewind-modal-hint"]) {
    assert.ok(!indexHtml.includes(cls), `index.html should remove .${cls}`);
  }
  assert.match(indexHtml, /<span class="muted" id="configToolbarHint"><\/span>/);
  for (const id of ["cfgAllowAll", "cfgMemoryEnabled", "cfgRemoteEnabled", "inviteRoleIsolateWorktree", "sendChannelMentionSender", "pinnedGroupsBadge", "remoteRestartBanner", "remoteLogoutBar", "rewindModalTitle"]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `index.html must preserve #${id}`);
  }

  const { win } = createSandbox();
  const usageHost = new MiniElement("div");
  win.WorkbenchUsagePanel.init({ api: async () => ({ ok: true, providers: [], series: [], topChats: [] }), showToast: () => {} });
  win.WorkbenchUsagePanel.mount(usageHost);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(usageHost.innerHTML.includes("暂无配额数据"));
  assert.ok(usageHost.innerHTML.includes("暂无排行数据"));
  win.WorkbenchUsagePanel.unmount();

  const hooksHost = new MiniElement("div");
  win.WorkbenchHooksPanel.init({ api: async () => ({ ok: true, hooks: [], mcp: { enabled: false } }), showToast: () => {} });
  win.WorkbenchHooksPanel.mount(hooksHost);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(hooksHost.innerHTML.includes("暂无订阅"));
  hooksHost.dispatchEvent({ type: "click", target: hooksHost.querySelector('[data-hp-action="toggle-add"]') });
  assert.ok(hooksHost.innerHTML.includes("允许正文内容访问"));
  assert.ok(!hooksHost.innerHTML.includes("授权正文内容访问"));
  win.WorkbenchHooksPanel.unmount();
});

test("WorkbenchUsagePanel renders CNY estimate (2 decimals <=100, integer >100) and zero-rewrite indicator", async () => {
  const scenarios = [
    { totals: { effectiveTokens: 1000, totalTokens: 1000, estimatedCostUsd: 1.42, estimatedCostCny: 10.224, recacheCostUsd: 0, cacheWriteTokens: 0, turns: 4 }, expectSub: ["≈¥10.22", "0 次重写"], forbid: ["写入"] },
    { totals: { effectiveTokens: 5000, totalTokens: 5000, estimatedCostUsd: 21.2, estimatedCostCny: 152.7, recacheCostUsd: 0, cacheWriteTokens: 0, turns: 0 }, expectSub: ["≈¥153"], forbid: ["0 次重写"] },
    { totals: { effectiveTokens: 5000, totalTokens: 5000, estimatedCostUsd: 2.0, estimatedCostCny: 0, recacheCostUsd: 0.3, cacheWriteTokens: 4000, turns: 2 }, expectSub: ["4K 写入"], forbid: ["≈¥", "0 次重写"] },
  ];
  for (const s of scenarios) {
    const { win } = createSandbox();
    const host = new MiniElement("div");
    win.WorkbenchUsagePanel.init({ api: async (u) => (u === "/api/quotas" ? { ok: true, providers: [] } : { ok: true, totals: s.totals, series: [], topChats: [] }), showToast: () => {} });
    win.WorkbenchUsagePanel.mount(host);
    await new Promise((r) => setTimeout(r, 15));
    const stripText = host.querySelector(".up-stats-strip")?.textContent || "";
    for (const text of s.expectSub) assert.ok(stripText.includes(text), `expected ${text} in ${stripText}`);
    for (const text of s.forbid) assert.ok(!stripText.includes(text), `did not expect ${text} in ${stripText}`);
    win.WorkbenchUsagePanel.unmount();
  }
});
