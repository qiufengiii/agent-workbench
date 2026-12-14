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
    "/selection-comment.css",
    "/mobile.css",
  ]);
  for (const href of cssHrefs) {
    assert.ok(allowedCoreStyles.has(href), `unexpected non-core stylesheet hardcoded in index.html: ${href}`);
  }

  const allowedCoreScripts = new Set([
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
    "/global-search.js",
    "/chat-ref-picker.js",
    "/memory-panel.js",
    "/ask-user-question.js",
    "/sidebar-context-menu.js",
    "/selection-comment.js",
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
