import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const appSrc = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
const stylesCss = fs.readFileSync(path.join(ROOT, "src/ui/styles.css"), "utf8");
const mobileCss = fs.readFileSync(path.join(ROOT, "src/ui/mobile.css"), "utf8");

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `Missing start marker: ${startMarker}`);
  const end = src.indexOf(endMarker, start);
  assert.ok(end > start, `Missing end marker: ${endMarker}`);
  return src.slice(start, end);
}

function createFlatRenderSandbox() {
  const wlChunk = sliceBetween(
    appSrc,
    "// ==================== T3 Code Signature WorkLog Renderer ====================",
    "function resolveWorkLogEntriesFallback(",
  );
  const liveBubbleChunk = sliceBetween(
    appSrc,
    "function renderLiveMemberBubbleHtml(",
    "function hasAttachedBarContent(",
  );
  const allocChunk = sliceBetween(
    appSrc,
    "function renderAllocationCardHtml(",
    "function formatSystemTimelineText(",
  );
  const sysChunk = sliceBetween(
    appSrc,
    "function renderSystemTimelineItemHtml(",
    "function shouldShowRoleBadge(",
  );
  const sysGroupChunk = sliceBetween(
    appSrc,
    "function renderSystemGroupHtml(",
    "function renderCollapsibleProseHtml(",
  );
  const actionsChunk = sliceBetween(
    appSrc,
    "function renderMemberActionsHtml(",
    "function fmtGroupDividerTime(",
  );
  const timelineChunk = sliceBetween(
    appSrc,
    "function renderCollabTimelineItemsHtml(",
    "function getChatPrimaryResourceCount(",
  );

  const sandbox = {
    window: {},
    state: {
      chats: [],
      expandTraces: false,
      forceExpandAllRows: false,
      workGroupState: new Map(),
      workRowState: new Map(),
      chatNextStepRunning: new Map(),
      chatNextStepExecuted: new Map(),
      chatSystemPillExpandState: new Map(),
      chatSystemGroupExpandState: new Map(),
      openQueuePopover: null,
    },
    _wlGroupLazyStore: null,
    _wlRowLazyStore: null,
    _WL_GROUP_LAZY_MAX: 200,
    _WL_ROW_LAZY_MAX: 200,
    _wlStoreSet() {},
    SVG: new Proxy({}, { get: (_t, k) => `<svg data-icon="${String(k)}"></svg>` }),
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    fmtDuration: (ms) => `${Math.round(ms / 1000)}s`,
    fmtTime: (ts) => `FULL:${ts}`,
    fmtTimeShort: (ts) => `SHORT:${ts}`,
    fmtGroupDividerTime: (ts) => `DIV:${ts}`,
    renderDiffStatHtml: (d) => (d && (d.added || d.removed) ? `<span class="diff-stat">+${d.added || 0}/-${d.removed || 0}</span>` : ""),
    renderSafeMarkdown: (text) => `<p>${sandbox.esc(text)}</p>`,
    renderOwnerGroupText: (text) => sandbox.esc(text),
    renderMessageAttachmentsHtml: () => "",
    renderCollapsibleProseHtml: ({ msgId, innerHtml }) => `<div class="gc-prose-wrap" data-prose-wrap="${msgId}">${innerHtml}</div>`,
    renderRoleAvatar: (role, opts = {}) => `<span class="gc-avatar" data-av-role="${role}">${opts.label || ""}</span>`,
    renderFailedMessageRetryBtnHtml: (_chat, item) => (item.level === "error" ? `<button data-retry-msg-id="${item.id}">重试</button>` : ""),
    renderLiveProgressBlockHtml: () => "",
    renderOwnedPathsHtml: () => "",
    renderSpecialtyPillHtml: (s) => (s ? `<span class="gc-spec">${s}</span>` : ""),
    getLinkedSession: () => null,
    getMemberInstanceBadge: () => "",
    getMemberTooltip: (m) => m?.label || "",
    shouldShowRoleBadge: (s) => Boolean(s?.roleTag && s.roleTag !== s.label),
    aggregateWorkLogMeta: (item) => {
      const entries = Array.isArray(item?.workLog) ? item.workLog : [];
      return {
        thinkCount: entries.filter((e) => e.kind === "thinking").length,
        toolCount: entries.filter((e) => e.kind === "tool").length,
        totalSteps: entries.length,
        diffStats: item?.meta?.diffStats || null,
      };
    },
    allocStatusBadge: (st) => ({ dot: st === "error" ? "red" : "green", text: st === "running" ? "进行中" : st === "done" ? "已完成" : st, cls: `is-${st}` }),
    allocModeLabel: (mode) => (mode ? { text: mode, cls: `is-${mode}` } : null),
    formatSystemTimelineText: (t) => ({ text: String(t || ""), full: String(t || ""), simplified: false }),
    systemPillIconHtml: () => "<svg/>",
    findCheckpointForMessage: () => null,
    hasWorkRowDetails: (e) => Boolean(e.outputPreview || e.text),
    renderWorkRowDetails: (e) => `<pre>${e.outputPreview || e.text || ""}</pre>`,
    toolIconSvg: () => "<svg/>",
    Date,
    Math,
    RegExp,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    Set,
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${wlChunk}\n${liveBubbleChunk}\n${allocChunk}\n${sysChunk}\n${sysGroupChunk}\n${actionsChunk}\n${timelineChunk}`,
    sandbox,
    { filename: "flat-main-stream.vm.js" },
  );
  return sandbox;
}

function makeChat() {
  const members = [
    { id: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理", runtime: { busy: true, startedAt: Date.now() - 12000, lastActivity: "执行 read_file: src/ui/app.js", liveWorkLog: [{ id: "t1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/app.js" }] } },
    { id: "m_dev", role: "dev", label: "研发·前端", roleTag: "研发", specialty: "UI改造", runtime: { busy: true } },
    { id: "m_qa", role: "qa", label: "测试", roleTag: "测试", specialty: "E2E验收", runtime: { busy: false } },
  ];
  return {
    id: "c1",
    members,
    activeDispatch: {
      id: "batch_1",
      status: "running",
      tasks: [
        { taskId: "tk1", memberId: "m_dev", status: "running" },
        { taskId: "tk2", memberId: "m_qa", status: "done" },
      ],
    },
    timeline: [
      { id: "o1", kind: "owner", ts: 1000, text: "x".repeat(500) },
      {
        id: "a1",
        kind: "member",
        ts: 2000,
        sender: { memberId: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" },
        text: "y".repeat(900),
        workLog: [
          { id: "w1", kind: "thinking", state: "done", text: "分析主对话结构" },
          { id: "w2", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "src/ui/app.js", outputPreview: "ok" },
        ],
        actions: [
          {
            type: "allocate_roles",
            ok: true,
            batchId: "batch_1",
            planTitle: "并行改造 UI",
            allocations: [
              { taskId: "tk1", memberId: "m_dev", label: "研发·前端", role: "dev", taskSummary: "实现平铺流" },
              { taskId: "tk2", memberId: "m_qa", label: "测试", role: "qa", taskSummary: "回归验证" },
            ],
          },
          { type: "invite_role", ok: true, memberId: "m_dev", label: "拉入角色", summary: "研发·前端" },
        ],
      },
      {
        id: "a_err",
        kind: "member",
        ts: 3000,
        level: "error",
        subtitle: "执行失败",
        sender: { memberId: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" },
        text: "调用超时",
      },
    ],
  };
}

test("flatMainStream removes avatars, persistent headers, prose folding, and card shells on main chat", () => {
  const sb = createFlatRenderSandbox();
  const chat = makeChat();
  const memberById = new Map(chat.members.map((m) => [m.id, m]));

  const rendered = sb.renderCollabTimelineItemsHtml({
    chat,
    items: chat.timeline,
    members: chat.members,
    memberById,
    activeBusyMembers: [],
    flatMainStream: true,
  });

  // No avatars, no avatar spacers, no persistent sender header bar, no prose clamp
  assert.ok(!rendered.html.includes("gc-avatar"), "main chat must not render avatars or avatar spacers");
  assert.ok(!rendered.html.includes("gc-msg-head"), "main chat must not render persistent sender headers");
  assert.ok(!rendered.html.includes("gc-prose-wrap"), "main chat must not clamp/fold prose");
  assert.ok(rendered.html.includes("x".repeat(500)), "full owner text rendered directly");
  assert.ok(rendered.html.includes("y".repeat(900)), "full moderator text rendered directly");

  // Flat hover meta bars for owner & moderator
  assert.match(rendered.html, /gc-flat-meta-bar is-owner/);
  assert.match(rendered.html, /gc-flat-meta-bar is-moderator/);

  // Flat workLog and flat action tree (no .gc-alloc-card, no .action-strip card box)
  assert.match(rendered.html, /data-wl-flat="1"/);
  assert.match(rendered.html, /class="worklog-summary-btn is-flat"/);
  assert.ok(!rendered.html.includes('class="gc-alloc-card'), "allocate_roles must not render card shell in main chat");
  assert.match(rendered.html, /class="gc-alloc-flat"/);
  assert.match(rendered.html, /class="gc-alloc-flat-list"/);
  assert.match(rendered.html, /data-focus-member="m_dev"/);
  assert.match(rendered.html, /class="action-strip-flat clickable"/);

  // Error subtitle & retry button stay immediately visible in .gc-flat-alert-line
  assert.match(rendered.html, /class="gc-flat-alert-line"/);
  assert.match(rendered.html, /data-retry-msg-id="a_err"/);

  // Live moderator stream renders flat without avatar, header, or .gc-bubble-live shell
  const liveHtml = sb.renderLiveMemberBubbleHtml(chat, chat.members[0], { flatMainStream: true });
  assert.match(liveHtml, /gc-row-live-flat/);
  assert.match(liveHtml, /gc-live-flat-head/);
  assert.match(liveHtml, /gc-live-flat-body/);
  assert.ok(!liveHtml.includes("gc-avatar"), "flat live row must not render avatar");
  assert.ok(!liveHtml.includes("gc-msg-head"), "flat live row must not render sender header");
  assert.ok(!liveHtml.includes("gc-bubble-live"), "flat live row must not render bubble/card shell");
  assert.match(liveHtml, /正在读取 src\/ui\/app\.js/);
  assert.doesNotMatch(liveHtml, /（\d+\s*步）/);
});

test("role drawer and auto-reply paths remain untouched with avatars, headers, and cards", () => {
  const sb = createFlatRenderSandbox();
  const chat = makeChat();
  const memberById = new Map(chat.members.map((m) => [m.id, m]));

  const drawerRendered = sb.renderCollabTimelineItemsHtml({
    chat,
    items: [
      {
        id: "d1",
        kind: "member",
        ts: 2500,
        sender: { memberId: "m_dev", role: "dev", label: "研发·前端", roleTag: "研发" },
        text: "子角色完整卡片",
        actions: [{ type: "invite_role", ok: true, memberId: "m_qa", label: "拉入", summary: "测试" }],
      },
    ],
    members: chat.members,
    memberById,
    inRoleDrawer: true,
    msgIdPrefix: "wb-role-msg-",
    flatMainStream: false,
  });

  assert.ok(drawerRendered.html.includes("gc-avatar"), "role drawer retains avatars");
  assert.ok(drawerRendered.html.includes("gc-msg-head"), "role drawer retains sender headers");
  assert.ok(drawerRendered.html.includes("gc-bubble-worker"), "role drawer retains worker bubble");
  assert.ok(drawerRendered.html.includes('class="action-strip '), "role drawer retains standard action strip");

  const drawerLiveHtml = sb.renderLiveMemberBubbleHtml(chat, chat.members[1], { idPrefix: "wb-role-live-", flatMainStream: false });
  assert.ok(drawerLiveHtml.includes("gc-avatar"), "role drawer live retains avatar");
  assert.ok(drawerLiveHtml.includes("gc-bubble-live"), "role drawer live retains bubble shell");

  // Auto-reply keeps its own bubble shell intact
  assert.match(appSrc, /class="gc-bubble gc-bubble-member gc-bubble-live" data-role="autoreply"/);
});

test("all 4 main-chat render paths opt into flatMainStream and CSS obeys Calm Monochrome", () => {
  assert.match(appSrc, /class="chat-column gc-column gc-main-flat"/);
  assert.equal((appSrc.match(/flatMainStream:\s*true/g) || []).length >= 6, true, "full render, tail-append, both SSE handlers, and both live render call sites pass flatMainStream: true");

  const cssStart = stylesCss.indexOf("/* ==================== Collab Main Chat Flat Stream");
  assert.ok(cssStart >= 0, "flat main stream CSS section exists");
  const cssEnd = stylesCss.indexOf("/* ==========================================================================\n   Workbench Background Tab Unread Dot", cssStart);
  assert.ok(cssEnd > cssStart, "flat main stream CSS section ends before Workbench Background Tab Unread Dot");
  const flatCss = stylesCss.slice(cssStart, cssEnd);
  assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(flatCss), "only 1px neutral hairline guide allowed, never thick colored bar");
  assert.ok(!/dashed/i.test(flatCss), "no dashed border");
  assert.ok(!/animation\s*:/i.test(flatCss), "no pulse/glow/spinner animation in flat CSS");
  assert.match(flatCss, /border-left:\s*1px solid var\(--border\)/);
  assert.match(flatCss, /\.gc-column\.gc-main-flat\s*\{[^}]*gap:\s*26px;/s);
  assert.match(flatCss, /\.gc-main-flat \.gc-flat-meta-bar\s*\{[^}]*background:\s*var\(--canvas\);/s);
  assert.match(mobileCss, /Flat Main Chat Stream/);
});

test("mobile flat main chat enforces text-size-adjust, unified type scale, flex containment, and wrapping", () => {
  assert.match(stylesCss, /html,\s*body\s*\{[^}]*-webkit-text-size-adjust:\s*100%;[^}]*text-size-adjust:\s*100%;/s);
  const mobileStart = mobileCss.indexOf("/* Flat Main Chat Stream — Mobile Typography, Wrapping & Flex Bounds */");
  assert.ok(mobileStart >= 0, "mobile flat typography block present");
  const mobileFlat = mobileCss.slice(mobileStart);

  // Unified type scale: 15px/1.62 body, 17/16/15/14 headings, 13px inline code, 12.5px code blocks, 13px process rows
  assert.match(mobileFlat, /\.gc-main-flat \.gc-owner-text\s*\{[^}]*font-size:\s*15px;[^}]*line-height:\s*1\.62;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h1\s*\{\s*font-size:\s*17px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h2\s*\{\s*font-size:\s*16px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h3\s*\{\s*font-size:\s*15px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h4\s*\{\s*font-size:\s*14px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose code\s*\{[^}]*font-size:\s*13px;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose pre,\s*\.gc-main-flat \.tool-panel pre\s*\{[^}]*font-size:\s*12\.5px;[^}]*overflow-x:\s*auto;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose pre code\s*\{[^}]*white-space:\s*pre;/s);

  // Flex containment and overflow-wrap on process / allocation / action strips (no nowrap squeeze)
  assert.match(mobileFlat, /min-width:\s*0;\s*max-width:\s*100%;/);
  assert.match(mobileFlat, /\.gc-main-flat \.worklog-summary-btn\.is-flat \.worklog-summary-text\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.wl-label\s*\{[^}]*flex-wrap:\s*wrap;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.gc-alloc-flat-desc\s*\{[^}]*flex:\s*1 1 100%;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.action-strip-flat-summary\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.gc-typing-line\.is-flat \.shimmer-text\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);

  // No regressions against Calm Monochrome or composer 16px zoom protection
  assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(mobileFlat), "no thick colored border-left");
  assert.ok(!/dashed/i.test(mobileFlat), "no dashed border");
  assert.ok(!/animation\s*:/i.test(mobileFlat), "no added animation");
  assert.match(mobileCss, /\.composer-textarea[\s\S]*?font-size:\s*16px\s*!important|font-size:\s*16px\s*!important/);
  // Scope isolation: mobile flat rules stay under .gc-main-flat (except root text-size-adjust & AUQ)
  assert.ok(!/\.wb-role-msg-view\s*\{/.test(mobileFlat), "role drawer untouched");
  assert.ok(!/\.ar-bubble-peer\s*\{/.test(mobileFlat), "auto-reply untouched");

  // P1 table horizontal scroll & P2 alloc head / worklog chevron polish
  assert.match(mobileFlat, /\.gc-main-flat \.prose table\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*100%;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose thead th,\s*\.gc-main-flat \.prose tbody td,\s*\.gc-main-flat \.prose tbody td code\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow-wrap:\s*normal;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.gc-alloc-flat-head\s*\{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.gc-alloc-flat-title\s*\{[^}]*flex:\s*1 1 0;[^}]*min-width:\s*0;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.worklog-summary-btn\.is-flat[^}]*width:\s*auto;/s);
  assert.match(mobileCss, /\.wb-role-target-select\s*\{[^}]*padding-right:\s*24px;[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(mobileCss, /\.wb-role-input::placeholder\s*\{[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/s);
});
