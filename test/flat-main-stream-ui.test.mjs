import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { applyMemberProgress } from "../src/ui/modules/sse-delta-client.js";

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
  assert.match(liveHtml, /shimmer-text/);
  assert.ok(!liveHtml.includes("gc-typing-line"), "flat live row must never render duplicate typing line");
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

  // Unified type scale: 15px/1.66 body, 17/16/15/14 headings, 13px inline code, 13px code blocks, 13px process rows
  assert.match(mobileFlat, /\.gc-main-flat \.gc-owner-text\s*\{[^}]*font-size:\s*15px;[^}]*line-height:\s*1\.66;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h1\s*\{\s*font-size:\s*17px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h2\s*\{\s*font-size:\s*16px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h3\s*\{\s*font-size:\s*15px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose \.md-h4\s*\{\s*font-size:\s*14px;\s*\}/);
  assert.match(mobileFlat, /\.gc-main-flat \.prose code\s*\{[^}]*font-size:\s*13px;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose pre,\s*\.gc-main-flat \.tool-panel pre\s*\{[^}]*font-size:\s*13px;[^}]*overflow-x:\s*auto;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.prose pre code\s*\{[^}]*white-space:\s*pre;/s);

  // Flex containment and overflow-wrap on process / allocation / action strips (no nowrap squeeze)
  assert.match(mobileFlat, /min-width:\s*0;\s*max-width:\s*100%;/);
  assert.match(mobileFlat, /\.gc-main-flat \.worklog-summary-btn\.is-flat \.worklog-summary-text\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.wl-label\s*\{[^}]*flex-wrap:\s*wrap;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.gc-alloc-flat-desc\s*\{[^}]*flex:\s*1 1 100%;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.action-strip-flat-summary\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(mobileFlat, /\.gc-main-flat \.gc-live-flat-head \.gc-live-flat-toggle \.gc-live-flat-status\s*\{[^}]*white-space:\s*nowrap;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s);
  assert.ok(!stylesCss.includes(".gc-flat-thinking") && !stylesCss.includes(".thinking-body"), "dead thinking CSS removed from styles.css");
  assert.ok(!mobileCss.includes(".gc-flat-thinking") && !mobileCss.includes(".thinking-body"), "dead thinking CSS removed from mobile.css");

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

function createMiniDomEnv() {
  const VOID_TAGS = new Set(["br", "hr", "img", "input", "meta", "link"]);
  const decodeAttr = (s) =>
    String(s || "")
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  const parseAttrs = (raw) => {
    const attrs = {};
    const re = /([a-zA-Z0-9_:-]+)(?:="([^"]*)")?/g;
    let m;
    while ((m = re.exec(raw || ""))) attrs[m[1]] = m[2] !== undefined ? decodeAttr(m[2]) : "";
    return attrs;
  };
  const matchesSimple = (el, sel) => {
    if (!el || el.nodeType !== 1) return false;
    const s = sel.trim();
    if (!s) return false;
    // Split compound selector tokens: #id, .cls, [attr], [attr="val"], tag
    let rest = s;
    const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
    if (tagMatch) {
      if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
      rest = rest.slice(tagMatch[1].length);
    }
    const idRe = /#([a-zA-Z0-9_-]+)/g;
    let m;
    while ((m = idRe.exec(rest))) {
      if (el.id !== m[1]) return false;
    }
    const clsRe = /\.([a-zA-Z0-9_-]+)/g;
    while ((m = clsRe.exec(rest))) {
      if (!el.classList.contains(m[1])) return false;
    }
    const attrRe = /\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/g;
    while ((m = attrRe.exec(rest))) {
      if (!(m[1] in el._attrs)) return false;
      if (m[2] !== undefined && el._attrs[m[1]] !== m[2]) return false;
    }
    return true;
  };
  class MiniEl {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName || "div").toUpperCase();
      this._attrs = {};
      this.children = [];
      this.parentNode = null;
      this._text = "";
      const self = this;
      this.dataset = new Proxy(
        {},
        {
          get(_t, k) {
            const attr = "data-" + String(k).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
            return self._attrs[attr];
          },
          set(_t, k, v) {
            const attr = "data-" + String(k).replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
            self._attrs[attr] = String(v);
            return true;
          },
        },
      );
      this.classList = {
        _list: () => (self._attrs.class || "").split(/\s+/).filter(Boolean),
        contains: (c) => self.classList._list().includes(c),
        add: (...cs) => {
          const set = new Set(self.classList._list());
          for (const c of cs) if (c) set.add(c);
          self._attrs.class = [...set].join(" ");
        },
        remove: (...cs) => {
          const rm = new Set(cs);
          self._attrs.class = self.classList._list().filter((c) => !rm.has(c)).join(" ");
        },
        toggle: (c, force) => {
          const has = self.classList.contains(c);
          const next = force === undefined ? !has : Boolean(force);
          if (next) self.classList.add(c);
          else self.classList.remove(c);
          return next;
        },
      };
    }
    get id() { return this._attrs.id || ""; }
    set id(v) { this._attrs.id = String(v || ""); }
    get className() { return this._attrs.class || ""; }
    set className(v) { this._attrs.class = String(v || ""); }
    get firstElementChild() { return this.children[0] || null; }
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; }
    setAttribute(k, v) { this._attrs[k] = String(v); }
    removeAttribute(k) { delete this._attrs[k]; }
    addEventListener() {}
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    get textContent() {
      if (!this.children.length) return this._text;
      return this.children.map((c) => c.textContent).join("");
    }
    set textContent(v) {
      this.children = [];
      this._text = String(v ?? "");
    }
    get innerHTML() {
      if (!this.children.length) return this._text;
      return this.children.map((c) => c.outerHTML).join("");
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrs = Object.entries(this._attrs)
        .map(([k, v]) => ` ${k}="${String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`)
        .join("");
      if (VOID_TAGS.has(tag)) return `<${tag}${attrs}>`;
      return `<${tag}${attrs}>${this.innerHTML}</${tag}>`;
    }
    set innerHTML(html) {
      this.children = [];
      this._text = "";
      const src = String(html || "");
      const stack = [this];
      const tokRe = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)([^>]*?)(\/?)>/g;
      let last = 0;
      let m;
      while ((m = tokRe.exec(src))) {
        const text = src.slice(last, m.index);
        if (text) {
          const cur = stack[stack.length - 1];
          const dec = decodeAttr(text);
          if (cur.children.length === 0) cur._text += dec;
        }
        last = tokRe.lastIndex;
        if (m[0].startsWith("<!--")) continue;
        if (m[1]) {
          for (let i = stack.length - 1; i > 0; i--) {
            if (stack[i].tagName.toLowerCase() === m[1].toLowerCase()) {
              stack.length = i;
              break;
            }
          }
        } else if (m[2]) {
          const el = new MiniEl(m[2]);
          el._attrs = parseAttrs(m[3]);
          stack[stack.length - 1].appendChild(el);
          if (!m[4] && !VOID_TAGS.has(m[2].toLowerCase())) stack.push(el);
        }
      }
      const tail = src.slice(last);
      if (tail) {
        const cur = stack[stack.length - 1];
        if (cur.children.length === 0) cur._text += decodeAttr(tail);
      }
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (matchesSimple(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }
  return {
    MiniEl,
    document: {
      createElement: (tag) => new MiniEl(tag),
    },
  };
}

function createLivePatchSandbox() {
  const wlChunk = sliceBetween(
    appSrc,
    "// ==================== T3 Code Signature WorkLog Renderer ====================",
    "function hydrateWorkLogGroupElement(",
  );
  const liveChunk = sliceBetween(
    appSrc,
    "function renderLiveMemberBubbleHtml(",
    "// ==================== Multi-Role Collaboration Chat Helpers ====================",
  );
  const streamChunk = sliceBetween(
    appSrc,
    "const _flatStreamFlushTimers = new Map();",
    "function handleSseMemberProgressEvent(",
  );
  const dom = createMiniDomEnv();
  const sandbox = {
    window: {},
    document: dom.document,
    getPerfBridge: () => null,
    CSS: { escape: (s) => String(s ?? "") },
    state: {
      chats: [],
      expandTraces: false,
      forceExpandAllRows: false,
      workGroupState: new Map(),
      workRowState: new Map(),
      liveRenderKeys: {},
      liveBarExpanded: new Set(),
      liveLastPercent: new Map(),
      liveStepsCollapsed: new Set(),
      openQueuePopover: null,
      activeView: { kind: "chat", id: "c1" },
    },
    _wlGroupLazyStore: null,
    _wlRowLazyStore: null,
    _WL_GROUP_LAZY_MAX: 200,
    _WL_ROW_LAZY_MAX: 200,
    _wlStoreSet() {},
    SVG: new Proxy({}, { get: (_t, k) => `<svg class="wl-chevron" data-icon="${String(k)}"></svg>` }),
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
    fmtDuration: (ms) => `${Math.round(ms / 1000)}s`,
    renderDiffStatHtml: (d) => (d && (d.added || d.removed) ? `<span class="diff-stat">+${d.added || 0}/-${d.removed || 0}</span>` : ""),
    renderSafeMarkdown: (text) => `<p>${sandbox.esc(text)}</p>`,
    getMemberInstanceBadge: () => "",
    getMemberTooltip: (m) => m?.label || "",
    shouldShowRoleBadge: (s) => Boolean(s?.roleTag && s.roleTag !== s.label),
    renderLiveProgressBlockHtml: () => "",
    computeMemberProgressSig: (m) => `${m?.runtime?.progress?.percent ?? ""}`,
    computePendingJobsSig: (rt) => `${rt?.pendingCount || 0}`,
    getSortedBusyMembers: (chat, opts = {}) =>
      (chat?.members || []).filter((m) => (m.runtime?.busy || m.runtime?.inTurn) && (!opts.onlyModerator || !m.role || m.role === "moderator")),
    getVisibleChatPanes: (cid) => (sandbox._visiblePanes?.[cid] || []),
    shouldSuppressTimelineAutoScroll: () => true,
    syncAttachedBarVisibility() {},
    syncQueuePopoverForContainer() {},
    syncPermissionDockForContainer() { return false; },
    syncContextMeterForContainer() {},
    syncFailedMessageRetryButtons() {},
    bindWorkLogInteractions(root) {
      root.querySelectorAll?.("[data-toggle-flat-think]")?.forEach((btn) => {
        if (btn.dataset.boundFlatThink) return;
        btn.dataset.boundFlatThink = "1";
      });
    },
    bindMemberInterruptButtons() {},
    bindLiveProgressInteractions() {},
    bindQueuePopoverTriggers() {},
    bindWorkbenchChatLinks() {},
    api: () => {},
    showToast() {},
    upsertChatInState() {},
    hasWorkRowDetails: (e) => Boolean(e.outputPreview || e.text),
    renderWorkRowDetails: (e) => `<pre>${e.outputPreview || e.text || ""}</pre>`,
    toolIconSvg: () => "<svg/>",
    setTimeout,
    clearTimeout,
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
  vm.runInContext(`${wlChunk}\n${liveChunk}\n${streamChunk}`, sandbox, { filename: "live-patch.vm.js" });
  return { sb: sandbox, dom };
}

test("flat main chat hides thinking details, shows concise 思考中… only while thinking, and keeps tool-only drawer", () => {
  const sb = createFlatRenderSandbox();
  const chat = makeChat();
  const mod = chat.members[0];
  mod.runtime.liveWorkLog = [
    { id: "th_live_1", kind: "thinking", state: "running", text: "第一段分析\n正在定位" },
    { id: "tl_1", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "src/ui/app.js" },
    { id: "th_live_2", kind: "thinking", state: "running", text: "第二段分析\n最新流式尾巴" },
    { id: "tl_2", kind: "tool", state: "done", toolName: "grep_search", verb: "Search", target: "gc-live-flat" },
  ];

  // Live flat stream: unified single-line collapsible header (DEFAULT COLLAPSED), shimmer-text, tool-only drawer
  const liveHtml = sb.renderLiveMemberBubbleHtml(chat, mod, { flatMainStream: true });
  assert.match(liveHtml, /class="gc-live-flat-status worklog-summary-text shimmer-text">已搜索 gc-live-flat，继续处理中<\/span>/);
  assert.match(liveHtml, /<span class="gc-live-flat-sep" data-elapsed-sep aria-hidden="true">·<\/span>/);
  assert.match(liveHtml, /<span class="gc-live-flat-elapsed mono" data-elapsed-chat="c1" data-elapsed-member="m_mod">\d+s<\/span>/);
  assert.ok(!liveHtml.includes(">实时思考<") && !liveHtml.includes(">思考过程<"), "thinking must not be wrapped in legacy 思考过程/实时思考 row");
  assert.ok(!liveHtml.includes("gc-flat-thinking"), "must never render .gc-flat-thinking");
  assert.ok(!liveHtml.includes("thinking-body"), "must never render .thinking-body");
  assert.ok(!liveHtml.includes("第一段分析") && !liveHtml.includes("第二段分析"), "must never leak thinking text");
  assert.ok(!liveHtml.includes("gc-flat-think-group"), "must not split thinking into separate .gc-flat-think-group boxes");
  assert.ok(!liveHtml.includes("gc-typing-line"), "flat live stream must not render duplicate typing line");
  assert.equal((liveHtml.match(/worklog-group is-live/g) || []).length, 1, "exactly ONE unified worklog-group per live turn");
  assert.equal((liveHtml.match(/worklog-summary-btn/g) || []).length, 1, "exactly ONE summary toggle button (zero duplicate rows)");
  assert.match(liveHtml, /data-wl-group="live:chat:c1:m_mod" data-wl-flat="1"/);
  assert.match(liveHtml, /data-toggle-workgroup="live:chat:c1:m_mod" aria-expanded="false"/, "live flat main chat defaults COLLAPSED while running");
  assert.match(liveHtml, /class="gc-live-flat-proc worklog-group is-live collapsed" data-live-proc data-wl-group="live:chat:c1:m_mod"/);
  const entriesHtml = liveHtml.slice(liveHtml.indexOf('<div class="worklog-entries">'));
  const idxTl1 = entriesHtml.indexOf('data-wl-row="live:chat:c1:m_mod:tl_1"');
  const idxTl2 = entriesHtml.indexOf('data-wl-row="live:chat:c1:m_mod:tl_2"');
  assert.ok(idxTl1 > 0 && idxTl2 > idxTl1, "tool entries stay in chronological order");
  assert.equal((entriesHtml.match(/gc-flat-thinking/g) || []).length, 0, "zero .gc-flat-thinking in live drawer");

  // Pure thinking live state (0 tools, no prose): concise「思考中…」with shimmer, no chevron, no drawer
  const thinkLiveHtml = sb.renderLiveMemberBubbleHtml(
    chat,
    { ...mod, runtime: { busy: true, startedAt: Date.now() - 2000, liveWorkLog: [{ id: "th_x", kind: "thinking", state: "running", text: "Let me inspect the DOM layout carefully\nChecking English preview leak" }] } },
    { flatMainStream: true },
  );
  assert.match(thinkLiveHtml, /class="gc-live-flat-status worklog-summary-text shimmer-text">思考中…<\/span>/);
  assert.ok(!thinkLiveHtml.includes("worklog-group"), "pure thinking must not render expandable worklog-group");
  assert.ok(!thinkLiveHtml.includes("worklog-summary-btn"), "pure thinking must not render toggle button");
  assert.match(thinkLiveHtml, /gc-live-flat-chev hidden/);
  assert.ok(!thinkLiveHtml.includes("Let me inspect") && !thinkLiveHtml.includes("思考 · "), "must never leak thinking text");

  // Tool + trailing running thinking (tool gap): header shows「思考中…」, drawer stays expandable with tool-only rows
  const gapLiveHtml = sb.renderLiveMemberBubbleHtml(
    chat,
    {
      ...mod,
      runtime: {
        busy: true,
        startedAt: Date.now() - 2000,
        liveWorkLog: [
          { id: "tl_1", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
          { id: "th_gap", kind: "thinking", state: "running", text: "Secret post-tool thought" },
        ],
      },
    },
    { flatMainStream: true },
  );
  assert.match(gapLiveHtml, /class="gc-live-flat-status worklog-summary-text shimmer-text">思考中…<\/span>/);
  assert.match(gapLiveHtml, /worklog-summary-btn is-live is-flat/);
  assert.ok(gapLiveHtml.includes('data-wl-row="live:chat:c1:m_mod:tl_1"'));
  assert.ok(!gapLiveHtml.includes("Secret post-tool thought") && !gapLiveHtml.includes("gc-flat-thinking"));

  // Interleaving edge cases: running tool beats trailing running thinking; trailing done tool beats earlier running thinking
  const interleave1 = sb.formatFlatLiveSummaryInfo([
    { id: "tl_r", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/styles.css" },
    { id: "th_r", kind: "thinking", state: "running", text: "English thinking text must not leak" },
  ]);
  assert.equal(interleave1.text, "正在读取 src/ui/styles.css");
  assert.equal(interleave1.isThinking, false);
  const interleave2 = sb.formatFlatLiveSummaryInfo([
    { id: "th_r", kind: "thinking", state: "running", text: "English thinking text must not leak" },
    { id: "tl_d", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "src/ui/styles.css" },
  ]);
  assert.equal(interleave2.text, "已读取 src/ui/styles.css，继续处理中");
  assert.equal(interleave2.isThinking, false);

  // Empty liveWorkLog startup state: single shimmer row「思考中…」, empty [data-live-wl-slot], zero duplicate typing line
  const startupHtml = sb.renderLiveMemberBubbleHtml(chat, { ...mod, runtime: { busy: true, startedAt: Date.now() - 3000, lastActivity: "主管理 正在思考与准备上下文...", liveWorkLog: [] } }, { flatMainStream: true });
  assert.match(startupHtml, /class="gc-live-flat-status worklog-summary-text shimmer-text">思考中…<\/span>/);
  assert.match(startupHtml, /<div class="gc-live-wl-slot" data-live-wl-slot><\/div>/);
  assert.ok(!startupHtml.includes("gc-typing-line"), "must not render duplicate typing line");
  assert.ok(!startupHtml.includes("worklog-summary-btn"), "startup with zero entries is not a toggle button");
  assert.ok(!startupHtml.includes("正在思考与准备上下文"));

  // Visible prose with zero tools hides empty head; with queue pill or parallel abort hides only .gc-live-flat-toggle
  const proseOnlyHtml = sb.renderLiveMemberBubbleHtml(
    chat,
    { ...mod, runtime: { busy: true, startedAt: Date.now() - 3000, liveWorkLog: [{ id: "th_done", kind: "thinking", state: "done", text: "done thought" }], liveStreamingText: "正式正文已开始输出" } },
    { flatMainStream: true },
  );
  assert.match(proseOnlyHtml, /class="gc-live-flat-head hidden"/);
  assert.match(proseOnlyHtml, /class="gc-live-flat-toggle hidden is-empty"/);
  assert.ok(!proseOnlyHtml.includes("思考中…") && !proseOnlyHtml.includes("shimmer-text"));
  const proseWithQueueHtml = sb.renderLiveMemberBubbleHtml(
    chat,
    { ...mod, runtime: { busy: true, startedAt: Date.now() - 3000, pendingCount: 1, liveWorkLog: [], liveStreamingText: "正式正文已开始输出" } },
    { flatMainStream: true },
  );
  assert.match(proseWithQueueHtml, /class="gc-live-flat-head"/);
  assert.match(proseWithQueueHtml, /class="gc-live-flat-toggle hidden is-empty"/);
  assert.ok(!proseWithQueueHtml.includes("思考中…") && !proseWithQueueHtml.includes("shimmer-text"), "shimmer and 思考中… drop once visible prose starts");
  assert.match(proseWithQueueHtml, /gc-queue-pill/, "queue pill remains visible");

  // Visible prose WITH tools: done tools show「已执行 N 项操作」without shimmer; running tool shows active tool summary
  const proseDoneToolsHtml = sb.renderLiveMemberBubbleHtml(
    chat,
    {
      ...mod,
      runtime: {
        busy: true,
        startedAt: Date.now() - 3000,
        liveStreamingText: "正在输出结论",
        liveWorkLog: [
          { id: "th_1", kind: "thinking", state: "done", text: "secret" },
          { id: "t_1", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
          { id: "t_2", kind: "tool", state: "done", toolName: "edit_file", verb: "Edited", target: "b.js" },
        ],
      },
    },
    { flatMainStream: true },
  );
  assert.match(proseDoneToolsHtml, /class="gc-live-flat-status worklog-summary-text">已执行 2 项操作<\/span>/);
  assert.ok(!proseDoneToolsHtml.includes("思考中…") && !proseDoneToolsHtml.includes("shimmer-text") && !proseDoneToolsHtml.includes("secret"));
  const proseRunningToolHtml = sb.renderLiveMemberBubbleHtml(
    chat,
    {
      ...mod,
      runtime: {
        busy: true,
        startedAt: Date.now() - 3000,
        liveStreamingText: "正在输出结论",
        liveWorkLog: [
          { id: "t_1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "c.js" },
        ],
      },
    },
    { flatMainStream: true },
  );
  assert.match(proseRunningToolHtml, /class="gc-live-flat-status worklog-summary-text">正在读取 c\.js<\/span>/);
  assert.ok(!proseRunningToolHtml.includes("shimmer-text"));

  // Settled flat main chat messages: tool-only single-line collapsed summary (zero thinking labels)
  const settledItem = {
    id: "m_settled",
    kind: "member",
    ts: 4000,
    meta: { elapsedMs: 9000 },
    sender: { memberId: "m_mod", role: "moderator", label: "主管理", roleTag: "主管理" },
    text: "最终回复",
    workLog: [
      { id: "th_1", kind: "thinking", state: "done", durationMs: 6000, text: "思考A\n第二行" },
      { id: "t_1", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
      { id: "t_2", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "b.js" },
      { id: "th_2", kind: "thinking", state: "done", text: "思考B" },
      { id: "t_3", kind: "tool", state: "done", toolName: "edit_file", verb: "Edited", target: "c.js" },
    ],
  };
  const settledHtml = sb.renderCollabTimelineItemsHtml({
    chat,
    items: [settledItem],
    members: chat.members,
    memberById: new Map(chat.members.map((m) => [m.id, m])),
    activeBusyMembers: [],
    flatMainStream: true,
  }).html;
  assert.equal((settledHtml.match(/class="worklog-group /g) || []).length, 1, "exactly ONE unified worklog-group per settled turn");
  assert.match(settledHtml, /data-wl-group="chat:c1:m_settled" data-wl-flat="1"/);
  assert.match(settledHtml, /已执行 3 项操作 · 9s/);
  assert.ok(!settledHtml.includes("已思考") && !settledHtml.includes("思考过程"), "settled flat message must not mention thinking");
  assert.ok(!settledHtml.includes("gc-flat-think-group"), "no separate gc-flat-think-group wrapper");
  assert.match(settledHtml, /worklog-group collapsed/);
  assert.match(settledHtml, /data-wl-group-lazy="chat:c1:m_settled"/, "collapsed settled unified group stays lazy until expanded");
  assert.match(settledHtml, /data-icon="chevronRight"/, "retains subtle right chevron");

  // All settled flat summary variants: pure thinking returns ""; mixed/tool-only show tool count only
  assert.equal(sb.renderWorkLogGroup([{ id: "th", kind: "thinking", state: "done", text: "x" }], { groupId: "s1", flat: true }), "");
  assert.equal(sb.renderWorkLogGroup([{ id: "th", kind: "thinking", state: "done", durationMs: 9000, text: "x" }], { groupId: "s2", flat: true, hideDuration: true }), "");
  assert.match(sb.renderWorkLogGroup([{ id: "th", kind: "thinking", state: "done", text: "x" }, { id: "t", kind: "tool", state: "done", toolName: "read_file" }], { groupId: "s3", flat: true }), />已执行 1 项操作</);
  assert.match(sb.renderWorkLogGroup([{ id: "t1", kind: "tool", state: "done", toolName: "read_file" }, { id: "t2", kind: "tool", state: "done", toolName: "edit_file" }], { groupId: "s4", flat: true }), />已执行 2 项操作</);
  assert.match(sb.renderWorkLogGroup([{ id: "t1", kind: "tool", state: "done", durationMs: 4000, toolName: "read_file" }], { groupId: "s5", flat: true, hideDuration: true }), />已执行 1 项操作 · 4s</);

  // Global expandTraces=true expands tool-only entries with zero thinking rows
  sb.state.expandTraces = true;
  const expandedHtml = sb.renderCollabTimelineItemsHtml({
    chat,
    items: [settledItem],
    members: chat.members,
    memberById: new Map(chat.members.map((m) => [m.id, m])),
    activeBusyMembers: [],
    flatMainStream: true,
  }).html;
  assert.match(expandedHtml, /class="worklog-group " data-wl-group="chat:c1:m_settled"/);
  assert.match(expandedHtml, /aria-expanded="true"/);
  const settledEntriesHtml = expandedHtml.slice(expandedHtml.indexOf('<div class="worklog-entries">'));
  const sT1 = settledEntriesHtml.indexOf('data-wl-row="chat:c1:m_settled:t_1"');
  const sT2 = settledEntriesHtml.indexOf('data-wl-row="chat:c1:m_settled:t_2"');
  const sT3 = settledEntriesHtml.indexOf('data-wl-row="chat:c1:m_settled:t_3"');
  assert.ok(sT1 > 0 && sT2 > sT1 && sT3 > sT2, "settled flat tool entries stay in exact order");
  assert.ok(!settledEntriesHtml.includes("gc-flat-thinking") && !settledEntriesHtml.includes("思考A") && !settledEntriesHtml.includes("思考B"));
  sb.state.expandTraces = false;

  // Non-flat drawer path also removes thinking rows & labels; pure thinking live shows non-expandable 思考中…
  const nonFlatWl = sb.renderWorkLogGroup(settledItem.workLog, { groupId: "chat:c1:drawer", flat: false });
  assert.match(nonFlatWl, /调用工具 3 次/);
  assert.ok(!nonFlatWl.includes("思考") && !nonFlatWl.includes("gc-flat-thinking") && !nonFlatWl.includes("thinking-body"));
  assert.equal(sb.renderWorkLogGroup([{ id: "th", kind: "thinking", state: "done", text: "x" }], { groupId: "chat:c1:drawer-pure", flat: false }), "");
  const nonFlatThinkLive = sb.renderLiveMemberBubbleHtml(
    chat,
    { ...mod, runtime: { busy: true, startedAt: Date.now() - 1000, liveWorkLog: [{ id: "th_1", kind: "thinking", state: "running", text: "hidden detail" }] } },
    { idPrefix: "wb-role-live-", flatMainStream: false },
  );
  assert.match(nonFlatThinkLive, /gc-typing-line/);
  assert.match(nonFlatThinkLive, /思考中…/);
  assert.ok(!nonFlatThinkLive.includes("worklog-group") && !nonFlatThinkLive.includes("hidden detail"));
  const nonFlatLive = sb.renderLiveMemberBubbleHtml(chat, mod, { idPrefix: "wb-role-live-", flatMainStream: false });
  assert.ok(nonFlatLive.includes("shimmer-text"), "role drawer live keeps existing shimmer-text");
  assert.ok(!nonFlatLive.includes("第一段分析") && !nonFlatLive.includes("thinking-body"));
});

test("reconcileFlatLiveWorkLog strips thinking entries and keeps only non-thinking tool entries", () => {
  const { sb } = createLivePatchSandbox();

  assert.deepEqual(sb.reconcileFlatLiveWorkLog([], "正在分析需求"), []);
  assert.deepEqual(sb.reconcileFlatLiveWorkLog([{ id: "th_1", kind: "thinking", text: "正在分析" }], "正在分析用户需求并定位文件"), []);
  const resD = sb.reconcileFlatLiveWorkLog(
    [
      { id: "th_1", kind: "thinking", text: "第一段" },
      { id: "tl_1", kind: "tool", toolName: "read_file", target: "a.js" },
      { id: "th_2", kind: "thinking", text: "第二段" },
    ],
    "第一段\n第二段",
  );
  assert.equal(resD.length, 1);
  assert.equal(resD[0].id, "tl_1");
});

test("turn_stream hides group-actions protocol blocks, isolates sub-roles, preserves unified expand state, and patches in-place", () => {
  const { sb, dom } = createLivePatchSandbox();

  // Backend snapshot emits liveThinkingText
  const managerSrc = fs.readFileSync(path.join(ROOT, "src/collab-chat-manager.mjs"), "utf8");
  assert.match(managerSrc, /liveThinkingText:\s*String\(rt\.liveThinkingText \|\| ""\),/);

  // Protocol tail stripping (complete, unclosed, partial opening fence, preserves normal code fences)
  assert.equal(
    sb.stripMainStreamProtocolTail("正文结论\n```group-actions\n[{\"type\":\"handoff\"}]\n```"),
    "正文结论",
  );
  assert.equal(
    sb.stripMainStreamProtocolTail("正文结论\n```group-actions\n[{\"type\":\"han"),
    "正文结论",
  );
  assert.equal(
    sb.stripMainStreamProtocolTail("正文结论\n```group"),
    "正文结论",
  );
  assert.equal(
    sb.stripMainStreamProtocolTail("正文结论\n```master-actions\n[]"),
    "正文结论",
  );
  assert.equal(
    sb.stripMainStreamProtocolTail("示例：\n```js\nconst a = 1;\n```"),
    "示例：\n```js\nconst a = 1;\n```",
  );

  // Live DOM patching & SSE turn_stream flow
  const mod = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    currentTask: "流式输出",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 5000,
      pendingCount: 0,
      lastActivity: "正在思考",
      liveWorkLog: [],
      liveThinkingText: "",
      liveStreamingText: "",
      liveStreamSeq: 0,
    },
  };
  const dev = {
    id: "m_dev",
    role: "dev",
    label: "研发·前端",
    roleTag: "研发",
    runtime: { busy: true, inTurn: true, progress: { percent: 20 } },
  };
  const chat = { id: "c1", members: [mod, dev], timeline: [] };
  sb.state.chats = [chat];

  const makeContainer = (useInlineSlot) => {
    const root = dom.document.createElement("div");
    const pane = dom.document.createElement("div");
    pane.className = "gc-pane";
    pane.setAttribute("data-chat-pane-id", "c1");
    root.appendChild(pane);
    const slotEl = dom.document.createElement("div");
    slotEl.setAttribute("data-live-member-slot", "m_mod");
    if (useInlineSlot) pane.appendChild(slotEl);
    const liveStream = dom.document.createElement("div");
    liveStream.setAttribute("data-live-stream", "");
    pane.appendChild(liveStream);
    return { root, slotEl, liveStream };
  };

  const inline = makeContainer(true);
  sb._visiblePanes = { c1: [{ slotName: "primary", container: inline.root }] };
  sb.updateLiveAreaForSlot("primary", inline.root, { kind: "chat", id: "c1" });
  const proc1 = inline.slotEl.querySelector("[data-live-proc]");
  const head1 = inline.slotEl.querySelector(".gc-live-flat-head");
  const status1 = inline.slotEl.querySelector(".gc-live-flat-status");
  const sep1 = inline.slotEl.querySelector("[data-elapsed-sep]");
  const elapsed1 = inline.slotEl.querySelector("[data-elapsed-member]");
  assert.ok(proc1 && head1 && status1 && sep1 && elapsed1);
  assert.equal(status1.textContent, "思考中…");
  assert.equal(status1.classList.contains("shimmer-text"), true);
  assert.equal(sep1.textContent, "·");
  assert.equal(inline.slotEl.querySelector("[data-live-wl-slot]").innerHTML, "", "wlSlot empty during startup (no duplicate typing line)");
  assert.equal(inline.slotEl.querySelector(".gc-typing-line"), null, "no duplicate typing line");
  assert.equal(inline.slotEl.querySelector(".worklog-group"), null, "no empty worklog-group before entries arrive");

  // Non-moderator sub-role turn_stream MUST be ignored completely
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_dev", seq: 1, reset: true, textDelta: "子角色泄漏" }), false);
  assert.equal(dev.runtime.liveStreamingText || "", "");

  // Simulate 1s elapsed timer overwrite: separator stays untouched
  elapsed1.textContent = "6s";
  assert.equal(sep1.textContent, "·");

  // Moderator turn_stream thinking delta: keeps non-expandable「思考中…」with zero .gc-flat-thinking and no drawer
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 1, reset: true, thinkingDelta: "Let me analyze first" }), true);
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");

  assert.equal(inline.slotEl.querySelector(".worklog-group"), null, "pure thinking must not create worklog-group");
  assert.equal(inline.slotEl.querySelector(".gc-flat-thinking"), null, "pure thinking must not render .gc-flat-thinking");
  assert.equal(status1.textContent, "思考中…", "thinking summary stays concise");
  assert.equal(status1.classList.contains("shimmer-text"), true);
  assert.equal(inline.slotEl.querySelector("[data-live-chev]").classList.contains("hidden"), true, "chevron stays hidden without tool entries");

  // Duplicate / out-of-order seq ignored
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 1, thinkingDelta: "重复" }), false);
  assert.equal(mod.runtime.liveThinkingText, "Let me analyze first");

  // Subsequent thinking delta updates state but skips redundant DOM work & stays non-expandable
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 2, thinkingDelta: " 根因\n再原地 patch" }), true);
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  assert.equal(inline.slotEl.querySelector(".worklog-group"), null);
  assert.equal(inline.slotEl.querySelector(".gc-flat-thinking"), null);
  assert.equal(status1.textContent, "思考中…");

  // Once a tool arrives, head upgrades in-place to unified tool-only worklog-group (default collapsed); explicit expand persists!
  sb.state.workGroupState.set("live:chat:c1:m_mod", true);
  mod.runtime.liveWorkLog = [
    { id: "think_0", kind: "thinking", state: "done", text: "Let me analyze first 根因\n再原地 patch" },
    { id: "tool_1", kind: "tool", state: "running", toolName: "read_file", verb: "Read", target: "src/ui/app.js", diffStats: { added: 5, removed: 2 } },
  ];
  sb.updateLiveAreaForSlot("primary", inline.root, { kind: "chat", id: "c1" });
  const wlGroup = inline.slotEl.querySelector(".worklog-group");
  const sumText = inline.slotEl.querySelector(".worklog-summary-text");
  assert.ok(wlGroup && sumText);
  assert.equal(wlGroup, proc1, "head wrapper upgrades in-place to unified worklog-group");
  assert.equal(inline.slotEl.querySelectorAll(".worklog-group").length, 1, "still exactly ONE unified worklog-group");
  assert.equal(inline.slotEl.querySelectorAll(".worklog-summary-btn").length, 1, "still exactly ONE summary button");
  assert.equal(wlGroup.classList.contains("collapsed"), false, "explicit expand persists when tools interleave");
  assert.equal(inline.slotEl.querySelectorAll(".gc-flat-thinking").length, 0, "zero .gc-flat-thinking in drawer");
  assert.equal(inline.slotEl.querySelectorAll(".wl-row").length, 1, "tool row placed inside same .worklog-entries");
  assert.equal(sumText.textContent, "正在读取 src/ui/app.js", "summary updates to active running tool");
  assert.equal(inline.slotEl.querySelector("[data-live-chev]").classList.contains("hidden"), false, "chevron shown once tool entries exist");
  assert.match(inline.slotEl.querySelector("[data-live-diff-slot]").innerHTML, /\+5\/-2/);

  // Result prose streaming with hidden group-actions tail & zero head teardown
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 3, textDelta: "已完成修复。\n\n```group" }), true);
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  const proseSlot = inline.slotEl.querySelector("[data-live-prose-slot]");
  assert.ok(proseSlot);
  assert.match(proseSlot.innerHTML, /已完成修复。/);
  assert.equal(sumText.classList.contains("shimmer-text"), false, "shimmer stops once visible prose begins");
  assert.ok(!proseSlot.innerHTML.includes("group"), "partial ```group fence must be hidden");
  const writesBeforeProtocolJson = proseSlot.innerHTML;
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 4, textDelta: "-actions\n[{\"type\":\"handoff\"}]\n```" }), true);
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  assert.equal(proseSlot.innerHTML, writesBeforeProtocolJson, "hidden protocol JSON must not trigger visible prose change");

  // User manually collapses back & re-expands via real bindWorkLogInteractions -> persists across updates
  const bindChunk = sliceBetween(appSrc, "function bindWorkLogInteractions(", "// ==================== Retroactive Conversation Trace Loader ====================");
  const realBindSandbox = { state: sb.state, hydrateWorkLogGroupElement() {}, hydrateWorkLogRowElement() {} };
  vm.runInNewContext(bindChunk, realBindSandbox, { filename: "bind-wl.vm.js" });
  let clickCb = null;
  let ariaVal = wlGroup.classList.contains("collapsed") ? "false" : "true";
  const toggleBtnMock = {
    dataset: {},
    getAttribute: (k) => (k === "data-toggle-workgroup" ? "live:chat:c1:m_mod" : ""),
    setAttribute: (k, v) => { if (k === "aria-expanded") ariaVal = v; },
    closest: (sel) => (sel === ".worklog-group" ? wlGroup : null),
    addEventListener: (ev, fn) => { if (ev === "click") clickCb = fn; },
  };
  realBindSandbox.bindWorkLogInteractions({ querySelectorAll: (sel) => (sel === "[data-toggle-workgroup]" ? [toggleBtnMock] : []) });
  assert.equal(typeof clickCb, "function");
  assert.equal(wlGroup.classList.contains("collapsed"), false, "starts expanded from explicit reopen");
  clickCb(); // collapse
  assert.equal(wlGroup.classList.contains("collapsed"), true, "click collapses drawer");
  assert.equal(ariaVal, "false");
  assert.equal(sb.state.workGroupState.get("live:chat:c1:m_mod"), false);
  sb.updateLiveAreaForSlot("primary", inline.root, { kind: "chat", id: "c1" });
  assert.equal(wlGroup.classList.contains("collapsed"), true, "manual re-collapse persists");
  clickCb(); // re-expand
  assert.equal(wlGroup.classList.contains("collapsed"), false, "click re-expands drawer");
  assert.equal(ariaVal, "true");
  assert.equal(sb.state.workGroupState.get("live:chat:c1:m_mod"), true);

  // Sync liveKey after turn_stream fast path, then unrelated sub-role progress update must NOT invalidate moderator live key
  sb.updateLiveAreaForSlot("primary", inline.root, { kind: "chat", id: "c1" });
  const prevKey = sb.state.liveRenderKeys.primary;
  dev.runtime.progress.percent = 80;
  sb.updateLiveAreaForSlot("primary", inline.root, { kind: "chat", id: "c1" });
  assert.equal(sb.state.liveRenderKeys.primary, prevKey, "sub-role progress must not bust moderator liveKey");

  // Exact same head/status/sep/elapsed DOM instances throughout entire turn
  assert.equal(inline.slotEl.querySelector(".gc-live-flat-head"), head1);
  assert.equal(inline.slotEl.querySelector(".gc-live-flat-status"), status1);
  assert.equal(inline.slotEl.querySelector("[data-elapsed-sep]"), sep1);
  assert.equal(inline.slotEl.querySelector("[data-elapsed-member]"), elapsed1);

  // Hand off manual open state to settled message & clear stream buffers
  const persisted = {
    id: "msg_final",
    kind: "member",
    workLog: [
      { id: "think_0", kind: "thinking", state: "done", text: "先分析根因\n再原地 patch" },
      { id: "tool_1", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "src/ui/app.js" },
    ],
  };
  sb.transferLiveFlatThinkState(chat, "m_mod", persisted);
  assert.equal(sb.state.workGroupState.get("chat:c1:msg_final"), true);
  sb.clearFlatStreamBuffer(chat, "m_mod");
  assert.equal(mod.runtime.liveStreamingText, "");
  assert.equal(mod.runtime.liveThinkingText, "");
  assert.equal(mod.runtime.liveStreamSeq, 0);

  // Trailing liveStream fallback path also patches in place (pure thinking stays non-expandable 思考中…)
  mod.runtime.busy = true;
  mod.runtime.liveThinkingText = "兜底思考";
  mod.runtime.liveWorkLog = [];
  const fallback = makeContainer(false);
  sb.state.liveRenderKeys.fallback = "";
  sb.updateLiveAreaForSlot("fallback", fallback.root, { kind: "chat", id: "c1" });
  const fbHead = fallback.liveStream.querySelector(".gc-live-flat-head");
  assert.equal(fallback.liveStream.querySelector(".gc-flat-thinking"), null);
  assert.equal(fallback.liveStream.querySelector(".gc-live-flat-status").textContent, "思考中…");
  mod.runtime.liveThinkingText = "兜底思考（继续）";
  sb.updateLiveAreaForSlot("fallback", fallback.root, { kind: "chat", id: "c1" });
  assert.equal(fallback.liveStream.querySelector(".gc-live-flat-head"), fbHead, "fallback liveStream head must not rebuild");
  assert.equal(fallback.liveStream.querySelector(".gc-flat-thinking"), null);

  // Desktop & mobile CSS contracts
  assert.ok(!stylesCss.includes(".gc-flat-think-group"), "dead .gc-flat-think-group CSS removed");
  assert.ok(!stylesCss.includes(".gc-flat-wl-flow"), "dead .gc-flat-wl-flow CSS removed");
  assert.ok(!mobileCss.includes(".gc-flat-think-head"), "dead mobile .gc-flat-think-head CSS removed");
  assert.match(stylesCss, /\.gc-main-flat \.gc-live-flat-sep\s*\{/);
  assert.match(stylesCss, /\.gc-main-flat \.gc-live-flat-toggle\.hidden,/);
  assert.match(stylesCss, /\.gc-main-flat \.gc-live-flat-prose:empty\s*\{\s*display:\s*none;\s*\}/);
  assert.match(stylesCss, /\.gc-main-flat \.gc-live-flat-elapsed\s*\{[^}]*font-variant-numeric:\s*tabular-nums;/s);
  assert.match(mobileCss, /\.gc-main-flat \.gc-live-flat-prose\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);
});

test("manual expand state on unified worklog-group survives busy:false before message_appended race, repeated idle ticks, and expires cleanly across turns", () => {
  const { sb, dom } = createLivePatchSandbox();
  const mod = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 4000,
      pendingCount: 0,
      lastActivity: "正在思考",
      liveWorkLog: [
        { id: "think_0", kind: "thinking", state: "running", text: "分析竞态问题" },
        { id: "tool_0", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
      ],
      liveThinkingText: "分析竞态问题",
      liveStreamingText: "结论",
      liveStreamSeq: 2,
    },
  };
  const chat = { id: "c1", members: [mod], timeline: [] };
  sb.state.chats = [chat];

  const root = dom.document.createElement("div");
  const pane = dom.document.createElement("div");
  pane.className = "gc-pane";
  pane.setAttribute("data-chat-pane-id", "c1");
  root.appendChild(pane);
  const slotEl = dom.document.createElement("div");
  slotEl.setAttribute("data-live-member-slot", "m_mod");
  pane.appendChild(slotEl);
  const liveStream = dom.document.createElement("div");
  liveStream.setAttribute("data-live-stream", "");
  pane.appendChild(liveStream);
  sb._visiblePanes = { c1: [{ slotName: "primary", container: root }] };

  // 0. Untouched default-collapsed live turn STAYS COLLAPSED on settle; pure thinking returns ""
  sb.state.workGroupState.delete("live:chat:c1:m_mod");
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  assert.equal(slotEl.querySelector(".worklog-group")?.classList?.contains("collapsed"), true, "untouched live turn renders collapsed");
  mod.runtime.busy = false;
  mod.runtime.inTurn = false;
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  const pureThinkingMsg = {
    id: "msg_pure_think",
    kind: "member",
    workLog: [{ id: "think_0", kind: "thinking", state: "done", text: "默认折叠后落盘仍收起" }],
  };
  sb.transferLiveFlatThinkState(chat, "m_mod", pureThinkingMsg);
  assert.equal(sb.state.workGroupState.has("chat:c1:msg_pure_think"), false, "pure thinking must NOT transfer open state");
  assert.equal(sb.renderWorkLogGroup(pureThinkingMsg.workLog, { groupId: "chat:c1:msg_pure_think", flat: true, compactDefault: !sb.state.expandTraces }), "");
  const autoSettledMsg = {
    id: "msg_autocollapse",
    kind: "member",
    workLog: [
      { id: "think_0", kind: "thinking", state: "done", text: "默认折叠后落盘仍收起" },
      { id: "tool_0", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
    ],
  };
  sb.transferLiveFlatThinkState(chat, "m_mod", autoSettledMsg);
  assert.equal(sb.state.workGroupState.has("chat:c1:msg_autocollapse"), false, "default-collapsed live turn must NOT force settled message open");
  const autoSettledHtml = sb.renderWorkLogGroup(autoSettledMsg.workLog, { groupId: "chat:c1:msg_autocollapse", flat: true, compactDefault: !sb.state.expandTraces });
  assert.match(autoSettledHtml, /class="worklog-group collapsed"/);

  // Check backend fast-emit & Codex pure-delta contracts
  const mgrSrc = fs.readFileSync(path.join(ROOT, "src/collab-chat-manager.mjs"), "utf8");
  const provSrc = fs.readFileSync(path.join(ROOT, "src/provider-adapter.mjs"), "utf8");
  assert.match(mgrSrc, /thinkingChanged\s*=\s*nextThinkCount !== prevThinkCount \|\| nextThinkLen !== prevThinkLen/);
  assert.match(mgrSrc, /if\s*\(\s*planStepsChanged \|\|\s*thinkingChanged \|\|/s);
  assert.match(provSrc, /if\s*\(\(prog \|\| deltaAcc\.hasPendingDelta\(\)\) && typeof onProgress === "function"\)/);

  // Restore busy for explicit manual open race check below
  mod.runtime.busy = true;
  mod.runtime.inTurn = true;
  sb.state.liveRenderKeys.primary = "";

  // 1. User explicitly re-opens unified live worklog-group
  sb.state.workGroupState.set("live:chat:c1:m_mod", true);
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  assert.equal(slotEl.querySelector(".worklog-group")?.classList?.contains("collapsed"), false);

  // 2. member_progress({ busy: false }) arrives FIRST (before message_appended)
  mod.runtime.busy = false;
  mod.runtime.inTurn = false;
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  assert.equal(sb.state.workGroupState.has("live:chat:c1:m_mod"), false, "live group key cleaned on idle");

  // Repeated idle updateLiveAreaForSlot must NOT clobber stashed open flag
  sb.state.liveRenderKeys.primary = "";
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });

  // 3. ~120ms later message_appended arrives -> transfers stashed open state to settled unified group!
  const settledMsg = {
    id: "msg_race",
    kind: "member",
    workLog: [
      { id: "think_0", kind: "thinking", state: "done", text: "分析竞态问题" },
      { id: "tool_0", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "a.js" },
    ],
  };
  sb.transferLiveFlatThinkState(chat, "m_mod", settledMsg);
  assert.equal(sb.state.workGroupState.get("chat:c1:msg_race"), true, "settled unified group must stay expanded after busy:false -> message_appended");
  const settledHtml = sb.renderWorkLogGroup(settledMsg.workLog, { groupId: "chat:c1:msg_race", flat: true });
  assert.match(settledHtml, /class="worklog-group " data-wl-group="chat:c1:msg_race"/);
  assert.match(settledHtml, /aria-expanded="true"/);

  // Single-use: a second message_appended must NOT inherit the prior turn's stash
  const secondMsg = {
    id: "msg_next",
    kind: "member",
    workLog: [{ id: "think_0", kind: "thinking", state: "done", text: "下一轮思考" }],
  };
  sb.transferLiveFlatThinkState(chat, "m_mod", secondMsg);
  assert.equal(sb.state.workGroupState.has("chat:c1:msg_next"), false, "stash must not leak to later messages");

  // 4. Cross-turn safety: new turn turn_stream(reset:true) clears any unconsumed stash
  sb.state.workGroupState.set("live:chat:c1:m_mod", true);
  mod.runtime.busy = true;
  mod.runtime.inTurn = true;
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  mod.runtime.busy = false;
  mod.runtime.inTurn = false;
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  mod.runtime.busy = true;
  mod.runtime.inTurn = true;
  sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 1, reset: true, thinkingDelta: "新一轮" });
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.transferLiveFlatThinkState(chat, "m_mod", {
    id: "msg_after_reset",
    kind: "member",
    workLog: [{ id: "think_0", kind: "thinking", state: "done", text: "新一轮" }],
  });
  assert.equal(sb.state.workGroupState.has("chat:c1:msg_after_reset"), false, "reset:true must clear unconsumed stash");

  // 5. TTL guard: expired stash (>30s) is ignored
  sb.state.workGroupState.set("live:chat:c1:m_mod", true);
  mod.runtime.busy = false;
  mod.runtime.inTurn = false;
  sb.state.liveRenderKeys.primary = "";
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  const realNow = Date.now;
  try {
    sb.Date.now = () => realNow() + 60_000;
    sb.transferLiveFlatThinkState(chat, "m_mod", {
      id: "msg_expired",
      kind: "member",
      workLog: [{ id: "think_0", kind: "thinking", state: "done", text: "过期思考" }],
    });
    assert.equal(sb.state.workGroupState.has("chat:c1:msg_expired"), false, "expired stash must not transfer");
  } finally {
    sb.Date.now = realNow;
  }
});

test("handleSseTurnStreamEvent blocks cold-start and mid-stream seq gaps to prevent group-actions tail leakage, then recovers on snapshot", () => {
  const { sb, dom } = createLivePatchSandbox();
  const hydrateCalls = [];
  sb.ensureChatHydrated = (cid, opts) => {
    hydrateCalls.push({ cid, opts });
    return Promise.resolve(null);
  };

  const mod = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 5000,
      pendingCount: 0,
      lastActivity: "正在输出",
      liveWorkLog: [],
      liveThinkingText: "",
      liveStreamingText: "",
      liveStreamSeq: 0,
    },
  };
  const chat = { id: "c1", members: [mod], timeline: [] };
  sb.state.chats = [chat];

  const root = dom.document.createElement("div");
  const pane = dom.document.createElement("div");
  pane.className = "gc-pane";
  pane.setAttribute("data-chat-pane-id", "c1");
  root.appendChild(pane);
  const slotEl = dom.document.createElement("div");
  slotEl.setAttribute("data-live-member-slot", "m_mod");
  pane.appendChild(slotEl);
  const liveStream = dom.document.createElement("div");
  liveStream.setAttribute("data-live-stream", "");
  pane.appendChild(liveStream);
  sb._visiblePanes = { c1: [{ slotName: "primary", container: root }] };
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });

  // 1. Exact screenshot regression: cold start (liveStreamSeq=0) receives mid-stream tail whose ```group-actions fence was dropped
  const tailFragment = '/src/models/index.js。\n\n【目标】完成渲染修复"}]}\n```';
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 15,
      seq: 15,
      reset: false,
      textDelta: tailFragment,
    }),
    false,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");

  assert.equal(mod.runtime._streamGapped, true);
  assert.equal(mod.runtime.liveStreamSeq, 0, "must not advance liveStreamSeq past missing prefix");
  assert.equal(mod.runtime.liveStreamingText, "", "must not concatenate orphan tail fragment");
  assert.equal(hydrateCalls.length, 1);
  assert.equal(hydrateCalls[0].cid, "c1");
  assert.equal(hydrateCalls[0].opts?.force, true);
  const proseBeforeSnap = slotEl.querySelector("[data-live-prose-slot]")?.innerHTML || "";
  assert.ok(!proseBeforeSnap.includes("/src/models/index.js"), "tail fragment must not leak into DOM prose");
  assert.ok(!proseBeforeSnap.includes("actions"), "JSON fragment must not leak into DOM prose");

  // Subsequent frame while still gapped stays blocked and never pollutes prose
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 16,
      seq: 16,
      reset: false,
      textDelta: "更多尾块",
    }),
    false,
  );
  assert.equal(mod.runtime.liveStreamingText, "");
  assert.equal(mod.runtime.liveStreamSeq, 0);
  assert.equal(hydrateCalls.length, 2);

  // Authoritative snapshot arrives -> clears gap, renders ONLY normal prose, hides ```group-actions completely
  const fullPrefix =
    '已分派修复任务。\n\n```group-actions\n{"actions":[{"type":"handoff","target":"前端","path":"mbti-server';
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 1,
      seq: 15,
      textDelta: "",
      thinkingDelta: "",
      accumulatedText: fullPrefix + '/src/models/index.js。\n\n【目标】',
      accumulatedThinking: "完整思考快照",
      activity: "输出中",
      reset: true,
      snapshot: true,
    }),
    true,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");

  assert.equal(mod.runtime._streamGapped, false);
  assert.equal(mod.runtime.liveStreamSeq, 15);
  assert.equal(mod.runtime.liveThinkingText, "完整思考快照");
  const proseAfterSnap = slotEl.querySelector("[data-live-prose-slot]")?.innerHTML || "";
  assert.match(proseAfterSnap, /已分派修复任务。/);
  assert.ok(!proseAfterSnap.includes("group-actions"), "group-actions block must stay hidden");
  assert.ok(!proseAfterSnap.includes("/src/models/index.js"), "protocol JSON path must stay hidden");

  // Stale snapshot while NOT gapped (seq <= prevSeq) must be ignored without rolling back
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 1,
      seq: 15,
      textDelta: "",
      thinkingDelta: "",
      accumulatedText: "过期旧快照",
      accumulatedThinking: "过期思考",
      reset: true,
      snapshot: true,
    }),
    false,
  );
  assert.equal(mod.runtime.liveThinkingText, "完整思考快照");
  assert.ok(mod.runtime.liveStreamingText.startsWith("已分派修复任务。"));

  // Next contiguous seq=16 delta continues cleanly with protocol block still hidden
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 16,
      seq: 16,
      reset: false,
      textDelta: '完成渲染修复"}]}\n```',
    }),
    true,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  assert.equal(mod.runtime.liveStreamSeq, 16);
  const proseAfter16 = slotEl.querySelector("[data-live-prose-slot]")?.innerHTML || "";
  assert.match(proseAfter16, /已分派修复任务。/);
  assert.ok(!proseAfter16.includes("/src/models/index.js"));
  assert.ok(!proseAfter16.includes("完成渲染修复"));

  // 2. Mid-stream backpressure drop scenario: seq=1 ok, then seq=3 (firstSeq=3) skips seq=2
  sb.clearFlatStreamBuffer(chat, "m_mod");
  assert.equal(mod.runtime._streamGapped, false);
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 1,
      seq: 1,
      reset: true,
      textDelta: "前半段正常输出。",
    }),
    true,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");

  const hydratesBeforeDrop = hydrateCalls.length;
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      firstSeq: 3,
      seq: 3,
      reset: false,
      textDelta: '/src/models/index.js"}]}\n```',
    }),
    false,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");

  assert.equal(mod.runtime._streamGapped, true);
  assert.equal(mod.runtime.liveStreamSeq, 1, "must stay pinned at seq=1 on gap");
  assert.equal(mod.runtime.liveStreamingText, "前半段正常输出。", "must not append dropped-frame tail");
  assert.equal(hydrateCalls.length, hydratesBeforeDrop + 1);
  const proseAfterDrop = slotEl.querySelector("[data-live-prose-slot]")?.innerHTML || "";
  assert.match(proseAfterDrop, /前半段正常输出。/);
  assert.ok(!proseAfterDrop.includes("/src/models/index.js"));

  // clearFlatStreamBuffer clears _streamGapped
  sb.clearFlatStreamBuffer(chat, "m_mod");
  assert.equal(mod.runtime._streamGapped, false);
  assert.equal(mod.runtime.liveStreamSeq, 0);
  assert.equal(mod.runtime.liveStreamingText, "");
});

test("QA P1 #1: cross-turn startedAt advance resets Turn 1 stale buffers via member_progress or direct turn_stream snapshot", () => {
  const { sb, dom } = createLivePatchSandbox();
  const progressChunk = sliceBetween(
    appSrc,
    "function handleSseMemberProgressEvent(",
    "function handleSseMessageAppendedEvent(",
  );
  sb.getWorkbenchModules = () => ({ applyMemberProgress });
  sb.patchSingleCollabSidebarRow = () => true;
  sb.syncTopbarMembersPill = () => {};
  sb.syncFailedMessageRetryButtons = () => {};
  vm.runInContext(progressChunk, sb, { filename: "member-progress.vm.js" });

  const mod = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: 1000,
      pendingCount: 0,
      lastActivity: "第一轮输出中",
      liveWorkLog: [],
      liveThinkingText: "TURN1_THINK",
      liveStreamingText: "TURN1_STALE",
      liveStreamSeq: 10,
      _streamGapped: true,
    },
  };
  const chat = { id: "c1", busy: true, busyCount: 1, members: [mod], timeline: [] };
  sb.state.chats = [chat];

  const root = dom.document.createElement("div");
  const pane = dom.document.createElement("div");
  pane.className = "gc-pane";
  pane.setAttribute("data-chat-pane-id", "c1");
  root.appendChild(pane);
  const slotEl = dom.document.createElement("div");
  slotEl.setAttribute("data-live-member-slot", "m_mod");
  pane.appendChild(slotEl);
  const liveStream = dom.document.createElement("div");
  liveStream.setAttribute("data-live-stream", "");
  pane.appendChild(liveStream);
  sb._visiblePanes = { c1: [{ slotName: "primary", container: root }] };
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });

  // Path A: member_progress(startedAt: 2000) arrives first (missed idle), then Turn 2 snapshot(seq=3) + seq=4
  assert.equal(
    sb.handleSseMemberProgressEvent({
      chatId: "c1",
      memberId: "m_mod",
      busy: true,
      inTurn: true,
      startedAt: 2000,
      activity: "第二轮开始",
    }),
    true,
  );
  assert.equal(mod.runtime.startedAt, 2000);
  assert.equal(mod.runtime.liveStreamingText, "");
  assert.equal(mod.runtime.liveThinkingText, "");
  assert.equal(mod.runtime.liveStreamSeq, 0);
  assert.equal(mod.runtime._streamGapped, false);

  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      startedAt: 2000,
      firstSeq: 1,
      seq: 3,
      textDelta: "",
      thinkingDelta: "",
      accumulatedText: "Turn 2 正文\n\n```group-actions\n{",
      accumulatedThinking: "Turn 2 思考",
      reset: true,
      snapshot: true,
    }),
    true,
  );
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      startedAt: 2000,
      firstSeq: 4,
      seq: 4,
      reset: false,
      textDelta: '"actions":[{"type":"handoff"}]}\n```',
    }),
    true,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  const proseA = slotEl.querySelector("[data-live-prose-slot]")?.innerHTML || "";
  assert.match(proseA, /Turn 2 正文/);
  assert.ok(!proseA.includes("TURN1_STALE"), "Turn 1 stale text must be cleared");
  assert.ok(!proseA.includes("group-actions") && !proseA.includes("handoff"), "protocol JSON must not leak");

  // Stale Turn 1 delta arriving after Turn 2 started must be ignored
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      startedAt: 1000,
      firstSeq: 11,
      seq: 11,
      reset: false,
      textDelta: "LATE_TURN1",
    }),
    false,
  );
  assert.ok(!mod.runtime.liveStreamingText.includes("LATE_TURN1"));

  // Path B: NO member_progress before Turn 2 — Turn 1(startedAt:1000, seq:10) receives Turn 2 snapshot(startedAt:2000, seq:3) directly
  mod.runtime.startedAt = 1000;
  mod.runtime.liveStreamSeq = 10;
  mod.runtime.liveStreamingText = "TURN1_STALE";
  mod.runtime.liveThinkingText = "TURN1_THINK";
  mod.runtime._streamGapped = false;

  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      startedAt: 2000,
      firstSeq: 1,
      seq: 3,
      textDelta: "",
      thinkingDelta: "",
      accumulatedText: "Turn 2 直达正文\n\n```group-actions\n{",
      accumulatedThinking: "Turn 2 直达思考",
      reset: true,
      snapshot: true,
    }),
    true,
  );
  assert.equal(
    sb.handleSseTurnStreamEvent({
      chatId: "c1",
      memberId: "m_mod",
      startedAt: 2000,
      firstSeq: 4,
      seq: 4,
      reset: false,
      textDelta: '"actions":[{"type":"invite_role"}]}\n```',
    }),
    true,
  );
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  assert.equal(mod.runtime.startedAt, 2000);
  assert.equal(mod.runtime.liveStreamSeq, 4);
  assert.equal(mod.runtime.liveThinkingText, "Turn 2 直达思考");
  assert.equal(mod.runtime._streamGapped, false);
  const proseB = slotEl.querySelector("[data-live-prose-slot]")?.innerHTML || "";
  assert.match(proseB, /Turn 2 直达正文/);
  assert.ok(!proseB.includes("TURN1_STALE"));
  assert.ok(!proseB.includes("group-actions") && !proseB.includes("invite_role"));

  // Path C: handleSseMemberProgressEvent fallback (without WorkbenchModules) also clears Turn 1 buffers on startedAt advance
  sb.getWorkbenchModules = () => null;
  mod.runtime.startedAt = 2000;
  mod.runtime.liveStreamSeq = 12;
  mod.runtime.liveStreamingText = "TURN2_STALE";
  mod.runtime.liveThinkingText = "TURN2_THINK";
  mod.runtime._streamGapped = true;
  assert.equal(
    sb.handleSseMemberProgressEvent({
      chatId: "c1",
      memberId: "m_mod",
      busy: true,
      startedAt: 3000,
    }),
    true,
  );
  assert.equal(mod.runtime.startedAt, 3000);
  assert.equal(mod.runtime.liveStreamingText, "");
  assert.equal(mod.runtime.liveThinkingText, "");
  assert.equal(mod.runtime.liveStreamSeq, 0);
  assert.equal(mod.runtime._streamGapped, false);
});

test("QA P2 regressions: mobile chevron/desktop flex specificity, whitespace-only thinking filtered, and diffSlot keeps Review binding across turn_stream deltas", () => {
  // 1. CSS specificity overrides
  assert.match(
    mobileCss,
    /\.gc-main-flat \.gc-live-flat-head \.gc-live-flat-toggle\.worklog-summary-btn\.is-flat \.wl-chevron,\s*\.gc-main-flat \.gc-live-flat-head \.gc-live-flat-toggle \.wl-chevron\s*\{\s*margin-top:\s*0;\s*\}/,
  );
  assert.match(
    stylesCss,
    /\.gc-main-flat \.gc-live-flat-head \.gc-live-flat-toggle \.gc-live-flat-status\s*\{[^}]*flex:\s*0 1 auto;/s,
  );

  // 2. Whitespace-only thinking entries must NOT produce expandable empty drawer
  const { sb, dom } = createLivePatchSandbox();
  assert.equal(sb.reconcileFlatLiveWorkLog([{ id: "th_ws", kind: "thinking", state: "running", text: "   \n  " }], "").length, 0);
  assert.equal(sb.reconcileFlatLiveWorkLog([{ id: "th_ws", kind: "thinking", state: "running", text: "   \n  " }], "   \n ").length, 0);

  const wsMod = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    runtime: {
      busy: true,
      inTurn: true,
      startedAt: Date.now() - 3000,
      liveWorkLog: [{ id: "th_ws", kind: "thinking", state: "running", text: "   \n  " }],
      liveThinkingText: "  \n ",
      liveStreamingText: "",
      liveStreamSeq: 0,
    },
  };
  const chat = { id: "c1", members: [wsMod], timeline: [] };
  sb.state.chats = [chat];

  const wsHtml = sb.renderLiveMemberBubbleHtml(chat, wsMod, { flatMainStream: true });
  assert.ok(!wsHtml.includes("worklog-group"), "whitespace-only thinking must not render .worklog-group");
  assert.ok(!wsHtml.includes("data-toggle-workgroup"), "whitespace-only thinking must not be expandable");
  assert.match(wsHtml, /<span class="gc-live-flat-chev hidden" data-live-chev/);
  assert.match(wsHtml, /<div class="gc-live-wl-slot" data-live-wl-slot><\/div>/);

  // Patching from empty/real into whitespace-only thinking stays non-expandable
  const root = dom.document.createElement("div");
  const pane = dom.document.createElement("div");
  pane.className = "gc-pane";
  pane.setAttribute("data-chat-pane-id", "c1");
  root.appendChild(pane);
  const slotEl = dom.document.createElement("div");
  slotEl.setAttribute("data-live-member-slot", "m_mod");
  pane.appendChild(slotEl);
  sb._visiblePanes = { c1: [{ slotName: "primary", container: root }] };
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  const liveEl = slotEl.querySelector("#gc-live-m_mod");
  assert.ok(liveEl);
  assert.equal(slotEl.querySelector(".worklog-group"), null);
  assert.equal(slotEl.querySelector("[data-live-chev]").classList.contains("hidden"), true);

  // 3. diffSlot signature gate preserves is-clickable & click listener across unchanged deltas and rebinds on change
  const reviewOpens = [];
  const bindLinksChunk = sliceBetween(appSrc, "function bindWorkbenchChatLinks(", "function bindCollabMemberDrawer(");
  const linkCtx = { window: { AgentWorkbench: { openReview: (cid) => reviewOpens.push(cid), openFile() {}, openUrl() {} } } };
  vm.runInNewContext(bindLinksChunk, linkCtx, { filename: "bind-links.vm.js" });
  let bindCalls = 0;
  sb.bindWorkbenchChatLinks = (rootEl, cid) => {
    bindCalls++;
    const orig = rootEl.querySelectorAll.bind(rootEl);
    rootEl.querySelectorAll = (sel) =>
      orig(sel).map((el) => {
        if (!el._clickListeners) el._clickListeners = [];
        el.addEventListener = (ev, fn) => { if (ev === "click") el._clickListeners.push(fn); };
        return el;
      });
    try {
      linkCtx.bindWorkbenchChatLinks(rootEl, cid);
    } finally {
      delete rootEl.querySelectorAll;
    }
  };

  wsMod.runtime.liveWorkLog = [
    { id: "th_1", kind: "thinking", state: "running", text: "分析中" },
    { id: "tl_1", kind: "tool", state: "done", toolName: "edit_file", verb: "Edited", target: "src/ui/app.js", diffStats: { added: 5, removed: 2 } },
  ];
  wsMod.runtime.liveThinkingText = "分析中";
  sb.state.liveRenderKeys.primary = "";
  sb.updateLiveAreaForSlot("primary", root, { kind: "chat", id: "c1" });
  const diffSlot = slotEl.querySelector("[data-live-diff-slot]");
  assert.equal(diffSlot.getAttribute("data-diff-sig"), "5/2");
  const initialStatEl = diffSlot.querySelector(".diff-stat");
  assert.ok(initialStatEl);
  sb.bindWorkbenchChatLinks(diffSlot, "c1");
  assert.equal(initialStatEl.classList.contains("is-clickable"), true);
  assert.equal(initialStatEl.dataset.boundWbLink, "1");
  const bindsAfterInit = bindCalls;

  // Subsequent turn_stream thinking delta (same 5/2 diff): diffSlot DOM node & listener MUST stay intact
  assert.equal(sb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_mod", seq: 1, reset: true, thinkingDelta: "分析中，继续定位" }), true);
  sb.cancelFlatStreamFlush("c1", "m_mod");
  sb.flushFlatMainStreamForChat("c1", "m_mod");
  assert.equal(diffSlot.querySelector(".diff-stat"), initialStatEl, "unchanged diff must not rewrite diffSlot DOM");
  assert.equal(initialStatEl.classList.contains("is-clickable"), true);
  assert.equal(initialStatEl.dataset.boundWbLink, "1");
  assert.equal(bindCalls, bindsAfterInit);
  initialStatEl._clickListeners[0]({ stopPropagation() {} });
  assert.deepEqual(reviewOpens, ["c1"]);

  // Diff actually changes (5/2 -> 8/3): diffSlot updates AND automatically rebinds bindWorkbenchChatLinks
  wsMod.runtime.liveWorkLog[1] = { ...wsMod.runtime.liveWorkLog[1], diffStats: { added: 8, removed: 3 } };
  sb.patchFlatLiveMemberElement(liveEl, root, chat, wsMod, { isParallel: false });
  assert.equal(diffSlot.getAttribute("data-diff-sig"), "8/3");
  const nextStatEl = diffSlot.querySelector(".diff-stat");
  assert.notEqual(nextStatEl, initialStatEl);
  assert.equal(bindCalls, bindsAfterInit + 1, "changed diff must rebind workbench links on diffSlot");
  assert.equal(nextStatEl.classList.contains("is-clickable"), true);
  assert.equal(nextStatEl.dataset.boundWbLink, "1");
  nextStatEl._clickListeners[0]({ stopPropagation() {} });
  assert.deepEqual(reviewOpens, ["c1", "c1"]);
});

test("single-role flat stream renders worker messages flat, accepts turn_stream only while viewed, and never leaks to main chat", () => {
  const sb = createFlatRenderSandbox();
  const chat = makeChat();
  const memberById = new Map(chat.members.map((m) => [m.id, m]));

  // Non-moderator message with flatMainStream: true uses flat layout (.gc-bubble-worker.is-flat + .gc-flat-meta-bar.is-member)
  const workerFlat = sb.renderCollabTimelineItemsHtml({
    chat,
    items: [
      {
        id: "w1",
        kind: "member",
        ts: 3500,
        sender: { memberId: "m_dev", role: "dev", label: "研发·前端", roleTag: "研发" },
        text: "w".repeat(900),
        workLog: [{ id: "wt1", kind: "tool", state: "done", toolName: "read_file", verb: "Read", target: "workbench.js" }],
        actions: [{ type: "invite_role", ok: true, memberId: "m_qa", label: "拉入", summary: "测试" }],
      },
    ],
    members: chat.members,
    memberById,
    inRoleDrawer: true,
    msgIdPrefix: "wb-role-msg-",
    flatMainStream: true,
  });
  assert.ok(!workerFlat.html.includes("gc-avatar"), "flat single-role must omit avatars");
  assert.ok(!workerFlat.html.includes("gc-msg-head"), "flat single-role must omit persistent headers");
  assert.ok(!workerFlat.html.includes("gc-prose-wrap"), "flat single-role must expand prose directly");
  assert.ok(workerFlat.html.includes("w".repeat(900)), "full worker text rendered");
  assert.match(workerFlat.html, /gc-bubble gc-bubble-member gc-bubble-worker is-flat/);
  assert.match(workerFlat.html, /gc-flat-meta-bar is-member/);
  assert.match(workerFlat.html, /data-wl-flat="1"/);
  assert.match(workerFlat.html, /action-strip-flat/);

  // Live sub-role turn_stream routes exclusively to workbench single-role flush, never main chat
  const { sb: liveSb, dom } = createLivePatchSandbox();
  const dev = {
    id: "m_dev",
    role: "dev",
    label: "研发·前端",
    roleTag: "研发",
    runtime: { busy: true, inTurn: true, startedAt: Date.now() - 2000, liveWorkLog: [], liveStreamingText: "", liveThinkingText: "", liveStreamSeq: 0 },
  };
  const mod = {
    id: "m_mod",
    role: "moderator",
    label: "主管理",
    roleTag: "主管理",
    runtime: { busy: false, inTurn: false, liveWorkLog: [] },
  };
  liveSb.state.chats = [{ id: "c1", members: [mod, dev], timeline: [] }];
  const mainPane = dom.document.createElement("div");
  mainPane.innerHTML = `<div class="gc-pane" data-chat-pane-id="c1"><div data-live-stream></div></div>`;
  liveSb._visiblePanes = { c1: [{ slotName: "primary", container: mainPane }] };
  const flushedCalls = [];
  let viewingSingle = false;
  liveSb.window.AgentWorkbench = {
    isViewingSingleRole: (cid, mid) => viewingSingle && cid === "c1" && mid === "m_dev",
    flushRoleStream: (cid, mid, opts) => { flushedCalls.push({ cid, mid, opts }); return true; },
  };

  // Closed or All-roles mode: sub-role turn_stream is dropped
  assert.equal(liveSb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_dev", seq: 1, reset: true, textDelta: "忽略" }), false);
  assert.equal(dev.runtime.liveStreamingText, "");
  assert.equal(flushedCalls.length, 0);

  // Viewing exact single role: delta accepted, flushed to workbench only, main chat untouched
  viewingSingle = true;
  assert.equal(liveSb.handleSseTurnStreamEvent({ chatId: "c1", memberId: "m_dev", seq: 1, reset: true, thinkingDelta: "分析单角色流", textDelta: "单角色输出中" }), true);
  assert.equal(dev.runtime.liveThinkingText, "分析单角色流");
  assert.equal(dev.runtime.liveStreamingText, "单角色输出中");
  assert.equal(liveSb.flushFlatMainStreamForChat("c1", "m_dev", { patchProse: true }), true);
  assert.equal(flushedCalls.length, 1);
  assert.deepEqual({ cid: flushedCalls[0].cid, mid: flushedCalls[0].mid, patchProse: flushedCalls[0].opts.patchProse }, { cid: "c1", mid: "m_dev", patchProse: true });
  assert.equal(mainPane.querySelector("[data-live-stream]").innerHTML, "", "main chat live area stays empty");

  // Styles guard: .gc-bubble-worker.is-flat and .gc-flat-meta-bar.is-member covered
  assert.match(stylesCss, /\.gc-main-flat \.gc-bubble-moderator\.is-flat,\s*\.gc-main-flat \.gc-bubble-worker\.is-flat,\s*\.gc-main-flat \.gc-bubble-member\.is-flat/);
  assert.match(stylesCss, /\.gc-main-flat \.gc-flat-meta-bar\.is-moderator,\s*\.gc-main-flat \.gc-flat-meta-bar\.is-member/);
});
