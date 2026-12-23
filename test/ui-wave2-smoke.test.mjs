import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

function extractAttrMatches(html, re) {
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push(m[1]);
  }
  return out;
}

test("index.html loads all Wave 1 & Wave 2 stylesheets and scripts in strict dependency order with zero CDN dependencies", () => {
  const html = readUi("index.html");
  const cssHrefs = extractAttrMatches(html, /<link\s+[^>]*rel="stylesheet"[^>]*href="([^"]+)"/gi);
  const scriptSrcs = extractAttrMatches(html, /<script\s+[^>]*src="([^"]+)"/gi);

  assert.ok(cssHrefs.length >= 15, `expected >=15 stylesheets, got ${cssHrefs.length}`);
  assert.ok(scriptSrcs.length >= 17, `expected >=17 scripts, got ${scriptSrcs.length}`);

  // Zero external CDN dependencies
  for (const asset of [...cssHrefs, ...scriptSrcs]) {
    assert.ok(!/^https?:\/\//i.test(asset) && !asset.startsWith("//"), `disallowed external asset: ${asset}`);
    const rel = asset.replace(/^\/+/, "");
    assert.ok(fs.existsSync(path.join(UI_DIR, rel)), `missing asset referenced by index.html: ${asset}`);
  }

  // Required Wave 1 stylesheets must be included before mobile.css
  const requiredCss = [
    "/styles.css",
    "/workbench.css",
    "/terminal-tab.css",
    "/automations-panel.css",
    "/extensions-panel.css",
    "/permission-dock.css",
    "/context-meter.css",
    "/inbox-panel.css",
    "/voice-input.css",
    "/mobile.css",
  ];
  for (const href of requiredCss) {
    assert.ok(cssHrefs.includes(href), `index.html missing stylesheet ${href}`);
  }
  assert.equal(cssHrefs[cssHrefs.length - 1], "/mobile.css", "/mobile.css must be loaded last");

  // Required JS ordering constraints
  const requiredScripts = [
    "/mermaid-lite.js",
    "/terminal-tab.js",
    "/workbench.js",
    "/automations-panel.js",
    "/extensions-panel.js",
    "/permission-dock.js",
    "/context-meter.js",
    "/inbox-panel.js",
    "/voice-input.js",
    "/file-mention-picker.js",
    "/app.js",
  ];
  for (const src of requiredScripts) {
    assert.ok(scriptSrcs.includes(src), `index.html missing script ${src}`);
  }

  const idx = (s) => scriptSrcs.indexOf(s);
  assert.ok(idx("/mermaid-lite.js") < idx("/workbench.js"), "mermaid-lite.js must load before workbench.js");
  for (const dep of requiredScripts.filter((s) => s !== "/app.js")) {
    assert.ok(idx(dep) < idx("/app.js"), `${dep} must load before /app.js`);
  }
  assert.equal(scriptSrcs[scriptSrcs.length - 1], "/app.js", "/app.js must be loaded last");
});

test("index.html and app.js share consistent DOM IDs for sidebar entries, extensions tab, workspace defaults, CLI provider, and rewind modal", () => {
  const html = readUi("index.html");
  const appJs = readUi("app.js");

  const requiredIds = [
    // Sidebar pinned entries
    "btnOpenInboxView",
    "sidebarInboxBadge",
    "btnOpenAutomationsView",
    "sidebarAutomationsPill",
    // Settings extensions tab
    "settings-panel-extensions",
    "extensionsPanelRoot",
    // Workspace modal defaults
    "wsModalInstructions",
    "wsModalDefaultModel",
    "wsModalDefaultPermissionMode",
    "wsModalDefaultPreviewCmd",
    // Invite role provider selector
    "inviteRoleProvider",
    // Rewind history snapshot modal
    "rewindModal",
    "rewindModalTitle",
    "rewindCheckpointList",
    "btnRefreshRewindList",
  ];

  for (const id of requiredIds) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing id="${id}"`);
  }

  // Verify settings tab data attribute
  assert.ok(html.includes('data-settings-tab="extensions"'), 'index.html missing data-settings-tab="extensions"');

  // Verify workspace default permission mode options
  for (const opt of ['value=""', 'value="readonly"', 'value="safe_auto"', 'value="full_auto"']) {
    assert.ok(html.includes(opt), `index.html missing workspace permission option ${opt}`);
  }

  // Verify app.js binds and consumes every new DOM ID
  const appBoundIds = [
    "btnOpenInboxView",
    "sidebarInboxBadge",
    "btnOpenAutomationsView",
    "sidebarAutomationsPill",
    "extensionsPanelRoot",
    "wsModalInstructions",
    "wsModalDefaultModel",
    "wsModalDefaultPermissionMode",
    "wsModalDefaultPreviewCmd",
    "inviteRoleProvider",
    "rewindModal",
    "rewindModalTitle",
    "rewindCheckpointList",
    "btnRefreshRewindList",
  ];
  for (const id of appBoundIds) {
    assert.ok(appJs.includes(`"${id}"`), `app.js missing reference to DOM id "${id}"`);
  }
});

test("app.js wires all Wave 2 views, SSE events, native desktop bridge, composer enhancements, slash commands, governance, and mermaid hydration", () => {
  const appJs = readUi("app.js");

  const requiredTokens = [
    // View routing
    'view.kind === "inbox"',
    'view.kind === "automations"',
    "openInboxPage",
    "openAutomationsPage",
    // Wave 1 global panel integrations
    "window.WorkbenchInboxPanel",
    "window.WorkbenchAutomationsPanel",
    "window.WorkbenchExtensionsPanel",
    "window.WorkbenchTerminalTab?.handleEvent",
    "window.WorkbenchPermissionDock?.renderInto",
    "window.WorkbenchContextMeter?.renderHtml",
    "window.WorkbenchVoiceInput?.attach",
    "window.WorkbenchFileMentionPicker?.searchFiles",
    "window.WorkbenchMermaidLite?.hydrateContainer",
    // SSE event wiring
    'es.addEventListener("terminal_output"',
    'es.addEventListener("terminal_exit"',
    'es.addEventListener("inbox_updated"',
    '"automation_updated"',
    '"automation_run_finished"',
    '"permission_requested"',
    // Native desktop bridge
    "window.__WORKBENCH_ON_NATIVE_DESKTOP_EVENT__",
    'type: "setBadgeCount"',
    'type: "notify"',
    "navigateChat",
    "quickEntrySubmitted",
    "screenshotCaptured",
    // Slash commands & custom templates
    '"/terminal"',
    '"/compact"',
    '"/rewind"',
    '"/fork"',
    '"/export"',
    '"/permissions"',
    "/api/extensions/templates",
    "/api/providers",
    // Governance, fork, rewind & export endpoints
    "/permission-mode",
    "/compact",
    "/fork",
    "/checkpoints",
    "/export?format=",
    // Per-message actions & topbar menu hooks
    "data-fork-msg-id",
    "data-rewind-cp-id",
    "data-open-terminal-tab",
    "data-open-rewind-modal",
    "data-export-chat-md",
    "data-export-chat-html",
    "data-set-perm-mode",
    "data-permission-dock-host",
    "data-context-meter-host",
    "data-t3-voice-btn",
  ];

  for (const token of requiredTokens) {
    assert.ok(appJs.includes(token), `app.js missing required Wave 2 wiring token: ${token}`);
  }
});

test("styles.css and mobile.css define Wave 2 governance, sidebar badge, rewind modal, and responsive rules", () => {
  const styles = readUi("styles.css");
  const mobile = readUi("mobile.css");

  for (const selector of [
    ".sidebar-inbox-badge",
    ".standalone-panel-pane",
    ".gc-governance-bar",
    ".gc-perm-switch",
    ".gc-perm-seg",
    ".gc-ctx-meter-host",
    ".t3-voice-btn",
    ".ws-defaults-section",
    ".rewind-cp-card",
  ]) {
    assert.ok(styles.includes(selector), `styles.css missing rule for ${selector}`);
  }

  for (const selector of [".gc-governance-bar", ".gc-perm-switch", ".rewind-cp-card"]) {
    assert.ok(mobile.includes(selector), `mobile.css missing responsive rule for ${selector}`);
  }
});

test("app.js aligns rewind POST /api/chats/:id/rewind with normalized scope, backupCheckpoint fallback, and handles automation_run_finished SSE", async () => {
  const appJs = readUi("app.js");

  // 1. Rewind route path & payload contract (P0-1)
  assert.ok(
    appJs.includes('`/api/chats/${encodeURIComponent(chatId)}/rewind`'),
    "app.js must call POST /api/chats/:id/rewind",
  );
  assert.ok(
    !appJs.includes("/checkpoints/${encodeURIComponent(checkpointId)}/rewind"),
    "app.js must not retain stale /checkpoints/:cpId/rewind route",
  );
  assert.ok(
    appJs.includes("JSON.stringify({ checkpointId, scope })"),
    "app.js must send { checkpointId, scope } in rewind body",
  );
  assert.ok(
    appJs.includes("res?.backupCheckpointId || res?.backupCheckpoint?.id"),
    "app.js must parse res.backupCheckpointId || res.backupCheckpoint?.id",
  );

  // Behavioral verification of normalizeRewindScope & executeRewindCheckpoint extracted from app.js
  const fnStart = appJs.indexOf("function normalizeRewindScope(");
  const fnEnd = appJs.indexOf("function renderCollabTimelineItemsHtml(", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "normalizeRewindScope and executeRewindCheckpoint must exist");
  const apiCalls = [];
  const toasts = [];
  const reloaded = [];
  const upserted = [];
  const sandbox = {
    confirm: () => true,
    api: async (url, init) => {
      apiCalls.push({ url, init });
      if (apiCalls.length === 1) {
        return { ok: true, backupCheckpoint: { id: "cp_backup_nested" }, chat: { id: "chat 1" } };
      }
      return { ok: true, backupCheckpointId: "cp_backup_flat" };
    },
    showToast: (msg, isError = false) => toasts.push({ msg, isError }),
    loadRewindCheckpoints: async (cid) => reloaded.push(cid),
    upsertChatInState: (chat) => upserted.push(chat),
  };
  vm.runInNewContext(
    `${appJs.slice(fnStart, fnEnd)}\nthis.normalizeRewindScope = normalizeRewindScope;\nthis.executeRewindCheckpoint = executeRewindCheckpoint;`,
    sandbox,
  );
  assert.equal(sandbox.normalizeRewindScope("conversation"), "chat");
  assert.equal(sandbox.normalizeRewindScope("chat"), "chat");
  assert.equal(sandbox.normalizeRewindScope("code"), "code");
  assert.equal(sandbox.normalizeRewindScope("both"), "both");
  assert.equal(sandbox.normalizeRewindScope(""), "code");

  // Exercise executeRewindCheckpoint with conversation -> chat mapping and nested backupCheckpoint.id
  await sandbox.executeRewindCheckpoint("chat 1", "cp_1", { scope: "conversation" });
  assert.equal(apiCalls[0].url, "/api/chats/chat%201/rewind");
  assert.equal(apiCalls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(apiCalls[0].init.body), { checkpointId: "cp_1", scope: "chat" });
  assert.ok(toasts[0].msg.includes("cp_backup_nested"), "toast should surface backupCheckpoint.id");
  assert.equal(reloaded[0], "chat 1");
  assert.equal(upserted[0]?.id, "chat 1");

  // Exercise executeRewindCheckpoint default code scope and top-level backupCheckpointId
  const fakeBtn = { disabled: false, nodeType: 1 };
  await sandbox.executeRewindCheckpoint("chat_2", "cp_2", fakeBtn);
  assert.equal(apiCalls[1].url, "/api/chats/chat_2/rewind");
  assert.deepEqual(JSON.parse(apiCalls[1].init.body), { checkpointId: "cp_2", scope: "code" });
  assert.ok(toasts[1].msg.includes("cp_backup_flat"), "toast should surface top-level backupCheckpointId");
  assert.equal(fakeBtn.disabled, false);

  // 2. automation_run_finished SSE registration & handling (P1-1)
  assert.ok(appJs.includes('"automation_run_finished"'), 'SSE listener list must include "automation_run_finished"');
  assert.ok(
    appJs.includes('if (type === "automation_run_finished")'),
    "forwardAutomationEvent must handle automation_run_finished explicitly",
  );
  assert.ok(
    appJs.includes("window.WorkbenchAutomationsPanel?.handleEvent?.({ type, ...data })"),
    "forwardAutomationEvent must forward automation_run_finished to WorkbenchAutomationsPanel.handleEvent",
  );
  assert.ok(
    appJs.includes('type: isFailed ? "automation_run_failed" : type'),
    "automation_run_finished must forward status to WorkbenchInboxPanel.handleEvent",
  );
  assert.ok(
    appJs.includes("定时任务「${taskName}」执行失败") && appJs.includes("定时任务「${taskName}」执行完成"),
    "automation_run_finished must show distinct Toast notifications for failure and completion",
  );
});

test("index.html omits hardcoded bots-page and company panels and wires dynamic plugin UI mounting with neutral bridge tokens", () => {
  const html = readUi("index.html");
  const appJs = readUi("app.js");
  const workbenchJs = readUi("workbench.js");

  // 1. Core index.html and src/ui/ must not hardcode bots-page assets or legacy static channel panel IDs
  const cssHrefs = extractAttrMatches(html, /<link\s+[^>]*rel="stylesheet"[^>]*href="([^"]+)"/gi);
  const scriptSrcs = extractAttrMatches(html, /<script\s+[^>]*src="([^"]+)"/gi);
  assert.equal(html.includes("bots-page.js"), false, "index.html must not hardcode bots-page.js");
  assert.equal(html.includes("bots-page.css"), false, "index.html must not hardcode bots-page.css");
  assert.equal(fs.existsSync(path.join(UI_DIR, "bots-page.js")), false, "src/ui/bots-page.js must be removed from open-source core");
  assert.equal(fs.existsSync(path.join(UI_DIR, "bots-page.css")), false, "src/ui/bots-page.css must be removed from open-source core");
  assert.equal(html.includes('id="btnOpenBotsView"'), false, "index.html must not hardcode #btnOpenBotsView");
  assert.equal(html.includes('id="sidebarBotsStatusPill"'), false, "index.html must not hardcode #sidebarBotsStatusPill");

  const allowedCoreStyles = new Set([
    "/styles.css",
    "/workbench.css",
    "/browser-watch-ui.css",
    "/vendor/xterm/xterm.css",
    "/terminal-tab.css",
    "/automations-panel.css",
    "/extensions-panel.css",
    "/permission-dock.css",
    "/context-meter.css",
    "/inbox-panel.css",
    "/voice-input.css",
    "/global-search.css",
    "/chat-ref-picker.css",
    "/memory-panel.css",
    "/ask-user-question.css",
    "/next-steps.css",
    "/selection-comment.css",
    "/modules/stream-bubble.css",
    "/mobile.css",
  ]);
  for (const href of cssHrefs) {
    assert.ok(allowedCoreStyles.has(href), `unexpected non-core stylesheet hardcoded in index.html: ${href}`);
  }

  const allowedCoreScripts = new Set([
    "/mermaid-lite.js",
    "/vendor/xterm/xterm.js",
    "/vendor/xterm/addon-fit.js",
    "/vendor/xterm/addon-web-links.js",
    "/terminal-tab.js",
    "/browser-watch-ui.js",
    "/workbench.js",
    "/automations-panel.js",
    "/extensions-panel.js",
    "/permission-dock.js",
    "/context-meter.js",
    "/inbox-panel.js",
    "/voice-input.js",
    "/file-mention-picker.js",
    "/global-search.js",
    "/chat-ref-picker.js",
    "/memory-panel.js",
    "/ask-user-question.js",
    "/next-steps.js",
    "/sidebar-context-menu.js",
    "/selection-comment.js",
    "/modules/bootstrap.js",
    "/app.js",
  ]);
  for (const src of scriptSrcs) {
    assert.ok(allowedCoreScripts.has(src), `unexpected non-core script hardcoded in index.html: ${src}`);
  }

  // 2. Neutral open-source brand, localStorage keys, and hidden-by-default dynamic plugin slots in index.html
  assert.match(html, /<title>Agent Workbench<\/title>/);
  assert.ok(html.includes('localStorage.getItem("workbench_theme")'), "index.html must read workbench_theme");
  assert.ok(html.includes('localStorage.getItem("workbench_sidebar_collapsed")'), "index.html must read workbench_sidebar_collapsed");
  assert.ok(html.includes("window.__WORKBENCH_NATIVE_MAC_TITLEBAR__"), "index.html must use __WORKBENCH_NATIVE_MAC_TITLEBAR__");
  assert.ok(html.includes("window.__WORKBENCH_MAC_FULLSCREEN__"), "index.html must use __WORKBENCH_MAC_FULLSCREEN__");
  assert.match(html, /id="pluginNavSlot" class="plugin-nav-slot hidden"/);
  assert.match(html, /class="pane-slot plugin-view-host hidden" id="pluginViewHost"/);
  assert.match(html, /id="pluginSettingsSlot" class="plugin-settings-slot hidden"/);
  assert.match(html, /id="monitorPluginCards" class="monitor-plugin-cards hidden"/);

  // 3. Dynamic plugin UI manifest loader & mounting pipeline in app.js
  for (const token of [
    "/api/plugins/ui-manifest",
    "async function loadPluginUiManifest(",
    "function injectPluginStyleAsset(",
    "function injectPluginScriptAsset(",
    "function renderPluginNavSlot(",
    "function renderPluginSettingsSlot(",
    "function renderMonitorPluginCards(",
    "function mountPluginViewIntoHost(",
    "function openPluginView(",
    "function syncPluginUiStatus(",
    "function syncPluginUiConfig(",
    'view.kind === "plugin"',
    "workbench-native-fullscreen",
  ]) {
    assert.ok(appJs.includes(token), `app.js missing dynamic plugin host token: ${token}`);
  }

  // 4. Neutral native browser & inspector messaging tokens in workbench.js
  for (const token of [
    "window.AgentWorkbench",
    "window.__WORKBENCH_NATIVE_BROWSER__",
    "window.__workbenchNativeBrowserEvent",
    "workbench-inspect-mode",
    "workbench-element-picked",
    "workbench-browser-cmd",
    "workbench-browser-cmd-result",
  ]) {
    assert.ok(workbenchJs.includes(token), `workbench.js missing neutral bridge token: ${token}`);
  }
});

test("Wave 2 inbox badgeCount priority, silent /api/inbox/seen auto-decay, desktop notification filter, and memory threshold controls", async () => {
  const html = readUi("index.html");
  const appJs = readUi("app.js");

  // 1. index.html: strong-action inbox title & updated memory threshold controls
  assert.match(html, /id="btnOpenInboxView"[^>]*title="[^"]*强动作/);
  assert.match(html, /<input type="checkbox" id="cfgMemoryAutoBatchDone"\s*\/>/);
  assert.ok(html.includes("默认关闭以防中间态碎片噪音"), "index.html should explain cfgMemoryAutoBatchDone default off");
  assert.match(html, /id="cfgMemoryMaxInjected"[^>]*placeholder="4"/);
  assert.match(html, /id="cfgMemoryMaxChars"[^>]*placeholder="2400"/);
  assert.match(html, /id="cfgMemoryMinDelta"[^>]*placeholder="8"/);
  assert.match(
    html,
    /id="cfgMemoryMinRelevanceScore"[^>]*min="0"[^>]*max="3"[^>]*step="0\.05"[^>]*placeholder="0\.55"/,
  );
  assert.ok(
    html.includes("普通记忆词法相关度低于此值时不注入，防无关记忆噪音"),
    "index.html should render relevance threshold hint",
  );
  assert.match(html, /id="cfgMemoryMaxWorkflowIndex"[^>]*placeholder="8"/);

  // 2. app.js: memory config fill & save defaults + minRelevanceScore & maxInjectedWorkflowIndex
  for (const token of [
    'setChecked("cfgMemoryAutoBatchDone", mem.autoDistillOnBatchDone ?? false)',
    'setVal("cfgMemoryMaxInjected", mem.maxInjectedMemories ?? 4)',
    'setVal("cfgMemoryMaxWorkflowIndex", mem.maxInjectedWorkflowIndex ?? 8)',
    'setVal("cfgMemoryMaxChars", mem.maxInjectedChars ?? 2400)',
    'setVal("cfgMemoryMinDelta", mem.minDeltaMessages ?? 8)',
    'setVal("cfgMemoryMinRelevanceScore", mem.minRelevanceScore ?? 0.55)',
    'autoDistillOnBatchDone: document.getElementById("cfgMemoryAutoBatchDone")?.checked ?? false',
    'maxInjectedMemories: clampInt(document.getElementById("cfgMemoryMaxInjected")?.value, 4, 1, 15)',
    'maxInjectedWorkflowIndex: clampInt(document.getElementById("cfgMemoryMaxWorkflowIndex")?.value, 8, 0, 20)',
    'maxInjectedChars: clampInt(document.getElementById("cfgMemoryMaxChars")?.value, 2400, 400, 12000)',
    'minDeltaMessages: clampInt(document.getElementById("cfgMemoryMinDelta")?.value, 8, 2, 50)',
    'minRelevanceScore: clampFloat(document.getElementById("cfgMemoryMinRelevanceScore")?.value, 0.55, 0, 3)',
    "if (s.inbox && typeof s.inbox === \"object\")",
    'api("/api/inbox/seen"',
    "scheduleInboxChatSeen(view.id)",
  ]) {
    assert.ok(appJs.includes(token), `app.js missing Wave 2 wiring token: ${token}`);
  }

  // 3. Behavioral verification of resolveInboxBadgeCount, scheduleInboxChatSeen & notifyNativeDesktopForInboxItems
  const fnStart = appJs.indexOf("function resolveInboxBadgeCount(");
  const fnEnd = appJs.indexOf("function openNewChatHome(", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "inbox badge/seen/notify helpers must exist in app.js");

  const apiCalls = [];
  const nativeMsgs = [];
  const handledEvents = [];
  let pendingTimers = [];
  let timerIdSeq = 1;
  let nowMs = 1_700_000_000_000;
  let mockInboxSnap = { items: [] };
  let mockBadgeCount = 1;
  let mockTotalCount = 5;

  const badgeEl = {
    textContent: "0",
    _hidden: true,
    classList: {
      toggle(cls, force) {
        if (cls === "hidden") badgeEl._hidden = Boolean(force);
      },
    },
  };

  const state = {
    inboxCount: 0,
    automationsActiveCount: 0,
    notifiedInboxIds: new Set(),
    activeView: { kind: "chat", id: "chat_a" },
    splitView: false,
    secondaryView: null,
  };

  const sandbox = {
    state,
    window: {
      WorkbenchInboxPanel: {
        getBadgeCount: () => mockBadgeCount,
        getTotalCount: () => mockTotalCount,
        getSnapshot: () => mockInboxSnap,
        handleEvent: (ev) => handledEvents.push(ev),
      },
    },
    document: {
      getElementById: (id) => (id === "sidebarInboxBadge" ? badgeEl : null),
    },
    postNativeDesktopMessage: (msg) => nativeMsgs.push(msg),
    api: async (url, init) => {
      apiCalls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, badgeCount: 0, total: 0, items: [] };
    },
    Date: { now: () => nowMs },
    setTimeout: (fn, ms) => {
      const id = timerIdSeq++;
      pendingTimers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = pendingTimers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    Map,
    Set,
    Array,
    Number,
    Math,
    String,
    Boolean,
    JSON,
  };

  vm.runInNewContext(
    `${appJs.slice(fnStart, fnEnd)}\nthis.resolveInboxBadgeCount = resolveInboxBadgeCount;\nthis.syncSidebarInboxBadge = syncSidebarInboxBadge;\nthis.scheduleInboxChatSeen = scheduleInboxChatSeen;\nthis.notifyNativeDesktopForInboxItems = notifyNativeDesktopForInboxItems;`,
    sandbox,
  );

  // Badge count prefers badgeCount (even when 0 and total > 0), falls back to total, then panel getBadgeCount
  assert.equal(sandbox.resolveInboxBadgeCount({ badgeCount: 0, total: 7, items: [{}, {}] }), 0);
  assert.equal(sandbox.resolveInboxBadgeCount({ badgeCount: 2, total: 7 }), 2);
  assert.equal(sandbox.resolveInboxBadgeCount({ total: 4 }), 4);
  assert.equal(sandbox.resolveInboxBadgeCount(null), 1);

  // Desktop notifications only fire for pending_question / pending_approval / critical / automation_failed
  sandbox.notifyNativeDesktopForInboxItems([
    { id: "n1", type: "member_error", priority: "normal", title: "普通异常" },
    { id: "n2", type: "batch_done", priority: "high", title: "批次汇总" },
    { id: "n3", type: "mr_attention", priority: "high", title: "普通 MR 关注" },
    { id: "n4", type: "pending_question", priority: "high", title: "待回答问题", chatId: "chat_a" },
    { id: "n5", type: "pending_approval", priority: "critical", title: "高危待审批", chatId: "chat_a" },
    { id: "n6", type: "automation_failed", priority: "high", title: "定时任务失败" },
    { id: "n7", type: "mr_attention", priority: "critical", title: "阻塞 MR" },
    { id: "n8", type: "pending_question", priority: "critical", dismissed: true, title: "已忽略项" },
  ]);
  const notifiedIds = nativeMsgs.filter((m) => m.type === "notify").map((m) => m.itemId);
  assert.deepEqual(notifiedIds, ["n4", "n5", "n6", "n7"]);

  // scheduleInboxChatSeen skips when inboxCount === 0 and no auto-decay item for chat
  sandbox.scheduleInboxChatSeen("chat_a");
  assert.equal(pendingTimers.length, 0, "must not call /api/inbox/seen when nothing pending for chat");

  // Fires once (debounced + deduped) when snapshot has member_error / batch_done for that chat
  mockInboxSnap = { items: [{ id: "err_1", type: "member_error", chatId: "chat_a", priority: "normal" }] };
  sandbox.scheduleInboxChatSeen("chat_a");
  sandbox.scheduleInboxChatSeen("chat_a");
  const activeTimers = pendingTimers.filter((t) => !t.cleared);
  assert.equal(activeTimers.length, 1, "rapid duplicate navigations should coalesce into a single debounced timer");
  activeTimers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].url, "/api/inbox/seen");
  assert.deepEqual(apiCalls[0].body, { chatId: "chat_a" });
  assert.equal(handledEvents.some((e) => e.type === "inbox_snapshot"), true);

  // Within dedupe window, re-entering same chat does not re-fire
  pendingTimers = [];
  nowMs += 500;
  state.inboxCount = 2;
  sandbox.scheduleInboxChatSeen("chat_a");
  assert.equal(pendingTimers.length, 0, "dedupe window should suppress repeat /api/inbox/seen for same chat");

  // After dedupe window passes, fires again when state.inboxCount > 0
  nowMs += 2000;
  sandbox.scheduleInboxChatSeen("chat_a");
  assert.equal(pendingTimers.length, 1);
});

test("context-meter & app.js sync auto/manual compacting state, 0% compacting visibility, post-compact 0% reset, and monochrome CSS rules", () => {
  const meterJs = readUi("context-meter.js");
  const meterCss = readUi("context-meter.css");
  const appJs = readUi("app.js");

  // 1. Calm Monochrome guardrails on context-meter.css (no spinner/pulse/glow/heavy colored borders)
  assert.equal(/animation\s*:|@keyframes|pulse|glow|spin/i.test(meterCss), false, "context-meter.css must not use spinner/pulse/glow animations");
  assert.ok(meterCss.includes(".ctx-compact-btn.is-compacting"), "context-meter.css must style compacting state");
  assert.ok(meterCss.includes("html.dark .ctx-compact-btn.is-compacting"), "context-meter.css must support dark theme compacting state");

  // 2. Load WorkbenchContextMeter in VM and verify rendering across auto/manual/0%/reset states
  const meterSandbox = { window: {} };
  vm.runInNewContext(meterJs, meterSandbox);
  const meter = meterSandbox.window.WorkbenchContextMeter;
  assert.ok(meter && typeof meter.renderHtml === "function");

  // Auto-compacting at high usage renders disabled "自动压缩中…"
  const autoHtml = meter.renderHtml(
    { inputTokens: 880_000, outputTokens: 5_000, contextTokens: 880_000, contextWindowMax: 1_000_000, contextUsagePct: 88 },
    { chatId: "chat_1", compactLoading: true, compactMode: "auto", showCompactButton: "auto" },
  );
  assert.ok(autoHtml.includes("自动压缩中…"));
  assert.ok(autoHtml.includes('data-ctx-compacting="auto"'));
  assert.ok(autoHtml.includes("disabled"));

  // Compacting at 0% usage MUST still show compacting indicator button
  const zeroAutoHtml = meter.renderHtml(
    { inputTokens: 0, outputTokens: 0, contextTokens: 0, contextWindowMax: 1_000_000, contextUsagePct: 0, compacting: true, compactingMode: "auto" },
    { chatId: "chat_1", showCompactButton: "auto" },
  );
  assert.ok(zeroAutoHtml.includes("自动压缩中…"), "0% usage while auto-compacting must still render compacting button");
  assert.ok(zeroAutoHtml.includes("is-compacting"));
  assert.ok(zeroAutoHtml.includes("disabled"));

  const zeroManualHtml = meter.renderHtml(
    { inputTokens: 0, outputTokens: 0, contextTokens: 0, contextWindowMax: 1_000_000, contextUsagePct: 0 },
    { chatId: "chat_1", compactLoading: true, compactMode: "manual", showCompactButton: "auto" },
  );
  assert.ok(zeroManualHtml.includes("压缩中…"), "0% usage while manual compacting must still render compacting button");
  assert.ok(!zeroManualHtml.includes("自动压缩中…"));

  // 3. Extract resolveChatCompactingState, extractChatUsageSnapshot, syncContextMeterForContainer from app.js
  const fnStart = appJs.indexOf("function resolveChatCompactingState(");
  const fnEnd = appJs.indexOf("async function setChatPermissionMode(", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "context meter helpers must exist in app.js");

  const host = {
    innerHTML: "",
    dataset: {},
    addEventListener: () => {},
    removeEventListener: () => {},
    contains: () => false,
  };
  const container = {
    querySelector: (sel) => (sel === "[data-context-meter-host]" ? host : null),
  };
  const appSandbox = {
    state: {
      compactingChats: new Set(),
      config: { agent: { model: "gemini-2.5-pro" } },
    },
    window: {
      WorkbenchContextMeter: meter,
      WorkbenchPermissionDock: null,
    },
    describeActiveModel: () => ({ contextWindowMax: 1_000_000 }),
    triggerChatCompact: () => {},
    api: async () => ({}),
    showToast: () => {},
    ensureChatHydrated: async () => {},
  };
  vm.runInNewContext(
    `${appJs.slice(fnStart, fnEnd)}\nthis.resolveChatCompactingState = resolveChatCompactingState;\nthis.extractChatUsageSnapshot = extractChatUsageSnapshot;\nthis.syncContextMeterForContainer = syncContextMeterForContainer;`,
    appSandbox,
  );

  // Backend auto-compacting chat -> shows "自动压缩中…" even when state.compactingChats does NOT contain chat.id
  const chatAutoCompacting = {
    id: "chat_ac",
    compacting: true,
    compactingMode: "auto",
    usage: {
      inputTokens: 900_000,
      outputTokens: 5_000,
      totalTokens: 905_000,
      contextTokens: 900_000,
      contextWindowMax: 1_000_000,
      contextUsagePct: 90,
      compacting: true,
      compactingMode: "auto",
    },
    members: [
      { id: "m1", role: "moderator", label: "主管理", runtime: { compacting: true, compactingMode: "auto" } },
    ],
    timeline: [
      { kind: "member", usage: { inputTokens: 900_000, totalTokens: 905_000, contextTokens: 900_000, contextWindowMax: 1_000_000, contextUsagePct: 90 } },
    ],
  };
  appSandbox.syncContextMeterForContainer(container, chatAutoCompacting);
  assert.ok(host.innerHTML.includes("自动压缩中…"));
  assert.ok(host.innerHTML.includes("90%"));

  // After compact completes (usage reset to null, compacting=false, context_compacted appended after old 90% message):
  // meter MUST refresh immediately back to 0% and MUST NOT fall back to pre-compact timeline message usage!
  const chatPostCompact = {
    id: "chat_ac",
    compacting: false,
    compactingMode: "",
    usage: null,
    members: [
      { id: "m1", role: "moderator", label: "主管理", lastUsage: null, runtime: { compacting: false, compactingMode: "", usage: null } },
    ],
    timeline: [
      { kind: "member", usage: { inputTokens: 900_000, totalTokens: 905_000, contextTokens: 900_000, contextWindowMax: 1_000_000, contextUsagePct: 90 } },
      { kind: "system", text: "已执行自动上下文压缩", meta: { eventType: "context_compacted", mode: "auto" } },
    ],
  };
  const postUsage = appSandbox.extractChatUsageSnapshot(chatPostCompact);
  assert.equal(postUsage.contextUsagePct, 0, "post-compact usage must reset to 0% rather than leaking pre-compact timeline usage");
  assert.equal(postUsage.contextTokens, 0);

  appSandbox.syncContextMeterForContainer(container, chatPostCompact);
  assert.ok(host.innerHTML.includes('data-ctx-pct="0"'), "DOM must immediately refresh to 0%");
  assert.ok(!host.innerHTML.includes("自动压缩中…"), "compacting state must clear after compact finishes");
  assert.ok(!host.innerHTML.includes("90%"), "pre-compact percentage must not linger");

  // 4. Verify SSE wiring for context_compacting and context_compacted in app.js
  assert.ok(appJs.includes('es.addEventListener("context_compacting"'));
  assert.ok(appJs.includes('es.addEventListener("context_compacted"'));

  // 5. P0-1 & P2 UI regressions: unreliable cumulative usage rendering & ctxMeterSig change detection
  const unreliableHtml = meter.renderHtml(
    {
      inputTokens: 4_760_000,
      outputTokens: 80_000,
      cachedTokens: 3_000_000,
      totalTokens: 4_840_000,
      contextTokens: 0,
      contextWindowMax: 1_000_000,
      contextUsagePct: 0,
      contextUsageReliable: false,
    },
    { chatId: "chat_unrel", showCompactButton: "auto" },
  );
  assert.ok(unreliableHtml.includes('data-ctx-level="normal"'));
  assert.ok(unreliableHtml.includes('data-ctx-reliable="0"'));
  assert.ok(unreliableHtml.includes("width: 0%"));
  assert.ok(unreliableHtml.includes('<span class="ctx-meter-pct">--</span>'));
  assert.ok(unreliableHtml.includes("累计 4.84M"));
  assert.ok(unreliableHtml.includes("仅累计统计，无单步上下文水位"));
  assert.ok(!unreliableHtml.includes("4.84M/1M"));
  assert.ok(!unreliableHtml.includes('data-ctx-action="compact"'), "unreliable state must not auto-show compact button");

  // Explicit showCompactButton: true or compactLoading: true still shows button when unreliable
  const unreliableExplicitBtn = meter.renderHtml(
    { inputTokens: 4_760_000, totalTokens: 4_760_000, contextTokens: 0, contextWindowMax: 1_000_000, contextUsageReliable: false },
    { chatId: "chat_unrel", showCompactButton: true },
  );
  assert.ok(unreliableExplicitBtn.includes('data-ctx-action="compact"'));

  const unreliableCompactingBtn = meter.renderHtml(
    { inputTokens: 4_760_000, totalTokens: 4_760_000, contextTokens: 0, contextWindowMax: 1_000_000, contextUsageReliable: false },
    { chatId: "chat_unrel", compactLoading: true, compactMode: "manual", showCompactButton: "auto" },
  );
  assert.ok(unreliableCompactingBtn.includes("压缩中…"));

  // ctxMeterSig must re-render when contextUsagePct stays 0 but contextUsageReliable flips (true -> false)
  const chatReliableZero = {
    id: "chat_sig_flip",
    compacting: false,
    usage: {
      inputTokens: 1000,
      outputTokens: 0,
      totalTokens: 1000,
      contextTokens: 0,
      contextWindowMax: 1_000_000,
      contextUsagePct: 0,
      contextUsageReliable: true,
    },
    members: [],
    timeline: [],
  };
  appSandbox.syncContextMeterForContainer(container, chatReliableZero);
  assert.ok(host.innerHTML.includes('data-ctx-reliable="1"'));
  const chatUnreliableZero = {
    ...chatReliableZero,
    usage: { ...chatReliableZero.usage, contextUsageReliable: false },
  };
  appSandbox.syncContextMeterForContainer(container, chatUnreliableZero);
  assert.ok(host.innerHTML.includes('data-ctx-reliable="0"'), "sig must include contextUsageReliable and force re-render");
  assert.ok(host.innerHTML.includes('<span class="ctx-meter-pct">--</span>'));

  // extractChatUsageSnapshot prefers reliable member over historical dirty member (>1.5x window)
  const multiMemberChat = {
    id: "chat_multi_p2",
    usage: null,
    members: [
      {
        id: "m_dirty",
        role: "moderator",
        lastUsage: { inputTokens: 4_760_000, totalTokens: 4_760_000, contextTokens: 4_760_000, contextWindowMax: 1_000_000, contextUsagePct: 100 },
      },
      {
        id: "m_clean",
        role: "dev",
        lastUsage: { inputTokens: 250_000, totalTokens: 255_000, contextTokens: 250_000, contextWindowMax: 1_000_000, contextUsagePct: 25, contextUsageReliable: true },
      },
    ],
    timeline: [],
  };
  const picked = appSandbox.extractChatUsageSnapshot(multiMemberChat);
  assert.equal(picked.contextUsagePct, 25);
  assert.equal(picked.contextTokens, 250_000);
});

test("Codex & Antigravity UI softening: shared tokens, home ghost workspace picker, and slimmed sidebar rows", () => {
  const html = readUi("index.html");
  const styles = readUi("styles.css");
  const mobile = readUi("mobile.css");
  const appJs = readUi("app.js");

  // 1. Shared light & soft charcoal dark tokens + theme-color sync
  assert.match(html, /<meta\s+name="theme-color"\s+content="#141518"\s+id="themeColorMeta"\s*\/>/i);
  assert.ok(html.includes('var themeColor = isLight ? "#ffffff" : "#141518";'), "index.html boot script must use #141518 dark theme-color");
  assert.ok(appJs.includes('dark: "#141518"'), "app.js THEME_CHROME_COLORS.dark must be #141518");

  for (const token of [
    "--sidebar: #f6f6f7;",
    "--sidebar-fg: #2b2d33;",
    "--text: #1f2024;",
    "--text-secondary: #52555e;",
    "--text-muted: #7a7e88;",
    "--canvas: #141518;",
    "--sidebar: #101114;",
    "--surface: #1a1b1f;",
    "--surface-raised: #202227;",
    "--text: #e6e7eb;",
    "--ink-inverse: #141518;",
    "--ease-soft: cubic-bezier(0.2, 0.8, 0.2, 1);",
    "text-rendering: optimizeLegibility;",
    "font-optical-sizing: auto;",
    "font-size: 13.5px;",
    "line-height: 1.55;",
    "line-height: 1.74;",
  ]) {
    assert.ok(styles.includes(token), `styles.css missing Codex/Antigravity softening token: ${token}`);
  }
  // Error & warning semantics remain preserved
  assert.ok(styles.includes("--red-fg: #c10007;") && styles.includes("--red-fg: #ff6467;"));
  assert.ok(styles.includes("--amber-fg: #bb4d00;") && styles.includes("--amber-fg: #ffb900;"));

  // 2. Home hero, composer & flat workspace/directory picker
  assert.match(styles, /\.new-chat-stage\s*\{[^}]*max-width:\s*680px;/s);
  assert.match(styles, /\.new-chat-title\s*\{[^}]*font-size:\s*24px;[^}]*font-weight:\s*500;/s);
  assert.match(styles, /\.new-chat-ws-pill\s*\{[^}]*background:\s*transparent;/s);
  assert.ok(styles.includes(".t3-popover.is-ws-picker-popover"), "styles.css must define flat workspace picker popover");
  assert.ok(mobile.includes(".t3-popover.is-ws-picker-popover"), "mobile.css must include responsive workspace picker popover");
  assert.equal(appJs.includes("t3-ws-chip-row"), false, "app.js must remove legacy .t3-ws-chip-row pill cloud");
  assert.ok(appJs.includes("data-pop-toggle-custom-cwd"), "app.js must collapse custom CWD input behind toggle action");
  assert.ok(appJs.includes("data-pop-create-ws"), "app.js must preserve create workspace action");
  assert.equal(
    appJs.includes('<span class="ws-chevron-wrap" style='),
    false,
    "sidebar workspace chevron must not hardcode ws.color",
  );

  // Behavioral verification of formatCompactCwdPath
  const fmtStart = appJs.indexOf("function formatCompactCwdPath(");
  const fmtEnd = appJs.indexOf("function getDraftAttachments(", fmtStart);
  assert.ok(fmtStart >= 0 && fmtEnd > fmtStart, "formatCompactCwdPath must exist");
  const fmtSandbox = { String };
  vm.runInNewContext(`${appJs.slice(fmtStart, fmtEnd)}\nthis.formatCompactCwdPath = formatCompactCwdPath;`, fmtSandbox);
  assert.equal(fmtSandbox.formatCompactCwdPath("/Users/alice/workspace/demo/"), "~/workspace/demo");
  assert.equal(fmtSandbox.formatCompactCwdPath("/home/bob/app"), "~/app");
  assert.equal(fmtSandbox.formatCompactCwdPath("/opt/project"), "/opt/project");

  // 3. Behavioral verification of slimmed renderCollabChatRowHtml across idle, busy, pending-question, and recovery states
  const escStart = appJs.indexOf("function esc(");
  const escEnd = appJs.indexOf("function fmtTime(", escStart);
  const sbStart = appJs.indexOf("function getChatPendingQuestionCount(");
  const sbEnd = appJs.indexOf("let _lastCollabSidebarStructSig =", sbStart);
  assert.ok(escStart >= 0 && escEnd > escStart && sbStart >= 0 && sbEnd > sbStart);

  const rowSandbox = {
    window: {},
    state: { activeView: { kind: "new" }, secondaryView: null, splitView: false },
    SVG: { folderMove: "<svg/>", pinSm: "<pin/>" },
    getLinkedSession: (c) => (c.linkedSessionId ? { sessionId: c.linkedSessionId } : null),
    normalizeChatRecovery: (c) => c.recovery || null,
    formatRecoveryReason: (r) => r || "",
    fmtShortAgo: () => "3m",
    renderStatusIndicator: (busy, color) =>
      busy ? '<span class="status-dot is-running"></span>' : color ? `<span class="status-dot ${color}"></span>` : "",
    Array,
    Number,
    Boolean,
    String,
  };
  vm.runInNewContext(`${appJs.slice(escStart, escEnd)}\n${appJs.slice(sbStart, sbEnd)}`, rowSandbox);

  // Idle chat with MR + channel + lastMessagePreview -> clean single-line row, zero subrow & zero low-value pills, tooltip retains metadata
  const idleHtml = rowSandbox.renderCollabChatRowHtml({
    id: "chat_idle",
    title: "闲置对话标题",
    status: "active",
    busy: false,
    updatedAt: Date.now(),
    linkedSessionId: "group_42",
    lastMessagePreview: { author: "主管理", text: "这是一条不应占满侧边栏的预览" },
    members: [
      { id: "m1", label: "主管理", role: "moderator", runtime: {} },
      { id: "m2", label: "MR评审", role: "mr_review", mr: { mrId: "998" }, runtime: {} },
    ],
  });
  assert.equal(idleHtml.includes("thread-row-sub"), false, "idle collab row must be a single line without thread-row-sub");
  assert.equal(idleHtml.includes("sidebar-role-pill"), false, "idle collab row must not render pill clutter");
  assert.ok(idleHtml.includes("MR !998"), "idle row title tooltip should retain MR info");
  assert.ok(idleHtml.includes("已关联外部通道"), "idle row title tooltip should retain linked channel info");

  // Busy parallel chat -> renders light second line with .thread-row-preview for live patching, no parallel pill
  const busyHtml = rowSandbox.renderCollabChatRowHtml({
    id: "chat_busy",
    title: "并行运行中",
    status: "active",
    busy: true,
    updatedAt: Date.now(),
    members: [
      { id: "m1", label: "研发A", role: "dev", runtime: { busy: true, lastActivity: "编辑 styles.css" } },
      { id: "m2", label: "研发B", role: "dev", runtime: { busy: true, lastActivity: "跑单测" } },
    ],
  });
  assert.ok(busyHtml.includes("thread-row-sub"), "busy collab row must show light second-line status");
  assert.ok(busyHtml.includes("thread-row-preview"), "busy collab row must keep .thread-row-preview for in-place updates");
  assert.ok(busyHtml.includes("研发A、研发B"), "busy preview must mention running members");
  assert.equal(busyHtml.includes("2并行"), false, "busy collab row must not render redundant parallel pill");

  // Recovering chat -> renders second line without capsule pill
  const recHtml = rowSandbox.renderCollabChatRowHtml({
    id: "chat_rec",
    title: "重启恢复对话",
    status: "active",
    busy: false,
    updatedAt: Date.now(),
    recovery: { status: "resuming", members: [{ memberLabel: "主管理", lastActivity: "恢复上下文" }] },
    members: [{ id: "m1", label: "主管理", role: "moderator", runtime: {} }],
  });
  assert.ok(recHtml.includes("thread-row-sub") && recHtml.includes("断点恢复中"));
  assert.equal(recHtml.includes("recovery-resuming"), false, "recovering row should use calm text status instead of pill");
});

test("QA fixes: topbar primary resource count contract, 1280x800 workspace popover whole-row snapping, and worker preview line-clamp", () => {
  const styles = readUi("styles.css");
  const mobile = readUi("mobile.css");
  const appJs = readUi("app.js");

  // 1. [P1] Topbar workbench badge counts only primary resources via WorkbenchPane contract with process/hidden fallback
  assert.ok(
    appJs.includes("? getChatPrimaryResourceCount(chat)"),
    "renderCollabChatPane must compute topbar resCount via getChatPrimaryResourceCount(chat)",
  );
  assert.ok(
    appJs.includes("syncChatWorkbenchBadgeInDom(targetChat)"),
    "resource_updated SSE listener must sync topbar workbench badge in-place",
  );

  const fnStart = appJs.indexOf("function getChatPrimaryResourceCount(");
  const fnEnd = appJs.indexOf("function renderCollabChatPane(", fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "getChatPrimaryResourceCount helper must exist in app.js");

  const sampleChat = {
    id: "chat_res_badge",
    resources: [
      { id: "r_doc", kind: "doc", tier: "primary", title: "设计文档" },
      { id: "r_plain", kind: "evidence", title: "截图佐证" },
      { id: "r_hidden", kind: "doc", hidden: true, title: "已隐藏" },
      { id: "r_proc_top", kind: "test", tier: "process", title: "过程命令日志" },
      { id: "r_proc_meta", kind: "browser", meta: { tier: "process" }, title: "临时链接" },
      { id: "r_proc_noise", kind: "artifact", meta: { noiseTier: "process" }, title: "噪音附件" },
      { id: "r_sec", kind: "test", tier: "secondary", title: "折叠过程记录" },
      { id: "r_sec_pinned", kind: "test", tier: "secondary", pinned: true, title: "用户置顶过程记录" },
    ],
  };

  // Fallback path (no WorkbenchPane/AgentWorkbench helper) excludes hidden, process, and unpinned secondary
  const fallbackSandbox = { window: {}, Number, Math, Array, String, Boolean };
  vm.runInNewContext(
    `${appJs.slice(fnStart, fnEnd)}\nthis.getChatPrimaryResourceCount = getChatPrimaryResourceCount;`,
    fallbackSandbox,
  );
  assert.equal(fallbackSandbox.getChatPrimaryResourceCount(sampleChat), 3);
  assert.equal(fallbackSandbox.getChatPrimaryResourceCount({ id: "c_empty", resources: [] }), 0);
  assert.equal(fallbackSandbox.getChatPrimaryResourceCount(null), 0);

  // Shared contract path: prefers window.WorkbenchPane.getPrimaryResourceCount(chat) when available
  const contractCalls = [];
  const contractSandbox = {
    window: {
      WorkbenchPane: {
        getPrimaryResourceCount: (chat) => {
          contractCalls.push(chat.id);
          return 2;
        },
      },
      AgentWorkbench: {
        getPrimaryResourceCount: () => 99,
      },
    },
    Number,
    Math,
    Array,
    String,
    Boolean,
  };
  vm.runInNewContext(
    `${appJs.slice(fnStart, fnEnd)}\nthis.getChatPrimaryResourceCount = getChatPrimaryResourceCount;`,
    contractSandbox,
  );
  assert.equal(contractSandbox.getChatPrimaryResourceCount(sampleChat), 2);
  assert.deepEqual(contractCalls, ["chat_res_badge"]);

  // Secondary global fallback: uses window.AgentWorkbench.getPrimaryResourceCount(chat) if WorkbenchPane absent
  const agentWbSandbox = {
    window: {
      AgentWorkbench: {
        getPrimaryResourceCount: () => 4,
      },
    },
    Number,
    Math,
    Array,
    String,
    Boolean,
  };
  vm.runInNewContext(
    `${appJs.slice(fnStart, fnEnd)}\nthis.getChatPrimaryResourceCount = getChatPrimaryResourceCount;`,
    agentWbSandbox,
  );
  assert.equal(agentWbSandbox.getChatPrimaryResourceCount(sampleChat), 4);

  // 2. [P2] Workspace picker popover whole-row boundary snapping & non-shrinking flex items
  assert.match(styles, /\.t3-wsp-scroll\s*\{[^}]*position:\s*relative;[^}]*scroll-padding-block:\s*4px;/s);
  assert.match(styles, /\.t3-wsp-item\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.match(styles, /\.t3-wsp-list\s*\{[^}]*flex-shrink:\s*0;/s);
  assert.ok(
    appJs.includes('t3Popover.querySelector(".t3-wsp-scroll")') &&
      appJs.includes("wspScrollEl.style.maxHeight ="),
    "fitModelPopoverToViewport must snap .t3-wsp-scroll maxHeight to whole item boundaries",
  );

  // 3. [P2] .gc-worker-card-preview uses margin-bottom instead of padding-bottom alongside -webkit-line-clamp: 2
  assert.match(
    styles,
    /\.gc-worker-card-preview\s*\{[^}]*padding:\s*0\s+12px\s+0\s+44px;[^}]*margin:\s*0\s+0\s+9px;[^}]*-webkit-line-clamp:\s*2;/s,
    "styles.css .gc-worker-card-preview must have 0 bottom padding and use margin-bottom to prevent 3rd-line slicing",
  );
  assert.match(
    mobile,
    /\.gc-worker-card-preview\s*\{[^}]*padding:\s*0\s+11px\s+0\s+11px;[^}]*margin-bottom:\s*8px;/s,
    "mobile.css .gc-worker-card-preview must also replace padding-bottom with margin-bottom",
  );
});

test("all frontend JavaScript files in src/ui pass node --check with zero syntax errors", () => {
  const jsFiles = fs
    .readdirSync(UI_DIR)
    .filter((f) => f.endsWith(".js"))
    .sort();
  assert.ok(jsFiles.length >= 16, `expected >=16 JS files in src/ui, found ${jsFiles.length}`);

  for (const file of jsFiles) {
    const absPath = path.join(UI_DIR, file);
    execFileSync(process.execPath, ["--check", absPath], { encoding: "utf8" });
  }
});
