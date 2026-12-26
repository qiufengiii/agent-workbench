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
  const listeners = new Map();
  const dataset = {};
  const el = {
    tagName: String(tagName || "DIV").toUpperCase(),
    parentNode: null,
    children,
    style: {},
    dataset,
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
      const key = String(k);
      const val = String(v);
      attrs.set(key, val);
      if (key.startsWith("data-")) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        dataset[camel] = val;
      }
    },
    getAttribute(k) {
      return attrs.has(String(k)) ? attrs.get(String(k)) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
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

function createFakeStorage(entries = [], { readOnly = false } = {}) {
  const map = new Map(entries);
  const writes = [];
  const storage = {
    map,
    writes,
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
  };
  if (!readOnly) {
    storage.setItem = (k, v) => {
      const key = String(k);
      const val = String(v);
      map.set(key, val);
      writes.push(["set", key, val]);
    };
    storage.removeItem = (k) => {
      const key = String(k);
      map.delete(key);
      writes.push(["remove", key]);
    };
  }
  return storage;
}

function createFakeMatchMedia(initialDark = false, { legacyOnly = false } = {}) {
  let dark = Boolean(initialDark);
  const changeListeners = [];
  const mq = {
    get matches() {
      return dark;
    },
    media: "(prefers-color-scheme: dark)",
  };
  if (legacyOnly) {
    mq.addListener = (fn) => changeListeners.push(fn);
    mq.removeListener = (fn) => {
      const idx = changeListeners.indexOf(fn);
      if (idx >= 0) changeListeners.splice(idx, 1);
    };
  } else {
    mq.addEventListener = (type, fn) => {
      if (type === "change") changeListeners.push(fn);
    };
    mq.removeEventListener = (type, fn) => {
      if (type === "change") {
        const idx = changeListeners.indexOf(fn);
        if (idx >= 0) changeListeners.splice(idx, 1);
      }
    };
  }
  return {
    matchMedia: (query) => (String(query).includes("prefers-color-scheme: dark") ? mq : { matches: false, media: query, addEventListener() {}, addListener() {} }),
    emitChange(nextDark, { updateMatches = true } = {}) {
      if (updateMatches) dark = Boolean(nextDark);
      for (const fn of changeListeners) fn({ matches: Boolean(nextDark), media: mq.media });
    },
    get listenerCount() {
      return changeListeners.length;
    },
  };
}

function createHeadDocument({ initialTheme = "light" } = {}) {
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
  schemeMeta.setAttribute("content", "light dark");
  head.appendChild(schemeMeta);

  const themeMetaLight = createFakeElement("meta");
  themeMetaLight.setAttribute("name", "theme-color");
  themeMetaLight.setAttribute("content", "#ffffff");
  themeMetaLight.setAttribute("media", "(prefers-color-scheme: light)");
  head.appendChild(themeMetaLight);

  const themeMetaDark = createFakeElement("meta");
  themeMetaDark.setAttribute("name", "theme-color");
  themeMetaDark.setAttribute("content", "#212121");
  themeMetaDark.setAttribute("media", "(prefers-color-scheme: dark)");
  head.appendChild(themeMetaDark);

  const btnToggleTheme = createFakeElement("button");
  btnToggleTheme.setAttribute("id", "btnToggleTheme");
  const btnLoginTheme = createFakeElement("button");
  btnLoginTheme.setAttribute("id", "btnLoginTheme");
  const appShell = createFakeElement("div");
  const sidebar = createFakeElement("aside");
  const sidebarBackdrop = createFakeElement("div");
  sidebarBackdrop.setAttribute("id", "sidebarBackdrop");
  sidebarBackdrop.classList.add("hidden");

  const extraById = new Map([
    ["btnToggleTheme", btnToggleTheme],
    ["btnLoginTheme", btnLoginTheme],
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
    themeMetaLight,
    themeMetaDark,
    schemeMeta,
    statusMeta,
    btnToggleTheme,
    btnLoginTheme,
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

function extractLastInlineBodyScript(html) {
  const bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/i);
  assert.ok(bodyMatch, "HTML <body> section missing");
  const scripts = [...bodyMatch[1].matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1, "Inline <script> missing in <body>");
  return scripts[scripts.length - 1][1];
}

test("index.html, login.html, manifest.json, and CSS enforce system-default light/dark top chrome invariants", () => {
  const indexHtml = readUi("index.html");
  const loginHtml = readUi("login.html");
  const manifest = JSON.parse(readUi("manifest.json"));
  const stylesCss = readUi("styles.css");
  const mobileCss = readUi("mobile.css");

  for (const [name, html] of [
    ["index.html", indexHtml],
    ["login.html", loginHtml],
  ]) {
    assert.match(html, /<html\s+lang="zh-CN"\s*>/i, `${name} must not hardcode static class="dark" on <html>`);
    assert.doesNotMatch(html, /<html[^>]*class="[^"]*\bdark\b/i, `${name} must default <html> without dark class`);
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
      /<meta\s+name="color-scheme"\s+content="light dark"\s+id="colorSchemeMeta"\s*\/>/i,
      `${name} must declare color-scheme="light dark" meta with id=colorSchemeMeta`,
    );
    assert.match(
      html,
      /<meta\s+name="theme-color"\s+content="#ffffff"\s+media="\(prefers-color-scheme:\s*light\)"\s*\/>/i,
      `${name} must declare light media-queried theme-color meta`,
    );
    assert.match(
      html,
      /<meta\s+name="theme-color"\s+content="#212121"\s+media="\(prefers-color-scheme:\s*dark\)"\s*\/>/i,
      `${name} must declare dark media-queried theme-color meta`,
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

test("early boot scripts in index.html and login.html default to system, migrate stale dark caches, and collapse head metas", () => {
  for (const file of ["index.html", "login.html"]) {
    const bootScript = extractFirstInlineHeadScript(readUi(file));

    const cases = [
      { label: "empty + system light", entries: [], systemDark: false, expectedMode: "system", expectedResolved: "light" },
      { label: "empty + system dark", entries: [], systemDark: true, expectedMode: "system", expectedResolved: "dark" },
      { label: "empty + no matchMedia", entries: [], noMatchMedia: true, expectedMode: "system", expectedResolved: "light" },
      { label: "invalid + system light", entries: [["workbench_theme", "sepia"]], systemDark: false, expectedMode: "system", expectedResolved: "light" },
      { label: "system + system dark", entries: [["workbench_theme", "system"]], systemDark: true, expectedMode: "system", expectedResolved: "dark" },
      { label: "legacy light + system dark", entries: [["workbench_theme", "light"]], systemDark: true, expectedMode: "light", expectedResolved: "light" },
      {
        label: "polluted legacy dark (no source) + system light",
        entries: [["workbench_theme", "dark"]],
        systemDark: false,
        expectedMode: "system",
        expectedResolved: "light",
        expectedSavedTheme: "system",
        expectedSource: null,
      },
      {
        label: "polluted legacy dark (non-user source) + system light",
        entries: [["workbench_theme", "dark"], ["workbench_theme_source", "auto"]],
        systemDark: false,
        expectedMode: "system",
        expectedResolved: "light",
        expectedSavedTheme: "system",
        expectedSource: null,
      },
      {
        label: "polluted legacy dark (readOnly storage) + system light",
        entries: [["workbench_theme", "dark"]],
        systemDark: false,
        readOnly: true,
        expectedMode: "system",
        expectedResolved: "light",
      },
      {
        label: "explicit user dark + system light",
        entries: [["workbench_theme", "dark"], ["workbench_theme_source", "user"]],
        systemDark: false,
        expectedMode: "dark",
        expectedResolved: "dark",
        expectedSavedTheme: "dark",
        expectedSource: "user",
      },
    ];

    for (const tc of cases) {
      const dom = createHeadDocument({ initialTheme: "light" });
      const storage = createFakeStorage(tc.entries, { readOnly: tc.readOnly });
      const nativeMessages = [];
      const win = {};
      if (!tc.noMatchMedia) win.matchMedia = createFakeMatchMedia(tc.systemDark).matchMedia;
      if (file === "index.html") {
        win.webkit = {
          messageHandlers: {
            nativeBrowser: { postMessage: (msg) => nativeMessages.push({ ...msg }) },
          },
        };
      }
      vm.runInNewContext(bootScript, { window: win, document: dom.doc, localStorage: storage });

      const expectedDark = tc.expectedResolved === "dark";
      const expectedColor = expectedDark ? "#212121" : "#ffffff";
      assert.equal(dom.docEl.classList.contains("dark"), expectedDark, `${file} [${tc.label}]: dark class`);
      assert.equal(dom.docEl.dataset.themeMode, tc.expectedMode, `${file} [${tc.label}]: dataset.themeMode`);
      assert.equal(dom.docEl.getAttribute("data-theme-mode"), tc.expectedMode, `${file} [${tc.label}]: data-theme-mode attr`);
      assert.equal(dom.docEl.style.colorScheme, tc.expectedResolved, `${file} [${tc.label}]: colorScheme`);
      assert.equal(dom.docEl.style.backgroundColor, expectedColor, `${file} [${tc.label}]: backgroundColor`);
      assert.equal(dom.doc.querySelectorAll('meta[name="color-scheme"]').length, 1, `${file} [${tc.label}]: single color-scheme meta`);
      assert.equal(dom.doc.getElementById("colorSchemeMeta").getAttribute("content"), tc.expectedResolved);
      assert.equal(dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1, `${file} [${tc.label}]: single theme-color meta`);
      assert.equal(dom.doc.getElementById("themeColorMeta").getAttribute("content"), expectedColor);
      if (tc.expectedSavedTheme !== undefined) {
        assert.equal(storage.getItem("workbench_theme"), tc.expectedSavedTheme, `${file} [${tc.label}]: migrated workbench_theme`);
      }
      if (tc.expectedSource !== undefined) {
        assert.equal(storage.getItem("workbench_theme_source"), tc.expectedSource, `${file} [${tc.label}]: workbench_theme_source`);
      }
      if (file === "index.html") {
        assert.deepEqual(nativeMessages, [{ action: "setWindowTheme", theme: tc.expectedResolved, mode: tc.expectedMode }]);
      }
    }
  }
});

test("app.js handles 3-state cycling, legacy migration, matchMedia/storage/pageshow sync, toast, and overlay chrome re-sync", () => {
  const appSrc = readUi("app.js");

  const prefStart = appSrc.indexOf("const THEME_STORAGE_KEY =");
  const prefEnd = appSrc.indexOf("const INITIAL_THEME_MODE =", prefStart);
  assert.ok(prefStart >= 0 && prefEnd > prefStart, "theme preference helpers not found in src/ui/app.js");
  const prefChunk = appSrc.slice(prefStart, prefEnd);

  const startIdx = appSrc.indexOf("const THEME_CHROME_COLORS = {");
  const endIdx = appSrc.indexOf("function syncPreferenceControls()", startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx, "theme chrome helpers not found in src/ui/app.js");
  const themeChunk = appSrc.slice(startIdx, endIdx);

  const drawerStart = appSrc.indexOf("function openMobileDrawer()");
  const drawerEnd = appSrc.indexOf("function getMobileNavBadgeInfo()", drawerStart);
  assert.ok(drawerStart >= 0 && drawerEnd > drawerStart, "mobile drawer helpers not found in src/ui/app.js");
  const drawerChunk = appSrc.slice(drawerStart, drawerEnd);

  const setupHarness = ({ entries = [], systemDark = false, legacyOnly = false } = {}) => {
    const dom = createHeadDocument({ initialTheme: "light" });
    const storage = createFakeStorage(entries);
    const mqCtl = createFakeMatchMedia(systemDark, { legacyOnly });
    const windowListeners = new Map();
    const rafQueue = [];
    const savedPrefs = [];
    const nativeMessages = [];
    const toasts = [];
    const win = {
      matchMedia: mqCtl.matchMedia,
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
      emitWindow(type, ev = {}) {
        for (const fn of windowListeners.get(type) || []) fn(ev);
      },
    };
    const sandbox = {
      window: win,
      document: dom.doc,
      localStorage: storage,
      state: { themeMode: "system", theme: "light", mobileDrawerOpen: false, settingsOpen: false },
      SVG: { monitor: "<monitor/>", sun: "<sun/>", moon: "<moon/>" },
      isMobileViewport: () => true,
      savePref: (k, v) => {
        savedPrefs.push([k, v]);
        storage.setItem(k, v);
      },
      showToast: (msg, isError = false, opts = null) => toasts.push({ msg, isError, opts }),
      postNativeWindowMessage: (msg) => nativeMessages.push({ ...msg }),
      requestAnimationFrame: (cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    };
    vm.runInNewContext(`${prefChunk}\n${themeChunk}\n${drawerChunk}`, sandbox, { filename: "app-theme-harness.js" });
    // Mirror bindEvents() wiring from app.js
    const bindStart = appSrc.indexOf('window.addEventListener("pageshow", (ev) => {');
    const bindEnd = appSrc.indexOf("const handleNativeFullscreenEvent =", bindStart);
    assert.ok(bindStart >= 0 && bindEnd > bindStart, "pageshow/storage listeners missing in app.js");
    const mqStart = appSrc.indexOf('const themeMq = window.matchMedia("(prefers-color-scheme: dark)");');
    const mqEnd = appSrc.indexOf('const mobileMq = window.matchMedia("(max-width: 900px)");', mqStart);
    assert.ok(mqStart >= 0 && mqEnd > mqStart, "prefers-color-scheme listener missing in app.js");
    vm.runInNewContext(
      `${appSrc.slice(bindStart, bindEnd)}\n${appSrc.slice(mqStart, mqEnd)}`,
      sandbox,
      { filename: "app-theme-listeners.js" },
    );
    return { dom, storage, mqCtl, win, rafQueue, savedPrefs, nativeMessages, toasts, sandbox };
  };

  // 1. Polluted legacy "dark" without source migrates to "system" without marking user source
  const h = setupHarness({ entries: [["workbench_theme", "dark"]], systemDark: false });
  const initialMode = h.sandbox.readStoredThemeMode({ migrate: true });
  assert.equal(initialMode, "system");
  assert.equal(h.storage.getItem("workbench_theme"), "system");
  assert.equal(h.storage.getItem("workbench_theme_source"), null);

  // applyTheme(..., { persist: false }) must NOT call savePref
  h.savedPrefs.length = 0;
  h.sandbox.applyTheme(initialMode, { persist: false });
  assert.equal(h.savedPrefs.length, 0, "init applyTheme must not persist");
  assert.equal(h.sandbox.state.themeMode, "system");
  assert.equal(h.sandbox.state.theme, "light");
  assert.equal(h.dom.btnToggleTheme.innerHTML, "<monitor/>");
  assert.equal(h.dom.btnToggleTheme.getAttribute("data-theme-mode"), "system");
  assert.match(h.dom.btnToggleTheme.getAttribute("aria-label"), /跟随系统（当前浅色）/);
  assert.deepEqual(h.nativeMessages.at(-1), { action: "setWindowTheme", theme: "light", mode: "system" });

  // 2. OS switches dark -> light while in system mode (real-time follow, zero persistence)
  h.mqCtl.emitChange(true);
  assert.equal(h.sandbox.state.themeMode, "system");
  assert.equal(h.sandbox.state.theme, "dark");
  assert.equal(h.dom.docEl.classList.contains("dark"), true);
  assert.equal(h.dom.doc.getElementById("themeColorMeta").getAttribute("content"), "#212121");
  assert.equal(h.dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);
  assert.match(h.dom.btnToggleTheme.title, /跟随系统（当前深色）/);
  assert.equal(h.savedPrefs.length, 0, "OS change must not persist preference");
  assert.deepEqual(h.nativeMessages.at(-1), { action: "setWindowTheme", theme: "dark", mode: "system" });

  h.mqCtl.emitChange(false);
  assert.equal(h.sandbox.state.theme, "light");
  assert.equal(h.dom.docEl.classList.contains("dark"), false);

  // 3. Open mobile drawer -> toggle system -> light -> dark -> system
  h.sandbox.openMobileDrawer();
  assert.equal(h.sandbox.state.mobileDrawerOpen, true);
  const metaBeforeLight = h.dom.doc.getElementById("themeColorMeta");
  h.sandbox.toggleTheme(); // system -> light
  assert.equal(h.sandbox.state.themeMode, "light");
  assert.equal(h.sandbox.state.theme, "light");
  assert.equal(h.dom.btnToggleTheme.innerHTML, "<sun/>");
  assert.equal(h.dom.btnToggleTheme.getAttribute("data-theme-mode"), "light");
  assert.deepEqual(h.savedPrefs.slice(-2), [["workbench_theme", "light"], ["workbench_theme_source", "user"]]);
  assert.deepEqual(h.nativeMessages.at(-1), { action: "setWindowTheme", theme: "light", mode: "light" });
  assert.match(h.toasts.at(-1).msg, /浅色/);
  const metaAfterLight = h.dom.doc.getElementById("themeColorMeta");
  assert.notEqual(metaAfterLight, metaBeforeLight);
  assert.equal(h.dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);
  assert.equal(h.dom.doc.querySelectorAll('meta[name="color-scheme"]').length, 1);

  // In explicit light mode, OS change to dark MUST be ignored
  h.mqCtl.emitChange(true);
  assert.equal(h.sandbox.state.themeMode, "light");
  assert.equal(h.sandbox.state.theme, "light");
  assert.equal(h.dom.docEl.classList.contains("dark"), false);

  while (h.rafQueue.length) h.rafQueue.shift()();
  h.sandbox.closeMobileDrawer();
  assert.equal(h.rafQueue.length, 1, "closing mobile drawer after theme change schedules chrome re-sync");
  h.rafQueue.shift()();
  assert.notEqual(h.dom.doc.getElementById("themeColorMeta"), metaAfterLight);
  assert.equal(h.dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);

  // light -> dark while settings modal open
  h.sandbox.state.settingsOpen = true;
  h.sandbox.toggleTheme();
  assert.equal(h.sandbox.state.themeMode, "dark");
  assert.equal(h.sandbox.state.theme, "dark");
  assert.equal(h.dom.btnToggleTheme.innerHTML, "<moon/>");
  assert.equal(h.dom.btnToggleTheme.getAttribute("data-theme-mode"), "dark");
  assert.deepEqual(h.savedPrefs.slice(-2), [["workbench_theme", "dark"], ["workbench_theme_source", "user"]]);
  assert.deepEqual(h.nativeMessages.at(-1), { action: "setWindowTheme", theme: "dark", mode: "dark" });
  assert.match(h.toasts.at(-1).msg, /深色/);

  // In explicit dark mode, OS change to light MUST be ignored
  h.mqCtl.emitChange(false);
  assert.equal(h.sandbox.state.themeMode, "dark");
  assert.equal(h.sandbox.state.theme, "dark");
  assert.equal(h.dom.docEl.classList.contains("dark"), true);

  while (h.rafQueue.length) h.rafQueue.shift()();
  const metaBeforeModalClose = h.dom.doc.getElementById("themeColorMeta");
  h.sandbox.state.settingsOpen = false;
  h.sandbox.flushPendingMobileChromeResync();
  assert.equal(h.rafQueue.length, 1, "closing settings modal after theme change schedules chrome re-sync");
  h.rafQueue.shift()();
  assert.notEqual(h.dom.doc.getElementById("themeColorMeta"), metaBeforeModalClose);

  // dark -> system (system is light)
  h.sandbox.toggleTheme();
  assert.equal(h.sandbox.state.themeMode, "system");
  assert.equal(h.sandbox.state.theme, "light");
  assert.equal(h.dom.btnToggleTheme.innerHTML, "<monitor/>");
  assert.match(h.toasts.at(-1).msg, /跟随系统（当前浅色）/);
  assert.deepEqual(h.savedPrefs.slice(-2), [["workbench_theme", "system"], ["workbench_theme_source", "user"]]);

  // 4. Multi-tab storage sync (no write-back loop) and pageshow persisted restore
  h.savedPrefs.length = 0;
  h.storage.map.set("workbench_theme", "dark");
  h.storage.map.set("workbench_theme_source", "user");
  h.win.emitWindow("storage", { key: "workbench_theme" });
  assert.equal(h.sandbox.state.themeMode, "dark");
  assert.equal(h.sandbox.state.theme, "dark");
  assert.equal(h.savedPrefs.length, 0);

  // Storage containing polluted dark without source -> falls back to system without write-back
  h.storage.map.set("workbench_theme", "dark");
  h.storage.map.delete("workbench_theme_source");
  h.win.emitWindow("storage", { key: "workbench_theme_source" });
  assert.equal(h.sandbox.state.themeMode, "system");
  assert.equal(h.sandbox.state.theme, "light");
  assert.equal(h.savedPrefs.length, 0);

  // pageshow bfcache restore picks up latest stored mode
  h.storage.map.set("workbench_theme", "dark");
  h.storage.map.set("workbench_theme_source", "user");
  h.win.emitWindow("pageshow", { persisted: true });
  assert.equal(h.sandbox.state.themeMode, "dark");
  assert.equal(h.sandbox.state.theme, "dark");

  // 5. Legacy matchMedia.addListener fallback
  const legacy = setupHarness({ entries: [], systemDark: false, legacyOnly: true });
  assert.equal(legacy.mqCtl.listenerCount, 1);
  legacy.mqCtl.emitChange(true);
  assert.equal(legacy.sandbox.state.themeMode, "system");
  assert.equal(legacy.sandbox.state.theme, "dark");
  assert.equal(legacy.dom.docEl.classList.contains("dark"), true);
});

test("login.html supports 3-state cycling, legacy migration, and live matchMedia/storage/pageshow sync", () => {
  const loginHtml = readUi("login.html");
  const bootScript = extractFirstInlineHeadScript(loginHtml);
  const bodyScript = extractLastInlineBodyScript(loginHtml);

  const dom = createHeadDocument({ initialTheme: "light" });
  const storage = createFakeStorage([["workbench_theme", "dark"]]); // polluted legacy dark
  const mqCtl = createFakeMatchMedia(false, { legacyOnly: true });
  const winListeners = new Map();
  const win = {
    innerWidth: 390,
    matchMedia: mqCtl.matchMedia,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    emitWindow(type, ev = {}) {
      for (const fn of winListeners.get(type) || []) fn(ev);
    },
  };
  const ctx = {
    window: win,
    document: dom.doc,
    localStorage: storage,
    location: { host: "127.0.0.1:18766", search: "", origin: "http://127.0.0.1:18766", replace() {} },
    URLSearchParams,
    URL,
    fetch: () => Promise.resolve({ ok: false }),
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(bootScript, ctx);
  vm.runInNewContext(bodyScript, ctx);

  // Polluted legacy dark migrated to system -> follows OS light
  assert.equal(storage.getItem("workbench_theme"), "system");
  assert.equal(storage.getItem("workbench_theme_source"), null);
  assert.equal(dom.docEl.classList.contains("dark"), false);
  assert.equal(dom.btnLoginTheme.getAttribute("data-theme-mode"), "system");
  assert.match(dom.btnLoginTheme.getAttribute("aria-label"), /跟随系统（当前浅色）/);
  assert.equal(dom.doc.querySelectorAll('meta[name="theme-color"]').length, 1);

  // OS switches dark -> login updates live
  mqCtl.emitChange(true);
  assert.equal(dom.docEl.classList.contains("dark"), true);
  assert.equal(dom.doc.getElementById("themeColorMeta").getAttribute("content"), "#212121");
  assert.match(dom.btnLoginTheme.title, /跟随系统（当前深色）/);

  // Click cycles system -> light -> dark -> system and writes source="user"
  dom.btnLoginTheme.dispatchEvent("click");
  assert.equal(storage.getItem("workbench_theme"), "light");
  assert.equal(storage.getItem("workbench_theme_source"), "user");
  assert.equal(dom.docEl.classList.contains("dark"), false);
  assert.equal(dom.btnLoginTheme.getAttribute("data-theme-mode"), "light");

  // OS change ignored while explicit light
  mqCtl.emitChange(true);
  assert.equal(dom.docEl.classList.contains("dark"), false);

  dom.btnLoginTheme.dispatchEvent("click");
  assert.equal(storage.getItem("workbench_theme"), "dark");
  assert.equal(storage.getItem("workbench_theme_source"), "user");
  assert.equal(dom.docEl.classList.contains("dark"), true);
  assert.equal(dom.btnLoginTheme.getAttribute("data-theme-mode"), "dark");

  dom.btnLoginTheme.dispatchEvent("click");
  assert.equal(storage.getItem("workbench_theme"), "system");
  assert.equal(dom.btnLoginTheme.getAttribute("data-theme-mode"), "system");
  assert.equal(dom.docEl.classList.contains("dark"), true);

  // Storage sync + pageshow restore
  storage.map.set("workbench_theme", "light");
  win.emitWindow("storage", { key: "workbench_theme" });
  assert.equal(dom.btnLoginTheme.getAttribute("data-theme-mode"), "light");
  assert.equal(dom.docEl.classList.contains("dark"), false);

  storage.map.set("workbench_theme", "dark");
  storage.map.set("workbench_theme_source", "user");
  win.emitWindow("pageshow", { persisted: true });
  assert.equal(dom.btnLoginTheme.getAttribute("data-theme-mode"), "dark");
  assert.equal(dom.docEl.classList.contains("dark"), true);
});

test("macos/main.swift syncs system/light/dark modes, clears appearance in system mode, and observes effectiveAppearance via KVO", () => {
  const swiftSrc = fs.readFileSync(path.resolve(__dirname, "..", "macos", "main.swift"), "utf8");
  assert.ok(swiftSrc.includes('private let windowThemeSourceDefaultsKey = "WorkbenchLastWindowThemeSource"'));
  assert.ok(swiftSrc.includes("private var currentWindowThemeMode: String = {"));
  assert.ok(swiftSrc.includes('if saved == "light" || (saved == "dark" && src == "user") { return saved }'));
  assert.ok(swiftSrc.includes('if saved == "dark" { ud.set("system", forKey: "WorkbenchLastWindowTheme")'));
  assert.ok(swiftSrc.includes('mode == "system" ? nil : NSAppearance(named: mode == "dark" ? .darkAqua : .aqua)'));
  assert.ok(swiftSrc.includes("window?.appearance = appearance"));
  assert.ok(swiftSrc.includes("for popup in popupWindows.values { popup.window.appearance = appearance }"));
  assert.ok(swiftSrc.includes("popupWin.appearance = resolvedNSAppearance(for: currentWindowThemeMode)"));
  assert.ok(swiftSrc.includes("NSApp.observe(\\.effectiveAppearance, options: [.new])"));
  assert.ok(swiftSrc.includes("effectiveAppearanceObservation?.invalidate()"));
  assert.ok(swiftSrc.includes("remoteControlBannerView?.applyTheme(normalized)"));
  assert.ok(swiftSrc.includes("quickEntryController?.applyTheme(mode)"));
  assert.ok(swiftSrc.includes("floatingApprovalController?.setAppearance(theme: mode)"));
  assert.ok(swiftSrc.includes("let explicitMode = (dict[\"mode\"] as? String)"));
  assert.ok(swiftSrc.includes("markUserSource: explicitMode?.isEmpty == false"));
  assert.ok(swiftSrc.includes('guard norm == "system" || norm == "dark" || norm == "light" else { return }'));
  assert.ok(swiftSrc.includes("let appearance = norm == \"system\" ? nil : NSAppearance(named: norm == \"dark\" ? .darkAqua : .aqua)"));
  assert.ok(swiftSrc.includes("webView?.underPageBackgroundColor = bgColor"));
  assert.ok(swiftSrc.includes("bestMatch(from: [.darkAqua, .aqua])"));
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
