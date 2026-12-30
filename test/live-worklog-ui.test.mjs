import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { computeMemberProgress } from "../src/member-progress.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

function loadLiveWorkLogHarness() {
  const appSrc = readUi("app.js");

  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  assert.ok(escStart >= 0 && escEnd > escStart, "esc helper not found");
  const escChunk = appSrc.slice(escStart, escEnd);

  const wlStart = appSrc.indexOf("// ==================== T3 Code Signature WorkLog Renderer ====================");
  const wlEnd = appSrc.indexOf("// ==================== Retroactive Conversation Trace Loader ====================", wlStart);
  assert.ok(wlStart >= 0 && wlEnd > wlStart, "WorkLog Renderer section not found");
  const wlChunk = appSrc.slice(wlStart, wlEnd);

  const keyStart = appSrc.indexOf("function computeViewRenderKey(");
  const keyEnd = appSrc.indexOf("function renderNewChatPane(", keyStart);
  assert.ok(keyStart >= 0 && keyEnd > keyStart, "computeViewRenderKey not found");
  const keyChunk = appSrc.slice(keyStart, keyEnd);

  const liveStart = appSrc.indexOf("function renderLiveMemberBubbleHtml(");
  const liveEnd = appSrc.indexOf("// ==================== Multi-Role Collaboration Chat Helpers ====================", liveStart);
  assert.ok(liveStart >= 0 && liveEnd > liveStart, "renderLiveMemberBubbleHtml / updateLiveAreaForSlot section not found");
  const liveChunk = appSrc.slice(liveStart, liveEnd);

  const arStart = appSrc.indexOf("// ==================== Pane 2: Independent Auto-Reply Channel Session ====================");
  const arEnd = appSrc.indexOf("// ==================== Settings Modal: Audit, Logs, Config ====================", arStart);
  assert.ok(arStart >= 0 && arEnd > arStart, "renderAutoReplyPane section not found");
  const arChunk = appSrc.slice(arStart, arEnd);

  const chStart = appSrc.indexOf("function getLinkedSession(");
  const chEnd = appSrc.indexOf("// ==================== Dynamic Plugin UI Host ====================", chStart);
  assert.ok(chStart >= 0 && chEnd > chStart, "channel helper functions not found");
  const chChunk = appSrc.slice(chStart, chEnd);

  const avatarStart = appSrc.indexOf("function renderRoleAvatar(");
  const avatarEnd = appSrc.indexOf("function allocModeLabel(", avatarStart);
  assert.ok(avatarStart >= 0 && avatarEnd > avatarStart, "renderRoleAvatar not found");
  const avatarChunk = appSrc.slice(avatarStart, avatarEnd);

  const mdStart = appSrc.indexOf("// ==================== Safe Markdown Renderer ====================");
  const mdEnd = appSrc.indexOf("function extractPlainSummaryText(", mdStart);
  assert.ok(mdStart >= 0 && mdEnd > mdStart, "Safe Markdown Renderer not found");
  const mdChunk = appSrc.slice(mdStart, mdEnd);

  const sandbox = {
    window: {},
    getPerfBridge: () => null,
    state: {
      chats: [],
      workspaces: [],
      models: [],
      newChat: { roles: new Set(), submitting: false },
      splitView: false,
      expandTraces: false,
      forceExpandAllRows: false,
      chatStreamMode: "focus",
      groupMembersOpen: false,
      chatMemberFilter: new Map(),
      chatEditingMember: new Map(),
      chatReplyTo: new Map(),
      workGroupState: new Map(),
      workRowState: new Map(),
      liveRenderKeys: { primary: "", secondary: "" },
      liveStepsCollapsed: new Set(),
      liveBarExpanded: new Set(),
      liveLastPercent: new Map(),
      openQueuePopover: null,
      autoReplyComposerMode: "direct",
      autoReplyThreadsOpen: new Set(),
      autoReplyDispatchOpen: new Set(),
      composerExpanded: new Set(),
      inlineAuditTraceOpen: new Set(),
      conversationTraces: new Map(),
      drafts: new Map(),
      mergedAutoReplyChats: [],
    },
    SVG: new Proxy({}, { get: (_t, k) => `<svg class="${k === "chevronDown" ? "chevron" : ""}" data-icon="${String(k)}"></svg>` }),
    CSS: { escape: (s) => String(s) },
    fmtDuration: (ms) => `${ms}ms`,
    fmtTime: (ts) => `FULL:${ts}`,
    fmtTimeShort: (ts) => `SHORT:${ts}`,
    fmtGroupDividerTime: (ts) => `DIV:${ts}`,
    fmtAgo: (ts) => `AGO:${ts}`,
    renderDiffStatHtml: (d) => (d && (d.added || d.removed) ? `<span class="diff-stat">+${d.added || 0}/-${d.removed || 0}</span>` : ""),
    getOwnerAvatarText: () => "我",
    normalizeCliProviderId: (raw) => String(raw || "agy").trim().toLowerCase() || "agy",
    formatProviderModelDisplay: (p, m) => (String(p || "agy").toLowerCase() === "agy" ? String(m || "默认模型") : `${p} · ${m || "默认模型"}`),
    getMemberInstanceBadge: () => "",
    getMemberTooltip: (m) => m.label || "",
    shouldShowRoleBadge: () => true,
    renderOwnedPathsHtml: () => "",
    renderLiveProgressBlockHtml: () => "",
    getSortedBusyMembers: (chat, { activeFilter = "" } = {}) =>
      (chat.members || []).filter((m) => (m.runtime?.busy || m.runtime?.inTurn) && (!activeFilter || m.id === activeFilter)),
    computePendingJobsSig: () => "",
    computeMemberProgressSig: () => "",
    normalizeMemberProgress: () => null,
    formatCompactRemainingHint: () => "",
    normalizeMemberVerification: () => null,
    bindMemberInterruptButtons: () => {},
    bindLiveProgressInteractions: () => {},
    bindQueuePopoverTriggers: () => {},
    syncQueuePopoverForContainer: () => {},
    shouldSuppressTimelineAutoScroll: () => false,
    bindWorkbenchChatLinks: () => {},
    focusMemberInChat: () => {},
    resolveChatWorkspace: () => null,
    computeChatRecoverySig: () => "",
    getEffectiveNewChatSettings: () => ({ workspace: null, workspaceId: "", cwd: "", provider: "agy", model: "", effort: "", mode: "" }),
    getModelsCatalogRenderSig: () => "0|",
    getMergedAutoReplyChats: () => sandbox.state.mergedAutoReplyChats,
    captureComposerState: () => ({}),
    restoreComposerState: () => {},
    hydrateCollapsibleProse: () => {},
    observeCollabProseResize: () => {},
    renderMobileNavBtnHtml: () => "",
    renderSidebarExpandBtnHtml: () => "",
    renderStatusIndicator: () => "",
    autoReplyDotColor: () => "green",
    reasonText: (r) => r || "",
    statusTag: (e) => `<span class="tag">${e.status}</span>`,
    renderCollapsibleProseHtml: ({ innerHtml }) => `<div>${innerHtml}</div>`,
    aggregateWorkLogMeta: () => ({ diffStats: null }),
    autoResizeTextarea: () => {},
    renderWorkspace: () => {},
    renderSidebar: () => {},
    showToast: () => {},
    toggleSplitView: () => {},
    loadAutoReplyChats: async () => {},
    ensureConversationTrace: async () => {},
    upsertChatInState: () => {},
    navigateTo: () => {},
    api: async () => ({}),
    confirm: () => true,
    Date,
    Math,
    RegExp,
    Object,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
  };

  vm.runInNewContext(
    `${escChunk}\n${mdChunk}\n${avatarChunk}\n${chChunk}\n${wlChunk}\n${keyChunk}\n${liveChunk}\n${arChunk}`,
    sandbox,
    { filename: "live-worklog-ui-harness.js" },
  );

  return sandbox;
}

test("formatLiveWorkLogSummary generates natural Chinese single-line summaries without step counts", () => {
  const sb = loadLiveWorkLogHarness();
  const fmt = (wl, opts) => sb.formatLiveWorkLogSummary(wl, opts);

  // Thinking: running returns concise「思考中…」without leaking snippet; done omits thinking text
  assert.equal(
    fmt([{ kind: "thinking", state: "running", text: "## 分析前端实时渲染逻辑（共 3 步）\n详细内容" }]),
    "思考中…",
  );
  assert.equal(fmt([{ kind: "thinking", state: "running", text: "" }]), "思考中…");
  assert.equal(
    fmt([{ kind: "thinking", state: "done", text: "确认需要改造实时气泡折叠态" }]),
    "思考中…",
  );
  assert.equal(fmt([{ kind: "thinking", state: "done", text: "" }]), "思考中…");
  assert.equal(
    fmt([{ kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" }, { kind: "thinking", state: "done", text: "不应泄漏" }]),
    "已读取 a.js，继续处理中",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" }, { kind: "thinking", state: "running", text: "不应泄漏" }]),
    "思考中…",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "a.js" }, { kind: "thinking", state: "running", text: "不应泄漏" }]),
    "正在读取 a.js",
  );

  // File read / edit / write
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "/Users/me/agent-workbench/src/ui/app.js (L1840-2000)" }]),
    "正在读取 src/ui/app.js",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "src/ui/app.js" }]),
    "已读取 src/ui/app.js，继续处理中",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "error", toolName: "read_file", verb: "Read", target: "src/ui/missing.js" }]),
    "读取失败 src/ui/missing.js，正在处理中",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "edit_file", verb: "Edited", target: "src/ui/styles.css" }]),
    "正在编辑 src/ui/styles.css",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "apply_edits", verb: "Called", target: "apply_edits", paramsPreview: '{"path":"src/ui/mobile.css"}' }]),
    "正在编辑 src/ui/mobile.css",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "write_file", verb: "Wrote", target: "test/live-worklog-ui.test.mjs" }]),
    "正在写入 test/live-worklog-ui.test.mjs",
  );

  // Search / grep / glob / find
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "grep_search", verb: "Searched", target: "renderWorkLogGroup in /Users/me/repo/src/ui" }]),
    "正在搜索 renderWorkLogGroup（repo/src/ui）",
  );
  assert.equal(
    fmt([{
      kind: "tool",
      state: "running",
      toolName: "mcp_agy-fast_fast_batch_search",
      verb: "Called",
      target: "mcp_agy-fast_fast_batch_search",
      paramsPreview: JSON.stringify({ queries: [{ type: "regex", pattern: "isLive|compactDefault" }] }),
    }]),
    "正在搜索 isLive|compactDefault",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "glob", verb: "Search", target: "" }]),
    "正在搜索代码…",
  );

  // Command / bash / shell
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "run_command", verb: "Running", target: "cd /Users/me/repo && node --test test/autoreply-ui.test.mjs" }]),
    "正在执行命令：node --test test/autoreply-ui.test.mjs",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "done", toolName: "bash", verb: "Ran", target: "git status --short" }]),
    "已执行命令：git status --short，继续处理中",
  );

  // Outline / read_slices
  assert.equal(
    fmt([{
      kind: "tool",
      state: "running",
      toolName: "mcp_agy-fast_fast_quick_outline",
      verb: "Called",
      target: "mcp_agy-fast_fast_quick_outline",
      paramsPreview: JSON.stringify({ paths: ["src/ui/app.js"] }),
    }]),
    "正在查看代码结构 src/ui/app.js",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "read_slices", verb: "Outline", target: "src/ui/styles.css:1840-1960" }]),
    "正在查看代码结构 src/ui/styles.css",
  );
  assert.equal(
    fmt([{
      kind: "tool",
      state: "running",
      toolName: "mcp_agy-fast_fast_batch_search",
      verb: "Called",
      target: "mcp_agy-fast_fast_batch_search",
      paramsPreview: JSON.stringify({ queries: [{ type: "glob", path: "src/ui", pattern: "*" }] }),
    }]),
    "正在搜索 src/ui",
  );

  // Web / browser / fetch
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "search_web", verb: "Searched", target: "WKWebView text-overflow ellipsis" }]),
    "正在检索网页：WKWebView text-overflow ellipsis",
  );
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "call_mcp_tool", verb: "MCP", target: "cua-driver/browser_navigate", paramsPreview: '{"url":"https://example.com/docs"}' }]),
    "正在访问网页：example.com/docs",
  );

  // Plan steps strips (done/total) counters
  assert.equal(
    fmt([{ kind: "tool", state: "done", toolName: "update_steps", verb: "Plan", target: "改造前端脚本 (2/5)" }]),
    "已更新进度：改造前端脚本，继续处理中",
  );

  // Generic / MCP tool strips mechanical prefixes
  assert.equal(
    fmt([{ kind: "tool", state: "running", toolName: "mcp_custom_jira_get_issue", verb: "Called", target: "mcp_custom_jira_get_issue" }]),
    "正在调用 custom jira get issue",
  );
  assert.equal(
    fmt([{
      kind: "tool",
      state: "running",
      toolName: "call_mcp_tool",
      verb: "MCP",
      target: "git/list_mrs",
      paramsPreview: '{"toolSummary":"查询待评审列表"}',
    }]),
    "正在调用 查询待评审列表",
  );

  // Priority: latest running beats trailing done; fallbackActivity normalizes backend summary; default fallback
  assert.equal(
    fmt([
      { kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
      { kind: "tool", state: "running", toolName: "edit_file", verb: "Edited", target: "b.js" },
      { kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "c.js" },
    ]),
    "正在编辑 b.js",
  );
  assert.equal(
    fmt([], { fallbackActivity: "执行 read_file: src/ui/app.js" }),
    "正在读取 src/ui/app.js",
  );
  assert.equal(
    fmt([], { fallbackActivity: "完成 edit_file: src/ui/styles.css" }),
    "已编辑 src/ui/styles.css，继续处理中",
  );
  assert.equal(fmt([], { fallbackActivity: "" }), "思考中…");

  // Ensure none of the summaries ever leak step count strings like "（3 步）" or "共 3 步"
  const multiSummary = fmt([
    { kind: "thinking", state: "done", text: "第一步" },
    { kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
    { kind: "tool", state: "running", toolName: "run_command", verb: "Running", target: "npm test" },
  ]);
  assert.equal(multiSummary, "正在执行命令：npm test");
  assert.doesNotMatch(multiSummary, /共\s*\d+\s*步|[（(]\s*\d+\s*步\s*[）)]/);
});

test("renderWorkLogGroup defaults live groups to collapsed single-line summary and preserves manual expand/collapse state across rerenders", () => {
  const sb = loadLiveWorkLogHarness();
  const gid = "live:chat:c1:m1";
  const wl1 = [
    { id: "think_1", kind: "thinking", state: "done", text: "先查看样式文件" },
    { id: "tool_2", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/styles.css", diffStats: { added: 12, removed: 3 } },
  ];

  // 1. Default live render is collapsed, single-line Chinese, no step count, keeps shimmer & diffStats
  const html1 = sb.renderWorkLogGroup(wl1, { groupId: gid, isLive: true });
  assert.match(html1, /class="worklog-group is-live collapsed" data-wl-group="live:chat:c1:m1"/);
  assert.match(html1, /class="worklog-summary-btn is-live" data-toggle-workgroup="live:chat:c1:m1" aria-expanded="false"/);
  assert.match(html1, /data-icon="chevronDown"/);
  assert.match(html1, /<span class="worklog-summary-text shimmer-text">正在读取 src\/ui\/styles\.css<\/span>/);
  assert.match(html1, /\+12\/-3/);
  assert.doesNotMatch(html1, /（\d+\s*步）|共\s*\d+\s*步/);

  // 2. Simulate user clicking summary button via bindWorkLogInteractions -> opens group & persists to state.workGroupState
  let isCollapsed = true;
  const groupEl = {
    classList: {
      toggle(cls) {
        if (cls === "collapsed") isCollapsed = !isCollapsed;
        return isCollapsed;
      },
    },
  };
  let ariaExpanded = "false";
  let onClick = null;
  const btn = {
    dataset: {},
    getAttribute(attr) {
      return attr === "data-toggle-workgroup" ? gid : "";
    },
    setAttribute(attr, val) {
      if (attr === "aria-expanded") ariaExpanded = val;
    },
    closest(sel) {
      return sel === ".worklog-group" ? groupEl : null;
    },
    addEventListener(ev, fn) {
      if (ev === "click") onClick = fn;
    },
  };
  const fakeRoot = {
    querySelectorAll(sel) {
      if (sel === "[data-toggle-workgroup]") return [btn];
      return [];
    },
  };
  sb.bindWorkLogInteractions(fakeRoot);
  assert.equal(typeof onClick, "function");

  // Click to expand
  onClick();
  assert.equal(isCollapsed, false);
  assert.equal(ariaExpanded, "true");
  assert.equal(sb.state.workGroupState.get(gid), true);

  // 3. Subsequent live update rerenders with expanded state preserved and updated summary
  const wl2 = [
    ...wl1.map((x) => ({ ...x, state: "done" })),
    { id: "tool_3", kind: "tool", state: "running", toolName: "edit_file", verb: "Edited", target: "src/ui/app.js" },
  ];
  const html2 = sb.renderWorkLogGroup(wl2, { groupId: gid, isLive: true });
  assert.match(html2, /class="worklog-group is-live " data-wl-group="live:chat:c1:m1"/);
  assert.match(html2, /aria-expanded="true"/);
  assert.match(html2, /正在编辑 src\/ui\/app\.js/);
  assert.match(html2, /data-wl-row="live:chat:c1:m1:tool_3"/);

  // 4. Click again to manually collapse -> subsequent rerender stays collapsed
  onClick();
  assert.equal(isCollapsed, true);
  assert.equal(ariaExpanded, "false");
  assert.equal(sb.state.workGroupState.get(gid), false);

  const html3 = sb.renderWorkLogGroup(wl2, { groupId: gid, isLive: true });
  assert.match(html3, /class="worklog-group is-live collapsed"/);
  assert.match(html3, /aria-expanded="false"/);

  // 5. Historical (non-live) messages continue to obey compactDefault: !state.expandTraces and exclude thinking
  sb.state.expandTraces = false;
  const histCollapsed = sb.renderWorkLogGroup(wl2, { groupId: "chat:c1:msg1", isLive: false, compactDefault: !sb.state.expandTraces });
  assert.match(histCollapsed, /class="worklog-group collapsed"/);
  assert.match(histCollapsed, /调用工具 2 次/);
  assert.ok(!histCollapsed.includes("思考"));
  assert.equal(sb.renderWorkLogGroup([{ id: "th", kind: "thinking", state: "done", text: "纯思考" }], { groupId: "chat:c1:pure", isLive: false }), "");

  sb.state.expandTraces = true;
  const histExpanded = sb.renderWorkLogGroup(wl2, { groupId: "chat:c1:msg2", isLive: false, compactDefault: !sb.state.expandTraces });
  assert.match(histExpanded, /class="worklog-group "/);
});

test("both collab live bubble and auto-reply live bubble default to collapsed single-line Chinese summaries and refresh signatures on in-place updates", () => {
  const sb = loadLiveWorkLogHarness();

  // 1. Collab live bubble with liveWorkLog
  const member = {
    id: "m_dev",
    role: "dev",
    label: "研发·前端",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 3000,
      lastActivity: "执行 read_file: src/ui/app.js",
      diffStats: { added: 8, removed: 2 },
      liveWorkLog: [
        { id: "think_1", kind: "thinking", state: "done", text: "梳理实时渲染" },
        { id: "tool_2", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/app.js" },
      ],
    },
  };
  const chat = { id: "chat_1", members: [member] };
  const liveBubbleHtml = sb.renderLiveMemberBubbleHtml(chat, member);
  assert.match(liveBubbleHtml, /class="worklog-group is-live collapsed" data-wl-group="live:chat:chat_1:m_dev"/);
  assert.match(liveBubbleHtml, /正在读取 src\/ui\/app\.js/);
  assert.match(liveBubbleHtml, /\+8\/-2/);
  assert.doesNotMatch(liveBubbleHtml, /（\d+\s*步）/);

  // Collab live bubble with empty liveWorkLog normalizes backend lastActivity
  const memberTyping = {
    id: "m_typing",
    role: "dev",
    label: "研发·前端",
    runtime: { busy: true, liveWorkLog: [], lastActivity: "执行 run_command: npm test" },
  };
  const typingHtml = sb.renderLiveMemberBubbleHtml(chat, memberTyping);
  assert.match(typingHtml, /class="gc-typing-line"/);
  assert.match(typingHtml, /正在执行命令：npm test/);

  // 2. updateLiveAreaForSlot in main chat only renders moderator live slots (sub-roles stay isolated in role drawer)
  const modMember = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 3000,
      lastActivity: "执行 read_file: src/ui/app.js",
      diffStats: { added: 8, removed: 2 },
      liveWorkLog: [
        { id: "think_1", kind: "thinking", state: "done", text: "梳理实时渲染" },
        { id: "tool_2", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/app.js" },
      ],
    },
  };
  const chatMain = { id: "chat_1", members: [modMember, member] };
  sb.state.chats = [chatMain];
  const devSlotEl = {
    innerHTML: "",
    classList: { add() {}, remove() {}, toggle() {} },
    getAttribute(attr) { return attr === "data-live-member-slot" ? "m_dev" : ""; },
    querySelectorAll() { return []; },
  };
  const slotEl = {
    innerHTML: "",
    classList: { add() {}, remove() {}, toggle() {} },
    getAttribute(attr) { return attr === "data-live-member-slot" ? "m_mod" : ""; },
    querySelectorAll() { return []; },
  };
  const container = {
    querySelector() { return null; },
    querySelectorAll(sel) {
      if (sel === "[data-live-member-slot]") return [slotEl, devSlotEl];
      return [];
    },
  };

  sb.updateLiveAreaForSlot("primary", container, { kind: "chat", id: "chat_1" });
  assert.match(slotEl.innerHTML, /正在读取 src\/ui\/app\.js/);
  assert.equal(devSlotEl.innerHTML, "", "sub-role live slot must stay empty in main chat");

  // User expands manually
  sb.state.workGroupState.set("live:chat:chat_1:m_mod", true);

  // Same workLog length (2), but item 2 transitions from running -> done (and changes target)
  modMember.runtime.liveWorkLog = [
    { id: "think_1", kind: "thinking", state: "done", text: "梳理实时渲染" },
    { id: "tool_2", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "src/ui/app.js", outputPreview: "ok" },
  ];
  sb.updateLiveAreaForSlot("primary", container, { kind: "chat", id: "chat_1" });
  assert.match(slotEl.innerHTML, /已读取 src\/ui\/app\.js，继续处理中/);
  assert.match(slotEl.innerHTML, /class="gc-live-flat-proc worklog-group is-live " data-live-proc data-wl-group="live:chat:chat_1:m_mod"/);

  // Member finishes turn -> idle clears old live fold state so next turn starts collapsed again
  modMember.runtime.busy = false;
  modMember.runtime.inTurn = false;
  member.runtime.busy = false;
  member.runtime.inTurn = false;
  sb.updateLiveAreaForSlot("primary", container, { kind: "chat", id: "chat_1" });
  assert.equal(sb.state.workGroupState.has("live:chat:chat_1:m_dev"), false);

  // 3. Auto-reply live bubble + computeViewRenderKey processingSig refresh on same-length content change
  const arEntry = {
    id: "e_live_1",
    senderName: "同事A",
    reason: "group_mentioned",
    status: "processing",
    receivedAt: 1770000000000,
    updatedAt: 1770000001000,
    text: "帮我查一下接口",
    liveActivity: "执行 grep_search: /api/chat",
    liveWorkLog: [
      { id: "think_1", kind: "thinking", state: "running", text: "先定位接口定义" },
    ],
  };
  const arChat = {
    sessionId: "4_group_live",
    sessionTitle: "研发群",
    chatType: "group",
    repliedCount: 0,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 1,
    threadInfo: { conversations: [] },
    entries: [arEntry],
  };
  sb.state.mergedAutoReplyChats = [arChat];

  const arKey1 = sb.computeViewRenderKey({ kind: "autoreply", id: "4_group_live" });
  const noopEl = {
    value: "",
    disabled: false,
    textContent: "",
    innerHTML: "",
    title: "",
    scrollHeight: 40,
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
    setAttribute() {},
    getAttribute() { return ""; },
    focus() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const arContainer = {
    innerHTML: "",
    _gcProseResizeCleanup: null,
    querySelector: () => noopEl,
    querySelectorAll: () => [],
  };
  sb.renderAutoReplyPane(arContainer, arChat);
  assert.ok(!arContainer.innerHTML.includes("worklog-group"), "pure thinking auto-reply live bubble must not render expandable drawer");
  assert.match(arContainer.innerHTML, /gc-typing-line/);
  assert.match(arContainer.innerHTML, /思考中…/);
  assert.ok(!arContainer.innerHTML.includes("先定位接口定义"), "must never leak thinking snippet");
  assert.doesNotMatch(arContainer.innerHTML, /（\d+\s*步）/);

  // Same liveWorkLog thinking text streaming forward -> renderKey & sig stay STABLE (no wasted rerender)
  arEntry.liveWorkLog = [
    { id: "think_1", kind: "thinking", state: "running", text: "先定位接口定义并检查鉴权逻辑" },
  ];
  const arKey2 = sb.computeViewRenderKey({ kind: "autoreply", id: "4_group_live" });
  assert.equal(arKey2, arKey1, "autoreply renderKey must stay stable when only hidden thinking text grows");

  // Once a tool arrives, auto-reply renders collapsible tool-only worklog-group and preserves manual expand state
  arEntry.liveWorkLog = [
    { id: "think_1", kind: "thinking", state: "done", text: "先定位接口定义并检查鉴权逻辑" },
    { id: "tool_1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/api.mjs" },
  ];
  const arKey3 = sb.computeViewRenderKey({ kind: "autoreply", id: "4_group_live" });
  assert.notEqual(arKey3, arKey2, "autoreply renderKey must change when tool entries arrive");
  sb.renderAutoReplyPane(arContainer, arChat);
  assert.match(arContainer.innerHTML, /class="worklog-group is-live collapsed" data-wl-group="live:ar:e_live_1"/);
  assert.match(arContainer.innerHTML, /正在读取 src\/api\.mjs/);
  assert.ok(!arContainer.innerHTML.includes("先定位接口定义"));

  sb.state.workGroupState.set("live:ar:e_live_1", true);
  sb.renderAutoReplyPane(arContainer, arChat);
  assert.match(arContainer.innerHTML, /class="worklog-group is-live " data-wl-group="live:ar:e_live_1"/);
  assert.match(arContainer.innerHTML, /正在读取 src\/api\.mjs/);
  assert.ok(!arContainer.innerHTML.includes("先定位接口定义"));
});

test("static audit: all isLive renderWorkLogGroup call sites default to compactDefault: true and CSS enforces single-line ellipsis", () => {
  const appSrc = readUi("app.js");
  const stylesCss = readUi("styles.css");
  const mobileCss = readUi("mobile.css");

  // Every isLive: true renderWorkLogGroup call site must default to compactDefault: true (collapsed by default)
  const liveCallMatches = [...appSrc.matchAll(/renderWorkLogGroup\([\s\S]{0,420}?isLive:\s*true[\s\S]{0,240}?\}\)/g)];
  assert.ok(liveCallMatches.length >= 2, "expected at least 2 isLive: true renderWorkLogGroup call sites");
  for (const m of liveCallMatches) {
    assert.match(m[0], /compactDefault:\s*true/, `isLive call must set compactDefault: true:\n${m[0]}`);
    assert.doesNotMatch(m[0], /compactDefault:\s*false/);
  }

  // CSS single-line ellipsis & non-overflow protections on desktop and mobile
  assert.match(stylesCss, /\.worklog-summary-btn\.is-live\s*\{[\s\S]*?width:\s*100%/);
  assert.match(stylesCss, /\.worklog-summary-text\s*\{[\s\S]*?overflow:\s*hidden[\s\S]*?text-overflow:\s*ellipsis[\s\S]*?white-space:\s*nowrap/);
  assert.match(stylesCss, /\.worklog-summary-text\.shimmer-text\s*\{[\s\S]*?color:\s*var\(--text-muted\)/);
  assert.match(stylesCss, /\.gc-typing-line \.shimmer-text\s*\{[\s\S]*?text-overflow:\s*ellipsis[\s\S]*?white-space:\s*nowrap/);
  assert.match(mobileCss, /\.gc-bubble-live\s*\{[\s\S]*?min-width:\s*0/);
  assert.match(mobileCss, /\.worklog-summary-btn\.is-live\s*\{/);
});

function loadMemberProgressUiHarness() {
  const appSrc = readUi("app.js");

  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  assert.ok(escStart >= 0 && escEnd > escStart, "esc helper not found");
  const escChunk = appSrc.slice(escStart, escEnd);

  const mdStart = appSrc.indexOf("// ==================== Safe Markdown Renderer ====================");
  const mdEnd = appSrc.indexOf("function extractPlainSummaryText(", mdStart);
  assert.ok(mdStart >= 0 && mdEnd > mdStart, "Safe Markdown Renderer not found");
  const mdChunk = appSrc.slice(mdStart, mdEnd);

  const avatarStart = appSrc.indexOf("function renderRoleAvatar(");
  const avatarEnd = appSrc.indexOf("function allocModeLabel(", avatarStart);
  assert.ok(avatarStart >= 0 && avatarEnd > avatarStart, "renderRoleAvatar not found");
  const avatarChunk = appSrc.slice(avatarStart, avatarEnd);

  const wlStart = appSrc.indexOf("// ==================== T3 Code Signature WorkLog Renderer ====================");
  const wlEnd = appSrc.indexOf("// ==================== Retroactive Conversation Trace Loader ====================", wlStart);
  assert.ok(wlStart >= 0 && wlEnd > wlStart, "WorkLog Renderer section not found");
  const wlChunk = appSrc.slice(wlStart, wlEnd);

  const progStart = appSrc.indexOf("// ==================== Member Progress & Completion Verification Helpers ====================");
  const progEnd = appSrc.indexOf("// ==================== Multi-Role Collaboration Chat Helpers ====================", progStart);
  assert.ok(progStart >= 0 && progEnd > progStart, "Member Progress & live rendering section not found");
  const progAndLiveChunk = appSrc.slice(progStart, progEnd);

  const tipStart = appSrc.indexOf("function getMemberTooltip(");
  const tipEnd = appSrc.indexOf("function focusMemberInChat(", tipStart);
  assert.ok(tipStart >= 0 && tipEnd > tipStart, "getMemberTooltip not found");
  const tipChunk = appSrc.slice(tipStart, tipEnd);

  const sandbox = {
    window: {},
    getPerfBridge: () => null,
    state: {
      chats: [],
      expandTraces: false,
      forceExpandAllRows: false,
      chatMemberFilter: new Map(),
      workGroupState: new Map(),
      workRowState: new Map(),
      liveRenderKeys: { primary: "", secondary: "" },
      liveStepsCollapsed: new Set(),
      drawerStepsExpanded: new Set(),
      liveBarExpanded: new Set(),
      liveLastPercent: new Map(),
      openQueuePopover: null,
    },
    SVG: new Proxy({}, { get: (_t, k) => `<svg class="${k === "chevronDown" ? "chevron" : ""}" data-icon="${String(k)}"></svg>` }),
    CSS: { escape: (s) => String(s) },
    fmtDuration: (ms) => `${ms}ms`,
    fmtTime: (ts) => `FULL:${ts}`,
    fmtTimeShort: (ts) => `SHORT:${ts}`,
    renderDiffStatHtml: (d) => (d && (d.added || d.removed) ? `<span class="diff-stat">+${d.added || 0}/-${d.removed || 0}</span>` : ""),
    getOwnerAvatarText: () => "我",
    normalizeCliProviderId: (raw) => String(raw || "agy").trim().toLowerCase() || "agy",
    formatProviderModelDisplay: (p, m) => (String(p || "agy").toLowerCase() === "agy" ? String(m || "默认模型") : `${p} · ${m || "默认模型"}`),
    getMemberInstanceBadge: () => "",
    shouldShowRoleBadge: () => true,
    normalizeChatRecovery: () => null,
    getSortedBusyMembers: (chat, { activeFilter = "" } = {}) =>
      (chat.members || []).filter((m) => (m.runtime?.busy || m.runtime?.inTurn) && (!activeFilter || m.id === activeFilter)),
    computePendingJobsSig: () => "",
    bindMemberInterruptButtons: () => {},
    bindQueuePopoverTriggers: () => {},
    syncQueuePopoverForContainer: () => {},
    syncPermissionDockForContainer: () => false,
    syncContextMeterForContainer: () => {},
    shouldSuppressTimelineAutoScroll: () => false,
    bindWorkbenchChatLinks: () => {},
    focusMemberInChat: () => {},
    upsertChatInState: () => {},
    api: async () => ({}),
    showToast: () => {},
    Date,
    Math,
    RegExp,
    Object,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
  };

  vm.runInNewContext(
    `${escChunk}\n${mdChunk}\n${avatarChunk}\n${wlChunk}\n${progAndLiveChunk}\n${tipChunk}`,
    sandbox,
    { filename: "member-progress-ui-harness.js" },
  );

  return sandbox;
}

test("moderator activity-only progress preserves percent=null, skips live progress card, and renders natural drawer/bar/tooltip without 0% or fixed steps", () => {
  const sb = loadMemberProgressUiHarness();

  // 1. Moderator running without update_steps -> source="activity", percent=null, steps=[]
  const modRunProg = computeMemberProgress({
    role: "moderator",
    busy: true,
    lastActivity: "执行 read_file: src/ui/app.js",
    workLog: [{ id: "w1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/app.js" }],
  });
  const modRunning = {
    id: "m_mod",
    role: "moderator",
    roleTag: "主管理",
    label: "主管理",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 2000,
      lastActivity: "执行 read_file: src/ui/app.js",
      liveWorkLog: [{ id: "w1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/app.js" }],
      progress: modRunProg,
    },
  };
  const chat = { id: "chat_mod_1", members: [modRunning] };

  // normalizeMemberProgress MUST preserve percent: null (never coerce Number(null) -> 0)
  const norm = sb.normalizeMemberProgress(modRunning);
  assert.equal(norm.source, "activity");
  assert.equal(norm.percent, null);
  assert.deepEqual(norm.steps, []);
  assert.equal(sb.formatMemberStepHeadline(norm), "正在读取 src/ui/app.js");
  assert.equal(sb.formatCompactRemainingHint(norm), "");

  // Live progress card is completely omitted for activity-only moderator (clean live bubble)
  assert.equal(sb.renderLiveProgressBlockHtml(chat, modRunning), "");
  const liveBubbleHtml = sb.renderLiveMemberBubbleHtml(chat, modRunning);
  assert.doesNotMatch(liveBubbleHtml, /gc-live-progress|理解诉求|方案勘察|统筹调度|汇总回复|0%|NaN%/);
  assert.match(liveBubbleHtml, /正在读取 src\/ui\/app\.js/);

  // Drawer card renders natural live activity with no percentage, no progress bar, and no 0/0 step list
  const drawerRunningHtml = sb.renderMemberDrawerProgressHtml(chat, modRunning);
  assert.match(drawerRunningHtml, /正在读取 src\/ui\/app\.js/);
  assert.doesNotMatch(drawerRunningHtml, /0%|NaN%|gc-prog-track|步骤清单/);

  // Tooltip renders natural live activity with no 0% or hardcoded phases
  const tipRunning = sb.getMemberTooltip(modRunning);
  assert.match(tipRunning, /实时状态: 正在读取 src\/ui\/app\.js/);
  assert.doesNotMatch(tipRunning, /0%|NaN%|理解诉求|第\d+\/\d+步/);

  // Bottom attached-bar falls through to natural liveWorkLog summary without pct badge
  const barEl = {
    innerHTML: "",
    classList: { add() {}, remove() {}, toggle() {} },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const slotEl = {
    innerHTML: "",
    classList: { add() {}, remove() {}, toggle() {} },
    getAttribute(attr) { return attr === "data-live-member-slot" ? "m_mod" : ""; },
    querySelectorAll() { return []; },
  };
  const container = {
    querySelector(sel) {
      if (sel === "[data-attached-bar]") return barEl;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === "[data-live-member-slot]") return [slotEl];
      return [];
    },
  };
  sb.state.chats = [chat];
  sb.updateLiveAreaForSlot("primary", container, { kind: "chat", id: "chat_mod_1" });
  assert.match(barEl.innerHTML, /正在读取 src\/ui\/app\.js/);
  assert.doesNotMatch(barEl.innerHTML, /gc-live-bar-pct|0%|NaN%|理解诉求/);
  assert.doesNotMatch(slotEl.innerHTML, /gc-live-progress/);

  // 2. Moderator done / queued / aborted / error without update_steps -> clean drawer & tooltip, no 0%/100%/NaN%/步骤清单
  const modDone = {
    ...modRunning,
    runtime: {
      busy: false,
      inTurn: false,
      progress: computeMemberProgress({ role: "moderator", busy: false, terminalState: "done" }),
    },
  };
  const drawerDoneHtml = sb.renderMemberDrawerProgressHtml(chat, modDone);
  assert.match(drawerDoneHtml, />已完成</);
  assert.doesNotMatch(drawerDoneHtml, /100%|0%|NaN%|gc-prog-track|步骤清单/);
  assert.doesNotMatch(sb.getMemberTooltip(modDone), /100%|0%|NaN%|步骤清单/);

  const modQueued = {
    ...modRunning,
    runtime: {
      busy: false,
      inTurn: false,
      pendingCount: 2,
      progress: computeMemberProgress({ role: "moderator", busy: false, pendingCount: 2 }),
    },
  };
  const drawerQueuedHtml = sb.renderMemberDrawerProgressHtml(chat, modQueued);
  assert.match(drawerQueuedHtml, /排队等待中 \(2\)/);
  assert.doesNotMatch(drawerQueuedHtml, /0%|NaN%|gc-prog-track|步骤清单/);

  const modAborted = {
    ...modRunning,
    runtime: {
      busy: false,
      inTurn: false,
      progress: computeMemberProgress({ role: "moderator", busy: false, terminalState: "aborted", detail: "用户手动中止" }),
    },
  };
  const drawerAbortedHtml = sb.renderMemberDrawerProgressHtml(chat, modAborted);
  assert.match(drawerAbortedHtml, /已中止 · 用户手动中止/);
  assert.doesNotMatch(drawerAbortedHtml, /停在|0%|NaN%|gc-prog-track|步骤清单/);

  const modError = {
    ...modRunning,
    status: "error",
    runtime: {
      busy: false,
      inTurn: false,
      progress: computeMemberProgress({ role: "moderator", busy: false, terminalState: "error", detail: "模型超时" }),
    },
  };
  const drawerErrorHtml = sb.renderMemberDrawerProgressHtml(chat, modError);
  assert.match(drawerErrorHtml, /执行异常 · 模型超时/);
  assert.doesNotMatch(drawerErrorHtml, /停在|0%|NaN%|gc-prog-track|步骤清单/);

  // 3. Moderator WITH explicit update_steps still renders live progress card & checklist normally
  const modStepsProg = computeMemberProgress({
    role: "moderator",
    busy: true,
    lastActivity: "正在调度前后端研发",
    planSteps: [
      { title: "拆解需求", status: "done" },
      { title: "分派并行研发", status: "in_progress" },
      { title: "验收汇总", status: "pending" },
    ],
  });
  const modWithSteps = {
    ...modRunning,
    runtime: {
      ...modRunning.runtime,
      progress: modStepsProg,
    },
  };
  const stepsLiveHtml = sb.renderLiveProgressBlockHtml(chat, modWithSteps);
  assert.match(stepsLiveHtml, /class="gc-live-progress"/);
  assert.match(stepsLiveHtml, /<span class="gc-prog-pct">2\/3<\/span>/);
  assert.match(stepsLiveHtml, /分派并行研发/);
  assert.doesNotMatch(stepsLiveHtml, /gc-live-prog-rem|还差\s*\d+\s*步|48%/, "steps checklist header must not duplicate remaining summary or noisy estimate percent");
  assert.match(stepsLiveHtml, /data-toggle-live-steps="chat_mod_1:m_mod"/);
  // Steps checklist defaults to expanded
  assert.match(stepsLiveHtml, /data-toggle-live-steps="chat_mod_1:m_mod"\s+aria-expanded="true"/);
  assert.match(stepsLiveHtml, /class="gc-live-prog-chev is-open"/);
  assert.match(stepsLiveHtml, /class="gc-steps-panel\s*"\s+data-live-steps-panel="chat_mod_1:m_mod"/);

  // Completed step list displays 3/3 without redundant percent or remaining summary
  const doneStepsHtml = sb.renderLiveProgressBlockHtml(chat, {
    ...modWithSteps,
    runtime: { ...modWithSteps.runtime, progress: { ...modStepsProg, status: "done", completedSteps: 3, currentStepIndex: 3 } },
  });
  assert.match(doneStepsHtml, /<span class="gc-prog-pct">3\/3<\/span>/);
  assert.doesNotMatch(doneStepsHtml, /gc-live-prog-rem|还差|100%/);

  // Manual collapse hides the panel and re-expanding restores it via bindLiveProgressInteractions
  let clickHandler = null;
  const attrs = { "data-toggle-live-steps": "chat_mod_1:m_mod", "aria-expanded": "true" };
  const chevClasses = new Set(["gc-live-prog-chev", "is-open"]);
  const panelClasses = new Set(["gc-steps-panel"]);
  const mockBtn = {
    dataset: {},
    getAttribute: (k) => attrs[k] || "",
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    addEventListener: (ev, fn) => {
      if (ev === "click") clickHandler = fn;
    },
    querySelector: (sel) =>
      sel === ".gc-live-prog-chev"
        ? {
            classList: {
              toggle: (c, force) => {
                if (force) chevClasses.add(c);
                else chevClasses.delete(c);
              },
            },
          }
        : null,
    closest: (sel) =>
      sel === "[data-live-progress]"
        ? {
            querySelector: (s2) =>
              s2 === "[data-live-steps-panel]"
                ? {
                    classList: {
                      toggle: (c, force) => {
                        if (force) panelClasses.add(c);
                        else panelClasses.delete(c);
                      },
                    },
                  }
                : null,
          }
        : null,
  };
  sb.bindLiveProgressInteractions({
    querySelectorAll: (sel) => (sel === "[data-toggle-live-steps]" ? [mockBtn] : []),
  });
  assert.equal(typeof clickHandler, "function");

  // 1st click: collapse
  clickHandler({ stopPropagation() {} });
  assert.equal(sb.state.liveStepsCollapsed.has("chat_mod_1:m_mod"), true);
  assert.equal(attrs["aria-expanded"], "false");
  assert.equal(chevClasses.has("is-open"), false);
  assert.equal(panelClasses.has("hidden"), true);
  const collapsedHtml = sb.renderLiveProgressBlockHtml(chat, modWithSteps);
  assert.match(collapsedHtml, /aria-expanded="false"/);
  assert.match(collapsedHtml, /class="gc-steps-panel hidden"\s+data-live-steps-panel="chat_mod_1:m_mod"/);

  // 2nd click: re-expand
  clickHandler({ stopPropagation() {} });
  assert.equal(sb.state.liveStepsCollapsed.has("chat_mod_1:m_mod"), false);
  assert.equal(attrs["aria-expanded"], "true");
  assert.equal(chevClasses.has("is-open"), true);
  assert.equal(panelClasses.has("hidden"), false);

  const stepsDrawerHtml = sb.renderMemberDrawerProgressHtml(chat, modWithSteps);
  assert.match(stepsDrawerHtml, /48%/);
  assert.match(stepsDrawerHtml, /gc-prog-track/);
  assert.match(stepsDrawerHtml, /步骤清单 \(1\/3\)/);

  // 4. Moderator without steps but with active verification still renders verification banner without 0%/NaN%
  const modVerifyOnly = {
    ...modRunning,
    runtime: {
      ...modRunning.runtime,
      verification: { status: "retrying", attempts: 1, maxAttempts: 2, summary: "补救协作动作", issues: ["缺少验收结论"] },
    },
  };
  const verLiveHtml = sb.renderLiveProgressBlockHtml(chat, modVerifyOnly);
  assert.match(verLiveHtml, /class="gc-live-progress"/);
  assert.match(verLiveHtml, /自检 1\/2/);
  assert.doesNotMatch(verLiveHtml, /0%|NaN%|data-toggle-live-steps/);

  // 5. All non-mr_gateway LLM roles (dev/qa/mr_review peer/custom) without planSteps use activity-only UI (no fake checklist)
  for (const [role, roleTag, label] of [
    ["dev", "研发", "研发"],
    ["qa", "测试", "测试"],
    ["mr_review", "MR评审", "MR评审"],
    ["custom", "专家", "专家"],
  ]) {
    const member = {
      id: `m_${role}`,
      role,
      engine: "agy",
      roleTag,
      label,
      runtime: {
        busy: true,
        inTurn: true,
        startedAt: Date.now() - 4000,
        lastActivity: "正在读取 src/member-progress.mjs",
        liveWorkLog: [{ id: "w_r", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/member-progress.mjs" }],
        progress: computeMemberProgress({
          role,
          engine: "agy",
          busy: true,
          lastActivity: "正在读取 src/member-progress.mjs",
          workLog: [{ kind: "tool", toolName: "read_file", target: "src/member-progress.mjs", state: "done" }],
        }),
      },
    };
    assert.equal(sb.renderLiveProgressBlockHtml(chat, member), "");
    const liveHtml = sb.renderLiveMemberBubbleHtml(chat, member);
    assert.doesNotMatch(liveHtml, /gc-live-progress|准备上下文|勘察代码|路径探索|拉取 Diff|调研分析|0%|NaN%/);
    const flatLiveHtml = sb.renderLiveMemberBubbleHtml(chat, member, { flatMainStream: true });
    assert.doesNotMatch(flatLiveHtml, /gc-live-progress|准备上下文|勘察代码|路径探索|拉取 Diff|调研分析|0%|NaN%/);
    assert.match(flatLiveHtml, /data-live-prog-slot[^>]*><\/div>/);
    const drawerHtml = sb.renderMemberDrawerProgressHtml(chat, member);
    assert.match(drawerHtml, /正在读取 src\/member-progress\.mjs/);
    assert.doesNotMatch(drawerHtml, /0%|NaN%|gc-prog-track|步骤清单|勘察代码|路径探索|拉取 Diff|调研分析/);
    const tip = sb.getMemberTooltip(member);
    assert.match(tip, /实时状态: 正在读取 src\/member-progress\.mjs/);
    assert.doesNotMatch(tip, /进度:|0%|NaN%|第\d+\/\d+步/);
  }

  // 5b. Dev WITH explicit planSteps renders checklist normally
  const devWithSteps = {
    id: "m_dev_steps",
    role: "dev",
    engine: "agy",
    roleTag: "研发",
    label: "研发",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 4000,
      lastActivity: "正在修改 src/member-progress.mjs",
      progress: computeMemberProgress({
        role: "dev",
        busy: true,
        planSteps: [
          { title: "核对调用方", status: "done" },
          { title: "移除写死模板", status: "in_progress" },
          { title: "跑定向单测", status: "pending" },
        ],
      }),
    },
  };
  const devStepsHtml = sb.renderLiveProgressBlockHtml(chat, devWithSteps);
  assert.match(devStepsHtml, /class="gc-live-progress"/);
  assert.match(devStepsHtml, /<span class="gc-prog-pct">2\/3<\/span>/);
  assert.match(devStepsHtml, /移除写死模板/);

  // 5c. Legacy source='phase' snapshots are downgraded by normalizeMemberProgress for non-mr_gateway roles
  const legacyDev = {
    id: "m_dev_legacy",
    role: "dev",
    engine: "agy",
    roleTag: "研发",
    label: "研发",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 3000,
      lastActivity: "正在读取 src/member-progress.mjs",
      progress: {
        source: "phase",
        status: "running",
        percent: 40,
        totalSteps: 5,
        currentStepIndex: 2,
        currentStepTitle: "勘察代码",
        currentDetail: "勘察代码",
        remainingSummary: "还差 3 步",
        steps: [
          { title: "准备上下文", status: "done" },
          { title: "勘察代码", status: "active" },
        ],
        updatedAt: 1000,
      },
    },
  };
  const normLegacy = sb.normalizeMemberProgress(legacyDev);
  assert.equal(normLegacy.source, "activity");
  assert.equal(normLegacy.percent, null);
  assert.deepEqual([...normLegacy.steps], []);
  assert.equal(normLegacy.totalSteps, 0);
  assert.equal(normLegacy.currentStepTitle, "");
  assert.equal(normLegacy.currentDetail, "思考中…");
  assert.equal(normLegacy.remainingSummary, "");
  assert.equal(sb.renderLiveProgressBlockHtml(chat, legacyDev), "");
  assert.doesNotMatch(sb.renderMemberDrawerProgressHtml(chat, legacyDev), /40%|gc-prog-track|步骤清单|勘察代码/);
  assert.doesNotMatch(sb.getMemberTooltip(legacyDev), /40%|勘察代码|第2\/5步/);

  // Legacy error snapshot with template currentDetail scrubs template text; real error detail is kept; idle returns source='idle'
  const legacyDevErr = {
    id: "m_dev_legacy_err",
    role: "dev",
    engine: "agy",
    roleTag: "研发",
    label: "研发E",
    status: "error",
    runtime: {
      busy: false,
      inTurn: false,
      progress: {
        source: "phase",
        status: "error",
        percent: 40,
        totalSteps: 5,
        currentStepIndex: 2,
        currentStepTitle: "编写修改",
        currentDetail: "勘察代码",
        steps: [{ title: "准备上下文", status: "done" }],
      },
    },
  };
  assert.equal(sb.normalizeMemberProgress(legacyDevErr).currentDetail, "执行失败");
  const legacyErrDrawer = sb.renderMemberDrawerProgressHtml(chat, legacyDevErr);
  assert.match(legacyErrDrawer, />执行异常</);
  assert.doesNotMatch(legacyErrDrawer, /勘察代码|40%|步骤清单/);
  assert.doesNotMatch(sb.getMemberTooltip(legacyDevErr), /详情: 勘察代码|勘察代码|40%/);

  const legacyDevRealErr = {
    ...legacyDevErr,
    runtime: {
      ...legacyDevErr.runtime,
      progress: { ...legacyDevErr.runtime.progress, currentDetail: "模拟编译失败" },
    },
  };
  assert.equal(sb.normalizeMemberProgress(legacyDevRealErr).currentDetail, "模拟编译失败");
  assert.match(sb.renderMemberDrawerProgressHtml(chat, legacyDevRealErr), /模拟编译失败/);
  assert.match(sb.getMemberTooltip(legacyDevRealErr), /详情: 模拟编译失败/);

  const legacyDevIdle = {
    ...legacyDevErr,
    status: "idle",
    runtime: {
      busy: false,
      inTurn: false,
      progress: { source: "phase", status: "idle", percent: 0, totalSteps: 5, currentDetail: "准备上下文", steps: [] },
    },
  };
  const normIdle = sb.normalizeMemberProgress(legacyDevIdle);
  assert.equal(normIdle.source, "idle");
  assert.equal(normIdle.percent, 0);
  assert.equal(normIdle.currentDetail, "");

  // 5d. mr_gateway progress (source='mr') continues to render real MR steps & progress
  const mrGatewayMember = {
    id: "m_mr_gw",
    role: "mr_review",
    engine: "mr_gateway",
    roleTag: "MR评审",
    label: "MR评审",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 5000,
      progress: computeMemberProgress({
        role: "mr_review",
        engine: "mr_gateway",
        memberStatus: "reviewing",
        mr: { currentReviewer: { name: "Reviewer-A" }, round: 0 },
      }),
    },
  };
  const mrLiveHtml = sb.renderLiveProgressBlockHtml(chat, mrGatewayMember);
  assert.match(mrLiveHtml, /class="gc-live-progress"/);
  assert.match(mrLiveHtml, /<span class="gc-prog-pct">2\/5<\/span>/);
  assert.match(mrLiveHtml, /评审中/);

  // 6. No-step progress with real numeric percent still displays percent cleanly
  const pctOnlyHtml = sb.renderLiveProgressBlockHtml(chat, {
    ...modRunning,
    runtime: { ...modRunning.runtime, progress: { status: "running", source: "explicit", percent: 45, totalSteps: 0, completedSteps: 0, currentStepIndex: 0, steps: [], currentDetail: "执行构建" } },
  });
  assert.match(pctOnlyHtml, /<span class="gc-prog-pct">45%<\/span>/);
  assert.doesNotMatch(pctOnlyHtml, /data-toggle-live-steps/);
});

test("workbench overview fallback getProg downgrades legacy phase snapshots and renders activity without percent bar", () => {
  const wbSrc = readUi("workbench.js");
  const getProgStart = wbSrc.indexOf("const getProg = (m) => {");
  const getProgEnd = wbSrc.indexOf("const busyIdSet = new Set(", getProgStart);
  assert.ok(getProgStart >= 0 && getProgEnd > getProgStart, "workbench getProg fallback block not found");
  const helperChunk = wbSrc.slice(getProgStart, getProgEnd);
  const fn = new Function("B", `${helperChunk}\nreturn { getProg, getProgSig };`);
  const { getProg, getProgSig } = fn(null);

  const legacyDev = {
    id: "m_dev",
    role: "dev",
    engine: "agy",
    runtime: {
      busy: true,
      progress: {
        source: "phase",
        status: "running",
        percent: 60,
        totalSteps: 5,
        currentStepIndex: 3,
        currentStepTitle: "编写修改",
        currentDetail: "正在编辑 src/a.js",
        remainingSummary: "还差 2 步",
        steps: [{ title: "准备上下文", status: "done" }],
      },
    },
  };
  const downgraded = getProg(legacyDev);
  assert.equal(downgraded.source, "activity");
  assert.equal(downgraded.percent, null);
  assert.deepEqual(downgraded.steps, []);
  assert.equal(downgraded.currentStepTitle, "");
  assert.equal(downgraded.remainingSummary, "");
  assert.equal(downgraded.currentDetail, "正在编辑 src/a.js");
  assert.match(getProgSig(legacyDev), /^activity::0:running:正在编辑 src\/a\.js:/);

  const mrGateway = {
    id: "m_mr",
    role: "mr_review",
    engine: "mr_gateway",
    runtime: {
      busy: true,
      progress: {
        source: "mr",
        status: "running",
        percent: 35,
        totalSteps: 5,
        currentStepIndex: 2,
        currentStepTitle: "评审中",
        currentDetail: "Reviewer-A 评审中",
        remainingSummary: "还差 3 步",
        steps: [{ title: "通知评审", status: "done" }],
      },
    },
  };
  assert.equal(getProg(mrGateway).source, "mr");
  assert.equal(getProg(mrGateway).percent, 35);

  const legacyErrWb = {
    id: "m_dev_err",
    role: "dev",
    engine: "agy",
    runtime: {
      busy: false,
      progress: { source: "phase", status: "error", percent: 40, totalSteps: 5, currentStepTitle: "编写修改", currentDetail: "勘察代码" },
    },
  };
  assert.equal(getProg(legacyErrWb).currentDetail, "执行失败");

  const legacyIdleWb = {
    id: "m_dev_idle",
    role: "dev",
    engine: "agy",
    runtime: {
      busy: false,
      progress: { source: "phase", status: "idle", percent: 0, totalSteps: 5, currentDetail: "准备上下文" },
    },
  };
  const idleWb = getProg(legacyIdleWb);
  assert.equal(idleWb.source, "idle");
  assert.equal(idleWb.percent, 0);
  assert.equal(idleWb.currentDetail, "");

  // computeMembersSig fallback includes source/status/currentDetail/currentStepIndex
  const sigStart = wbSrc.indexOf("function computeMembersSig(chat)");
  const sigEnd = wbSrc.indexOf("function renderMembersBody(", sigStart);
  assert.ok(sigStart >= 0 && sigEnd > sigStart, "computeMembersSig not found");
  const sigFn = new Function("B", `${wbSrc.slice(sigStart, sigEnd)}\nreturn computeMembersSig;`);
  const computeMembersSig = sigFn(null);
  const sigA = computeMembersSig({ id: "c1", members: [{ id: "m1", runtime: { progress: { source: "activity", status: "running", percent: null, currentStepIndex: 0, currentDetail: "读取 A" } } }] });
  const sigB = computeMembersSig({ id: "c1", members: [{ id: "m1", runtime: { progress: { source: "activity", status: "running", percent: null, currentStepIndex: 0, currentDetail: "读取 B" } } }] });
  assert.notEqual(sigA, sigB);
});

test("thinking-removal contracts: hydrateWorkLogGroupElement drops thinking-only groups, sig skips text churn, summary/settings/audit stay clean", async () => {
  const sb = loadLiveWorkLogHarness();
  const appSrc = readUi("app.js");
  const htmlSrc = readUi("index.html");

  // 1. computeLiveWorkLogSig ignores hidden thinking text growth, reacts to state flips and tool changes
  const s1 = sb.computeLiveWorkLogSig([{ id: "th1", kind: "thinking", state: "running", text: "short" }]);
  const s2 = sb.computeLiveWorkLogSig([{ id: "th1", kind: "thinking", state: "running", text: "much longer hidden thought" }]);
  assert.equal(s1, s2, "sig must ignore thinking text length churn");
  const s3 = sb.computeLiveWorkLogSig([{ id: "th1", kind: "thinking", state: "done", text: "much longer hidden thought" }]);
  assert.notEqual(s2, s3, "sig must change when thinking state transitions running -> done");
  const s4 = sb.computeLiveWorkLogSig([{ id: "t1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "a.js" }]);
  assert.notEqual(s3, s4, "sig must change when tool entries appear");

  // 2. hydrateWorkLogGroupElement removes groupEl when stripped /worklog resolves to thinking-only
  const chat = { id: "c_hyd", timeline: [{ id: "m_hyd", hasWorkLog: true, workLogCount: 1 }] };
  sb.state.chats = [chat];
  sb.getPerfBridge = () => ({
    loadWorkLogIntoChat: async () => [{ id: "th_only", kind: "thinking", state: "done", text: "hidden" }],
  });
  let removed = false;
  const entriesEl = { textContent: "", innerHTML: "", removeAttribute() {}, querySelectorAll: () => [] };
  const groupEl = {
    getAttribute: (k) => (k === "data-wl-stripped" ? "1" : k === "data-wl-flat" ? "1" : ""),
    removeAttribute() {},
    querySelector: (sel) => (sel === ".worklog-entries[data-wl-group-lazy]" ? entriesEl : null),
    remove: () => { removed = true; },
    classList: { add() {} },
  };
  sb.hydrateWorkLogGroupElement(groupEl, "chat:c_hyd:m_hyd");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(removed, true, "thinking-only stripped worklog group must be removed after hydrate");

  // 3. extractPlainSummaryText returns 已完成处理 for pure thinking workLog
  const extStart = appSrc.indexOf("function extractPlainSummaryText(");
  const extEnd = appSrc.indexOf("let toastTimer = null;", extStart);
  assert.ok(extStart >= 0 && extEnd > extStart);
  const extCtx = { _plainSummaryCache: {}, _plainSummaryCacheKeys: [], _PLAIN_SUMMARY_CACHE_MAX: 400 };
  vm.runInNewContext(appSrc.slice(extStart, extEnd), extCtx, { filename: "extract-summary.vm.js" });
  assert.equal(extCtx.extractPlainSummaryText("", { workLog: [{ kind: "thinking", text: "secret" }] }), "已完成处理");
  assert.equal(extCtx.extractPlainSummaryText("", { workLog: [{ kind: "tool", toolName: "read_file" }] }), "已完成 1 次工具调用");

  // 4. Settings copy updated while preserving #prefExpandTraces
  assert.match(htmlSrc, /<h3>工具调用展示<\/h3>/);
  assert.match(htmlSrc, /id="prefExpandTraces"/);
  assert.match(htmlSrc, /<span class="toggle-title">默认展开工具调用明细<\/span>/);
  assert.ok(!htmlSrc.includes("思考过程展示"));
  assert.ok(!htmlSrc.includes("默认展开思考过程与工具调用明细"));

  // 5. Static audit: app.js emits zero thinking detail markup or legacy labels
  assert.ok(!/gc-flat-thinking|thinking-body|已思考|思考过程|思考分析|思考与执行|思考与工具|正在思考：|已完成思考：|实时思考|次思考/.test(appSrc));

  // 6. QA P1/P2 regressions: normalizeLiveActivityText covers all thinking variants, sidebar & data-prog-sig & tooltip never leak, role-chat-view computeLiveSig ignores thinking length
  const norm = sb.normalizeLiveActivityText;
  assert.equal(norm("正在思考: SECRET_THINKING"), "思考中…");
  assert.equal(norm("正在思考：SECRET_AFTER_TOOL_ACTIVITY"), "思考中…");
  assert.equal(norm("主管理 正在思考: SECRET_INLINE"), "思考中…");
  assert.equal(norm("主管理: 正在思考：SECRET_COLON"), "思考中…");
  assert.equal(norm("已完成思考: SECRET_DONE"), "");
  assert.equal(norm("已完成阶段思考"), "");
  assert.equal(norm("正在思考..."), "思考中…");
  assert.equal(norm("正在思考与执行..."), "思考中…");
  assert.equal(norm("正在思考与生成回复..."), "思考中…");
  assert.equal(norm("主管理 正在思考..."), "思考中…");
  assert.equal(norm("研发·前端 正在思考与准备上下文..."), "思考中…");
  assert.equal(norm("执行 read_file: src/ui/app.js"), "正在读取 src/ui/app.js");
  assert.equal(norm("编辑 app.js: 清理 正在思考 文案"), "编辑 app.js: 清理 正在思考 文案");

  const mpSb = loadMemberProgressUiHarness();
  const leakMember = {
    id: "m_leak",
    role: "moderator",
    engine: "agy",
    label: "主管理",
    status: "running",
    runtime: {
      busy: true,
      lastActivity: "正在思考：SECRET_AFTER_TOOL_ACTIVITY",
      progress: {
        source: "activity",
        status: "running",
        currentDetail: "正在思考: SECRET_PROG_DETAIL",
        updatedAt: 1000,
      },
    },
  };
  const progSig = mpSb.computeMemberProgressSig(leakMember);
  assert.ok(!progSig.includes("SECRET_PROG_DETAIL") && progSig.includes("思考中…"), `progSig leaked secret: ${progSig}`);
  assert.ok(!mpSb.getMemberTooltip(leakMember).includes("SECRET_AFTER_TOOL_ACTIVITY"));
  assert.equal(mpSb.formatMemberStepHeadline({ source: "activity", status: "running", currentDetail: "已完成思考: SECRET_DONE", steps: [], totalSteps: 0, percent: null }), "");

  const previewStart = appSrc.indexOf("function computeCollabRowPreviewText(");
  const previewEnd = appSrc.indexOf("function renderCollabChatRowHtml(", previewStart);
  const previewCtx = {
    normalizeChatRecovery: () => null,
    formatRecoveryReason: (r) => r || "",
    normalizeLiveActivityText: sb.normalizeLiveActivityText,
  };
  vm.runInNewContext(appSrc.slice(previewStart, previewEnd), previewCtx, { filename: "sidebar-preview.vm.js" });
  const prevThinking = previewCtx.computeCollabRowPreviewText({
    busy: true,
    members: [{ label: "主管理", runtime: { busy: true, lastActivity: "正在思考: SECRET_SIDEBAR_TEXT" } }],
  });
  assert.equal(prevThinking, "主管理：思考中…");
  const prevTool = previewCtx.computeCollabRowPreviewText({
    busy: true,
    members: [{ label: "主管理", runtime: { busy: true, lastActivity: "执行 read_file: src/ui/app.js" } }],
  });
  assert.equal(prevTool, "主管理：正在读取 src/ui/app.js");
  const prevMulti = previewCtx.computeCollabRowPreviewText({
    busy: true,
    members: [
      { label: "主管理", runtime: { busy: true, lastActivity: "正在思考：SECRET_MULTI" } },
      { label: "研发·前端", runtime: { busy: true, lastActivity: "执行 read_file: a.js" } },
    ],
  });
  assert.equal(prevMulti, "主管理、研发·前端 · 思考中…");

  const roleViewSrc = readUi("modules/role-chat-view.js");
  const roleSigStart = roleViewSrc.indexOf("function computeLiveSig(");
  const roleSigEnd = roleViewSrc.indexOf("function clearRoleDraft(", roleSigStart);
  const roleSigCtx = {};
  vm.runInNewContext(roleViewSrc.slice(roleSigStart, roleSigEnd), roleSigCtx, { filename: "role-live-sig.vm.js" });
  const mRole = { id: "m1", label: "研发", currentTask: "", runtime: { liveStreamSeq: 1, liveStreamingText: "", liveThinkingText: "short", liveWorkLog: [] } };
  const rSig1 = roleSigCtx.computeLiveSig({ id: "c1" }, mRole, {});
  mRole.runtime.liveStreamSeq = 2;
  mRole.runtime.liveThinkingText = "much longer thinking text";
  const rSig2 = roleSigCtx.computeLiveSig({ id: "c1" }, mRole, {});
  assert.equal(rSig1, rSig2, "role-chat-view computeLiveSig must stay stable when only hidden thinking text changes");
  mRole.runtime.liveStreamingText = "正文";
  assert.notEqual(roleSigCtx.computeLiveSig({ id: "c1" }, mRole, {}), rSig2, "role-chat-view computeLiveSig must react when prose starts");
});
