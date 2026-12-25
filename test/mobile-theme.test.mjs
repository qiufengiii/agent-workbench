import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

function createFakeElement(tagName) {
  const attrs = new Map();
  const classes = new Set();
  const children = [];
  const el = {
    tagName: String(tagName || "DIV").toUpperCase(),
    parentNode: null,
    children,
    style: {},
    innerHTML: "",
    textContent: "",
    title: "",
    classList: {
      add(...names) {
        for (const n of names) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(k, v) {
      attrs.set(String(k), String(v));
    },
    getAttribute(k) {
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = el;
      children.push(child);
      return child;
    },
    replaceChild(next, prev) {
      const idx = children.indexOf(prev);
      assert.ok(idx >= 0, "replaceChild target not found in parent");
      if (next.parentNode) next.remove();
      prev.parentNode = null;
      next.parentNode = el;
      children[idx] = next;
      return prev;
    },
    remove() {
      if (!el.parentNode) return;
      const siblings = el.parentNode.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) siblings.splice(idx, 1);
      el.parentNode = null;
    },
    get offsetHeight() {
      return 844;
    },
  };
  return el;
}

function createHeadDocument({ initialTheme = "dark" } = {}) {
  const docEl = createFakeElement("html");
  if (initialTheme === "dark") docEl.classList.add("dark");
  const head = createFakeElement("head");
  const body = createFakeElement("body");

  const statusMeta = createFakeElement("meta");
  statusMeta.setAttribute("name", "apple-mobile-web-app-status-bar-style");
  statusMeta.setAttribute("id", "appleStatusBarStyleMeta");
  statusMeta.setAttribute("content", "default");
  head.appendChild(statusMeta);

  const schemeMeta = createFakeElement("meta");
  schemeMeta.setAttribute("name", "color-scheme");
  schemeMeta.setAttribute("id", "colorSchemeMeta");
  schemeMeta.setAttribute("content", "dark");
  head.appendChild(schemeMeta);

  const themeMeta = createFakeElement("meta");
  themeMeta.setAttribute("name", "theme-color");
  themeMeta.setAttribute("id", "themeColorMeta");
  themeMeta.setAttribute("content", "#0d0d10");
  head.appendChild(themeMeta);

  const btnToggleTheme = createFakeElement("button");
  btnToggleTheme.setAttribute("id", "btnToggleTheme");
  const appShell = createFakeElement("div");
  const sidebar = createFakeElement("aside");
  const sidebarBackdrop = createFakeElement("div");
  sidebarBackdrop.setAttribute("id", "sidebarBackdrop");
  sidebarBackdrop.classList.add("hidden");

  const extraById = new Map([
    ["btnToggleTheme", btnToggleTheme],
    ["sidebarBackdrop", sidebarBackdrop],
  ]);

  const doc = {
    documentElement: docEl,
    head,
    body,
    createElement: (tag) => createFakeElement(tag),
    getElementsByTagName(tag) {
      if (String(tag).toLowerCase() === "head") return [head];
      return [];
    },
    getElementById(id) {
      for (const child of head.children) {
        if (child.getAttribute("id") === id) return child;
      }
      return extraById.get(id) || null;
    },
    querySelectorAll(sel) {
      const m = /^meta\[name="([^"]+)"\]$/.exec(sel);
      if (m) {
        return head.children.filter((c) => c.tagName === "META" && c.getAttribute("name") === m[1]);
      }
      return [];
    },
    querySelector(sel) {
      if (sel === ".app-shell") return appShell;
      if (sel === ".sidebar") return sidebar;
      if (sel === ".app-shell.mobile-drawer-open") {
        return appShell.classList.contains("mobile-drawer-open") ? appShell : null;
      }
      const m = /^meta\[name="([^"]+)"\]$/.exec(sel);
      if (m) {
        return head.children.find((c) => c.tagName === "META" && c.getAttribute("name") === m[1]) || null;
      }
      return null;
    },
  };

  return {
    doc,
    docEl,
    head,
    body,
    themeMeta,
    schemeMeta,
    statusMeta,
    appShell,
    sidebar,
    sidebarBackdrop,
  };
}

function extractFirstInlineHeadScript(html) {
  const headMatch = html.match(/<head>([\s\S]*?)<\/head>/i);
  assert.ok(headMatch, "HTML <head> section missing");
  const scriptMatch = headMatch[1].match(/<script>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, "Inline boot <script> missing in <head>");
  return scriptMatch[1];
}

test("index.html, login.html, manifest.json, and CSS enforce mobile light/dark top chrome invariants", () => {
  const indexHtml = readUi("index.html");
  const loginHtml = readUi("login.html");
  const manifest = JSON.parse(readUi("manifest.json"));
  const stylesCss = readUi("styles.css");
  const mobileCss = readUi("mobile.css");

  for (const [name, html] of [
    ["index.html", indexHtml],
    ["login.html", loginHtml],
  ]) {
    assert.match(
      html,
      /<meta\s+name="viewport"\s+content="[^"]*viewport-fit=cover[^"]*"\s*\/>/i,
      `${name} must enable viewport-fit=cover for safe-area-inset-top`,
    );
    assert.match(
      html,
      /<meta\s+name="apple-mobile-web-app-status-bar-style"\s+content="default"[^>]*\/>/i,
      `${name} must set apple-mobile-web-app-status-bar-style=default for adaptive light/dark status bar`,
    );
    assert.match(
      html,
      /<meta\s+name="color-scheme"\s+content="dark"\s+id="colorSchemeMeta"\s*\/>/i,
      `${name} must declare color-scheme meta with id=colorSchemeMeta`,
    );
    const expectedDarkThemeColor = "#212121";
    assert.match(
      html,
      new RegExp(`<meta\\s+name="theme-color"\\s+content="${expectedDarkThemeColor}"\\s+id="themeColorMeta"\\s*\\/>`, "i"),
      `${name} must declare theme-color meta with id=themeColorMeta`,
    );
  }

  // Manifest theme_color/background_color stay synced with soft dark theme tokens
  assert.equal(manifest.theme_color, "#212121", "manifest.json theme_color must match soft dark canvas #212121");
  assert.equal(manifest.background_color, "#171717", "manifest.json background_color must match soft dark sidebar #171717");

  assert.match(stylesCss, /:root\s*\{[^}]*color-scheme:\s*light;/s);
  assert.match(stylesCss, /html\.dark\s*\{[^}]*color-scheme:\s*dark;/s);
  assert.match(stylesCss, /\.app-shell\s*\{[^}]*background:\s*var\(--canvas\);/s);
  assert.match(stylesCss, /\.sidebar-head\s*\{[^}]*background:\s*var\(--sidebar\);/s);
  assert.match(loginHtml, /:root\s*\{[^}]*color-scheme:\s*light;/s);
  assert.match(loginHtml, /html\.dark\s*\{[^}]*color-scheme:\s*dark;/s);
  assert.match(mobileCss, /html\.dark\s+\.sidebar-backdrop\s*\{/);
});

test("early boot scripts in index.html and login.html replace theme-color meta and sync color-scheme in light mode", () => {
  for (const file of ["index.html", "login.html"]) {
    const bootScript = extractFirstInlineHeadScript(readUi(file));

    // Light mode boot
    const lightDom = createHeadDocument({ initialTheme: "dark" });
    const lightStorage = new Map([["workbench_theme", "light"]]);
    const lightWindow = {};
    vm.runInNewContext(bootScript, {
      window: lightWindow,
      document: lightDom.doc,
      localStorage: {
        getItem: (k) => (lightStorage.has(k) ? lightStorage.get(k) : null),
      },
    });

    assert.equal(lightDom.docEl.classList.contains("dark"), false, `${file}: dark class removed in light boot`);
    assert.equal(lightDom.docEl.style.colorScheme, "light", `${file}: colorScheme synced to light`);
    assert.equal(lightDom.docEl.style.backgroundColor, "#ffffff", `${file}: root bg synced to #ffffff`);
    assert.equal(lightDom.doc.getElementById("colorSchemeMeta").getAttribute("content"), "light");
    const replacedMeta = lightDom.doc.getElementById("themeColorMeta");
    assert.notEqual(replacedMeta, lightDom.themeMeta, `${file}: theme-color meta node must be replaced`);
    assert.equal(replacedMeta.getAttribute("content"), "#ffffff");
    assert.equal(lightDom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);

    // Default dark mode boot
    const expectedDarkThemeColor = "#212121";
    const darkDom = createHeadDocument({ initialTheme: "dark" });
    vm.runInNewContext(bootScript, {
      window: {},
      document: darkDom.doc,
      localStorage: { getItem: () => null },
    });
    assert.equal(darkDom.docEl.classList.contains("dark"), true);
    assert.equal(darkDom.docEl.style.colorScheme, "dark");
    assert.equal(darkDom.docEl.style.backgroundColor, expectedDarkThemeColor);
    assert.equal(darkDom.doc.getElementById("colorSchemeMeta").getAttribute("content"), "dark");
    assert.equal(darkDom.doc.getElementById("themeColorMeta").getAttribute("content"), expectedDarkThemeColor);
  }
});

test("app.js applyTheme replaces theme-color/color-scheme metas and re-syncs after mobile drawer closes", () => {
  const appSrc = readUi("app.js");

  const startIdx = appSrc.indexOf("const THEME_CHROME_COLORS = {");
  const endIdx = appSrc.indexOf("function syncPreferenceControls()", startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, "theme chrome helpers not found in src/ui/app.js");
  const themeChunk = appSrc.slice(startIdx, endIdx);

  const drawerStart = appSrc.indexOf("function openMobileDrawer()");
  const drawerEnd = appSrc.indexOf("function getMobileNavBadgeInfo()", drawerStart);
  assert.ok(drawerStart >= 0 && drawerEnd > drawerStart, "mobile drawer helpers not found in src/ui/app.js");
  const drawerChunk = appSrc.slice(drawerStart, drawerEnd);

  const dom = createHeadDocument({ initialTheme: "dark" });
  const rafQueue = [];
  const savedPrefs = [];
  const nativeMessages = [];

  const sandbox = {
    document: dom.doc,
    state: { theme: "dark", mobileDrawerOpen: false, settingsOpen: false },
    SVG: { sun: "<sun/>", moon: "<moon/>" },
    isMobileViewport: () => true,
    savePref: (k, v) => savedPrefs.push([k, v]),
    postNativeWindowMessage: (msg) => nativeMessages.push(msg),
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
  };

  vm.runInNewContext(`${themeChunk}\n${drawerChunk}`, sandbox, { filename: "app-theme-harness.js" });

  // 1. Open mobile drawer (simulating tapping hamburger on phone), then toggle to light mode
  sandbox.openMobileDrawer();
  assert.equal(sandbox.state.mobileDrawerOpen, true);
  assert.equal(dom.sidebarBackdrop.classList.contains("hidden"), false);

  const metaBeforeLight = dom.doc.getElementById("themeColorMeta");
  sandbox.toggleTheme();

  assert.equal(sandbox.state.theme, "light");
  assert.equal(dom.docEl.classList.contains("dark"), false);
  assert.equal(dom.docEl.style.colorScheme, "light");
  assert.equal(dom.docEl.style.backgroundColor, "#ffffff");
  assert.equal(dom.body.style.colorScheme, "light");
  assert.equal(dom.body.style.backgroundColor, "#ffffff");

  const metaAfterLight = dom.doc.getElementById("themeColorMeta");
  assert.notEqual(metaAfterLight, metaBeforeLight, "applyTheme must replace theme-color meta node");
  assert.equal(metaAfterLight.getAttribute("content"), "#ffffff");
  assert.equal(dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);
  assert.equal(dom.doc.getElementById("colorSchemeMeta").getAttribute("content"), "light");
  assert.equal(dom.doc.querySelectorAll('meta[name="color-scheme"]').length, 1);
  assert.equal(dom.doc.getElementById("appleStatusBarStyleMeta").getAttribute("content"), "default");
  assert.deepEqual(savedPrefs.at(-1), ["workbench_theme", "light"]);
  assert.deepEqual({ ...nativeMessages.at(-1) }, { action: "setWindowTheme", theme: "light" });

  // Drain rAF from applyTheme
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(dom.docEl.classList.contains("theme-switching"), false);

  // 2. Close mobile drawer -> must trigger post-overlay chrome re-sync so WebKit re-samples light top bar
  sandbox.closeMobileDrawer();
  assert.equal(sandbox.state.mobileDrawerOpen, false);
  assert.equal(dom.sidebarBackdrop.classList.contains("hidden"), true);
  assert.equal(rafQueue.length, 1, "closing mobile drawer after theme change schedules chrome re-sync");

  rafQueue.shift()();
  const metaAfterDrawerClose = dom.doc.getElementById("themeColorMeta");
  assert.notEqual(metaAfterDrawerClose, metaAfterLight, "post-overlay re-sync replaces theme-color meta");
  assert.equal(metaAfterDrawerClose.getAttribute("content"), "#ffffff");
  assert.equal(dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);

  // 3. Toggle back to dark mode while settings modal is open, then close modal
  sandbox.state.settingsOpen = true;
  sandbox.toggleTheme();
  assert.equal(sandbox.state.theme, "dark");
  assert.equal(dom.docEl.classList.contains("dark"), true);
  assert.equal(dom.docEl.style.colorScheme, "dark");
  assert.equal(dom.docEl.style.backgroundColor, "#212121");
  assert.equal(dom.body.style.colorScheme, "dark");
  assert.equal(dom.body.style.backgroundColor, "#212121");
  assert.equal(dom.doc.getElementById("themeColorMeta").getAttribute("content"), "#212121");
  assert.equal(dom.doc.getElementById("colorSchemeMeta").getAttribute("content"), "dark");
  assert.deepEqual(savedPrefs.at(-1), ["workbench_theme", "dark"]);
  assert.deepEqual({ ...nativeMessages.at(-1) }, { action: "setWindowTheme", theme: "dark" });

  while (rafQueue.length) rafQueue.shift()();
  const metaBeforeModalClose = dom.doc.getElementById("themeColorMeta");
  sandbox.state.settingsOpen = false;
  sandbox.flushPendingMobileChromeResync();
  assert.equal(rafQueue.length, 1, "closing settings modal after theme change schedules chrome re-sync");
  rafQueue.shift()();
  assert.notEqual(dom.doc.getElementById("themeColorMeta"), metaBeforeModalClose);
  assert.equal(dom.doc.getElementById("themeColorMeta").getAttribute("content"), "#212121");
});

test("UI slimming removes duplicate sidebar/settings controls and preserves null-safety & workbench contracts", () => {
  const indexHtml = readUi("index.html");
  const appSrc = readUi("app.js");
  const stylesCss = readUi("styles.css");
  const mobileCss = readUi("mobile.css");

  // Removed duplicate DOM controls in index.html
  assert.equal(indexHtml.includes('id="btnQuickNewChat"'), false, "sidebar collab header must not duplicate #btnQuickNewChat");
  assert.equal(indexHtml.includes('id="btnSettingsToggleTheme"'), false, "settings must not duplicate #btnSettingsToggleTheme");
  assert.equal(indexHtml.includes('id="prefHideNoiseGroups"'), false, "settings must not duplicate #prefHideNoiseGroups");

  // Null-safety in app.js for removed controls
  assert.equal(
    /getElementById\("prefHideNoiseGroups"\)\./.test(appSrc),
    false,
    "app.js must not dereference removed #prefHideNoiseGroups without optional chaining",
  );
  assert.equal(
    /getElementById\("btnSettingsToggleTheme"\)\./.test(appSrc),
    false,
    "app.js must not dereference removed #btnSettingsToggleTheme without optional chaining",
  );

  // Unified composer & 4-in-1 stop button
  assert.match(appSrc, /data-t3-plus-btn/, "composer must provide unified + menu button");
  assert.match(appSrc, /data-t3-model-btn/, "composer must preserve data-t3-model-btn for unified config and ⌘⇧M");
  assert.match(appSrc, /data-t3-inline-stop/, "composer must provide unified inline stop button");
  assert.match(appSrc, /data-t3-ws-cwd-btn/, "home pane must provide unified workspace/cwd picker");

  // Workbench contracts remain intact
  assert.match(indexHtml, /id="workbenchPane"/);
  assert.match(appSrc, /data-wb-overview-host/);
  assert.match(appSrc, /data-toggle-workbench/);
  assert.match(appSrc, /data-toggle-members/);
  assert.match(appSrc, /data-open-invite-role/);
  assert.match(stylesCss, /\.workspace-main\.workbench-active\s+\.chat-topbar\s+\[data-toggle-split\]/);

  // Mobile hover-less actions & sidebar move button cleanup
  assert.match(mobileCss, /\.gc-msg-more-btn\s*\{\s*display:\s*inline-flex;/);
  assert.match(mobileCss, /\.thread-row-action\s*\{\s*display:\s*none\s*!important;/);
});

test("CSS content-visibility containment excludes live bubbles, open mobile action menus, and unmeasured prose rows", () => {
  const stylesCss = readUi("styles.css");
  const workbenchCss = readUi("workbench.css");
  const appSrc = readUi("app.js");

  assert.match(
    stylesCss,
    /\.gc-row\[data-prose-hydrated="1"\]:not\(\.gc-row-live\):not\(\.actions-open\):not\(\.search-jump-highlight\)\s*\{[\s\S]*?content-visibility:\s*auto;/,
    "content-visibility: auto on .gc-row must guard against unmeasured prose, live bubbles, open actions, and search highlights",
  );
  assert.match(stylesCss, /\.audit-item\s*\{[\s\S]*?content-visibility:\s*auto;/);
  assert.match(workbenchCss, /\.wb-diff-file\s*\{[\s\S]*?content-visibility:\s*auto;/);
  assert.match(workbenchCss, /\.wb-code-chunk\s*\{[\s\S]*?content-visibility:\s*auto;/);
  assert.match(appSrc, /c\.row\.setAttribute\("data-prose-hydrated",\s*"1"\)/);
});
