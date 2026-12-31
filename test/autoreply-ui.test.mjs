import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { patchKeyedList } from "../src/ui/modules/dom-patcher.js";
import { CORE_JS_FILES } from "../src/transport/ui-asset-bundler.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

const AR_HELPERS_SRC = readUi("modules/autoreply-helpers.js");

function sliceChannelHelpers(appSrc) {
  const start = appSrc.indexOf("function getLinkedSession(");
  const end = appSrc.indexOf("// ==================== Dynamic Plugin UI Host ====================", start);
  assert.ok(start >= 0 && end > start, "channel helper functions not found in src/ui/app.js");
  return appSrc.slice(start, end);
}

function loadAutoReplyRenderer() {
  const appSrc = readUi("app.js");

  const startIdx = appSrc.indexOf("// ==================== Pane 2: Independent Auto-Reply Channel Session ====================");
  const endIdx = appSrc.indexOf("// ==================== Settings Modal: Audit, Logs, Config ====================", startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, "renderAutoReplyPane section not found in src/ui/app.js");
  const arChunk = appSrc.slice(startIdx, endIdx);

  const avatarStart = appSrc.indexOf("function renderRoleAvatar(");
  const avatarEnd = appSrc.indexOf("function allocModeLabel(", avatarStart);
  assert.ok(avatarStart >= 0 && avatarEnd > avatarStart, "renderRoleAvatar not found in src/ui/app.js");
  const avatarChunk = appSrc.slice(avatarStart, avatarEnd);

  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  const escChunk =
    escStart >= 0 && escEnd > escStart
      ? appSrc.slice(escStart, escEnd)
      : `function esc(s){return String(s??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}`;

  const mdStart = appSrc.indexOf("// ==================== Safe Markdown Renderer ====================");
  const mdEnd = appSrc.indexOf("function extractPlainSummaryText(", mdStart);
  assert.ok(mdStart >= 0 && mdEnd > mdStart, "Safe Markdown Renderer not found in src/ui/app.js");
  const mdChunk = appSrc.slice(mdStart, mdEnd);

  const chChunk = sliceChannelHelpers(appSrc);

  const listeners = new Map();
  const makeStubEl = () => ({
    value: "",
    disabled: false,
    textContent: "",
    innerHTML: "",
    title: "",
    scrollHeight: 48,
    classList: {
      add() {},
      remove() {},
      toggle() {
        return false;
      },
      contains() {
        return false;
      },
    },
    setAttribute() {},
    getAttribute() {
      return "";
    },
    focus() {},
    closest() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(ev, fn) {
      listeners.set(ev, fn);
    },
  });

  const sandbox = {
    window: {},
    state: {
      autoReplyComposerMode: "direct",
      autoReplyThreadsOpen: new Set(),
      autoReplyDispatchOpen: new Set(),
      composerExpanded: new Set(),
      inlineAuditTraceOpen: new Set(),
      conversationTraces: new Map(),
      drafts: new Map(),
      expandTraces: false,
      splitView: false,
    },
    SVG: new Proxy({}, { get: (_t, k) => `<svg data-icon="${String(k)}"></svg>` }),
    CSS: { escape: (s) => String(s) },
    getOwnerAvatarText: () => "我",
    captureComposerState: () => ({}),
    restoreComposerState: () => {},
    shouldSuppressTimelineAutoScroll: () => false,
    bindWorkLogInteractions: () => {},
    hydrateCollapsibleProse: () => {},
    observeCollabProseResize: () => {},
    renderMobileNavBtnHtml: () => "<button data-mobile-nav></button>",
    renderSidebarExpandBtnHtml: () => "<button data-expand-sidebar></button>",
    renderStatusIndicator: (busy, color) => `<span class="status-dot ${color || ""}" data-busy="${busy ? 1 : 0}"></span>`,
    autoReplyDotColor: () => "green",
    fmtGroupDividerTime: (ts) => `DIV:${ts}`,
    fmtTime: (ts) => `FULL:${ts}`,
    fmtTimeShort: (ts) => `SHORT:${ts}`,
    fmtDuration: (ms) => `${ms}ms`,
    fmtAgo: (ts) => `AGO:${ts}`,
    reasonText: (r) => r || "",
    statusTag: (e) => `<span class="tag" data-status="${e.status}">${e.status}</span>`,
    renderCollapsibleProseHtml: ({ msgId, innerHtml, defaultExpanded }) =>
      `<div class="gc-prose-wrap" data-prose-wrap="${msgId}" data-prose-default-expanded="${defaultExpanded ? "1" : "0"}">${innerHtml}</div>`,
    renderWorkLogGroup: (wl, opts = {}) =>
      `<div class="wl-group" data-wl-id="${opts.groupId || ""}" data-live="${opts.isLive ? 1 : 0}" data-compact-default="${opts.compactDefault ? 1 : 0}">${wl.length} steps</div>`,
    aggregateWorkLogMeta: () => ({ diffStats: null, toolCount: 0, thinkCount: 0, totalSteps: 0 }),
    renderDiffStatHtml: () => "",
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
    setTimeout,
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

  vm.runInNewContext(`${AR_HELPERS_SRC}\n${escChunk}\n${mdChunk}\n${avatarChunk}\n${chChunk}\n${arChunk}`, sandbox, {
    filename: "autoreply-ui-harness.js",
  });

  const renderInto = (chat, opts = {}) => {
    const container = {
      innerHTML: "",
      _gcProseResizeCleanup: null,
      querySelector: () => makeStubEl(),
      querySelectorAll: () => [],
    };
    sandbox.renderAutoReplyPane(container, chat, opts);
    return container.innerHTML;
  };

  return { sandbox, renderInto };
}

test("renderAutoReplyPane aligns layout with renderCollabChatPane across all message roles and states", () => {
  const { sandbox, renderInto } = loadAutoReplyRenderer();
  const baseTs = 1770000000000;

  sandbox.state.autoReplyThreadsOpen.add("4_group_1");
  sandbox.state.autoReplyDispatchOpen.add("e_skip");

  const chat = {
    sessionId: "4_group_1",
    sessionTitle: "产品研发群",
    chatType: "group",
    repliedCount: 2,
    skippedCount: 2,
    pausedCount: 1,
    errorCount: 1,
    processingCount: 1,
    humanCooldownActive: true,
    humanCooldownRemainingMs: 180000,
    threadInfo: {
      agentOutgoingCount: 3,
      humanMessageCount: 2,
      humanDelegatedCount: 1,
      conversations: [
        { conversationId: "conv_abcdef12", topicSummary: "排查接口超时", turnCount: 4, lastActiveAt: baseTs },
      ],
    },
    entries: [
      {
        id: "e_peer_ok",
        senderName: "林峰",
        reason: "group_mentioned",
        status: "replied",
        receivedAt: baseTs,
        updatedAt: baseTs + 2500,
        text: "请帮我看看 https://git.example.com/mr/123",
        quotes: [{ fromName: "陈明", text: "之前讨论的接口方案" }],
        triage: { reason: "明确 @我 且涉及代码评审", elapsedMs: 320, shouldReply: true },
        workLog: [{ kind: "thinking", text: "检查 MR" }],
        routing: { action: "reuse", conversationId: "conv_abcdef12" },
        timing: { totalMs: 2500, agentMs: 2100 },
        replyText: "好的，我已经看了 MR，没有阻塞问题。",
      },
      {
        id: "e_skip",
        senderName: "林峰",
        reason: "group_not_mentioned",
        status: "skipped",
        receivedAt: baseTs + 60_000,
        text: "大家午饭吃什么",
        triage: { reason: "闲聊无需回复", elapsedMs: 180, shouldReply: false },
      },
      {
        id: "e_self",
        senderName: "我",
        reason: "self_message",
        status: "skipped",
        receivedAt: baseTs + 120_000,
        text: "我先去开个会",
      },
      {
        id: "e_direct",
        senderName: "我",
        reason: "owner_direct_send",
        status: "replied",
        receivedAt: baseTs + 130_000,
        updatedAt: baseTs + 130_000,
        replyText: "马上回来处理",
      },
      {
        id: "e_collab_reply",
        senderName: "协作对话",
        reason: "collab_chat_reply",
        status: "replied",
        receivedAt: baseTs + 500_000,
        updatedAt: baseTs + 500_000,
        escalatedChatId: "chat_999",
        replyText: "已通过协作对话修复并合并。",
      },
      {
        id: "e_proc",
        senderName: "陈明",
        reason: "group_mentioned",
        status: "processing",
        receivedAt: baseTs + 510_000,
        updatedAt: baseTs + 512_000,
        text: "帮我再查一下测试环境日志",
        liveActivity: "正在查询日志...",
        liveWorkLog: [{ kind: "tool", toolName: "run_command", state: "running" }],
      },
      {
        id: "e_err",
        senderName: "王五",
        reason: "group_mentioned",
        status: "error",
        receivedAt: baseTs + 900_000,
        updatedAt: baseTs + 901_000,
        text: "触发报错的消息",
        workLog: [{ kind: "tool", toolName: "bash", state: "error" }],
        error: "上游超时 504",
      },
      {
        id: "e_dry",
        senderName: "李四",
        reason: "dm_whitelisted",
        status: "dry_run",
        receivedAt: baseTs + 920_000,
        updatedAt: baseTs + 921_000,
        text: "试运行一下",
        routing: { action: "new", conversationId: "conv_hist9999" },
        replyText: "这是一条 Dry-Run 预览回复",
      },
    ],
  };

  const html = renderInto(chat);

  // Outer shell & column match collab chat
  assert.match(html, /class="chat-pane gc-pane ar-pane"/);
  assert.match(html, /class="gc-body"/);
  assert.match(html, /class="gc-chat-main"/);
  assert.match(html, /class="chat-column gc-column gc-stream ar-stream"/);
  assert.doesNotMatch(html, /class="feed-entry\b/, "old feed-entry cards should be replaced by gc-row timeline");

  // 5-minute time dividers present
  assert.match(html, /class="gc-time-divider"/);

  // Search jump anchors preserved for all roles
  assert.match(html, /data-audit-id="e_peer_ok" data-audit-role="incoming"/);
  assert.match(html, /data-audit-id="e_peer_ok" data-audit-role="reply"/);
  assert.match(html, /data-audit-id="e_proc" data-audit-role="processing"/);
  assert.match(html, /data-audit-id="e_err" data-audit-role="error"/);

  // Owner messages (self_message & owner_direct_send) use right-aligned owner bubble + distinct source labels
  assert.match(html, /class="gc-row gc-row-owner is-owner ar-row-owner" data-audit-id="e_self" data-audit-role="incoming"/);
  assert.match(html, /本人亲发/);
  assert.match(html, /class="gc-row gc-row-owner is-owner ar-row-owner" data-audit-id="e_direct" data-audit-role="reply"/);
  assert.match(html, /控制台直发/);

  // Channel peer incoming uses left avatar, quote block, Markdown prose + linkified URL, triage strip, muted skipped style & open inline dispatch bar
  assert.match(html, /ar-av-peer-/);
  assert.match(html, /class="gc-quote-block ar-quote-static"/);
  assert.match(html, /class="prose ar-peer-prose"/);
  assert.match(html, /class="prose ar-owner-prose"/);
  assert.match(html, /href="https:\/\/git\.example\.com\/mr\/123"/);
  assert.match(html, /class="ar-triage-note is-accept"/);
  assert.match(html, /ar-row-peer[^"]*ar-is-muted[^"]*has-dispatch-open/);
  assert.match(html, /data-dispatch-bar="e_skip"/);
  assert.match(html, /data-ar-open-dispatch="e_skip"/);
  assert.match(html, /data-ar-escalate-audit="e_skip"/);

  // Agent auto-reply, collab reply, Dry-Run, processing & error use left gc-row-member + renderRoleAvatar + renderWorkLogGroup
  assert.match(html, /gc-av-autoreply/);
  assert.match(html, /gc-av-moderator/);
  assert.match(html, /data-wl-id="ar:e_peer_ok"/);
  assert.match(html, /data-jump-chat="chat_999"/);
  assert.match(html, /class="gc-row gc-row-member gc-row-live ar-row-processing" data-audit-id="e_proc" data-audit-role="processing"/);
  assert.match(html, /data-wl-id="live:ar:e_proc" data-live="1" data-compact-default="1"/);
  assert.match(html, /class="gc-row gc-row-member gc-level-error ar-row-error" data-audit-id="e_err" data-audit-role="error"/);
  assert.match(html, /data-wl-id="ar-err:e_err"/);
  assert.match(html, /ar-bubble-agent is-dry-run/);
  assert.match(html, /data-load-ar-trace="e_dry" data-trace-cid="conv_hist9999"/);

  // Right-side threads drawer aligned with gc-members-drawer
  assert.match(html, /class="gc-members-drawer ar-threads-drawer"/);
  assert.match(html, /data-ar-del-conv="conv_abcdef12"/);
  assert.match(html, /data-ar-clear-session/);
  assert.match(html, /data-ar-clear-cooldown/);

  // Bottom composer aligned with T3 composer dock & mode switcher
  assert.match(html, /class="composer-dock t3-dock"/);
  assert.match(html, /class="composer-container t3-composer-container gc-composer-container"/);
  assert.match(html, /data-ar-mode="direct"/);
  assert.match(html, /data-ar-mode="agent"/);
  assert.match(html, /data-send-ar/);
  assert.match(html, /data-t3-expand-btn/);
});

test("renderAutoReplyPane renders editorial empty state aligned with collab chat when entries are empty", () => {
  const { renderInto } = loadAutoReplyRenderer();
  const emptyHtml = renderInto({
    sessionId: "0_dm_42",
    sessionTitle: "张三",
    chatType: "dm",
    repliedCount: 0,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    humanCooldownActive: false,
    threadInfo: { conversations: [] },
    entries: [],
  });

  assert.match(emptyHtml, /class="editorial-empty gc-empty ar-empty"/);
  assert.match(emptyHtml, /自动响应就绪/);
  assert.match(emptyHtml, /0_dm_42/);

  const missingHtml = renderInto(null);
  assert.match(missingHtml, /class="editorial-empty gc-empty ar-empty"/);
  assert.match(missingHtml, /该外部会话暂无记录/);
});

test("styles.css and mobile.css preserve legacy feed-entry rules and define auto-reply light/dark/mobile alignment", () => {
  const stylesCss = readUi("styles.css");
  const mobileCss = readUi("mobile.css");

  // Legacy classes preserved for other panels (e.g. Settings -> Audit)
  assert.match(stylesCss, /^\.feed-entry\s*\{/m);
  assert.match(stylesCss, /^\.quote-box\s*\{/m);
  assert.match(stylesCss, /^\.thread-drawer\s*\{/m);

  // Light & dark tokens and auto-reply alignment rules
  assert.match(stylesCss, /--ar-peer-5-bg:/);
  assert.match(stylesCss, /--ar-triage-bg:/);
  assert.match(stylesCss, /\.ar-threads-drawer\s*\{/);
  assert.match(stylesCss, /\.ar-bubble-peer\.is-muted\s*\{/);
  assert.match(stylesCss, /\.ar-mode-seg\s*\{/);

  // Mobile responsiveness & touch ergonomics
  assert.match(mobileCss, /\.gc-row\.has-dispatch-open \.gc-hover-actions/);
  assert.match(mobileCss, /\.topbar-actions \.ar-threads-btn/);
  assert.match(mobileCss, /\.ar-threads-drawer\s*\{/);
});

test("renderAutoReplyPane renders generic plugin channel badges and forwards bindingId/channel on direct and agent send", async () => {
  const { sandbox } = loadAutoReplyRenderer();
  const baseTs = 1770000100000;
  const apiCalls = [];
  const toasts = [];
  sandbox.api = async (url, opts) => {
    apiCalls.push({ url, method: opts?.method, body: opts?.body ? JSON.parse(opts.body) : null });
    return { ok: true };
  };
  sandbox.showToast = (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) });

  const renderWithInteractiveContainer = (chat, draftText = "") => {
    const inputEl = {
      value: draftText,
      scrollHeight: 40,
      addEventListener() {},
      focus() {},
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() {
          return false;
        },
      },
    };
    const sendBtn = {
      disabled: false,
      dataset: {},
      _click: null,
      addEventListener(ev, fn) {
        if (ev === "click") this._click = fn;
      },
    };
    const noopEl = {
      value: "",
      disabled: false,
      textContent: "",
      innerHTML: "",
      title: "",
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() {
          return false;
        },
      },
      setAttribute() {},
      getAttribute() {
        return "";
      },
      addEventListener() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
    };
    const container = {
      innerHTML: "",
      _gcProseResizeCleanup: null,
      querySelector(sel) {
        if (sel === "[data-composer-input]") return inputEl;
        if (sel === "[data-send-ar]") return sendBtn;
        return noopEl;
      },
      querySelectorAll() {
        return [];
      },
    };
    sandbox.renderAutoReplyPane(container, chat, {});
    return { html: container.innerHTML, sendBtn, inputEl };
  };

  sandbox.state.autoReplyThreadsOpen.add("4_webhook_group");
  const pluginChat = {
    sessionId: "4_webhook_group",
    sessionTitle: "研发值班群",
    chatType: "group",
    channel: "webhook_bot",
    bindingId: "bind_hook_001",
    botName: "值班小助手",
    repliedCount: 1,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    humanCooldownActive: false,
    threadInfo: { conversations: [] },
    entries: [
      {
        id: "hook_in_1",
        senderName: "张工",
        reason: "webhook_bot",
        status: "replied",
        channel: "webhook_bot",
        bindingId: "bind_hook_001",
        botName: "值班小助手",
        receivedAt: baseTs,
        updatedAt: baseTs + 1200,
        text: "[群消息 · 负责人 张工]\n帮忙查下线上告警",
        cleanText: "帮忙查下线上告警",
        replyText: "已查明是定时任务超时。",
      },
      {
        id: "default_in_2",
        senderName: "李工",
        reason: "group_mentioned",
        status: "skipped",
        channel: "cdp",
        receivedAt: baseTs + 60_000,
        text: "@我 收到谢谢",
        cleanText: "收到谢谢",
      },
    ],
  };

  sandbox.state.autoReplyComposerMode = "direct";
  const { html, sendBtn } = renderWithInteractiveContainer(pluginChat, "已收到，正在处理");

  // Topbar, drawer, bubbles and direct mode button reflect plugin channel metadata
  assert.match(html, /class="ar-channel-badge is-plugin" data-channel="webhook_bot" data-channel-binding-id="bind_hook_001"/);
  assert.match(html, /值班小助手/);
  assert.match(html, /直发 值班小助手/);
  assert.match(html, /bind_hook_001/);

  // Plugin incoming peer bubble prefers cleanText to avoid duplicating wrapper header
  const pluginRowMatch = html.match(/data-audit-id="hook_in_1" data-audit-role="incoming"[\s\S]*?<\/article>/);
  assert.ok(pluginRowMatch, "plugin incoming entry should be rendered");
  assert.match(pluginRowMatch[0], /帮忙查下线上告警/);
  assert.doesNotMatch(pluginRowMatch[0], /\[群消息 · 负责人 张工\]/);

  // Standard CDP entry inside the same session does NOT carry a plugin badge and keeps original text
  const defaultRowMatch = html.match(/data-audit-id="default_in_2" data-audit-role="incoming"[\s\S]*?<\/article>/);
  assert.ok(defaultRowMatch, "standard entry should be rendered");
  assert.doesNotMatch(defaultRowMatch[0], /data-channel="webhook_bot"/);
  assert.match(defaultRowMatch[0], /@我 收到谢谢/);

  // Trigger direct send and verify bindingId & channel are forwarded
  await sendBtn._click();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].url, "/api/autoreply-chats/4_webhook_group/send");
  assert.deepEqual(apiCalls[0].body, {
    mode: "direct",
    text: "已收到，正在处理",
    async: false,
    bindingId: "bind_hook_001",
    channel: "webhook_bot",
  });
  assert.match(toasts[0].msg, /已通过 值班小助手 发送/);

  // Agent mode MUST ALSO forward bindingId/channel so plugin-backed sessions can route replies back
  sandbox.state.autoReplyComposerMode = "agent";
  const agentRender = renderWithInteractiveContainer(pluginChat, "请帮我起草回复");
  await agentRender.sendBtn._click();
  assert.equal(apiCalls.length, 2);
  assert.deepEqual(apiCalls[1].body, {
    mode: "agent",
    text: "请帮我起草回复",
    async: true,
    bindingId: "bind_hook_001",
    channel: "webhook_bot",
  });

  // Neutral default/cdp chat renders neutral copy and omits plugin channel fields
  const standardChat = {
    sessionId: "4_std_only",
    sessionTitle: "普通群",
    chatType: "group",
    channel: "cdp",
    repliedCount: 0,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    threadInfo: { conversations: [] },
    entries: [{ id: "std_1", senderName: "A", text: "hi", status: "replied", channel: "cdp" }],
  };
  sandbox.state.autoReplyComposerMode = "direct";
  const stdRender = renderWithInteractiveContainer(standardChat, "普通直发");
  assert.match(stdRender.html, /直发通道（纯文本）/);
  await stdRender.sendBtn._click();
  assert.equal(apiCalls.length, 3);
  assert.deepEqual(apiCalls[2].body, {
    mode: "direct",
    text: "普通直发",
    async: false,
  });
  assert.equal(toasts.at(-1).msg, "已发送至外部通道");

  sandbox.state.autoReplyComposerMode = "agent";
  const stdAgentRender = renderWithInteractiveContainer(standardChat, "普通 Agent 起草");
  await stdAgentRender.sendBtn._click();
  assert.equal(apiCalls.length, 4);
  assert.deepEqual(apiCalls[3].body, {
    mode: "agent",
    text: "普通 Agent 起草",
    async: true,
  });
});

function createMiniDomElement(id = "", tagName = "div") {
  const classSet = new Set();
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    id,
    tagName: tagName.toUpperCase(),
    value: "",
    placeholder: "",
    checked: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    title: "",
    isConnected: true,
    children: [],
    style: {},
    classList: {
      add(...cls) {
        cls.forEach((c) => classSet.add(c));
      },
      remove(...cls) {
        cls.forEach((c) => classSet.delete(c));
      },
      toggle(c, force) {
        const next = force === undefined ? !classSet.has(c) : Boolean(force);
        if (next) classSet.add(c);
        else classSet.delete(c);
        return next;
      },
      contains(c) {
        return classSet.has(c);
      },
    },
    get className() {
      return [...classSet].join(" ");
    },
    set className(val) {
      classSet.clear();
      String(val || "")
        .split(/\s+/)
        .filter(Boolean)
        .forEach((c) => classSet.add(c));
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    dispatch(ev, payload = {}) {
      for (const fn of listeners.get(ev) || []) {
        fn({ target: el, preventDefault() {}, stopPropagation() {}, ...payload });
      }
    },
    focus() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  return el;
}

function loadSettingsAndPluginHostHarness() {
  const appSrc = readUi("app.js");

  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  assert.ok(escStart >= 0 && escEnd > escStart, "esc helper not found");
  const escChunk = appSrc.slice(escStart, escEnd);

  const chChunk = sliceChannelHelpers(appSrc);

  const pluginStart = appSrc.indexOf("// ==================== Dynamic Plugin UI Host ====================");
  const pluginEnd = appSrc.indexOf("function viewEquals(", pluginStart);
  assert.ok(pluginStart >= 0 && pluginEnd > pluginStart, "Dynamic Plugin UI Host section not found");
  const pluginChunk = appSrc.slice(pluginStart, pluginEnd);

  const statusStart = appSrc.indexOf("function renderStatus()");
  const statusEnd = appSrc.indexOf("// ==================== Workspace Grouping & Multi-Folder Management ====================", statusStart);
  assert.ok(statusStart >= 0 && statusEnd > statusStart, "renderStatus section not found");
  const statusChunk = appSrc.slice(statusStart, statusEnd);

  const configStart = appSrc.indexOf("function linesToArray(");
  const configEnd = appSrc.indexOf("function cleanupRemovedChatState(", configStart);
  assert.ok(configStart >= 0 && configEnd > configStart, "config form section not found");
  const configChunk = appSrc.slice(configStart, configEnd);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, createMiniDomElement(id));
    }
    return elements.get(id);
  };

  const head = createMiniDomElement("head", "head");
  const body = createMiniDomElement("body", "body");
  const createdNodes = [];
  const doc = {
    title: "",
    head,
    body,
    getElementById: (id) => getEl(id),
    createElement: (tag) => {
      const node = createMiniDomElement("", tag);
      createdNodes.push(node);
      return node;
    },
  };

  const win = {};
  const workspaceRenders = [];
  const sidebarRenders = [];
  const closedModals = [];
  let mobileDrawerClosed = 0;

  const sandbox = {
    window: win,
    document: doc,
    console,
    SVG: new Proxy({}, { get: (_t, k) => `<svg data-icon="${String(k)}"></svg>` }),
    state: {
      rawJsonMode: false,
      config: null,
      status: null,
      activeView: { kind: "new", id: "new" },
      secondaryView: null,
      splitView: false,
      groupMembersOpen: false,
      pendingSearchJump: null,
      pluginUi: {
        loaded: false,
        manifest: { plugins: [], navItems: [], scripts: [], styles: [], settingsSections: [], endpoints: {} },
        loadedStyleUrls: new Set(),
        loadedScriptUrls: new Set(),
        initializedGlobals: new Set(),
      },
    },
    fetch: async () => ({
      ok: true,
      json: async () => ({ ok: true, plugins: [], navItems: [], scripts: [], styles: [], settingsSections: [], endpoints: {} }),
    }),
    api: async () => ({ ok: true }),
    showToast: () => {},
    fmtAgo: (ts) => `AGO:${ts}`,
    normalizeCliProviderId: (raw) => String(raw || "agy").trim().toLowerCase() || "agy",
    syncSettingsModelSuggestions: () => {},
    renderSettingsCliProvidersSection: () => {},
    populateReviewerSelect: () => {},
    getMergedAutoReplyChats: () => [],
    openAutoReplySessionStub: () => {},
    renderMobileNavBtnHtml: () => "<button data-mobile-nav></button>",
    renderSidebarExpandBtnHtml: () => "<button data-expand-sidebar></button>",
    closeModal: (id) => closedModals.push(id),
    closeMobileDrawer: () => {
      mobileDrawerClosed++;
    },
    renderSidebar: () => sidebarRenders.push(true),
    getPerfBridge: () => null,
    ensureLazyGroup: () => Promise.resolve({ loaded: false }),
    renderWorkspace: (opts) => workspaceRenders.push(opts || {}),
    JSON,
    Date,
    Math,
    Object,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    Promise,
    RegExp,
  };

  vm.runInNewContext(`${escChunk}\n${chChunk}\n${pluginChunk}\n${statusChunk}\n${configChunk}`, sandbox, {
    filename: "settings-and-plugin-host-harness.js",
  });

  return { sandbox, doc, head, body, win, elements, getEl, createdNodes, workspaceRenders, sidebarRenders, closedModals, getMobileDrawerClosed: () => mobileDrawerClosed };
}

test("fillConfigForm, readConfigFromForm, and renderStatus preserve plugin config slices and handle dynamic plugin channel states", () => {
  const { sandbox, getEl, win } = loadSettingsAndPluginHostHarness();

  const receivedConfigs = [];
  win.DemoWebhookPlugin = {
    init() {},
    onConfigUpdate(cfg) {
      receivedConfigs.push(cfg);
    },
  };

  sandbox.state.pluginUi.manifest.navItems = [
    {
      pluginId: "demo-webhook",
      id: "webhook-panel",
      label: "值班机器人",
      statusKey: "demoWebhook",
      statusPillId: "pluginStatusPill_webhook",
      globalObject: "DemoWebhookPlugin",
      order: 10,
    },
  ];

  const initialConfig = {
    allowAllSessions: false,
    groupOnlyMrReview: true,
    allowedSessions: ["group_1"],
    agent: { model: "claude-sonnet-4-5", cwd: "/workspace/demo" },
    mrReview: {
      model: "gemini-2.5-pro",
      reviewers: [{ name: "Alice", userId: "u_1001" }],
      repoMap: { "org/repo": "/workspace/repo" },
    },
    demoWebhook: {
      enabled: true,
      endpointUrl: "https://hooks.example.com/bot",
      hasToken: true,
      clearToken: false,
      bindings: [{ bindingId: "b_1", target: "ops-room" }],
    },
  };

  sandbox.state.config = initialConfig;
  sandbox.fillConfigForm(initialConfig);

  assert.equal(getEl("cfgMrReviewers").value, "Alice=u_1001");
  assert.equal(getEl("cfgMrRepoMap").value, "org/repo=/workspace/repo");
  assert.equal(receivedConfigs.length, 1);

  const collected = sandbox.readConfigFromForm();
  assert.deepEqual(JSON.parse(JSON.stringify(collected.demoWebhook)), {
    enabled: true,
    endpointUrl: "https://hooks.example.com/bot",
    bindings: [{ bindingId: "b_1", target: "ops-room" }],
  });
  assert.equal("hasToken" in collected.demoWebhook, false, "hasToken must be stripped when saving config");
  assert.equal("clearToken" in collected.demoWebhook, false, "clearToken must be stripped when saving config");
  assert.deepEqual(JSON.parse(JSON.stringify(collected.mrReview.reviewers)), [{ name: "Alice", userId: "u_1001" }]);

  // 1. Idle (no primary channel, no active plugin channel) -> 本地就绪 & hostRestart hidden
  sandbox.state.status = {
    running: false,
    connected: false,
    paused: false,
    channelCapabilities: { hostRestart: false },
    plugins: { demoWebhook: { running: false, connected: false, enabled: false } },
  };
  sandbox.renderStatus();
  assert.equal(getEl("globalStatusText").textContent, "本地就绪");
  assert.equal(getEl("btnTogglePause").disabled, true);
  assert.equal(getEl("btnStartStop").textContent, "启动服务");
  assert.equal(getEl("btnChannelHostRestart").classList.contains("hidden"), true);

  // 2. Plugin channel running & connected -> 值班机器人运行中
  sandbox.state.status = {
    running: false,
    connected: false,
    paused: false,
    plugins: {
      demoWebhook: {
        enabled: true,
        running: true,
        connected: true,
        bindings: [{ bindingId: "b_1" }],
      },
    },
  };
  sandbox.renderStatus();
  assert.equal(getEl("globalStatusText").textContent, "值班机器人运行中");
  assert.equal(getEl("globalStatusDot").classList.contains("green"), true);
  assert.equal(getEl("btnTogglePause").disabled, false);
  assert.equal(getEl("pluginStatusPill_webhook").textContent, "1 项");
  assert.equal(getEl("pluginStatusPill_webhook").classList.contains("is-running"), true);

  // 3. Plugin channel paused -> 值班机器人已暂停
  sandbox.state.status.paused = true;
  sandbox.renderStatus();
  assert.equal(getEl("globalStatusText").textContent, "值班机器人已暂停");
  assert.equal(getEl("globalStatusDot").classList.contains("amber"), true);

  // 4. Plugin channel disconnected with error -> 值班机器人异常
  sandbox.state.status.paused = false;
  sandbox.state.status.plugins.demoWebhook.connected = false;
  sandbox.state.status.plugins.demoWebhook.lastError = "upstream timeout";
  sandbox.renderStatus();
  assert.equal(getEl("globalStatusText").textContent, "值班机器人异常");
  assert.equal(getEl("globalStatusDot").classList.contains("red"), true);
  assert.equal(getEl("pluginStatusPill_webhook").textContent, "异常");
  assert.equal(getEl("pluginStatusPill_webhook").classList.contains("is-error"), true);

  // 5. Primary channel online with hostRestart capability & dev runtime banner
  sandbox.state.status = {
    running: true,
    connected: true,
    paused: false,
    transportMode: "webhook",
    channelCapabilities: { hostRestart: true },
    runtime: { mode: "dev", isDev: true, port: 18766, dataDir: "/tmp/dev-runtime", codeDir: "/workspace/app" },
  };
  sandbox.renderStatus();
  assert.equal(getEl("globalStatusText").textContent, "在线");
  assert.equal(getEl("btnStartStop").textContent, "停止服务");
  assert.equal(getEl("btnChannelHostRestart").classList.contains("hidden"), false);
  assert.equal(getEl("envModeBadge").textContent, "DEV");
  assert.equal(getEl("envModeBadge").classList.contains("hidden"), false);
});

test("Dynamic plugin UI host handles empty OSS manifest cleanly and dynamically mounts plugins when provided", async () => {
  const { sandbox, head, body, win, getEl, workspaceRenders, sidebarRenders } = loadSettingsAndPluginHostHarness();

  // 1. Pure open-source mode: empty manifest hides all plugin slots with zero errors
  sandbox.state.status = { plugins: {}, channelCapabilities: {}, channelEndpoints: {} };
  const emptyManifest = await sandbox.loadPluginUiManifest();
  assert.deepEqual(JSON.parse(JSON.stringify(emptyManifest.navItems)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(emptyManifest.endpoints)), {});
  assert.equal(
    sandbox.resolveChannelEndpoint("hostRestart", "/api/channel/host-restart"),
    "/api/channel/host-restart",
  );
  sandbox.renderStatus();
  assert.equal(getEl("btnChannelHostRestart").classList.contains("hidden"), true);
  assert.equal(getEl("pluginNavSlot").classList.contains("hidden"), true);
  assert.equal(getEl("pluginNavSlot").innerHTML, "");
  assert.equal(getEl("pluginSettingsSlot").classList.contains("hidden"), true);
  assert.equal(getEl("monitorPluginCards").classList.contains("hidden"), true);
  assert.equal(head.children.length, 0);
  assert.equal(body.children.length, 0);

  // 2. Populated manifest: injects assets, orders navItems, initializes plugin global, and mounts into #pluginViewHost
  const initDeps = [];
  const mountedHosts = [];
  const statusUpdates = [];

  sandbox.fetch = async (url) => {
    assert.equal(url, "/api/plugins/ui-manifest");
    return {
      ok: true,
      json: async () => ({
        ok: true,
        plugins: [{ id: "slack-bridge", name: "Slack Bridge" }],
        styles: [{ pluginId: "slack-bridge", path: "ui/panel.css", url: "/api/plugins/slack-bridge/assets/ui/panel.css" }],
        scripts: [{ pluginId: "slack-bridge", path: "ui/panel.js", url: "/api/plugins/slack-bridge/assets/ui/panel.js" }],
        navItems: [
          {
            pluginId: "other-plugin",
            id: "second",
            label: "后置插件",
            order: 50,
          },
          {
            pluginId: "slack-bridge",
            id: "slack",
            label: "Slack 通道",
            icon: "bot",
            statusKey: "slackBridge",
            statusPillId: "pluginStatusPill_slack",
            globalObject: "SlackBridgePanel",
            order: 10,
          },
        ],
        settingsSections: [
          {
            pluginId: "slack-bridge",
            id: "slack-sec",
            title: "Slack 通道配置",
            description: "管理 Slack Webhook 绑定与路由",
            navId: "slack",
          },
        ],
        endpoints: {
          hostRestart: "/api/demo-bridge/host-restart",
          sessions: "/api/demo-bridge/sessions",
        },
      }),
    };
  };

  // Auto-resolve injected <script> tag onload and register simulated plugin global
  const origAppendBody = body.appendChild.bind(body);
  body.appendChild = (node) => {
    origAppendBody(node);
    if (node.tagName === "SCRIPT") {
      win.SlackBridgePanel = {
        init(deps) {
          initDeps.push(deps);
        },
        onStatusUpdate(st) {
          statusUpdates.push(st);
        },
        mount(hostEl) {
          mountedHosts.push(hostEl);
          hostEl.innerHTML = '<div class="slack-plugin-mounted">Mounted</div>';
        },
      };
      if (typeof node.onload === "function") node.onload();
    }
    return node;
  };

  sandbox.state.status = {
    plugins: {
      slackBridge: {
        enabled: true,
        running: true,
        connected: true,
        bindings: [{ bindingId: "sb_1" }, { bindingId: "sb_2" }],
        stats: { received: 5, replied: 4, errors: 0 },
      },
    },
  };

  const manifest = await sandbox.loadPluginUiManifest();
  assert.equal(manifest.navItems.length, 2);
  assert.equal(manifest.navItems[0].id, "slack", "navItems must be sorted ascending by order");
  assert.equal(manifest.navItems[1].id, "second");
  assert.deepEqual(JSON.parse(JSON.stringify(manifest.endpoints)), {
    hostRestart: "/api/demo-bridge/host-restart",
    sessions: "/api/demo-bridge/sessions",
  });
  // resolveChannelEndpoint falls back to manifest.endpoints when status.channelEndpoints is absent
  assert.equal(
    sandbox.resolveChannelEndpoint("hostRestart", "/api/channel/host-restart"),
    "/api/demo-bridge/host-restart",
  );
  assert.equal(
    sandbox.resolveChannelEndpoint("sessions", "/api/channel/sessions"),
    "/api/demo-bridge/sessions",
  );
  // Live status.channelEndpoints takes precedence over startup manifest
  sandbox.state.status.channelEndpoints = { hostRestart: "/api/live-bridge/host-restart" };
  assert.equal(
    sandbox.resolveChannelEndpoint("hostRestart", "/api/channel/host-restart"),
    "/api/live-bridge/host-restart",
  );
  assert.equal(
    sandbox.resolveChannelEndpoint("sessions", "/api/channel/sessions"),
    "/api/demo-bridge/sessions",
  );

  assert.equal(head.children.length, 1);
  assert.equal(head.children[0].href, "/api/plugins/slack-bridge/assets/ui/panel.css");
  assert.equal(body.children.length, 1);
  assert.equal(body.children[0].src, "/api/plugins/slack-bridge/assets/ui/panel.js");

  assert.equal(initDeps.length, 1);
  assert.equal(initDeps[0].pluginId, "slack-bridge");
  assert.equal(statusUpdates.length >= 1, true);

  assert.equal(getEl("pluginNavSlot").classList.contains("hidden"), false);
  assert.match(getEl("pluginNavSlot").innerHTML, /data-plugin-nav-id="slack"/);
  assert.match(getEl("pluginNavSlot").innerHTML, /Slack 通道/);

  assert.equal(getEl("pluginSettingsSlot").classList.contains("hidden"), false);
  assert.match(getEl("pluginSettingsSlot").innerHTML, /Slack 通道配置/);

  assert.equal(getEl("monitorPluginCards").classList.contains("hidden"), false);
  assert.match(getEl("monitorPluginCards").innerHTML, /data-monitor-plugin="slack"/);
  assert.match(getEl("monitorPluginCards").innerHTML, /绑定 2/);

  // Open & mount plugin view into #pluginViewHost
  sandbox.openPluginView("slack", { force: true });
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.state.activeView)), { kind: "plugin", id: "slack" });
  assert.ok(sidebarRenders.length >= 1);
  assert.ok(workspaceRenders.length >= 1);

  const hostEl = getEl("pluginViewHost");
  sandbox.mountPluginViewIntoHost(hostEl, "slack");
  assert.equal(mountedHosts.length, 1);
  assert.match(hostEl.innerHTML, /slack-plugin-mounted/);

  // Fallback for unknown plugin view
  sandbox.mountPluginViewIntoHost(hostEl, "nonexistent");
  assert.match(hostEl.innerHTML, /未找到对应插件页面或该插件未启用/);
});

test("index.html and styles.css define clean plugin UI slots and neutral channel classes", () => {
  const indexHtml = readUi("index.html");
  const stylesCss = readUi("styles.css");

  assert.match(indexHtml, /id="pluginNavSlot" class="plugin-nav-slot hidden"/);
  assert.match(indexHtml, /id="pluginViewHost"/);
  assert.match(indexHtml, /id="pluginSettingsSlot" class="plugin-settings-slot hidden"/);
  assert.match(indexHtml, /id="monitorPluginCards" class="monitor-plugin-cards hidden"/);

  assert.match(stylesCss, /\.plugin-nav-slot\s*\{/);
  assert.match(stylesCss, /\.plugin-view-host\s*\{/);
  assert.match(stylesCss, /\.plugin-status-card\s*\{/);
  assert.match(stylesCss, /\.sidebar-plugin-pill\s*\{/);
  assert.match(stylesCss, /\.ar-channel-badge\s*\{/);
});

test("UI performance: getMergedAutoReplyChats memoizes & invalidates cleanly, and audit SSE patches in-place without refetch storms", () => {
  const appSrc = readUi("app.js");

  // 1. Memoized getMergedAutoReplyChats + cache coherence on mutation
  const navStart = appSrc.indexOf("// ==================== Navigation & Merged Data Helpers ====================");
  const navEnd = appSrc.indexOf("function getLinkedSession(", navStart);
  const chChunk = sliceChannelHelpers(appSrc);
  const paneStart = appSrc.indexOf("// ==================== Pane 2: Independent Auto-Reply Channel Session ====================");
  const paneEnd = appSrc.indexOf("function getPeerAvatarChar(", paneStart);
  const patchStart = appSrc.indexOf("function patchAutoReplyChatsFromAuditEntry(");
  const patchEnd = appSrc.indexOf("async function loadAutoReplyChats(", patchStart);
  assert.ok(navStart >= 0 && navEnd > navStart);
  assert.ok(paneStart >= 0 && paneEnd > paneStart);
  assert.ok(patchStart >= 0 && patchEnd > patchStart);

  const ctx = {
    state: {
      status: {},
      config: {},
      autoReplyChats: [
        {
          sessionId: "4_perf_1",
          sessionTitle: "性能群",
          chatType: "group",
          lastActivityAt: 1000,
          lastPreview: "hello",
          repliedCount: 0,
          skippedCount: 0,
          pausedCount: 0,
          errorCount: 0,
          processingCount: 1,
          humanCooldownActive: false,
          threadInfo: { conversations: [] },
          entries: [
            {
              id: "e1",
              sessionId: "4_perf_1",
              senderName: "同事",
              reason: "group_mentioned",
              status: "processing",
              receivedAt: 1000,
              updatedAt: 1000,
              text: "帮我查一下",
              liveActivity: "读取文件",
              liveWorkLog: [{ id: "w1", kind: "tool", state: "running", toolName: "read_file", target: "a.js" }],
            },
          ],
        },
      ],
      autoReplyHistoryCache: new Map(),
      pinnedAutoReplySessions: [],
      audit: [],
    },
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
  };
  vm.runInNewContext(
    `${AR_HELPERS_SRC}\n${chChunk}\n${appSrc.slice(paneStart, paneEnd)}\n${appSrc.slice(navStart, navEnd)}\n${appSrc.slice(patchStart, patchEnd)}`,
    ctx,
    { filename: "autoreply-perf-harness.js" },
  );

  const m1 = ctx.getMergedAutoReplyChats();
  const m2 = ctx.getMergedAutoReplyChats();
  assert.strictEqual(m1, m2, "repeated getMergedAutoReplyChats calls with unchanged state must hit memoized array");

  // 2. Streaming processing audit SSE patches in-place with needsReload: false
  const streamRes = ctx.patchAutoReplyChatsFromAuditEntry(
    {
      ...ctx.state.autoReplyChats[0].entries[0],
      updatedAt: 1500,
      liveActivity: "编辑文件",
      liveWorkLog: [
        { id: "w1", kind: "tool", state: "done", toolName: "read_file", target: "a.js" },
        { id: "w2", kind: "tool", state: "running", toolName: "edit_file", target: "b.js" },
      ],
    },
    {},
  );
  assert.equal(streamRes.found, true);
  assert.equal(streamRes.needsReload, false, "streaming processing audit updates must not trigger /api/autoreply-chats reload");
  const m3 = ctx.getMergedAutoReplyChats();
  assert.notStrictEqual(m3, m2, "in-place audit patch must invalidate merged auto-reply cache");
  assert.equal(m3[0].entries[0].liveWorkLog.length, 2);

  // 3. Terminal transition WITH cooldown metadata skips HTTP reload too
  const termWithMeta = ctx.patchAutoReplyChatsFromAuditEntry(
    {
      ...ctx.state.autoReplyChats[0].entries[0],
      status: "replied",
      updatedAt: 2000,
      replyText: "已查到结果",
    },
    { humanCooldownActive: true, humanCooldownRemainingMs: 60000 },
  );
  assert.equal(termWithMeta.found, true);
  assert.equal(termWithMeta.needsReload, false);
  assert.equal(ctx.state.autoReplyChats[0].processingCount, 0);
  assert.equal(ctx.state.autoReplyChats[0].repliedCount, 1);
  assert.equal(ctx.state.autoReplyChats[0].humanCooldownActive, true);

  // 4. Terminal transition WITHOUT cooldown metadata schedules single sync reload
  const termNoMeta = ctx.patchAutoReplyChatsFromAuditEntry(
    {
      id: "e2",
      sessionId: "4_perf_1",
      senderName: "同事",
      reason: "group_mentioned",
      status: "replied",
      receivedAt: 3000,
      updatedAt: 3100,
      text: "再问一下",
      replyText: "好的",
    },
    {},
  );
  assert.equal(termNoMeta.found, true);
  assert.equal(termNoMeta.needsReload, true);

  // 5. Critical startup uses /api/chats?summary=1 and avoids duplicate WorkbenchMemoryPanel.onStatusUpdate in SSE status listener
  assert.match(appSrc, /api\("\/api\/chats\?summary=1"\)/);
  assert.match(appSrc, /function updateAutoReplyLiveAreaInPlace\(/);
  assert.match(appSrc, /function scheduleUiFlush\(/);
});

test("UI edge-case regressions: hydration stale-guard & error retry, worklog eviction fallback, and non-last auto-reply structural key", async () => {
  const appSrc = readUi("app.js");
  const chChunk = sliceChannelHelpers(appSrc);

  // 1. resolveWorkLogEntriesFallback recovers evicted entries from state.chats / state.audit
  const fbStart = appSrc.indexOf("function resolveWorkLogEntriesFallback(");
  const fbEnd = appSrc.indexOf("function hydrateWorkLogGroupElement(", fbStart);
  assert.ok(fbStart >= 0 && fbEnd > fbStart, "resolveWorkLogEntriesFallback not found");
  const fbCtx = {
    state: {
      chats: [
        {
          id: "c_evict",
          timeline: [{ id: "m_1", workLog: [{ id: "w1", kind: "tool", toolName: "read_file" }] }],
          members: [{ id: "dev_1", runtime: { liveWorkLog: [{ id: "lw1", kind: "tool", state: "running" }] } }],
        },
      ],
      audit: [
        { id: "aud_1", workLog: [{ id: "aw1", kind: "tool" }], liveWorkLog: [{ id: "alw1", kind: "tool" }] },
      ],
      conversationTraces: new Map(),
    },
    Array,
    Map,
  };
  vm.runInNewContext(appSrc.slice(fbStart, fbEnd), fbCtx, { filename: "wl-fallback-harness.js" });
  assert.equal(fbCtx.resolveWorkLogEntriesFallback("chat:c_evict:m_1")?.entries?.[0]?.id, "w1");
  assert.equal(fbCtx.resolveWorkLogEntriesFallback("live:chat:c_evict:dev_1")?.isLive, true);
  assert.equal(fbCtx.resolveWorkLogEntriesFallback("live:chat:c_evict:dev_1")?.entries?.[0]?.id, "lw1");
  assert.equal(fbCtx.resolveWorkLogEntriesFallback("ar:aud_1")?.entries?.[0]?.id, "aw1");
  assert.equal(fbCtx.resolveWorkLogEntriesFallback("live:ar:aud_1")?.entries?.[0]?.id, "alw1");

  // 2. computeAutoReplyStructuralKey detects non-last status counts & escalatedChatId changes
  const skStart = appSrc.indexOf("function computeAutoReplyStructuralKey(");
  const skEnd = appSrc.indexOf("function updateAutoReplyLiveAreaInPlace(", skStart);
  assert.ok(skStart >= 0 && skEnd > skStart, "computeAutoReplyStructuralKey not found");
  const skCtx = {
    state: {
      splitView: false,
      expandTraces: false,
      forceExpandAllRows: false,
      autoReplyComposerMode: "agent",
      autoReplyThreadsOpen: new Set(),
      composerExpanded: new Set(),
      inlineAuditTraceOpen: new Set(),
      autoReplyDispatchOpen: new Set(),
      conversationTraces: new Map(),
    },
    Set,
    Map,
    Array,
    Object,
    String,
  };
  vm.runInNewContext(`${chChunk}\n${appSrc.slice(skStart, skEnd)}`, skCtx, { filename: "ar-struct-key-harness.js" });
  const baseAr = {
    sessionId: "s_1",
    repliedCount: 1,
    pausedCount: 0,
    errorCount: 0,
    skippedCount: 0,
    entries: [
      { id: "e_old", status: "replied", updatedAt: 100 },
      { id: "e_live", status: "processing", updatedAt: 200 },
    ],
  };
  const k1 = skCtx.computeAutoReplyStructuralKey(baseAr);
  const k2 = skCtx.computeAutoReplyStructuralKey({
    ...baseAr,
    entries: [
      { id: "e_old", status: "replied", updatedAt: 100, escalatedChatId: "chat_esc_1" },
      { id: "e_live", status: "processing", updatedAt: 200 },
    ],
  });
  const k3 = skCtx.computeAutoReplyStructuralKey({ ...baseAr, errorCount: 1 });
  assert.notEqual(k1, k2, "non-last entry escalatedChatId must invalidate structural key");
  assert.notEqual(k1, k3, "errorCount change must invalidate structural key");

  // 3. ensureChatHydrated preserves newer full SSE chat and records error on fetch failure
  const hydStart = appSrc.indexOf("const _chatHydratePromises = new Map();");
  const hydEnd = appSrc.indexOf("function patchAutoReplyChatsFromAuditEntry(", hydStart);
  assert.ok(hydStart >= 0 && hydEnd > hydStart, "ensureChatHydrated section not found");
  let apiResponder = async () => ({ chat: null });
  const upserted = [];
  let workspaceForced = 0;
  const hydCtx = {
    Map,
    Set,
    Array,
    String,
    Promise,
    encodeURIComponent,
    state: {
      chats: [{ id: "c_race", _summary: true, updatedAt: 100, timeline: [] }],
    },
    api: (url) => apiResponder(url),
    upsertChatInState: (c) => upserted.push(c),
    renderWorkspace: ({ force } = {}) => {
      if (force) workspaceForced++;
    },
    scheduleUiFlush: () => {},
  };
  vm.runInNewContext(
    `${appSrc.slice(hydStart, hydEnd)}\nfunction getHydrateErr(id) { return _chatHydrateErrors.get(id) || ""; }`,
    hydCtx,
    { filename: "hydrate-harness.js" },
  );

  // Race: SSE delivers newer full chat while GET /api/chats/:id is in flight
  apiResponder = async () => {
    hydCtx.state.chats[0] = { id: "c_race", _summary: false, updatedAt: 500, timeline: [{ id: "m1" }, { id: "m2" }] };
    return { chat: { id: "c_race", _summary: false, updatedAt: 200, timeline: [{ id: "m1" }] } };
  };
  const raceResult = await hydCtx.ensureChatHydrated("c_race");
  assert.equal(raceResult.updatedAt, 500, "stale hydration response must not overwrite newer SSE full chat");
  assert.equal(upserted.length, 0);

  // Error path: records _chatHydrateErrors and triggers forced workspace rerender for retry UI
  hydCtx.state.chats = [{ id: "c_fail", _summary: true, updatedAt: 100, timeline: [] }];
  apiResponder = async () => {
    throw new Error("HTTP 502");
  };
  const failResult = await hydCtx.ensureChatHydrated("c_fail");
  assert.equal(failResult, null);
  assert.equal(hydCtx.getHydrateErr("c_fail"), "HTTP 502");
  assert.equal(workspaceForced, 1);

  // Static contract check for workbench.js exact raw highlight key & closed-state onChatUpdated sync
  const wbSrc = readUi("workbench.js");
  assert.match(wbSrc, /cacheEntry\._highlightedRaw === raw/);
  assert.match(wbSrc, /onChatUpdated\(chat,\s*\{\s*forceOverview:\s*chatChanged\s*\}\)/);
});

test("primary channel badge detection distinguishes primary personal sessions from bots and plugin channels", () => {
  const appSrc = readUi("app.js");
  assert.doesNotMatch(appSrc, /process\.env/, "frontend src/ui/app.js must not read process.env");

  const { sandbox, renderInto } = loadAutoReplyRenderer();
  sandbox.state.status = { primaryChannelId: "" };

  // 1. Explicit isPrimaryChannel: true hides badge even before status.primaryChannelId loads
  const explicitPrimaryChat = {
    sessionId: "4_primary_1",
    sessionTitle: "日常沟通群",
    chatType: "group",
    channel: "corp_im",
    isPrimaryChannel: true,
    repliedCount: 1,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    threadInfo: { conversations: [] },
    entries: [{ id: "p1", senderName: "同事A", text: "你好", status: "replied", channel: "corp_im", replyText: "在的" }],
  };
  const explicitMeta = sandbox.getAutoReplyChannelMeta(explicitPrimaryChat);
  assert.equal(explicitMeta.isPluginChannel, false);
  assert.equal(explicitMeta.label, "");

  // 2. status.primaryChannelId match (case-insensitive) hides badge without isPrimaryChannel flag
  sandbox.state.status = { primaryChannelId: "corp_im" };
  const inferredPrimaryChat = {
    sessionId: "4_primary_2",
    sessionTitle: "主通道群",
    chatType: "group",
    channel: "CORP_IM",
    repliedCount: 0,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    threadInfo: { conversations: [] },
    entries: [{ id: "p2", senderName: "同事B", text: "收到", status: "skipped", channel: "corp_im" }],
  };
  assert.equal(sandbox.getAutoReplyChannelMeta(inferredPrimaryChat).isPluginChannel, false);
  const primaryHtml = renderInto(inferredPrimaryChat);
  assert.doesNotMatch(primaryHtml, /class="ar-channel-badge is-plugin/);

  // 3. Legacy default/direct/cdp remain non-plugin
  for (const ch of ["default", "direct", "cdp"]) {
    assert.equal(sandbox.getAutoReplyChannelMeta({ channel: ch }).isPluginChannel, false);
  }

  // 4. botName only, bindingId only, and non-primary custom channel MUST keep plugin badge
  const botOnlyMeta = sandbox.getAutoReplyChannelMeta({
    channel: "corp_im",
    isPrimaryChannel: true,
    botName: "值班机器人",
    entries: [],
  });
  assert.equal(botOnlyMeta.isPluginChannel, true);
  assert.equal(botOnlyMeta.label, "值班机器人");

  const bindingOnlyMeta = sandbox.getAutoReplyChannelMeta({
    channel: "corp_im",
    bindingId: "bind_primary_bot",
    entries: [],
  });
  assert.equal(bindingOnlyMeta.isPluginChannel, true);
  assert.equal(bindingOnlyMeta.bindingId, "bind_primary_bot");

  const customChannelMeta = sandbox.getAutoReplyChannelMeta({
    channel: "webhook_bot",
    entries: [],
  });
  assert.equal(customChannelMeta.isPluginChannel, true);
  assert.equal(customChannelMeta.label, "Webhook Bot");

  // 5. Primary chat containing a plugin entry promotes badge metadata to that plugin entry
  const hybridMeta = sandbox.getAutoReplyChannelMeta({
    channel: "corp_im",
    isPrimaryChannel: true,
    entries: [{ id: "h1", channel: "webhook_bot", bindingId: "bind_h1", botName: "告警助手" }],
  });
  assert.equal(hybridMeta.isPluginChannel, true);
  assert.equal(hybridMeta.channel, "webhook_bot");
  assert.equal(hybridMeta.botName, "告警助手");
});

test("auto-reply merge and audit patch align noise filtering, clock-skew preview, thread fallback, and isPrimaryChannel", () => {
  const appSrc = readUi("app.js");
  const navStart = appSrc.indexOf("// ==================== Navigation & Merged Data Helpers ====================");
  const navEnd = appSrc.indexOf("function getLinkedSession(", navStart);
  const chChunk = sliceChannelHelpers(appSrc);
  const patchStart = appSrc.indexOf("function patchAutoReplyChatsFromAuditEntry(");
  const patchEnd = appSrc.indexOf("async function loadAutoReplyChats(", patchStart);
  assert.ok(navStart >= 0 && navEnd > navStart);
  assert.ok(patchStart >= 0 && patchEnd > patchStart);

  const ctx = {
    state: {
      status: { primaryChannelId: "corp_im" },
      autoReplyChats: [],
      autoReplyHistoryCache: new Map(),
      pinnedAutoReplySessions: [],
    },
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Date,
  };
  vm.runInNewContext(
    `${AR_HELPERS_SRC}\n${chChunk}\n${appSrc.slice(navStart, navEnd)}\n${appSrc.slice(patchStart, patchEnd)}\nthis._noiseReasons = AUTO_REPLY_NOISE_REASONS;`,
    ctx,
    { filename: "autoreply-noise-preview-harness.js" },
  );

  // 1. self_message is included in AUTO_REPLY_NOISE_REASONS
  assert.equal(ctx._noiseReasons.has("self_message"), true);

  // 2. Empty entries (no threads, no cooldown) and self_message-only entries are noise-only
  const emptyMerged = ctx.mergeAutoReplyChatWithHistory(
    { sessionId: "4_empty", channel: "corp_im", isPrimaryChannel: true, entries: [] },
    "4_empty",
    [],
  );
  assert.equal(emptyMerged.isNoiseOnly, true);
  assert.equal(emptyMerged.isPrimaryChannel, true);

  const selfMerged = ctx.mergeAutoReplyChatWithHistory(
    { sessionId: "4_self", channel: "corp_im", isPrimaryChannel: true, entries: [] },
    "4_self",
    [
      { id: "s1", reason: "self_message", status: "skipped", senderName: "我", text: "好的", receivedAt: 1000, updatedAt: 1000 },
      { id: "s2", reason: "group_not_mentioned", status: "skipped", senderName: "甲", text: "午饭", receivedAt: 1100, updatedAt: 1100 },
    ],
  );
  assert.equal(selfMerged.isNoiseOnly, true);
  assert.equal(selfMerged.isPrimaryChannel, true);

  // Cooldown or threads prevent noise-only classification
  const cooldownMerged = ctx.mergeAutoReplyChatWithHistory(
    { sessionId: "4_cd", humanCooldownActive: true, entries: [] },
    "4_cd",
    [],
  );
  assert.equal(cooldownMerged.isNoiseOnly, false);

  const threadOnlyMerged = ctx.mergeAutoReplyChatWithHistory(
    {
      sessionId: "4_th",
      lastActivityAt: 8000,
      lastPreview: "",
      threadInfo: {
        conversations: [
          {
            conversationId: "conv_old",
            lastActiveAt: 2000,
            topicSummary: "旧话题",
            recentTurns: [{ role: "user", sender: "旧人", text: "旧消息", at: 2000 }],
          },
          {
            conversationId: "conv_new",
            lastActiveAt: 8000,
            topicSummary: "排查网关超时",
            recentTurns: [
              { role: "user", sender: "李工", text: "网关 504 了", at: 7500 },
              { role: "assistant", text: "已定位到连接池耗尽", at: 8000 },
            ],
          },
        ],
      },
      entries: [],
    },
    "4_th",
    [],
  );
  assert.equal(threadOnlyMerged.isNoiseOnly, false);
  assert.equal(threadOnlyMerged.lastPreview, "回复: 已定位到连接池耗尽");

  // Topic summary fallback when recentTurns is empty
  const topicFallbackMerged = ctx.mergeAutoReplyChatWithHistory(
    {
      sessionId: "4_topic",
      lastPreview: "",
      threadInfo: {
        conversations: [{ conversationId: "conv_t", lastActiveAt: 5000, topicSummary: "上线前检查清单", recentTurns: [] }],
      },
      entries: [],
    },
    "4_topic",
    [],
  );
  assert.equal(topicFallbackMerged.lastPreview, "上线前检查清单");

  // 3. Clock skew: baseChat.lastActivityAt > entry ts still fills empty lastPreview & picks newest entry
  const skewMerged = ctx.mergeAutoReplyChatWithHistory(
    { sessionId: "4_skew", channel: "corp_im", isPrimaryChannel: true, lastActivityAt: 9000, lastPreview: "", entries: [] },
    "4_skew",
    [
      { id: "e1", senderName: "张三", text: "第一条", reason: "group_mentioned", status: "skipped", receivedAt: 4000, updatedAt: 4000 },
      { id: "e2", senderName: "李四", text: "第二条", reason: "group_mentioned", status: "skipped", receivedAt: 4500, updatedAt: 4500 },
    ],
  );
  assert.equal(skewMerged.lastActivityAt, 9000);
  assert.equal(skewMerged.lastPreview, "第二条");
  assert.equal(skewMerged.lastSender, "李四");
  assert.equal(skewMerged.isNoiseOnly, false);

  // Empty-preview entry preserves existing preview; newer entry still wins even if baseChat.lastActivityAt is 200ms ahead
  const keepPreviewMerged = ctx.mergeAutoReplyChatWithHistory(
    { sessionId: "4_keep", lastActivityAt: 9000, lastPreview: "回复: 已有回复", lastSender: "Agent", entries: [] },
    "4_keep",
    [{ id: "k2", senderName: "空", text: "", cleanText: "", replyText: "", reason: "", status: "skipped", receivedAt: 9000, updatedAt: 9000 }],
  );
  assert.equal(keepPreviewMerged.lastPreview, "回复: 已有回复");
  assert.equal(keepPreviewMerged.lastSender, "Agent");

  const skewOverwriteMerged = ctx.mergeAutoReplyChatWithHistory(
    {
      sessionId: "4_skew_overwrite",
      lastActivityAt: 10200,
      lastPreview: "旧预览",
      lastSender: "旧发送者",
      entries: [{ id: "old_1", senderName: "旧发送者", text: "旧预览", status: "replied", receivedAt: 9800, updatedAt: 9800 }],
    },
    "4_skew_overwrite",
    [{ id: "new_1", senderName: "新发送者", text: "新审计消息", status: "skipped", reason: "group_mentioned", receivedAt: 10000, updatedAt: 10000 }],
  );
  assert.equal(skewOverwriteMerged.lastActivityAt, 10200);
  assert.equal(skewOverwriteMerged.lastPreview, "新审计消息");
  assert.equal(skewOverwriteMerged.lastSender, "新发送者");

  // Newer conversation turn overrides older entry preview, while topicSummary-only does not
  const turnNewerMerged = ctx.mergeAutoReplyChatWithHistory(
    {
      sessionId: "4_turn_newer",
      lastActivityAt: 10500,
      lastPreview: "旧预览",
      threadInfo: {
        conversations: [{ conversationId: "ct", lastActiveAt: 10500, topicSummary: "主题", recentTurns: [{ role: "assistant", text: "更新的回合回复", at: 10500 }] }],
      },
      entries: [],
    },
    "4_turn_newer",
    [{ id: "en_1", senderName: "用户", text: "较早问题", status: "skipped", receivedAt: 10000, updatedAt: 10000 }],
  );
  assert.equal(turnNewerMerged.lastPreview, "回复: 更新的回合回复");

  const topicNotOverrideMerged = ctx.mergeAutoReplyChatWithHistory(
    {
      sessionId: "4_topic_no_override",
      lastActivityAt: 10500,
      lastPreview: "旧预览",
      threadInfo: {
        conversations: [{ conversationId: "ct2", lastActiveAt: 10500, topicSummary: "仅主题摘要", recentTurns: [] }],
      },
      entries: [],
    },
    "4_topic_no_override",
    [{ id: "en_2", senderName: "用户", text: "实际消息", status: "skipped", receivedAt: 10000, updatedAt: 10000 }],
  );
  assert.equal(topicNotOverrideMerged.lastPreview, "实际消息");

  // Adding a binding/bot entry in merge flips isPrimaryChannel to false
  const promotedMerged = ctx.mergeAutoReplyChatWithHistory(
    { sessionId: "4_prom", channel: "corp_im", isPrimaryChannel: true, entries: [] },
    "4_prom",
    [{ id: "b1", channel: "corp_im", bindingId: "bind_1", botName: "助手", status: "replied", text: "hi", receivedAt: 1000 }],
  );
  assert.equal(promotedMerged.isPrimaryChannel, false);

  // 4. patchAutoReplyChatsFromAuditEntry parity: self_message noise, clock skew, thread fallback, isPrimaryChannel
  ctx.state.autoReplyChats = [
    {
      sessionId: "4_patch_noise",
      sessionTitle: "纯本人群",
      channel: "corp_im",
      isPrimaryChannel: true,
      lastActivityAt: 9000,
      lastPreview: "",
      repliedCount: 0,
      skippedCount: 0,
      pausedCount: 0,
      errorCount: 0,
      processingCount: 0,
      humanCooldownActive: false,
      threadInfo: null,
      entries: [],
    },
    {
      sessionId: "4_patch_fb",
      sessionTitle: "线程兜底群",
      channel: "corp_im",
      isPrimaryChannel: true,
      lastActivityAt: 7000,
      lastPreview: "",
      repliedCount: 0,
      skippedCount: 0,
      pausedCount: 0,
      errorCount: 0,
      processingCount: 0,
      humanCooldownActive: false,
      threadInfo: {
        conversations: [{ conversationId: "c1", lastActiveAt: 7000, topicSummary: "回退主题", recentTurns: [] }],
      },
      entries: [],
    },
  ];

  ctx.patchAutoReplyChatsFromAuditEntry(
    { id: "ps1", sessionId: "4_patch_noise", senderName: "我", reason: "self_message", status: "skipped", text: "我发了一句", receivedAt: 3000, updatedAt: 3000 },
    {},
  );
  assert.equal(ctx.state.autoReplyChats[0].isNoiseOnly, true);
  assert.equal(ctx.state.autoReplyChats[0].isPrimaryChannel, true);
  assert.equal(ctx.state.autoReplyChats[0].lastPreview, "我发了一句");
  assert.equal(ctx.state.autoReplyChats[0].lastActivityAt, 9000);

  ctx.patchAutoReplyChatsFromAuditEntry(
    { id: "pf1", sessionId: "4_patch_fb", senderName: "我", reason: "", text: "", cleanText: "", replyText: "", status: "skipped", receivedAt: 7000, updatedAt: 7000 },
    {},
  );
  assert.equal(ctx.state.autoReplyChats[1].lastPreview, "回退主题");
  assert.equal(ctx.state.autoReplyChats[1].isNoiseOnly, false);

  ctx.patchAutoReplyChatsFromAuditEntry(
    { id: "pb1", sessionId: "4_patch_noise", senderName: "机器人", reason: "bot_reply", botName: "小助手", status: "replied", text: "收到", receivedAt: 9500, updatedAt: 9500 },
    { humanCooldownActive: false },
  );
  assert.equal(ctx.state.autoReplyChats[0].isPrimaryChannel, false);
  assert.equal(ctx.state.autoReplyChats[0].isNoiseOnly, false);

  // 200ms server clock skew counterexample: prevChat already has an older preview AND lastActivityAt is 200ms ahead of incoming SSE audit entry
  ctx.state.autoReplyChats.push({
    sessionId: "4_patch_skew_200ms",
    sessionTitle: "时钟偏移群",
    channel: "corp_im",
    isPrimaryChannel: true,
    lastActivityAt: 10200,
    lastPreview: "旧预览",
    lastSender: "旧人",
    repliedCount: 1,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    humanCooldownActive: false,
    threadInfo: null,
    entries: [
      { id: "old_p1", sessionId: "4_patch_skew_200ms", senderName: "旧人", reason: "group_mentioned", status: "replied", text: "旧预览", receivedAt: 9800, updatedAt: 9800 },
    ],
  });
  ctx.patchAutoReplyChatsFromAuditEntry(
    { id: "new_p2", sessionId: "4_patch_skew_200ms", senderName: "新人", reason: "group_mentioned", status: "skipped", text: "新到达的审计消息", receivedAt: 10000, updatedAt: 10000 },
    {},
  );
  const patchedSkew = ctx.state.autoReplyChats.find((c) => c.sessionId === "4_patch_skew_200ms");
  assert.equal(patchedSkew.lastActivityAt, 10200);
  assert.equal(patchedSkew.lastPreview, "新到达的审计消息");
  assert.equal(patchedSkew.lastSender, "新人");
  assert.equal(patchedSkew.isPrimaryChannel, true);
});

test("connectSse reloads bare auto-reply titles on autoreply_refresh, reconnect, and primaryChannelId readiness", () => {
  const appSrc = readUi("app.js");
  const varsStart = appSrc.indexOf("let sseSource = null;");
  const varsEnd = appSrc.indexOf("function setSseReconnectBanner(", varsStart);
  const sseStart = appSrc.indexOf("function connectSse()");
  const sseEnd = appSrc.indexOf("es.addEventListener(\"workspaces_updated\"", sseStart);
  assert.ok(varsStart >= 0 && varsEnd > varsStart, "SSE tracking vars not found");
  assert.ok(sseStart >= 0 && sseEnd > sseStart, "connectSse section not found");

  const listeners = new Map();
  class FakeEventSource {
    static CLOSED = 2;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
    }
    addEventListener(type, fn) {
      listeners.set(type, fn);
    }
    close() {}
  }

  let reloadCount = 0;
  let sidebarRenderCount = 0;
  const flushes = [];
  const ctx = {
    EventSource: FakeEventSource,
    authRedirecting: false,
    pageUnloading: false,
    clearTimeout: () => {},
    console,
    navigator: { onLine: true },
    window: {},
    state: {
      status: { connected: false, primaryChannelId: "" },
      collabSummary: null,
      activeView: { kind: "autoreply", id: "4_bare" },
      secondaryView: null,
      splitView: false,
      autoReplyChats: [{ sessionId: "4_bare", sessionTitle: "4_bare" }],
    },
    scheduleAutoReplyChatsReload: () => {
      reloadCount++;
    },
    renderSidebar: () => {
      sidebarRenderCount++;
    },
    scheduleUiFlush: (opts) => {
      flushes.push(opts);
    },
    getFocusReporter: () => null,
    reportActiveFocusToServer: () => {},
    setSseReconnectBanner: () => {},
    refreshStateAfterReconnect: async () => {},
    handleSseTurnStreamEvent: () => {},
    handleSseMemberProgressEvent: () => {},
    handleSseMessageAppendedEvent: () => {},
    handleSseMessageUpdatedEvent: () => {},
    handleSseChatMetaDeltaEvent: () => {},
    probeAuthOnSseError: async () => {},
    scheduleSseReconnect: () => {},
    JSON,
    String,
    Boolean,
  };

  const sseChunk = `${appSrc.slice(sseStart, sseEnd)}\n}`;
  vm.runInNewContext(`${AR_HELPERS_SRC}\n${appSrc.slice(varsStart, varsEnd)}\n${sseChunk}\nconnectSse();`, ctx, {
    filename: "sse-autoreply-refresh-harness.js",
  });

  const emit = (type, data) => {
    const fn = listeners.get(type);
    assert.ok(fn, `expected SSE listener for ${type}`);
    fn({ data: data === undefined ? "{}" : JSON.stringify(data) });
  };

  // 1. autoreply_refresh unconditionally schedules reload
  emit("autoreply_refresh");
  assert.equal(reloadCount, 1);

  // 2. Staying disconnected with empty primaryChannelId does not reload
  emit("status", { connected: false, primaryChannelId: "" });
  assert.equal(reloadCount, 1);

  // 3. connected false -> true with bare title triggers reload
  emit("status", { connected: true, primaryChannelId: "" });
  assert.equal(reloadCount, 2);

  // 4. primaryChannelId "" -> "corp_im" while still connected triggers reload + sidebar refresh + workspace flush
  emit("status", { connected: true, primaryChannelId: "corp_im" });
  assert.equal(reloadCount, 3);
  assert.equal(sidebarRenderCount, 1);
  assert.equal(flushes.at(-1).workspace, true);

  // 5. Repeated identical status does not trigger reload or sidebar refresh
  emit("status", { connected: true, primaryChannelId: "corp_im" });
  assert.equal(reloadCount, 3);
  assert.equal(sidebarRenderCount, 1);
  assert.equal(flushes.at(-1).workspace, false);

  // 6. Disconnect then reconnect when all titles are resolved does NOT trigger reload
  ctx.state.autoReplyChats = [{ sessionId: "4_bare", sessionTitle: "已同步真实群名" }];
  emit("status", { connected: false, primaryChannelId: "corp_im" });
  emit("status", { connected: true, primaryChannelId: "corp_im" });
  assert.equal(reloadCount, 3);
});

test("auto-reply sidebar clears .cat-empty before patchKeyedList and keys fallback rows to prevent duplicates", () => {
  const appSrc = readUi("app.js");
  const start = appSrc.indexOf("const arListEl = document.getElementById(\"sidebarListAutoreply\");");
  const end = appSrc.indexOf("syncMobileNavBadges();", start);
  assert.ok(start >= 0 && end > start, "auto-reply sidebar block not found in src/ui/app.js");
  const sidebarBlock = appSrc.slice(start, end);

  const toAttrName = (prop) => `data-${prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

  const makeNode = (tagName, rawAttrs = "", inner = "") => {
    const attrs = new Map();
    const classSet = new Set();
    const children = [];
    const attrRe = /([\w:-]+)="([^"]*)"/g;
    let m;
    while ((m = attrRe.exec(rawAttrs)) !== null) {
      if (m[1] === "class") m[2].split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c));
      else attrs.set(m[1], m[2]);
    }
    const dataset = new Proxy({}, {
      get: (_t, prop) => (typeof prop === "string" ? attrs.get(toAttrName(prop)) : undefined),
      set: (_t, prop, val) => { attrs.set(toAttrName(String(prop)), String(val)); return true; },
    });
    const node = {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      parentNode: null,
      children,
      childNodes: children,
      dataset,
      classList: {
        add: (...cls) => cls.forEach((c) => classSet.add(c)),
        remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
        toggle: (c, force) => {
          const next = force === undefined ? !classSet.has(c) : Boolean(force);
          if (next) classSet.add(c); else classSet.delete(c);
          return next;
        },
        contains: (c) => classSet.has(c),
      },
      getAttribute: (k) => (k === "class" ? [...classSet].join(" ") : attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => {
        if (k === "class") { classSet.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classSet.add(c)); }
        else attrs.set(k, String(v));
      },
      hasAttribute: (k) => (k === "class" ? classSet.size > 0 : attrs.has(k)),
      get firstElementChild() { return children[0] || null; },
      querySelector: (sel) => (sel.startsWith(".") ? children.find((ch) => ch.classList.contains(sel.slice(1))) || null : null),
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.parentNode.removeChild(child);
        const idx = ref ? children.indexOf(ref) : -1;
        child.parentNode = node;
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      remove() {
        if (node.parentNode) node.parentNode.removeChild(node);
      },
      _innerHTML: inner,
      get innerHTML() { return node._innerHTML; },
      set innerHTML(html) {
        node._innerHTML = String(html || "");
        children.length = 0;
        const parsed = parseTopLevelElements(node._innerHTML);
        for (const ch of parsed) node.appendChild(ch);
      },
    };
    return node;
  };

  const parseTopLevelElements = (html) => {
    const out = [];
    const re = /<(button|div)\b([^>]*)>([\s\S]*?)<\/\1>/g;
    let m;
    while ((m = re.exec(String(html || ""))) !== null) {
      out.push(makeNode(m[1], m[2], m[3]));
    }
    return out;
  };

  const arListEl = makeNode("div", 'id="sidebarListAutoreply"');
  arListEl.innerHTML = '<div class="cat-empty">暂无外部通道会话</div>';
  assert.equal(arListEl.children.length, 1);
  assert.ok(arListEl.querySelector(".cat-empty"));

  let patchEnabled = true;
  let relativeTime = "10:27";
  const ctx = {
    document: { getElementById: (id) => (id === "sidebarListAutoreply" ? arListEl : null) },
    state: { hideNoiseGroups: true, activeView: { kind: "new", id: "new" }, secondaryView: null, splitView: false },
    _lastArSidebarSig: "",
    getWorkbenchModules: () => (patchEnabled ? { patchKeyedList } : null),
    parseFirstHtmlElement: (html) => parseTopLevelElements(html)[0] || null,
    getAutoReplyChannelMeta: () => ({ isPluginChannel: false, channel: "default", botName: "" }),
    renderPluginChannelBadge: () => "",
    autoReplyDotColor: () => "green",
    renderStatusIndicator: () => "<i></i>",
    fmtShortAgo: () => relativeTime,
    esc: (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    Array,
    String,
    Boolean,
  };
  vm.runInNewContext(
    `function renderArSidebar(chatFiltered, noiseCount) {\n${sidebarBlock}\n}`,
    ctx,
    { filename: "autoreply-sidebar-patch-harness.js" },
  );

  const bareChat = { sessionId: "4_norm", sessionTitle: "4_norm", chatType: "group", lastActivityAt: 1000, lastPreview: "hi", repliedCount: 1, pausedCount: 0, processingCount: 0, humanCooldownActive: false };
  const resolvedChat = { ...bareChat, sessionTitle: "研发群", lastActivityAt: 2000, lastPreview: "已同步" };
  const noiseChat = { sessionId: "4_noise", sessionTitle: "噪音群", chatType: "group", lastActivityAt: 900, lastPreview: "lunch", repliedCount: 0, pausedCount: 0, processingCount: 0, humanCooldownActive: false };

  const assertInvariant = (expectedKeys) => {
    assert.equal(arListEl.querySelector(".cat-empty"), null);
    assert.equal(arListEl.children.length, expectedKeys.length);
    const keys = arListEl.children.map((el) => el.getAttribute("data-ar-key"));
    assert.ok(keys.every((k) => k != null && k !== ""), "no unkeyed residual nodes allowed");
    assert.deepEqual(keys, expectedKeys);
    assert.equal(new Set(keys).size, expectedKeys.length, "no duplicate sidebar rows allowed");
  };

  // 1. Cold start (.cat-empty -> bare ID list) clears .cat-empty and emits keyed rows
  ctx.renderArSidebar([bareChat], 1);
  assertInvariant(["4_norm"]);
  assert.ok(arListEl.children[0].dataset.arSig);
  assert.match(arListEl.children[0].innerHTML, /4_norm/);
  assert.match(arListEl.children[0].innerHTML, /10:27/);

  // 2. Click row + update title & relative time (10:27 -> 14:21) + toggle 全部 -> 0 duplicates, fresh title & time
  relativeTime = "14:21";
  ctx.state.activeView = { kind: "autoreply", id: "4_norm" };
  ctx.state.hideNoiseGroups = false;
  ctx.renderArSidebar([resolvedChat, noiseChat], 1);
  assertInvariant(["4_norm", "4_noise"]);
  assert.ok(arListEl.children[0].classList.contains("active"));
  assert.match(arListEl.children[0].innerHTML, /研发群/);
  assert.match(arListEl.children[0].innerHTML, /14:21/);
  assert.doesNotMatch(arListEl.children[0].innerHTML, /10:27/);

  // 3. Toggle back to 降噪 -> exactly 1 unique keyed row (no stale duplicates)
  ctx.state.hideNoiseGroups = true;
  ctx.renderArSidebar([resolvedChat], 1);
  assertInvariant(["4_norm"]);

  // 4. Stale unkeyed child even without .cat-empty is swept cleanly before patchKeyedList
  arListEl.appendChild(makeNode("button", 'class="thread-row" data-nav-kind="autoreply" data-nav-id="4_norm"', "stale 10:27"));
  ctx._lastArSidebarSig = "";
  ctx.renderArSidebar([resolvedChat], 1);
  assertInvariant(["4_norm"]);
  assert.match(arListEl.children[0].innerHTML, /研发群/);
  assert.doesNotMatch(arListEl.children[0].innerHTML, /stale 10:27/);

  // 5. Fallback branch without patchKeyedList emits data-ar-key & data-ar-sig, reused cleanly when patchKeyedList loads
  arListEl.innerHTML = '<div class="cat-empty">暂无外部通道会话</div>';
  ctx._lastArSidebarSig = "";
  patchEnabled = false;
  ctx.renderArSidebar([resolvedChat], 1);
  assertInvariant(["4_norm"]);
  const fallbackRow = arListEl.children[0];
  assert.ok(fallbackRow.getAttribute("data-ar-sig"));

  patchEnabled = true;
  ctx.state.hideNoiseGroups = false;
  ctx.renderArSidebar([resolvedChat, noiseChat], 1);
  assertInvariant(["4_norm", "4_noise"]);
  assert.strictEqual(arListEl.children[0], fallbackRow, "keyed fallback row must be reused in-place instead of duplicated");
});

test("modules/autoreply-helpers.js is registered in index.html, CORE_JS_FILES, and VERSIONED_UI_ASSETS before app.js", () => {
  const indexHtml = readUi("index.html");
  const modHtmlPos = indexHtml.indexOf('src="/modules/autoreply-helpers.js"');
  const appHtmlPos = indexHtml.indexOf('src="/app.js"');
  assert.ok(modHtmlPos >= 0 && modHtmlPos < appHtmlPos, "index.html must load modules/autoreply-helpers.js before app.js");

  const modBundlePos = CORE_JS_FILES.indexOf("modules/autoreply-helpers.js");
  const appBundlePos = CORE_JS_FILES.indexOf("app.js");
  assert.ok(modBundlePos >= 0 && modBundlePos < appBundlePos, "CORE_JS_FILES must include modules/autoreply-helpers.js before app.js");

  const adminServerSrc = fs.readFileSync(path.resolve(__dirname, "..", "src", "admin-server.mjs"), "utf8");
  const versionedStart = adminServerSrc.indexOf("const VERSIONED_UI_ASSETS = [");
  const versionedEnd = adminServerSrc.indexOf("];", versionedStart);
  assert.ok(versionedStart >= 0 && versionedEnd > versionedStart, "VERSIONED_UI_ASSETS not found in src/admin-server.mjs");
  const versionedBlock = adminServerSrc.slice(versionedStart, versionedEnd);
  assert.match(
    versionedBlock,
    /name:\s*"modules\/autoreply-helpers\.js",\s*attr:\s*"src",\s*re:\s*\/src="\\\/modules\\\/autoreply-helpers\\\.js\(\?:\\\?\[\^"\]\*\)?\?"\//,
  );
  assert.ok(
    versionedBlock.indexOf('"modules/autoreply-helpers.js"') > versionedBlock.indexOf('"modules/mention-routing-ui.js"'),
    "VERSIONED_UI_ASSETS should register modules/autoreply-helpers.js after modules/mention-routing-ui.js",
  );
});
