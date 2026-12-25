import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT, "src", "ui");

const readUi = (name) => fs.readFileSync(path.join(UI_DIR, name), "utf8");
const extractAttrs = (html, re) => {
  const out = [];
  let m;
  while ((m = re.exec(html)) !== null) out.push(m[1]);
  return out;
};

test("src/ui/app.js passes node --check with zero syntax errors", () => {
  execFileSync(process.execPath, ["--check", path.join(UI_DIR, "app.js")], { stdio: "pipe" });
});

test("index.html loads all HUD & Composer Pro CSS/JS in strict dependency order and exposes required DOM hooks", () => {
  const html = readUi("index.html");
  const css = extractAttrs(html, /<link\s+[^>]*rel="stylesheet"[^>]*href="([^"]+)"/gi);
  const js = extractAttrs(html, /<script\s+[^>]*src="([^"]+)"/gi);

  for (const href of ["/usage-panel.css", "/hooks-panel.css", "/composer-pro.css"]) {
    assert.ok(css.includes(href), `missing stylesheet ${href}`);
    assert.ok(css.indexOf(href) < css.indexOf("/mobile.css"), `${href} must precede /mobile.css`);
    assert.ok(fs.existsSync(path.join(UI_DIR, href.slice(1))), `asset missing on disk: ${href}`);
  }
  assert.equal(css[css.length - 1], "/mobile.css", "/mobile.css must remain last");

  const newScripts = [
    "/usage-charts.js",
    "/usage-panel.js",
    "/hooks-panel.js",
    "/project-group-helper.js",
    "/composer-pro.js",
    "/composer-snippets.js",
  ];
  for (const src of newScripts) {
    assert.ok(js.includes(src), `missing script ${src}`);
    assert.ok(js.indexOf(src) < js.indexOf("/app.js"), `${src} must precede /app.js`);
    assert.ok(fs.existsSync(path.join(UI_DIR, src.slice(1))), `script missing on disk: ${src}`);
  }
  assert.ok(js.indexOf("/usage-charts.js") < js.indexOf("/usage-panel.js"), "usage-charts.js must load before usage-panel.js");
  assert.equal(js[js.length - 1], "/app.js", "/app.js must remain last");

  for (const id of ["btnOpenUsageView", "btnToggleProjectGrouping", "hooksPanelRoot"]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing id="${id}"`);
  }
});

test("app.js wires Usage panel, Hooks panel, Project Grouping, and full Composer Pro lifecycle", () => {
  const appJs = readUi("app.js");
  const requiredTokens = [
    // Usage & Hooks panels
    "btnOpenUsageView",
    "openUsagePage",
    'view.kind === "usage"',
    "window.WorkbenchUsagePanel?.mount",
    "window.WorkbenchUsagePanel?.unmount",
    "window.WorkbenchUsagePanel?.init",
    "hooksPanelRoot",
    "window.WorkbenchHooksPanel?.mount",
    "window.WorkbenchHooksPanel?.init",
    // Project grouping
    "btnToggleProjectGrouping",
    "data-toggle-project",
    "window.WorkbenchProjectGrouping?.groupChatsByProject",
    "window.WorkbenchProjectGrouping?.setGroupMode",
    // Composer Pro catalog, /, @, #
    "window.WorkbenchComposerPro.init",
    "ensureComposerCatalog",
    "getSkillSlashItems",
    "applySkillSlashSelection",
    "getExtendedMentionItems",
    "getHashContextItems",
    "fetchAndMountHashContext",
    "data-cp-hash-popover",
    "data-cp-chip-slot",
    "data-cp-perm-btn",
    "data-cp-deliv-slot",
    "renderPermissionTriggerHtml",
    "renderPermissionMenuHtml",
    "renderBusyDeliveryPillHtml",
    "formatTokenEstimateLabel",
    "data-pop-hash-ctx",
    "data-pop-templates",
    "data-pop-history",
    "data-pop-focus",
    "data-pop-toggle-send-key",
    "_cpOpenFocus",
    "composerContexts",
    "delivery:",
    "requestId: makeClientRequestId()",
    // Snippets, drafts, history, templates, smart editor, focus editor
    "WorkbenchComposerSnippets?.saveDraft",
    "WorkbenchComposerSnippets?.loadDraft",
    "WorkbenchComposerSnippets?.clearDraft",
    "WorkbenchComposerSnippets?.pushHistory",
    "WorkbenchComposerSnippets?.openHistorySearch",
    "WorkbenchComposerSnippets?.openTemplateLibrary",
    "WorkbenchComposerSnippets?.openFocusEditor",
    "WorkbenchComposerSnippets?.attachSmartEditor",
  ];
  for (const tok of requiredTokens) {
    assert.ok(appJs.includes(tok), `app.js missing wiring token: ${tok}`);
  }
  for (const removed of ["data-cp-quick-bar-slot", "cp-toolbar-links", "data-cp-open-history", "data-cp-open-templates", "data-cp-open-focus"]) {
    assert.ok(!appJs.includes(removed), `app.js must remove bloated composer token: ${removed}`);
  }
  assert.ok(appJs.includes("const isDefaultDownward = false;"), "fitModelPopoverToViewport must default upward on all panes");
  assert.ok(appJs.includes('["model", "ws-cwd", "plus", "perm"].includes(openPopoverKind)'), "fitModelPopoverToViewport must cover model/ws-cwd/plus/perm");
  assert.ok(appJs.includes("fitFloatingMenuAbove(slashPopover") && appJs.includes("fitFloatingMenuAbove(hashPopover") && appJs.includes("fitFloatingMenuAbove(popover,"), "slash, hash, and mention popovers must share upward viewport fit");
  const cpCss = readUi("composer-pro.css");
  const stylesCss = readUi("styles.css");
  const chatRefCss = readUi("chat-ref-picker.css");
  assert.ok(!cpCss.includes(".new-chat-composer-container .t3-slash-popover.is-flip-up"), "redundant home slash is-flip-up special case must be removed");
  for (const sel of [".new-chat-composer-container .t3-popover", ".new-chat-composer-container .gc-mention-popover", ".new-chat-composer-container .t3-slash-popover", ".new-chat-composer-container .cp-hash-popover", ".new-chat-composer-container .t3-popover.is-flip-down", ".new-chat-composer-container .t3-slash-popover.is-flip-down", ".cp-hash-popover.is-flip-down"]) {
    assert.ok(cpCss.includes(sel), `composer-pro.css missing popover direction rule: ${sel}`);
  }
  assert.ok(!/\.new-chat-composer-container\s+\.gc-mention-popover\s*\{[^}]*top\s*:\s*calc\(100%\s*\+\s*8px\)/s.test(chatRefCss), "chat-ref-picker.css must not force @ mention popover downward on Home");
  assert.match(chatRefCss, /\.gc-mention-popover:has\(\.gc-mention-option-chatref\)\s*\{\s*width:\s*min\(440px,\s*100%\);/s, "chatref mention popover must use min(440px, 100%)");
  assert.match(stylesCss, /\.gc-mention-popover\s*\{[^}]*width:\s*min\(440px,\s*100%\);[^}]*border:\s*1px solid var\(--border\);/s, "gc-mention-popover shell must use unified 440px width and border");
  assert.match(stylesCss, /\.cp-hash-popover\s*\{[^}]*width:\s*min\(440px,\s*100%\);[^}]*border:\s*1px solid var\(--border\);/s, "cp-hash-popover shell must use unified 440px width and border");
  assert.match(stylesCss, /\.t3-slash-popover\s*\{[^}]*width:\s*min\(440px,\s*100%\);[^}]*border:\s*1px solid var\(--border\);/s, "t3-slash-popover shell must use unified 440px width and border");
  assert.ok(!/\.gc-mention-option\.active\s*\{[^}]*accent-surface/s.test(stylesCss), ".gc-mention-option.active must not use var(--accent-surface)");
  assert.ok(!/\.t3-slash-opt[^}]*\.active\s*\{[^}]*accent-surface/s.test(stylesCss), ".t3-slash-opt.active must not use var(--accent-surface)");
  assert.ok(!/\.t3-slash-cmd\s*\{[^}]*var\(--blue\)/s.test(stylesCss), ".t3-slash-cmd must not use var(--blue)");
  assert.match(stylesCss, /\.t3-pop-kbd\s*\{[^}]*background:\s*transparent;/s, ".t3-pop-kbd must be borderless transparent text");
  assert.match(cpCss, /\.t3-popover\.is-plus-popover[^{]*\{[^}]*width:\s*248px;[^}]*border:\s*1px solid var\(--border\);/s, "+ menu must be 248px wide with 1px var(--border)");
  assert.ok(!appJs.includes('<span class="cp-menu-tag">@${esc(item.kind)}</span>'), "@ mention cap items must not repeat @kind badge per row");
  assert.ok(appJs.includes('slash: \'<svg width="14" height="14"'), "SVG.slash must use standard 14px dimensions");
  assert.ok(appJs.includes('row("data-pop-hash-ctx", SVG.layers, "工作区上下文", "#")') && !appJs.includes('"# 工作区上下文"'), "+ menu must omit redundant # prefix on 工作区上下文");
  assert.ok(appJs.includes('<div class="t3-pop-item-title">发送快捷键</div></div><span class="t3-pop-kbd">${sendKeyMode === "cmd_enter" ? "⌘Enter" : "Enter"}</span>') && !appJs.includes('class="t3-pop-kbd">切换</span>'), "+ menu send-key row must display current shortcut value without 切换 pill");
  assert.ok(appJs.includes("const sameTitle =") && appJs.includes('c.kind === "skill"') && appJs.includes("t3-slash-top") && appJs.includes("t3-slash-lead"), "renderSlashPopover must deduplicate skill names and use two-row top/lead structure");
});

test("new-chat home centers logo + welcome hero and docks composer at bottom on desktop and mobile", () => {
  const appJs = readUi("app.js");
  const styles = readUi("styles.css");
  const mobile = readUi("mobile.css");

  const heroMatch = appJs.match(/<div class="new-chat-hero">([\s\S]*?)<\/div>\s*<div class="new-chat-composer-wrap">/);
  assert.ok(heroMatch, "app.js must render .new-chat-hero followed by .new-chat-composer-wrap");
  const heroHtml = heroMatch[1];
  assert.ok(heroHtml.includes('class="new-chat-logo"'), "hero must include .new-chat-logo");
  assert.ok(heroHtml.includes("<polyline") && heroHtml.includes("<line"), "logo must inline monochrome >_ SVG mark");
  assert.ok(heroHtml.includes("今天想一起推进什么？"), "hero must preserve welcome title");
  assert.ok(!heroHtml.includes("new-chat-subtitle") && !heroHtml.includes("输入任务，或用 / · @ · # 调用 Skill 与工作区上下文"), "hero must omit .new-chat-subtitle");

  assert.match(styles, /\.new-chat-body\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*overflow:\s*hidden;/s);
  assert.match(styles, /\.new-chat-stage\s*\{[^}]*flex:\s*1;[^}]*max-width:\s*760px;[^}]*min-height:\s*0;[^}]*margin:\s*0;[^}]*justify-content:\s*space-between;/s);
  assert.match(styles, /\.new-chat-hero\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*justify-content:\s*center;/s);
  assert.match(styles, /\.new-chat-logo\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px;[^}]*border-radius:\s*11px;[^}]*var\(--surface-raised\)[^}]*var\(--border-strong\)[^}]*var\(--ink\)/s);
  assert.match(styles, /html\.dark\s+\.new-chat-logo\s*\{[^}]*var\(--border-strong\)[^}]*var\(--ink\)/s);
  assert.ok(!styles.includes(".new-chat-subtitle"), "styles.css must omit .new-chat-subtitle");
  assert.ok(!styles.includes(".t3-subfooter-right"), "styles.css must omit .t3-subfooter-right");
  for (const noise of ["零拷贝引用本地文件或目录路径", "↑↓ 切换 · Enter 选中", "↑↓ 切换 · Enter 执行", "t3-subfooter-right", "点击上方「新建对话」开始"]) {
    assert.ok(!appJs.includes(noise), `app.js must omit redundant copy: ${noise}`);
  }
  const plusFnMatch = appJs.match(/const renderPlusMenuPopover = \(\) => \{[\s\S]*?fitModelPopoverToViewport/);
  assert.ok(plusFnMatch && !plusFnMatch[0].includes("t3-pop-item-desc"), "renderPlusMenuPopover must omit .t3-pop-item-desc");
  assert.match(styles, /\.new-chat-composer-wrap\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*760px;[^}]*flex-shrink:\s*0;[^}]*margin:\s*0 auto;/s);

  assert.match(mobile, /\.new-chat-body\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*env\(safe-area-inset-bottom,\s*0px\)[^}]*overflow:\s*hidden;/s);
  assert.match(mobile, /\.new-chat-stage\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*width:\s*100%;[^}]*margin:\s*0;/s);
});

test("button-triggered .t3-popover anchors directly above clicked trigger and clamps to viewport", () => {
  const appJs = readUi("app.js");
  assert.ok(appJs.includes("const positionPopoverToTrigger = ("), "app.js must define positionPopoverToTrigger");
  assert.ok(appJs.includes("const clearPopoverInlinePos = ("), "app.js must define clearPopoverInlinePos");
  assert.ok(appJs.includes("activePopoverTrigger = plusBtn"), "plus menu must anchor to plusBtn");
  assert.ok(appJs.includes("activePopoverTrigger = permBtn"), "permission menu must anchor to permBtn");
  assert.ok(appJs.includes("activePopoverTrigger = wsCwdBtn"), "workspace/cwd menu must anchor to wsCwdBtn");
  assert.ok(appJs.includes('if (openPopoverKind === "ws-cwd") return wsCwdBtn || container.querySelector("[data-t3-cwd-btn]");'), "ws-cwd lookup must cover [data-t3-cwd-btn]");

  const start = appJs.indexOf("  const clearPopoverInlinePos = (");
  const end = appJs.indexOf("  const fitModelPopoverToViewport = (");
  assert.ok(start > 0 && end > start, "unable to extract popover positioning helpers");
  const snippet = appJs.slice(start, end);

  const makeClassList = () => {
    const set = new Set();
    return {
      contains: (c) => set.has(c),
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? (set.delete(c), false) : (set.add(c), true)) : force ? (set.add(c), true) : (set.delete(c), false)),
    };
  };
  const makeHarness = ({ innerWidth = 1280, innerHeight = 800, containerRect, popWidth = 240, popHeight = 220 }) => {
    const posContainer = { getBoundingClientRect: () => containerRect };
    const popoverEl = {
      classList: makeClassList(),
      style: { left: "99px", right: "9px", top: "9px", bottom: "9px", maxHeight: "9px" },
      offsetWidth: popWidth,
      offsetHeight: popHeight,
      scrollHeight: popHeight,
      closest: (sel) => (sel === ".t3-composer-container" ? posContainer : null),
      querySelector: () => null,
      getBoundingClientRect: () => ({ width: popWidth, height: popHeight, left: containerRect.left, top: containerRect.top, right: containerRect.left + popWidth, bottom: containerRect.top + popHeight }),
    };
    const sandbox = {
      window: { innerWidth, innerHeight },
      document: { documentElement: { clientWidth: innerWidth, clientHeight: innerHeight } },
      container: posContainer,
      box: posContainer,
      t3Popover: popoverEl,
      plusBtn: null,
      permBtn: null,
      wsCwdBtn: null,
      openPopoverKind: "perm",
      activePopoverTrigger: null,
      modelPopoverResizeHandler: null,
      isPopoverOpen: () => true,
      resolvePopoverClipBounds: () => ({ top: 0, bottom: innerHeight, vh: innerHeight }),
    };
    vm.runInNewContext(
      `${snippet}\nglobalThis.__out = { positionPopoverToTrigger, clearPopoverInlinePos, resetModelPopoverLayout };`,
      sandbox,
    );
    return { popoverEl, ...sandbox.__out };
  };

  // 1. Anchors 8px above clicked button and aligns left edge
  const h1 = makeHarness({ containerRect: { left: 260, top: 620, right: 1020, bottom: 760, width: 760, height: 140 }, popWidth: 228, popHeight: 160 });
  const r1 = h1.positionPopoverToTrigger(h1.popoverEl, { getBoundingClientRect: () => ({ left: 480, top: 710, right: 540, bottom: 736, width: 60, height: 26 }) });
  assert.equal(r1.openDownward, false);
  assert.equal(h1.popoverEl.style.bottom, "58px");
  assert.equal(h1.popoverEl.style.top, "auto");
  assert.equal(h1.popoverEl.style.left, "220px");
  assert.equal(h1.popoverEl.style.right, "auto");

  // 2. Clamps right viewport overflow (1280 - 12 - 308 = 960 -> 960 - 260 = 700)
  const h2 = makeHarness({ containerRect: { left: 260, top: 620, right: 1260, bottom: 760, width: 1000, height: 140 }, popWidth: 308, popHeight: 280 });
  h2.positionPopoverToTrigger(h2.popoverEl, { getBoundingClientRect: () => ({ left: 1120, top: 710, right: 1190, bottom: 736, width: 70, height: 26 }) });
  assert.equal(h2.popoverEl.style.left, "700px");

  // 3. Clamps left viewport overflow (edgePad 12 - containerRect.left 20 = -8)
  const h3 = makeHarness({ containerRect: { left: 20, top: 620, right: 420, bottom: 760, width: 400, height: 140 }, popWidth: 228, popHeight: 160 });
  h3.positionPopoverToTrigger(h3.popoverEl, { getBoundingClientRect: () => ({ left: 4, top: 710, right: 50, bottom: 736, width: 46, height: 26 }) });
  assert.equal(h3.popoverEl.style.left, "-8px");

  // 4. Flips below button when top space is critically tight and bottom space is larger
  const h4 = makeHarness({ innerHeight: 420, containerRect: { left: 100, top: 10, right: 700, bottom: 120, width: 600, height: 110 }, popWidth: 240, popHeight: 260 });
  const r4 = h4.positionPopoverToTrigger(h4.popoverEl, { getBoundingClientRect: () => ({ left: 180, top: 40, right: 240, bottom: 68, width: 60, height: 28 }) });
  assert.equal(r4.openDownward, true);
  assert.equal(h4.popoverEl.classList.contains("is-flip-down"), true);
  assert.equal(h4.popoverEl.style.top, "66px");
  assert.equal(h4.popoverEl.style.bottom, "auto");

  // 5. resetModelPopoverLayout clears all inline coordinates
  h1.resetModelPopoverLayout();
  for (const prop of ["left", "right", "top", "bottom", "maxHeight"]) {
    assert.equal(h1.popoverEl.style[prop], "", `reset must clear inline ${prop}`);
  }
});
