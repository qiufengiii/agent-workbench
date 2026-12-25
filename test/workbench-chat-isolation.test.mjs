import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WORKBENCH_JS_PATH = path.join(ROOT, "src", "ui", "workbench.js");
const WORKBENCH_CSS_PATH = path.join(ROOT, "src", "ui", "workbench.css");
const TERMINAL_TAB_JS_PATH = path.join(ROOT, "src", "ui", "terminal-tab.js");
const APP_JS_PATH = path.join(ROOT, "src", "ui", "app.js");
const MAIN_SWIFT_PATH = path.join(ROOT, "macos", "main.swift");

function createMockClassList() {
  const set = new Set();
  return {
    add(...names) {
      for (const n of names) if (n) set.add(n);
    },
    remove(...names) {
      for (const n of names) set.delete(n);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) {
      return set.has(name);
    },
    toArray() {
      return [...set];
    },
  };
}

function matchesSimpleSelector(node, rawSelector) {
  if (!node || !rawSelector) return false;
  let sel = String(rawSelector).trim();
  if (!sel) return false;

  // Support simple :not(.hidden) suffix
  let forbidHidden = false;
  if (sel.endsWith(":not(.hidden)")) {
    forbidHidden = true;
    sel = sel.slice(0, -":not(.hidden)".length).trim();
  }
  if (forbidHidden && node.classList?.contains?.("hidden")) return false;

  // Split compound selector into tag / #id / .class / [attr="val"] parts
  const tokens = sel.match(/(?:^[a-zA-Z][a-zA-Z0-9-]*)|(?:#[a-zA-Z0-9_-]+)|(?:\.[a-zA-Z0-9_-]+)|(?:\[[^\]]+\])/g);
  if (!tokens || tokens.join("") !== sel) return false;

  for (const tok of tokens) {
    if (tok.startsWith("#")) {
      if (node.id !== tok.slice(1)) return false;
    } else if (tok.startsWith(".")) {
      if (!node.classList?.contains?.(tok.slice(1))) return false;
    } else if (tok.startsWith("[")) {
      const m = tok.match(/^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/);
      if (!m) return false;
      const [, k, v] = m;
      if (!node.hasAttribute?.(k)) return false;
      if (v !== undefined && node.getAttribute(k) !== v) return false;
    } else {
      if (String(node.tagName || "").toUpperCase() !== tok.toUpperCase()) return false;
    }
  }
  return true;
}

function matchesSelectorChain(node, parts, rootBoundary) {
  if (!parts.length) return false;
  if (!matchesSimpleSelector(node, parts[parts.length - 1])) return false;
  if (parts.length === 1) return true;
  let idx = parts.length - 2;
  let cur = node.parentNode;
  while (cur && cur !== rootBoundary && idx >= 0) {
    if (matchesSimpleSelector(cur, parts[idx])) {
      idx--;
    }
    cur = cur.parentNode;
  }
  if (idx >= 0 && cur === rootBoundary && matchesSimpleSelector(cur, parts[idx])) {
    idx--;
  }
  return idx < 0;
}

function createMockElement(tagName, { getRect = null, rootBody = null, onBodyInnerHtml = null, onTabsInnerHtml = null, onTerminalHostHtml = null } = {}) {
  const attrs = new Map();
  const children = [];
  const listeners = new Map();
  let _id = "";
  let _innerHTML = "";
  let _src = "";
  const styleProps = new Map();

  const el = {
    tagName: String(tagName || "div").toUpperCase(),
    dataset: {},
    classList: createMockClassList(),
    style: {
      cssText: "",
      pointerEvents: "",
      height: "",
      setProperty(k, v) {
        styleProps.set(String(k), String(v));
      },
      getPropertyValue(k) {
        return styleProps.get(String(k)) || "";
      },
    },
    children,
    parentNode: null,
    textContent: "",
    value: "",
    disabled: false,
    title: "",
    clientWidth: 1200,
    clientHeight: 800,
    scrollTop: 0,
    scrollHeight: 800,
    get isConnected() {
      let cur = el;
      while (cur) {
        if (rootBody && cur === rootBody) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    get className() {
      return el.classList.toArray().join(" ");
    },
    set className(v) {
      for (const existing of el.classList.toArray()) {
        el.classList.remove(existing);
      }
      for (const part of String(v || "").split(/\s+/).filter(Boolean)) {
        el.classList.add(part);
      }
    },
    get firstChild() {
      return children[0] || null;
    },
    get firstElementChild() {
      if (children.length > 0) return children[0];
      return _innerHTML.trim() ? { tagName: "DIV" } : null;
    },
    get id() {
      return _id;
    },
    set id(v) {
      _id = String(v || "");
      attrs.set("id", _id);
    },
    get src() {
      return _src;
    },
    set src(v) {
      _src = String(v ?? "");
      attrs.set("src", _src);
    },
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(v) {
      _innerHTML = String(v ?? "");
      if (el.hasAttribute("data-wb-tabs") && onTabsInnerHtml) {
        onTabsInnerHtml(el, _innerHTML);
      } else if (
        (el.hasAttribute("data-wb-body") ||
          el.hasAttribute("data-wb-non-browser-stage") ||
          el.hasAttribute("data-wb-browser-tab-pane")) &&
        onBodyInnerHtml
      ) {
        onBodyInnerHtml(el, _innerHTML);
      } else if (el.hasAttribute("data-wb-terminal-host") && onTerminalHostHtml) {
        onTerminalHostHtml(el, _innerHTML);
      }
    },
    setAttribute(k, v) {
      const key = String(k);
      const val = String(v ?? "");
      attrs.set(key, val);
      if (key === "id") _id = val;
      if (key === "src") _src = val;
      if (key === "title") el.title = val;
      if (key === "class") el.className = val;
    },
    getAttribute(k) {
      const key = String(k);
      if (key === "id") return _id || null;
      return attrs.has(key) ? attrs.get(key) : null;
    },
    hasAttribute(k) {
      return attrs.has(String(k));
    },
    removeAttribute(k) {
      attrs.delete(String(k));
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentNode && child.parentNode !== el) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = el;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (!child) return child;
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      const idx = ref ? children.indexOf(ref) : -1;
      child.parentNode = el;
      if (idx >= 0) children.splice(idx, 0, child);
      else children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) {
        children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    remove() {
      if (el.parentNode) el.parentNode.removeChild(el);
    },
    contains(node) {
      if (node === el) return true;
      for (const c of children) {
        if (c === node || (typeof c.contains === "function" && c.contains(node))) return true;
      }
      return false;
    },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
    },
    dispatchEvent(ev) {
      const type = ev?.type || String(ev || "");
      const list = [...(listeners.get(type) || [])];
      for (const item of list) {
        if (item.once) el.removeEventListener(type, item.fn);
        item.fn(ev);
      }
      return true;
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex((x) => x.fn === fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      const selectors = String(sel || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const walk = (node) => {
        for (const c of node.children || []) {
          for (const one of selectors) {
            const parts = one.split(/\s+/).filter(Boolean);
            if (matchesSelectorChain(c, parts, el)) {
              out.push(c);
              break;
            }
          }
          walk(c);
        }
      };
      walk(el);
      return out;
    },
    getBoundingClientRect() {
      // Hidden ancestors yield 0x0 just like real display:none layout
      let cur = el;
      while (cur) {
        if (cur.classList?.contains?.("hidden")) {
          return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
        }
        cur = cur.parentNode;
      }
      if (typeof getRect === "function") return getRect(el);
      return { left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 };
    },
    focus() {},
    select() {},
    scrollIntoView() {},
    closest(sel) {
      let cur = el;
      while (cur) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
  };
  return el;
}

function createIsolationHarness({
  native = true,
  withTerminalTab = false,
  chats = [],
  activeChatId = "chat_a",
  getViewportRect = null,
  getTerminalViewportRect = null,
  onNativeMessage = null,
  onApi = null,
} = {}) {
  const wbCode = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");
  const termCode = withTerminalTab ? fs.readFileSync(TERMINAL_TAB_JS_PATH, "utf8") : "";
  const storage = new Map();
  const nativeMessages = [];
  const apiCalls = [];
  const windowListeners = new Map();
  const docListeners = new Map();
  const createdForegroundIframes = [];
  const windowOpenCalls = [];
  const toasts = [];
  let closeSplitViewCalls = 0;

  const body = createMockElement("body");
  // Body itself is always connected
  Object.defineProperty(body, "isConnected", { get: () => true });

  const elementOpts = {
    rootBody: body,
    onTabsInnerHtml(tabsEl, html) {
      tabsEl.children.length = 0;
      const tabRegex = /data-wb-tab="([^"]+)"[\s\S]*?<span class="wb-tab-title">([^<]*)<\/span>/g;
      let m;
      while ((m = tabRegex.exec(html)) !== null) {
        const [, tid, titleText] = m;
        const tabNode = createMockElement("div", elementOpts);
        tabNode.classList.add("wb-tab");
        tabNode.setAttribute("data-wb-tab", tid);
        const titleSpan = createMockElement("span", elementOpts);
        titleSpan.classList.add("wb-tab-title");
        titleSpan.textContent = titleText;
        const closeBtn = createMockElement("button", elementOpts);
        closeBtn.classList.add("wb-tab-close");
        closeBtn.setAttribute("data-wb-close-tab", tid);
        tabNode.appendChild(titleSpan);
        tabNode.appendChild(closeBtn);
        tabsEl.appendChild(tabNode);
      }
    },
    onBodyInnerHtml(bodyEl, html) {
      bodyEl.children.length = 0;
      const s = String(html || "");
      if (!s.trim()) return;

      // Browser view elements
      if (s.includes("data-wb-browser-viewport")) {
        for (const navAct of ["back", "forward", "reload"]) {
          const navBtn = createMockElement("button", elementOpts);
          navBtn.classList.add("icon-btn");
          navBtn.setAttribute("data-wb-nav", navAct);
          const navTag = s.match(new RegExp(`<button[^>]*data-wb-nav="${navAct}"[^>]*>`, "i"))?.[0] || "";
          navBtn.disabled = /\bdisabled\b/.test(navTag);
          bodyEl.appendChild(navBtn);
        }

        const urlMatch = s.match(/data-wb-browser-url[^>]*value="([^"]*)"/i);
        const urlPlaceholderMatch = s.match(/data-wb-browser-url[^>]*placeholder="([^"]*)"/i);
        const urlInput = createMockElement("input", elementOpts);
        urlInput.classList.add("wb-browser-url");
        urlInput.setAttribute("data-wb-browser-url", "");
        urlInput.value = urlMatch ? urlMatch[1] : "";
        if (urlPlaceholderMatch) urlInput.setAttribute("placeholder", urlPlaceholderMatch[1]);
        bodyEl.appendChild(urlInput);

        const dropBtn = createMockElement("button", elementOpts);
        dropBtn.classList.add("wb-browser-url-drop-btn");
        dropBtn.setAttribute("data-wb-url-drop-btn", "");
        bodyEl.appendChild(dropBtn);

        const dropdown = createMockElement("div", elementOpts);
        dropdown.classList.add("wb-browser-dropdown", "hidden");
        dropdown.setAttribute("data-wb-url-dropdown", "");
        bodyEl.appendChild(dropdown);

        const bgPill = createMockElement("button", elementOpts);
        bgPill.classList.add("wb-btn", "wb-bg-pill");
        const bgPillTag = s.match(/<button[^>]*data-wb-bg-pill[^>]*>/i)?.[0] || "";
        if (/\bhidden\b/.test(bgPillTag)) bgPill.classList.add("hidden");
        if (/\bis-live\b/.test(bgPillTag)) bgPill.classList.add("is-live");
        if (/\bis-busy\b/.test(bgPillTag)) bgPill.classList.add("is-busy");
        if (/\bis-paused\b/.test(bgPillTag)) bgPill.classList.add("is-paused");
        bgPill.disabled = /\bdisabled\b/.test(bgPillTag);
        bgPill.setAttribute("data-wb-bg-pill", "");
        bgPill.setAttribute("data-wb-sync-bg", "");
        const bgDot = createMockElement("span", elementOpts);
        bgDot.setAttribute("data-wb-bg-dot", "");
        const bgText = createMockElement("span", elementOpts);
        bgText.setAttribute("data-wb-bg-pill-text", "");
        const bgLblMatch = s.match(/data-wb-bg-pill-text>([^<]*)</i);
        bgText.textContent = bgLblMatch ? bgLblMatch[1] : "";
        bgPill.appendChild(bgDot);
        bgPill.appendChild(bgText);
        bodyEl.appendChild(bgPill);

        const inspectBtn = createMockElement("button", elementOpts);
        inspectBtn.classList.add("wb-btn");
        const inspectTag = s.match(/<button[^>]*data-wb-browser-inspect[^>]*>/i)?.[0] || "";
        if (/\bactive\b/.test(inspectTag)) inspectBtn.classList.add("active");
        inspectBtn.disabled = /\bdisabled\b/.test(inspectTag);
        const inspectTitleMatch = inspectTag.match(/\btitle="([^"]*)"/i);
        if (inspectTitleMatch) inspectBtn.title = inspectTitleMatch[1];
        inspectBtn.setAttribute("data-wb-browser-inspect", "");
        bodyEl.appendChild(inspectBtn);

        const moreBtn = createMockElement("button", elementOpts);
        moreBtn.classList.add("wb-btn", "wb-browser-more-btn");
        const moreBtnTag = s.match(/<button[^>]*data-wb-browser-more-btn[^>]*>/i)?.[0] || "";
        if (/\bactive\b/.test(moreBtnTag)) moreBtn.classList.add("active");
        moreBtn.setAttribute("data-wb-browser-more-btn", "");
        const moreDot = createMockElement("span", elementOpts);
        moreDot.classList.add("wb-browser-more-dot");
        const moreDotTag = s.match(/<span[^>]*data-wb-browser-more-dot[^>]*>/i)?.[0] || "";
        if (/\bhidden\b/.test(moreDotTag)) moreDot.classList.add("hidden");
        moreDot.setAttribute("data-wb-browser-more-dot", "");
        moreBtn.appendChild(moreDot);
        bodyEl.appendChild(moreBtn);

        const moreMenu = createMockElement("div", elementOpts);
        moreMenu.classList.add("wb-browser-dropdown", "wb-browser-more-menu", "hidden");
        moreMenu.setAttribute("data-wb-browser-more-menu", "");

        const devtoolsBtn = createMockElement("button", elementOpts);
        devtoolsBtn.setAttribute("data-wb-browser-devtools", "");
        const badge = createMockElement("span", elementOpts);
        badge.classList.add("wb-dt-badge", "hidden");
        badge.setAttribute("data-wb-devtools-badge", "");
        devtoolsBtn.appendChild(badge);
        moreMenu.appendChild(devtoolsBtn);

        const snapBtn = createMockElement("button", elementOpts);
        snapBtn.setAttribute("data-wb-browser-snap", "");
        moreMenu.appendChild(snapBtn);

        if (s.includes("data-wb-browser-servers")) {
          const serversBtn = createMockElement("button", elementOpts);
          serversBtn.setAttribute("data-wb-browser-servers", "");
          const serversCount = createMockElement("span", elementOpts);
          serversCount.classList.add("wb-more-meta");
          const srvCountTag = s.match(/<span[^>]*data-wb-servers-count[^>]*>([^<]*)</i);
          if (srvCountTag) {
            if (/\bhidden\b/.test(srvCountTag[0])) serversCount.classList.add("hidden");
            serversCount.textContent = srvCountTag[1];
          } else {
            serversCount.classList.add("hidden");
          }
          serversCount.setAttribute("data-wb-servers-count", "");
          serversBtn.appendChild(serversCount);
          moreMenu.appendChild(serversBtn);
        }

        const externalBtn = createMockElement("button", elementOpts);
        externalBtn.setAttribute("data-wb-browser-external", "");
        moreMenu.appendChild(externalBtn);

        const bgMenuSync = createMockElement("button", elementOpts);
        const bgMenuTag = s.match(/<button[^>]*data-wb-bg-menu-sync[^>]*>/i)?.[0] || "";
        if (/\bhidden\b/.test(bgMenuTag)) bgMenuSync.classList.add("hidden");
        bgMenuSync.disabled = /\bdisabled\b/.test(bgMenuTag);
        bgMenuSync.setAttribute("data-wb-bg-menu-sync", "");
        bgMenuSync.setAttribute("data-wb-sync-bg", "");
        const bgMenuDot = createMockElement("span", elementOpts);
        bgMenuDot.setAttribute("data-wb-bg-menu-dot", "");
        const bgMenuLabel = createMockElement("span", elementOpts);
        bgMenuLabel.setAttribute("data-wb-bg-menu-label", "");
        const bgMenuState = createMockElement("span", elementOpts);
        bgMenuState.setAttribute("data-wb-bg-menu-state", "");
        bgMenuSync.appendChild(bgMenuDot);
        bgMenuSync.appendChild(bgMenuLabel);
        bgMenuSync.appendChild(bgMenuState);
        moreMenu.appendChild(bgMenuSync);

        const moreNewTabBtn = createMockElement("button", elementOpts);
        moreNewTabBtn.setAttribute("data-wb-more-new-browser-tab", "");
        moreMenu.appendChild(moreNewTabBtn);
        bodyEl.appendChild(moreMenu);

        const watchSlot = createMockElement("div", elementOpts);
        watchSlot.classList.add("wb-watch-slot", "hidden");
        watchSlot.setAttribute("data-wb-browser-watch-slot", "");
        bodyEl.appendChild(watchSlot);

        const bgNoticeSlot = createMockElement("div", elementOpts);
        bgNoticeSlot.classList.add("wb-bg-notice-slot", "hidden");
        bgNoticeSlot.setAttribute("data-wb-bg-notice-slot", "");
        let _bgNoticeHtml = "";
        Object.defineProperty(bgNoticeSlot, "innerHTML", {
          get() {
            return _bgNoticeHtml;
          },
          set(val) {
            _bgNoticeHtml = String(val ?? "");
            bgNoticeSlot.children.length = 0;
            if (!_bgNoticeHtml.trim()) return;
            const banner = createMockElement("div", elementOpts);
            banner.classList.add("wb-bg-notice-banner");
            const bgIdMatch = _bgNoticeHtml.match(/data-wb-bg-notice-bg-id="([^"]*)"/i);
            if (bgIdMatch) banner.setAttribute("data-wb-bg-notice-bg-id", bgIdMatch[1]);
            const titleMatch = _bgNoticeHtml.match(/class="wb-bg-notice-title">([^<]*)</i);
            const titleSpan = createMockElement("span", elementOpts);
            titleSpan.classList.add("wb-bg-notice-title");
            titleSpan.textContent = titleMatch ? titleMatch[1] : "";
            banner.appendChild(titleSpan);
            const countMatch = _bgNoticeHtml.match(/class="wb-bg-notice-count">([^<]*)</i);
            if (countMatch) {
              const countSpan = createMockElement("span", elementOpts);
              countSpan.classList.add("wb-bg-notice-count");
              countSpan.textContent = countMatch[1];
              banner.appendChild(countSpan);
            }
            for (const attr of ["data-wb-bg-notice-view", "data-wb-bg-notice-follow", "data-wb-bg-notice-dismiss"]) {
              const m = _bgNoticeHtml.match(new RegExp(`${attr}="([^"]*)"[^>]*>([^<]*)<`, "i"));
              if (m) {
                const btn = createMockElement("button", elementOpts);
                btn.classList.add("wb-bg-notice-btn");
                btn.setAttribute(attr, m[1]);
                btn.textContent = m[2];
                btn.addEventListener("click", (ev) => {
                  bgNoticeSlot.dispatchEvent({ ...ev, type: "click", target: btn });
                });
                banner.appendChild(btn);
              }
            }
            bgNoticeSlot.appendChild(banner);
          },
        });
        bodyEl.appendChild(bgNoticeSlot);

        const helperBar = createMockElement("div", elementOpts);
        helperBar.classList.add("wb-browser-helper-bar");
        const helperTag = s.match(/<div[^>]*data-wb-browser-helper[^>]*>/i)?.[0] || "";
        if (/\bhidden\b/.test(helperTag)) helperBar.classList.add("hidden");
        if (/\bis-inspect\b/.test(helperTag)) helperBar.classList.add("is-inspect");
        if (/\bis-error\b/.test(helperTag)) helperBar.classList.add("is-error");
        helperBar.setAttribute("data-wb-browser-helper", "");
        const helperMsg = createMockElement("span", elementOpts);
        helperMsg.setAttribute("data-wb-helper-msg", "");
        const helperMsgMatch = s.match(/data-wb-helper-msg>([^<]*)</i);
        helperMsg.textContent = helperMsgMatch ? helperMsgMatch[1] : "";
        const exitInspectBtn = createMockElement("button", elementOpts);
        exitInspectBtn.classList.add("wb-helper-exit-btn");
        const exitTag = s.match(/<button[^>]*data-wb-exit-inspect[^>]*>/i)?.[0] || "";
        if (/\bhidden\b/.test(exitTag)) exitInspectBtn.classList.add("hidden");
        exitInspectBtn.setAttribute("data-wb-exit-inspect", "");
        helperBar.appendChild(helperMsg);
        helperBar.appendChild(exitInspectBtn);
        bodyEl.appendChild(helperBar);

        const drawer = createMockElement("section", elementOpts);
        drawer.classList.add("wb-devtools-drawer", "hidden");
        drawer.setAttribute("data-wb-devtools-drawer", "");
        bodyEl.appendChild(drawer);

        const vp = createMockElement("div", {
          ...elementOpts,
          getRect: (node) => (typeof getViewportRect === "function" ? getViewportRect(node) : { left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 }),
        });
        vp.classList.add("wb-browser-viewport");
        vp.setAttribute("data-wb-browser-viewport", "");

        const m = s.match(/<iframe[^>]*data-wb-browser-iframe[^>]*>/i);
        if (m) {
          const tag = m[0];
          const cidMatch = tag.match(/data-wb-chat-id="([^"]*)"/i);
          const tidMatch = tag.match(/data-wb-tab-id="([^"]*)"/i);
          const srcMatch = tag.match(/src="([^"]*)"/i);
          const iframeNode = createMockElement("iframe", elementOpts);
          iframeNode.setAttribute("data-wb-browser-iframe", "");
          if (cidMatch) iframeNode.setAttribute("data-wb-chat-id", cidMatch[1]);
          if (tidMatch) iframeNode.setAttribute("data-wb-tab-id", tidMatch[1]);
          iframeNode.src = srcMatch ? srcMatch[1] : "";
          const postedMessages = [];
          const scrollToCalls = [];
          const scrollReadSnapshots = [];
          let _sx = 0;
          let _sy = 0;
          const isNodeOrAncestorHidden = () => {
            let cur = iframeNode;
            while (cur) {
              if (cur.classList?.contains?.("hidden")) return true;
              cur = cur.parentNode;
            }
            return false;
          };
          const isLayoutDetached = () => !workspaceMain.classList.contains("workbench-active");
          iframeNode.contentWindow = {
            postedMessages,
            scrollToCalls,
            scrollReadSnapshots,
            postMessage(data, origin) {
              postedMessages.push({ data, origin });
            },
            get scrollX() {
              // Simulate real Chromium clearing iframe scroll when display:none is active
              if (isNodeOrAncestorHidden()) {
                _sx = 0;
                _sy = 0;
              }
              return _sx;
            },
            set scrollX(v) {
              _sx = Number(v) || 0;
            },
            get scrollY() {
              const hiddenNow = isNodeOrAncestorHidden();
              const activeNow = !isLayoutDetached();
              scrollReadSnapshots.push({ hidden: hiddenNow, workbenchActive: activeNow, rawY: _sy });
              if (hiddenNow) {
                _sx = 0;
                _sy = 0;
              } else if (!activeNow && _sy > 0) {
                // Simulate real Chromium grid relayout shrinking maxScrollY when workbench-active is removed before snapshot
                _sy = Math.floor(_sy * 0.73);
              }
              return _sy;
            },
            set scrollY(v) {
              _sy = Number(v) || 0;
            },
            scrollTo(x, y) {
              _sx = Number(x) || 0;
              _sy = Number(y) || 0;
              scrollToCalls.push({ x: _sx, y: _sy, hidden: isNodeOrAncestorHidden(), workbenchActive: !isLayoutDetached() });
            },
            history: { back() {}, forward() {} },
          };
          iframeNode.contentDocument = { title: "" };
          vp.appendChild(iframeNode);
          createdForegroundIframes.push(iframeNode);
        }
        if (s.includes("data-wb-native-placeholder")) {
          const ph = createMockElement("div", elementOpts);
          ph.classList.add("wb-native-stage-placeholder");
          ph.setAttribute("data-wb-native-placeholder", "");
          const freezeImg = createMockElement("img", elementOpts);
          freezeImg.classList.add("wb-native-freeze-img", "hidden");
          freezeImg.setAttribute("data-wb-freeze-img", "");
          const label = createMockElement("span", elementOpts);
          label.classList.add("wb-native-stage-label", "shimmer-text");
          label.setAttribute("data-wb-native-stage-label", "");
          const labelMatch = s.match(/data-wb-native-stage-label[^>]*>([^<]*)</i);
          label.textContent = labelMatch ? labelMatch[1] : "";
          ph.appendChild(freezeImg);
          ph.appendChild(label);
          vp.appendChild(ph);
        }
        bodyEl.appendChild(vp);
      }

      // Terminal host
      if (s.includes("data-wb-terminal-host")) {
        const termHost = createMockElement("div", elementOpts);
        termHost.classList.add("wb-terminal-host");
        termHost.setAttribute("data-wb-terminal-host", "");
        bodyEl.appendChild(termHost);
      }

      // Omnibox launcher
      if (s.includes("data-wb-omni-list")) {
        const omniInput = createMockElement("input", elementOpts);
        omniInput.classList.add("wb-omnibox-input");
        omniInput.setAttribute("data-wb-omnibox", "");
        const omniValMatch = s.match(/data-wb-omnibox[^>]*value="([^"]*)"/i);
        omniInput.value = omniValMatch ? omniValMatch[1] : "";
        const omniPhMatch = s.match(/data-wb-omnibox[^>]*placeholder="([^"]*)"/i);
        if (omniPhMatch) omniInput.setAttribute("placeholder", omniPhMatch[1]);
        omniInput.focus = () => {
          omniInput._focused = true;
        };
        bodyEl.appendChild(omniInput);

        const clearBtn = createMockElement("button", elementOpts);
        clearBtn.classList.add("wb-omnibox-clear");
        const clearTag = s.match(/<button[^>]*data-wb-omni-clear[^>]*>/i)?.[0] || "";
        if (/\bhidden\b/.test(clearTag)) clearBtn.classList.add("hidden");
        clearBtn.setAttribute("data-wb-omni-clear", "");
        bodyEl.appendChild(clearBtn);

        const omniList = createMockElement("div", elementOpts);
        omniList.setAttribute("data-wb-omni-list", "");
        let _omniListHtml = "";
        Object.defineProperty(omniList, "innerHTML", {
          get() {
            return _omniListHtml;
          },
          set(val) {
            _omniListHtml = String(val ?? "");
            omniList.children.length = 0;
            const itemRe = /<button[^>]*data-omni-idx="(\d+)"[^>]*>([\s\S]*?)<\/button>/gi;
            let im;
            while ((im = itemRe.exec(_omniListHtml))) {
              const btn = createMockElement("button", elementOpts);
              btn.classList.add("wb-launcher-item");
              if (/\bactive\b/.test(im[0].match(/^<button[^>]*class="([^"]*)"/i)?.[1] || "")) {
                btn.classList.add("active");
              }
              btn.setAttribute("data-omni-idx", im[1]);
              const titleMatch = im[2].match(/class="wb-launcher-item-title">([^<]*)</i);
              const subMatch = im[2].match(/class="wb-launcher-item-sub">([^<]*)</i);
              btn.textContent = titleMatch ? titleMatch[1] : "";
              if (subMatch) btn.setAttribute("data-mock-sub", subMatch[1]);
              omniList.appendChild(btn);
            }
          },
        });
        const initListMatch = s.match(/data-wb-omni-list>([\s\S]*?)<\/div>\s*<\/div>\s*$/i);
        if (initListMatch) omniList.innerHTML = initListMatch[1];
        bodyEl.appendChild(omniList);
      }

      // Resources collapsible process records toggle
      if (s.includes("data-wb-res-toggle-process")) {
        const toggleBtn = createMockElement("button", elementOpts);
        toggleBtn.setAttribute("data-wb-res-toggle-process", "");
        bodyEl.appendChild(toggleBtn);
      }
    },
    onTerminalHostHtml(hostEl, html) {
      hostEl.children.length = 0;
      const s = String(html || "");
      if (!s.includes("data-kt-root")) return;
      const root = createMockElement("div", elementOpts);
      root.setAttribute("data-kt-root", "");

      const tabs = createMockElement("div", elementOpts);
      tabs.setAttribute("data-kt-tabs", "");
      const banner = createMockElement("div", elementOpts);
      banner.setAttribute("data-kt-banner", "");
      const viewport = createMockElement("div", {
        ...elementOpts,
        getRect: (node) =>
          typeof getTerminalViewportRect === "function"
            ? getTerminalViewportRect(node)
            : { left: 820, top: 140, width: 520, height: 420, right: 1340, bottom: 560 },
      });
      viewport.setAttribute("data-kt-viewport", "");
      Object.defineProperty(viewport, "clientHeight", {
        get() {
          const r = viewport.getBoundingClientRect();
          return r.height;
        },
      });
      Object.defineProperty(viewport, "clientWidth", {
        get() {
          const r = viewport.getBoundingClientRect();
          return r.width;
        },
      });
      const output = createMockElement("pre", elementOpts);
      output.setAttribute("data-kt-output", "");
      viewport.appendChild(output);

      const status = createMockElement("span", elementOpts);
      status.setAttribute("data-kt-status", "");
      const cmdInput = createMockElement("input", elementOpts);
      cmdInput.setAttribute("data-kt-cmd-input", "");

      root.appendChild(tabs);
      root.appendChild(banner);
      root.appendChild(viewport);
      root.appendChild(cmdInput);
      root.appendChild(status);
      hostEl.appendChild(root);
    },
  };

  const workspaceMain = createMockElement("main", elementOpts);
  workspaceMain.id = "workspaceMain";

  const primaryPane = createMockElement("section", elementOpts);
  primaryPane.id = "primaryPane";
  const overviewHost = createMockElement("div", elementOpts);
  overviewHost.setAttribute("data-wb-overview-host", "");
  const topbarWbBtn = createMockElement("button", elementOpts);
  topbarWbBtn.setAttribute("data-toggle-workbench", "");
  const topbarMembersBtn = createMockElement("button", elementOpts);
  topbarMembersBtn.setAttribute("data-toggle-members", "");
  primaryPane.appendChild(topbarWbBtn);
  primaryPane.appendChild(topbarMembersBtn);
  primaryPane.appendChild(overviewHost);

  // Mirrors real index.html: #workbenchPane starts empty and hidden; per-chat slots are created dynamically
  const workbenchPane = createMockElement("aside", elementOpts);
  workbenchPane.id = "workbenchPane";
  workbenchPane.classList.add("wb-shell", "hidden");

  workspaceMain.appendChild(primaryPane);
  workspaceMain.appendChild(workbenchPane);
  body.appendChild(workspaceMain);

  const doc = {
    body,
    visibilityState: "visible",
    hidden: false,
    activeElement: null,
    createElement(tag) {
      return createMockElement(tag, elementOpts);
    },
    getElementById(id) {
      if (id === "workspaceMain") return workspaceMain;
      if (id === "workbenchPane") return workbenchPane;
      if (id === "primaryPane") return primaryPane;
      return body.querySelector(`#${id}`);
    },
    querySelector(sel) {
      const s = String(sel || "").trim();
      if (s === "#workbenchPane") return workbenchPane;
      if (s === "#workspaceMain") return workspaceMain;
      if (s === "#primaryPane") return primaryPane;
      return body.querySelector(s);
    },
    querySelectorAll(sel) {
      return body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    location: { origin: "http://127.0.0.1:18766", hostname: "127.0.0.1", href: "http://127.0.0.1:18766/" },
    __WORKBENCH_NATIVE_BROWSER__: Boolean(native),
    ...(native
      ? {
          webkit: {
            messageHandlers: {
              nativeBrowser: {
                postMessage(msg) {
                  nativeMessages.push(msg);
                  if (onNativeMessage) onNativeMessage(msg, win);
                },
              },
            },
          },
        }
      : {}),
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = windowListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    open(...args) {
      windowOpenCalls.push(args);
    },
  };
  win.window = win;

  let rafSeq = 1;
  const rafTimers = new Map();
  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    CSS: { escape: (s) => String(s) },
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => {
      const id = rafSeq++;
      const t = setTimeout(() => {
        rafTimers.delete(id);
        fn();
      }, 0);
      rafTimers.set(id, t);
      return id;
    },
    cancelAnimationFrame: (id) => {
      const t = rafTimers.get(id);
      if (t) {
        clearTimeout(t);
        rafTimers.delete(id);
      }
    },
  };
  sandbox.globalThis = sandbox;
  if (withTerminalTab) {
    vm.runInNewContext(termCode, sandbox, { filename: TERMINAL_TAB_JS_PATH });
  }
  vm.runInNewContext(wbCode, sandbox, { filename: WORKBENCH_JS_PATH });

  const defaultChats = chats.length
    ? chats
    : [
        { id: "chat_a", title: "对话 A", resources: [], previewServers: [], members: [] },
        { id: "chat_b", title: "对话 B", resources: [], previewServers: [], members: [] },
        { id: "chat_c", title: "对话 C", resources: [], previewServers: [], members: [] },
      ];

  const bridge = {
    state: {
      activeView: activeChatId ? { kind: "chat", id: activeChatId } : null,
      splitView: false,
      chats: defaultChats,
    },
    esc: (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[m]),
    fmtTime: () => "12:00:00",
    fmtShortAgo: () => "刚刚",
    shortDirLabel: (p) => String(p || "").split("/").pop() || String(p || ""),
    showToast(msg, isErr = false) {
      toasts.push({ msg: String(msg ?? ""), isErr: Boolean(isErr) });
    },
    closeSplitViewForWorkbench() {
      closeSplitViewCalls++;
      bridge.state.splitView = false;
    },
    getDraftAttachments: () => [],
    setDraftAttachments() {},
    refreshChatComposerAttachments() {},
    insertTextIntoChatComposer() {},
    renderCollabMemberDrawerHtml: () => "",
    bindCollabMemberDrawer() {},
    async api(url, opts = {}) {
      let parsedBody = null;
      if (opts && typeof opts.body === "string") {
        try {
          parsedBody = JSON.parse(opts.body);
        } catch {}
      }
      const rec = { url, method: opts?.method || "GET", body: parsedBody };
      apiCalls.push(rec);
      if (onApi) {
        const custom = await onApi(rec);
        if (custom !== undefined) return custom;
      }
      return { ok: true, resources: [], servers: [], workspaces: [], entries: [] };
    },
  };

  const wb = sandbox.window.AgentWorkbench;
  wb.init(bridge);
  wb.onWorkspaceRendered();

  const getSlotEl = (cid) => workbenchPane.querySelector(`[data-wb-chat-slot="${cid}"]`);
  const getTabsEl = (cid) => getSlotEl(cid)?.querySelector("[data-wb-tabs]") || null;
  const getBodyEl = (cid) => getSlotEl(cid)?.querySelector("[data-wb-body]") || null;
  const getActiveBodyHtml = (cid) => {
    const slotEl = getSlotEl(cid);
    if (!slotEl) return "";
    const host = slotEl.querySelector("[data-wb-browser-panes-host]");
    if (host && !host.classList.contains("hidden")) {
      const visiblePane = host.querySelector("[data-wb-browser-tab-pane]:not(.hidden)");
      return visiblePane?.innerHTML || "";
    }
    const stage = slotEl.querySelector("[data-wb-non-browser-stage]");
    return stage?.innerHTML || getBodyEl(cid)?.innerHTML || "";
  };
  const getHideBtn = (cid) => getSlotEl(cid)?.querySelector("[data-wb-hide-panel]") || null;
  const getUrlInput = (cid) => getSlotEl(cid)?.querySelector("[data-wb-browser-url]") || null;
  const getIframe = (cid) => getSlotEl(cid)?.querySelector("[data-wb-browser-iframe]") || null;

  return {
    wb,
    termTab: sandbox.window.WorkbenchTerminalTab || null,
    win,
    doc,
    bridge,
    workspaceMain,
    workbenchPane,
    overviewHost,
    topbarWbBtn,
    nativeMessages,
    apiCalls,
    createdForegroundIframes,
    windowOpenCalls,
    toasts,
    getSlotEl,
    getTabsEl,
    getBodyEl,
    getActiveBodyHtml,
    getHideBtn,
    getUrlInput,
    getIframe,
    getCloseSplitViewCalls: () => closeSplitViewCalls,
    dispatchWindowMessage(ev) {
      for (const fn of [...(windowListeners.get("message") || [])]) {
        fn(ev);
      }
    },
    dispatchDocEvent(type, ev = {}) {
      for (const fn of [...(docListeners.get(type) || [])]) {
        fn({ type, ...ev });
      }
    },
    switchChat(chatId) {
      bridge.state.activeView = { kind: "chat", id: chatId };
      wb.onWorkspaceRendered();
    },
  };
}

function waitMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test("Top-right panel button uses panelHide icon and '隐藏工作区' semantics, hides slot without destroying DOM or live Web iframe, and reuses seamlessly on reopen", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // Verify public hide API and close alias
  assert.equal(typeof h.wb.hide, "function", "AgentWorkbench.hide must be exposed");
  assert.equal(typeof h.wb.hideWorkbench, "function", "AgentWorkbench.hideWorkbench must be exposed");
  assert.equal(h.wb.close, h.wb.hide, "AgentWorkbench.close must remain an alias for hideWorkbench");
  assert.ok(h.wb.SVG.panelHide, "WB_SVG.panelHide must exist");
  assert.notEqual(h.wb.SVG.panelHide, h.wb.SVG.close, "Hide panel icon must NOT reuse WB_SVG.close (×)");
  assert.match(h.wb.SVG.panelHide, /<rect[^>]*x="3"[^>]*y="4"/, "panelHide should mirror left sidebar toggle proportions");

  // Open browser tab in chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://keepalive-a.example/dashboard", title: "KeepAlive A" });
  const slotA = h.getSlotEl("chat_a");
  assert.ok(slotA, "Per-chat slot .wb-chat-slot[data-wb-chat-slot='chat_a'] must be mounted");
  assert.equal(slotA.classList.contains("hidden"), false);

  // Verify single shared resizer inside #workbenchPane
  assert.equal(h.workbenchPane.querySelectorAll("[data-wb-resizer]").length, 1);

  // Inspect top-right hide button icon, attributes, and accessible label
  const hideBtn = h.getHideBtn("chat_a");
  assert.ok(hideBtn, "Top-right button must carry data-wb-hide-panel");
  assert.equal(hideBtn.hasAttribute("data-wb-close-panel"), true, "Must keep data-wb-close-panel for compatibility");
  assert.equal(hideBtn.getAttribute("title"), "隐藏工作区");
  assert.equal(hideBtn.getAttribute("aria-label"), "隐藏工作区");
  assert.equal(hideBtn.innerHTML, h.wb.SVG.panelHide);
  assert.notEqual(hideBtn.innerHTML, h.wb.SVG.close);

  // Capture live iframe & custom state marker on slot body (simulating preserved scroll/DOM state)
  const iframeA = h.getIframe("chat_a");
  const bodyA = h.getBodyEl("chat_a");
  assert.ok(iframeA, "Live foreground iframe must be mounted inside chat_a slot");
  assert.equal(iframeA.getAttribute("data-wb-chat-id"), "chat_a");
  const initialSrc = iframeA.src;
  const initialIframeCount = h.createdForegroundIframes.length;
  bodyA.scrollTop = 342;
  bodyA.dataset.keepAliveMarker = "intact";

  // Click the top-right hide button -> hides pane & slot WITHOUT destroying slot DOM or tearing down iframe
  hideBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(h.wb.isOpen(), false);
  assert.equal(h.wb.isOpen("chat_a"), false);
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(slotA.classList.contains("hidden"), true, "chat_a slot must be hidden via .hidden");
  assert.equal(h.getSlotEl("chat_a"), slotA, "chat_a slot DOM must remain mounted (not deleted)");
  assert.equal(h.getIframe("chat_a"), iframeA, "Live iframe must remain mounted inside hidden slot");
  assert.equal(iframeA.src, initialSrc, "Hiding workbench must NEVER reset iframe src to about:blank");
  assert.notEqual(iframeA.src, "about:blank");
  assert.equal(bodyA.scrollTop, 342, "Scroll position must be preserved while hidden");
  assert.equal(bodyA.dataset.keepAliveMarker, "intact");
  assert.ok(h.overviewHost.innerHTML.includes("概览"), "Overview card should appear when workbench is hidden");

  // Reopen chat_a workbench via toggleForChat -> seamlessly reuses existing slot & live iframe without reload
  h.wb.toggleForChat("chat_a");
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.equal(slotA.classList.contains("hidden"), false);
  assert.equal(h.getSlotEl("chat_a"), slotA, "Reopening must reuse the exact same slot DOM node");
  assert.equal(h.getIframe("chat_a"), iframeA, "Reopening must reuse the exact same live iframe node");
  assert.equal(h.createdForegroundIframes.length, initialIframeCount, "Reopening must NOT recreate or reload iframe");
  assert.equal(iframeA.src, initialSrc);
  assert.equal(bodyA.scrollTop, 342);
  assert.equal(bodyA.dataset.keepAliveMarker, "intact");
});

test("Web mode P1 fixes: resetInspectModeForChat notifies live iframe on hide/chat-switch, and same-origin iframe scrollX/scrollY is snapshotted before display:none and restored on reveal (with cross-origin safety)", async () => {
  const chats = [
    {
      id: "chat_a",
      title: "对话 A",
      resources: [],
      previewServers: [{ id: "srv_a", status: "running", url: "https://chat-a.localhost", domain: "chat-a.localhost", port: 4321 }],
      members: [],
    },
    { id: "chat_b", title: "对话 B", resources: [], previewServers: [], members: [] },
  ];
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a", chats });

  // 1. Open same-origin proxied preview in chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://chat-a.localhost/demo", title: "Demo A" });
  const slotA = h.getSlotEl("chat_a");
  const iframeA = h.getIframe("chat_a");
  const inspectBtnA = slotA.querySelector("[data-wb-browser-inspect]");
  const helperBarA = slotA.querySelector("[data-wb-browser-helper]");
  assert.ok(iframeA && inspectBtnA && helperBarA);
  assert.match(iframeA.src, /^\/api\/preview-proxy\/srv_a\/demo$/);

  // Enable inspect mode via real toolbar button click -> posts enabled:true to iframe
  inspectBtnA.dispatchEvent({ type: "click" });
  const csA = h.wb._automation.getChatState("chat_a");
  assert.equal(csA.browser.inspectMode, true);
  assert.equal(inspectBtnA.classList.contains("active"), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(iframeA.contentWindow.postedMessages.at(-1))),
    {
      data: { type: "workbench-inspect-mode", enabled: true },
      origin: h.win.location.origin,
    },
  );

  // Scroll same-origin iframe to (14, 620) before hiding
  iframeA.contentWindow.scrollX = 14;
  iframeA.contentWindow.scrollY = 620;

  // 2. Click top-right hide button -> MUST snapshot scroll BEFORE removing workbench-active or applying display:none, AND post enabled:false to live iframe
  const hideBtn = h.getHideBtn("chat_a");
  const readsBeforeHide = iframeA.contentWindow.scrollReadSnapshots.length;
  hideBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const hideReads = iframeA.contentWindow.scrollReadSnapshots.slice(readsBeforeHide);
  assert.ok(hideReads.length >= 1, "hideWorkbench must read iframe scrollY before hiding");
  assert.equal(
    hideReads[0].workbenchActive,
    true,
    "Scroll snapshot during syncHostLayout(!visible) must occur BEFORE workbench-active is removed",
  );
  assert.equal(hideReads[0].hidden, false, "Scroll snapshot must occur BEFORE pane/slot receives .hidden");
  assert.equal(hideReads[0].rawY, 620, "Snapshot must capture exact unshrunk scrollY=620 (0px drift)");
  assert.equal(csA.browser.inspectMode, false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(iframeA.contentWindow.postedMessages.at(-1))),
    {
      data: { type: "workbench-inspect-mode", enabled: false },
      origin: h.win.location.origin,
    },
    "Hiding workbench must notify live Web iframe to disable inspect cursor/overlay",
  );
  // Simulate Chromium clearing iframe scroll while hidden (reading scrollY while hidden zeroes it)
  assert.equal(iframeA.contentWindow.scrollY, 0, "Hidden iframe scrollY resets to 0 under display:none");

  // 3. Reopen chat_a -> toolbar inspect state stays inactive AND scroll position restores to (14, 620) synchronously + via rAF
  h.wb.toggleForChat("chat_a");
  assert.equal(h.getIframe("chat_a"), iframeA, "Live iframe must be reused without reload");
  assert.equal(inspectBtnA.classList.contains("active"), false, "Inspect button must remain inactive after reopen");
  assert.equal(helperBarA.classList.contains("is-inspect"), false);
  assert.equal(iframeA.contentWindow.scrollX, 14, "Synchronous reveal must restore scrollX");
  assert.equal(iframeA.contentWindow.scrollY, 620, "Synchronous reveal must restore scrollY");
  await waitMs(30);
  assert.equal(iframeA.contentWindow.scrollX, 14);
  assert.equal(iframeA.contentWindow.scrollY, 620);
  assert.ok(
    iframeA.contentWindow.scrollToCalls.length >= 2 &&
      iframeA.contentWindow.scrollToCalls.every((c) => c.x === 14 && c.y === 620 && c.hidden === false && c.workbenchActive === true),
    "Must restore scrollTo(14, 620) both synchronously and across rAF while slot is visible and workbench-active",
  );

  // 4. Enable inspect mode again, scroll to (0, 840), switch to closed chat_b (must snapshot BEFORE removing workbench-active), then suspend into Inbox
  inspectBtnA.dispatchEvent({ type: "click" });
  assert.equal(csA.browser.inspectMode, true);
  iframeA.contentWindow.scrollX = 0;
  iframeA.contentWindow.scrollY = 840;
  const msgCountBeforeSwitch = iframeA.contentWindow.postedMessages.length;
  const readsBeforeSwitch = iframeA.contentWindow.scrollReadSnapshots.length;

  h.switchChat("chat_b");
  const switchReads = iframeA.contentWindow.scrollReadSnapshots.slice(readsBeforeSwitch);
  assert.ok(switchReads.length >= 1, "Switching to closed chat_b must snapshot chat_a iframe scrollY");
  assert.equal(
    switchReads[0].workbenchActive,
    true,
    "Switching to closed chat must snapshot scrollY BEFORE removing workbench-active",
  );
  assert.equal(switchReads[0].hidden, false);
  assert.equal(switchReads[0].rawY, 840, "Switch snapshot must capture exact unshrunk scrollY=840 (0px drift)");
  assert.equal(csA.browser.inspectMode, false);
  assert.deepEqual(
    JSON.parse(JSON.stringify(iframeA.contentWindow.postedMessages.slice(msgCountBeforeSwitch).at(-1))),
    {
      data: { type: "workbench-inspect-mode", enabled: false },
      origin: h.win.location.origin,
    },
    "Switching away from chat_a must notify live Web iframe to disable inspect mode",
  );

  // Secondary suspend while slotA is already hidden must NOT clobber saved scrollY=840 with 0
  h.wb.suspend();
  h.bridge.state.activeView = { kind: "inbox", id: "inbox" };
  h.wb.onWorkspaceRendered();
  assert.equal(iframeA.contentWindow.scrollY, 0);

  // Switch back to chat_a -> restores scrollY=840
  h.switchChat("chat_a");
  assert.equal(iframeA.contentWindow.scrollY, 840, "Switching back after chat-switch + suspend must still restore scrollY=840");
  await waitMs(30);
  assert.equal(iframeA.contentWindow.scrollY, 840);

  // 5. Scrolling back to top (0, 0) then hiding/reopening must NOT jump back to stale 840
  iframeA.contentWindow.scrollX = 0;
  iframeA.contentWindow.scrollY = 0;
  const scrollCallsBeforeTopHide = iframeA.contentWindow.scrollToCalls.length;
  h.wb.hide("chat_a");
  h.wb.toggleForChat("chat_a");
  await waitMs(30);
  assert.equal(iframeA.contentWindow.scrollY, 0);
  assert.equal(iframeA.contentWindow.scrollToCalls.length, scrollCallsBeforeTopHide, "Zero scroll snapshot should not issue redundant scrollTo");

  // 6. Cross-origin iframe safety: throwing SecurityError on scroll/document read never breaks hide/switch/reveal, and skips spurious postMessage when inspectMode was off
  h.switchChat("chat_b");
  h.wb.openTab("chat_b", { kind: "browser", url: "https://external-cross-origin.example/page", title: "External" });
  const iframeB = h.getIframe("chat_b");
  assert.ok(iframeB);
  const postedToCrossOrigin = [];
  iframeB.contentWindow = {
    postMessage(data, origin) {
      postedToCrossOrigin.push({ data, origin });
    },
    get scrollX() {
      throw new Error("SecurityError: Blocked a frame with origin from accessing a cross-origin frame.");
    },
    get scrollY() {
      throw new Error("SecurityError: Blocked a frame with origin from accessing a cross-origin frame.");
    },
    scrollTo() {
      throw new Error("SecurityError");
    },
  };
  Object.defineProperty(iframeB, "contentDocument", {
    get() {
      throw new Error("SecurityError");
    },
  });

  assert.doesNotThrow(() => h.wb.hide("chat_b"));
  assert.doesNotThrow(() => h.wb.toggleForChat("chat_b"));
  await waitMs(25);
  assert.equal(postedToCrossOrigin.length, 0, "Cross-origin iframe with inspectMode=false should not receive spurious postMessage");
});

test("Multi-chat persistent slots: switching to closed chat hides prior slot with 0 cross-leak; switching between two open chats reuses both live iframes and routes telemetry strictly per chat", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // 1. Open browser in chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://web-a.example/app", title: "Web A" });
  const slotA = h.getSlotEl("chat_a");
  const iframeA = h.getIframe("chat_a");
  assert.ok(slotA && iframeA);
  assert.equal(iframeA.getAttribute("data-wb-chat-id"), "chat_a");
  const tabAId = iframeA.getAttribute("data-wb-tab-id");
  assert.ok(tabAId, "Foreground iframe must carry data-wb-tab-id");
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframeA.contentWindow) },
    { chatId: "chat_a", tabId: tabAId, source: "foreground" },
  );

  // 2. Switch to chat_b (closed workbench) -> chat_a slot stays alive in hidden state; chat_b sees nothing
  h.switchChat("chat_b");
  assert.equal(h.wb.isOpen(), false);
  assert.equal(h.wb.isOpen("chat_b"), false);
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(slotA.classList.contains("hidden"), true, "chat_a slot must be hidden when viewing closed chat_b");
  assert.equal(h.getSlotEl("chat_b"), null, "Closed chat_b should not instantiate any slot DOM");
  assert.equal(h.getIframe("chat_a"), iframeA, "chat_a iframe stays alive while hidden");
  assert.equal(iframeA.src, "/api/browser-proxy/https/web-a.example/app");

  // Telemetry from hidden chat_a iframe attributes strictly to chat_a (never chat_b), and inspectMode/elementPicked are blocked
  const csA = h.wb._automation.getChatState("chat_a");
  const csB = h.wb._automation.getOrCreateChatState("chat_b");
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframeA.contentWindow) },
    { chatId: "chat_a", tabId: tabAId, source: "foreground", stale: true },
  );
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: {
      type: "workbench-browser-telemetry",
      events: [{ category: "console", level: "warn", text: "hidden chat_a warn", ts: 1700001000000 }],
    },
  });
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: { type: "workbench-inspect-mode-changed", enabled: true },
  });
  assert.equal(csA.browser.consoleLogs.length, 1, "Hidden chat_a iframe telemetry must still attribute to chat_a");
  assert.equal(csB.browser.consoleLogs.length, 0, "Hidden chat_a iframe telemetry must NEVER leak into chat_b");
  assert.equal(csA.browser.inspectMode, false, "Hidden iframe must not mutate inspectMode");
  assert.equal(csB.browser.inspectMode, false, "Hidden iframe must NEVER mutate chat_b inspectMode");

  // 3. Open browser in chat_b -> creates independent slotB alongside hidden slotA, with shared single resizer
  h.wb.openTab("chat_b", { kind: "browser", url: "https://web-b.example/panel", title: "Web B" });
  const slotB = h.getSlotEl("chat_b");
  const iframeB = h.getIframe("chat_b");
  assert.ok(slotB && iframeB);
  const tabBId = iframeB.getAttribute("data-wb-tab-id");
  assert.ok(tabBId);
  assert.notEqual(slotA, slotB);
  assert.notEqual(iframeA, iframeB);
  assert.equal(h.workbenchPane.querySelectorAll("[data-wb-resizer]").length, 1, "Only one shared resizer may exist");
  assert.equal(slotA.classList.contains("hidden"), true);
  assert.equal(slotB.classList.contains("hidden"), false);
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframeB.contentWindow) },
    { chatId: "chat_b", tabId: tabBId, source: "foreground" },
  );
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframeA.contentWindow) },
    { chatId: "chat_a", tabId: tabAId, source: "foreground", stale: true },
  );

  // Telemetry from visible chat_b iframe goes ONLY to chat_b
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeB.contentWindow,
    data: {
      type: "workbench-browser-telemetry",
      events: [{ category: "console", level: "error", text: "chat_b err", ts: 1700001000500 }],
    },
  });
  assert.equal(csB.browser.consoleLogs.length, 1);
  assert.equal(csA.browser.consoleLogs.length, 1);

  // 4. Switch back to chat_a -> reveals original slotA & iframeA with ZERO iframe recreation
  const countBeforeSwitch = h.createdForegroundIframes.length;
  h.switchChat("chat_a");
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.equal(slotA.classList.contains("hidden"), false);
  assert.equal(slotB.classList.contains("hidden"), true);
  assert.equal(h.getIframe("chat_a"), iframeA);
  assert.equal(h.createdForegroundIframes.length, countBeforeSwitch, "Switching back to chat_a must reuse live iframeA");

  // 5. suspend() and hide() preserve both slots & live iframes without tearing down
  h.wb.suspend();
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(slotA.classList.contains("hidden"), true);
  assert.equal(slotB.classList.contains("hidden"), true);
  assert.equal(iframeA.src, "/api/browser-proxy/https/web-a.example/app");
  assert.equal(iframeB.src, "/api/browser-proxy/https/web-b.example/panel");

  h.wb.onWorkspaceRendered();
  assert.equal(slotA.classList.contains("hidden"), false);
  assert.equal(h.getIframe("chat_a"), iframeA);

  h.wb.hide("chat_a");
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(slotA.classList.contains("hidden"), true);
  assert.equal(iframeA.src, "/api/browser-proxy/https/web-a.example/app");
});

test("Explicit destruction: closing individual browser tab tears down iframe, closing last tab destroys slot, and onChatRemoved destroys both active and hidden slots cleanly", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // Open browser + files tabs in chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://destroy-a.example/", title: "Destroy A" });
  const iframeA1 = h.getIframe("chat_a");
  assert.ok(iframeA1);

  h.wb.openTab("chat_a", { kind: "files", title: "文件" });
  // Switching to files tab hides the persistent browser panes host WITHOUT destroying the live iframe (zero-reload)
  const slotA = h.getSlotEl("chat_a");
  assert.equal(slotA.querySelector("[data-wb-browser-panes-host]").classList.contains("hidden"), true);
  assert.equal(iframeA1.src, "/api/browser-proxy/https/destroy-a.example/", "Switching to files tab must preserve live browser iframe");

  // Switch back to browser tab -> reuses exact same live iframeA1, then explicitly close ONLY the browser tab via tab × button
  const csA = h.wb._automation.getChatState("chat_a");
  const browserTab = csA.tabs.find((t) => t.kind === "browser");
  const browserTabEl = h.getTabsEl("chat_a").querySelector(`[data-wb-tab="${browserTab.id}"]`);
  browserTabEl.dispatchEvent({ type: "click", target: { closest: () => null } });
  const iframeA2 = h.getIframe("chat_a");
  assert.equal(iframeA2, iframeA1, "Returning from files tab must reuse the exact same live iframe without reload");
  assert.equal(iframeA2.src, "/api/browser-proxy/https/destroy-a.example/");

  const closeBrowserBtn = h.getTabsEl("chat_a").querySelector(`[data-wb-close-tab="${browserTab.id}"]`);
  closeBrowserBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(iframeA2.src, "about:blank", "Closing browser tab via × must teardown its iframe to about:blank");
  assert.equal(h.getIframe("chat_a"), null, "Closed browser tab iframe must be removed from DOM");
  assert.ok(h.getSlotEl("chat_a"), "Slot stays alive while another tab (files) remains open");
  assert.equal(h.wb.isOpen("chat_a"), true);

  // Detached iframeA2 late postMessage must be ignored as stale with empty chatId
  assert.deepEqual(
    { ...h.wb._automation.findIframeMessageOrigin(iframeA2.contentWindow) },
    { chatId: "", source: "foreground", stale: true },
  );

  // Close the remaining last tab -> destroys chat_a slot completely and hides workbench
  const lastTabCloseBtn = h.getTabsEl("chat_a").querySelector("[data-wb-close-tab]");
  lastTabCloseBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(csA.tabs.length, 0);
  assert.equal(h.wb.isOpen("chat_a"), false);
  assert.equal(h.getSlotEl("chat_a"), null, "Closing last tab must destroy the chat slot DOM");
  assert.equal(h.wb._automation.getChatSlot("chat_a"), null);
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);

  // Open browser in chat_a and chat_b, switch to chat_b, then remove hidden chat_a -> chat_a slot & iframe torn down, chat_b untouched
  h.wb.openTab("chat_a", { kind: "browser", url: "https://remove-a.example/", title: "Remove A" });
  const iframeRemoveA = h.getIframe("chat_a");
  h.switchChat("chat_b");
  h.wb.openTab("chat_b", { kind: "browser", url: "https://stay-b.example/", title: "Stay B" });
  const iframeStayB = h.getIframe("chat_b");

  h.wb.onChatRemoved("chat_a");
  assert.equal(iframeRemoveA.src, "about:blank", "onChatRemoved must teardown hidden chat's iframe");
  assert.equal(h.getSlotEl("chat_a"), null, "onChatRemoved must delete hidden chat's slot DOM");
  assert.equal(h.wb._automation.getChatSlot("chat_a"), null);
  assert.equal(h.getSlotEl("chat_b").classList.contains("hidden"), false, "Removing chat_a must NOT disrupt active chat_b");
  assert.equal(h.getIframe("chat_b"), iframeStayB);
  assert.equal(iframeStayB.src, "/api/browser-proxy/https/stay-b.example/");

  // Removing currently active chat_b destroys chat_b slot & hides pane
  h.wb.onChatRemoved("chat_b");
  assert.equal(iframeStayB.src, "about:blank");
  assert.equal(h.getSlotEl("chat_b"), null);
  assert.equal(h.wb._automation.getChatSlotCount(), 0);
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
});

test("Per-chat terminal tabs stay alive across hide/chat-switch without cross-screen bleed or 0x0 resize, refit on reveal, and unmount on tab close or chat removal", async () => {
  let termWidth = 520;
  let termHeight = 420;
  const resizeCalls = [];

  const h = createIsolationHarness({
    native: false,
    withTerminalTab: true,
    activeChatId: "chat_a",
    getTerminalViewportRect: () => ({ left: 820, top: 140, width: termWidth, height: termHeight, right: 820 + termWidth, bottom: 140 + termHeight }),
    onApi(rec) {
      if (rec.url === "/api/chats/chat_a/terminals" && rec.method === "GET") {
        return { ok: true, terminals: [{ termId: "term_a1", id: "term_a1", status: "running", cwd: "/repo-a" }] };
      }
      if (rec.url === "/api/chats/chat_b/terminals" && rec.method === "GET") {
        return { ok: true, terminals: [{ termId: "term_b1", id: "term_b1", status: "running", cwd: "/repo-b" }] };
      }
      if (rec.url.includes("/buffer")) {
        return { ok: true, buffer: "", status: "running" };
      }
      if (rec.url.includes("/resize") && rec.method === "POST") {
        resizeCalls.push({ url: rec.url, ...rec.body });
        return { ok: true };
      }
      return undefined;
    },
  });

  // 1. Open terminal in chat_a
  h.wb.openTab("chat_a", { kind: "terminal", title: "终端" });
  await waitMs(35);
  const slotA = h.wb._automation.getChatSlot("chat_a");
  const termHostA = slotA?.mountedTerminalHost;
  assert.ok(termHostA, "chat_a slot must track mountedTerminalHost");

  h.wb.onTerminalEvent({ type: "terminal_output", payload: { chatId: "chat_a", termId: "term_a1", data: "HELLO_CHAT_A\r\n" } });
  await waitMs(25);
  const outA = termHostA.querySelector("[data-kt-output]");
  assert.ok(outA.innerHTML.includes("HELLO_CHAT_A"));

  // 2. Switch to chat_b and open its own terminal -> chat_a terminal stays mounted in hidden slotA
  h.switchChat("chat_b");
  h.wb.openTab("chat_b", { kind: "terminal", title: "终端" });
  await waitMs(35);
  const slotB = h.wb._automation.getChatSlot("chat_b");
  const termHostB = slotB?.mountedTerminalHost;
  assert.ok(termHostB && termHostB !== termHostA);
  assert.equal(slotA.slotEl.classList.contains("hidden"), true);
  assert.equal(slotA.mountedTerminalHost, termHostA, "Hidden chat_a terminal must stay mounted");

  // Stream output to both chats while chat_a is hidden -> zero cross-screen bleed, zero 0x0 resize
  h.wb.onTerminalEvent({ type: "terminal_output", payload: { chatId: "chat_a", termId: "term_a1", data: "BG_LINE_FOR_A\r\n" } });
  h.wb.onTerminalEvent({ type: "terminal_output", payload: { chatId: "chat_b", termId: "term_b1", data: "LIVE_LINE_FOR_B\r\n" } });
  await waitMs(25);
  const outB = termHostB.querySelector("[data-kt-output]");
  assert.ok(outA.innerHTML.includes("BG_LINE_FOR_A"), "Hidden chat_a terminal must continue buffering its own output");
  assert.ok(!outA.innerHTML.includes("LIVE_LINE_FOR_B"), "chat_b output must NEVER bleed into chat_a terminal");
  assert.ok(outB.innerHTML.includes("LIVE_LINE_FOR_B"));
  assert.ok(!outB.innerHTML.includes("BG_LINE_FOR_A"), "chat_a output must NEVER bleed into chat_b terminal");

  // Calling fit while hidden must never shrink PTY to 0x0
  assert.equal(h.termTab.fit(termHostA), false, "fit() on hidden slot must not send 0x0 resize");
  assert.equal(
    resizeCalls.some((c) => c.cols === 0 || c.rows === 0),
    false,
    "Terminal must NEVER emit 0x0 PTY resize",
  );

  // 3. Resize viewport while chat_a is hidden, then switch back to chat_a -> keeps exact terminal host and refits to new dimensions
  termWidth = 860;
  termHeight = 600;
  const resizeCountBefore = resizeCalls.length;
  h.switchChat("chat_a");
  await waitMs(30);
  assert.equal(slotA.mountedTerminalHost, termHostA, "Revealing chat_a must keep existing terminal host without remounting");
  const aResizes = resizeCalls.slice(resizeCountBefore).filter((c) => c.url.includes("/chat_a/"));
  assert.ok(aResizes.length >= 1, "Revealing hidden terminal after viewport size change must emit PTY resize");
  assert.ok(aResizes[aResizes.length - 1].cols > 100 && aResizes[aResizes.length - 1].rows >= 30);

  // 4. Removing chat_b destroys its hidden slot and unmounts its terminal
  h.wb.onChatRemoved("chat_b");
  assert.equal(h.wb._automation.getChatSlot("chat_b"), null);
  h.wb.onTerminalEvent({ type: "terminal_output", payload: { chatId: "chat_b", termId: "term_b1", data: "AFTER_REMOVE_B\r\n" } });
  await waitMs(25);
  assert.ok(!outB.innerHTML.includes("AFTER_REMOVE_B"), "Unmounted terminal after chat removal must ignore future events");
});

test("Regression: closing last tab in chat A then opening browser in chat B and switching back never renders blank tabbar or stale browser body", async () => {
  const h = createIsolationHarness({ activeChatId: "chat_a" });

  // 1. Open and then close the last tab in chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://chat-a.example/init", title: "A 页" });
  assert.equal(h.wb.isOpen("chat_a"), true);
  const csA = h.wb._automation.getChatState("chat_a");
  assert.equal(csA.tabs.length, 1);

  const closeBtn = h.getTabsEl("chat_a").querySelector("[data-wb-close-tab]");
  assert.ok(closeBtn, "Rendered tab bar must include a close button for the tab");
  closeBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(csA.tabs.length, 0);
  assert.equal(csA.activeTabId, "");
  assert.equal(h.wb.isOpen("chat_a"), false);
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(h.getSlotEl("chat_a"), null);

  // 2. Switch to chat_b and open BPM-like browser page
  h.switchChat("chat_b");
  h.wb.openTab("chat_b", { kind: "browser", url: "https://bpm.example/apply/123", title: "流程中心" });
  await waitMs(25);
  assert.equal(h.wb.isOpen("chat_b"), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.match(h.getTabsEl("chat_b").innerHTML, /流程中心/);
  assert.match(h.getActiveBodyHtml("chat_b"), /https:\/\/bpm\.example\/apply\/123/);

  const syncLenBeforeSwitchBack = h.nativeMessages.length;

  // 3. Switch back to chat_a: chat_a's workbench was closed -> must stay collapsed and hide chat_b WKWebView with prevChatId="chat_b"
  h.switchChat("chat_a");
  await waitMs(25);

  const switchHideMsgs = h.nativeMessages
    .slice(syncLenBeforeSwitchBack)
    .filter((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(switchHideMsgs.length >= 1, "Must immediately hide native WKWebView when switching away from chat_b");
  assert.equal(switchHideMsgs[0].chatId, "chat_b", "Initial hide on chat switch must reference previous chatId (chat_b)");

  assert.equal(h.wb.isOpen(), false, "chat_a workbench must remain closed independently of chat_b");
  assert.equal(h.wb.isOpen("chat_a"), false);
  assert.equal(h.wb.isOpen("chat_b"), true, "chat_b workbench open state must be preserved in background");
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(h.getSlotEl("chat_b").classList.contains("hidden"), true);
  assert.equal(h.topbarWbBtn.classList.contains("active"), false);
  assert.ok(h.overviewHost.innerHTML.includes("概览"), "Overview card should render for chat_a when its workbench is closed");

  // 4. Defensive check: even if csA.open were forced true with empty csA.tabs=[], render must normalize a default tab in chat_a's own slot
  csA.tabs = [];
  csA.activeTabId = "stale-tab-id";
  csA.open = true;
  h.switchChat("chat_b");
  await waitMs(15);
  h.switchChat("chat_a");
  await waitMs(15);

  assert.equal(csA.tabs.length, 1, "Empty tabs must be auto-normalized to a valid launcher tab");
  assert.match(h.getTabsEl("chat_a").innerHTML, /wb-tab active/, "Tab bar must never render blank when workbench is open");
  assert.match(h.getTabsEl("chat_a").innerHTML, /新标签页/);
  assert.doesNotMatch(h.getActiveBodyHtml("chat_a"), /bpm\.example\/apply\/123/, "Body must never retain previous chat's browser DOM");
  assert.doesNotMatch(h.getActiveBodyHtml("chat_a"), /原生浏览器视口同步中/, "Non-browser launcher body must never retain stale native placeholder");
});

test("Per-chat workbench isolation: open state, tabs, topbar active state, and suspend/restore across non-chat views", async () => {
  const h = createIsolationHarness({ activeChatId: "chat_a" });

  // Open browser in chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://site-a.example/home", title: "Site A" });
  await waitMs(25);
  assert.equal(h.wb.isOpen(), true);
  assert.equal(h.topbarWbBtn.classList.contains("active"), true);

  // Switch to chat_b (never opened workbench) -> collapsed automatically
  h.switchChat("chat_b");
  await waitMs(20);
  assert.equal(h.wb.isOpen(), false);
  assert.equal(h.wb.isOpen("chat_b"), false);
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(h.getSlotEl("chat_a").classList.contains("hidden"), true);
  assert.equal(h.workspaceMain.classList.contains("workbench-active"), false);
  assert.equal(h.topbarWbBtn.classList.contains("active"), false);

  // Open files in chat_c -> chat_c open, chat_b still closed, chat_a still open in hidden slot
  h.switchChat("chat_c");
  h.wb.openTab("chat_c", { kind: "files", title: "文件" });
  assert.equal(h.wb.isOpen("chat_c"), true);
  assert.equal(h.wb.isOpen("chat_b"), false);
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.match(h.getTabsEl("chat_c").innerHTML, /文件/);
  assert.equal(h.getSlotEl("chat_a").classList.contains("hidden"), true);
  assert.equal(h.getSlotEl("chat_c").classList.contains("hidden"), false);

  // Navigate to non-chat view (Inbox) using suspend() -> hides host WITHOUT erasing chat_c's open memory or slot
  h.wb.suspend();
  h.bridge.state.activeView = { kind: "inbox", id: "inbox" };
  h.wb.onWorkspaceRendered();
  await waitMs(20);
  assert.equal(h.wb.isOpen(), false);
  assert.equal(h.wb.isOpen("chat_c"), true, "suspend() for Inbox/NewChat must preserve per-chat open state");
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(h.getSlotEl("chat_c").classList.contains("hidden"), true);

  // Return to chat_a -> restores chat_a's preserved slot and re-syncs native bounds
  const msgCountBeforeReturn = h.nativeMessages.length;
  h.switchChat("chat_a");
  await waitMs(25);
  assert.equal(h.wb.isOpen(), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.equal(h.getSlotEl("chat_a").classList.contains("hidden"), false);
  assert.equal(h.getSlotEl("chat_c").classList.contains("hidden"), true);
  assert.equal(h.topbarWbBtn.classList.contains("active"), true);
  assert.match(h.getTabsEl("chat_a").innerHTML, /Site A/);

  const revealMsg = h.nativeMessages
    .slice(msgCountBeforeReturn)
    .find((m) => m.action === "syncBounds" && m.visible === true && m.chatId === "chat_a");
  assert.ok(revealMsg, "Returning to chat_a must emit visible syncBounds for chat_a");
  assert.equal(revealMsg.url, "https://site-a.example/home");
});

test("Switching between two chats both on browser tabs with identical viewport rects always emits fresh hide + visible syncBounds per chatId and isolates dropdown overlays", async () => {
  const h = createIsolationHarness({ activeChatId: "chat_a" });

  h.wb.openTab("chat_a", { kind: "browser", url: "https://app-a.example/dashboard", title: "App A" });
  await waitMs(25);

  // Simulate an open URL dropdown left inside chat_a before switching away
  const dropA = h.getSlotEl("chat_a").querySelector("[data-wb-url-dropdown]");
  dropA?.classList.remove("hidden");

  h.switchChat("chat_b");
  h.wb.openTab("chat_b", { kind: "browser", url: "https://app-b.example/workflow", title: "App B" });
  await waitMs(25);

  // Hidden chat_a dropdown must NEVER block chat_b's native WKWebView bounds sync
  const showBInitial = h.nativeMessages.find((m) => m.action === "syncBounds" && m.visible === true && m.chatId === "chat_b");
  assert.ok(showBInitial, "Hidden chat_a dropdown must not block chat_b native browser visibility");

  // Switch B -> A (same rect 820,96,520,680)
  const idxBA = h.nativeMessages.length;
  h.switchChat("chat_a");
  await waitMs(30);
  const baMsgs = h.nativeMessages.slice(idxBA).filter((m) => m.action === "syncBounds");
  assert.ok(
    baMsgs.some((m) => m.visible === false && m.chatId === "chat_b"),
    "Switching B -> A must hide chat_b first",
  );
  const showA = baMsgs.find((m) => m.visible === true && m.chatId === "chat_a");
  assert.ok(showA, "Switching B -> A must emit visible syncBounds for chat_a");
  assert.equal(showA.url, "https://app-a.example/dashboard");
  assert.equal(showA.width, 520);
  assert.equal(showA.height, 680);

  // Switch A -> B (same rect 820,96,520,680)
  const idxAB = h.nativeMessages.length;
  h.switchChat("chat_b");
  await waitMs(30);
  const abMsgs = h.nativeMessages.slice(idxAB).filter((m) => m.action === "syncBounds");
  assert.ok(
    abMsgs.some((m) => m.visible === false && m.chatId === "chat_a"),
    "Switching A -> B must hide chat_a first",
  );
  const showB = abMsgs.find((m) => m.visible === true && m.chatId === "chat_b");
  assert.ok(showB, "Switching A -> B must emit visible syncBounds for chat_b");
  assert.equal(showB.url, "https://app-b.example/workflow");
});

test("Transient 0x0 viewport rect on chat switch automatically retries until layout settles so native browser never stalls on placeholder", async () => {
  let rectReads = 0;
  const h = createIsolationHarness({
    activeChatId: "chat_a",
    getViewportRect() {
      rectReads++;
      if (rectReads <= 2) {
        return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
      }
      return { left: 800, top: 90, width: 540, height: 700, right: 1340, bottom: 790 };
    },
  });

  h.wb.openTab("chat_a", { kind: "browser", url: "https://bpm.example/retry-test", title: "BPM" });
  await waitMs(120);

  const visibleMsgs = h.nativeMessages.filter(
    (m) => m.action === "syncBounds" && m.visible === true && m.chatId === "chat_a",
  );
  assert.ok(rectReads >= 3, "Should retry reading viewport bounds after transient 0x0 rect");
  assert.ok(visibleMsgs.length >= 1, "Must eventually emit visible syncBounds once layout settles");
  assert.equal(visibleMsgs[visibleMsgs.length - 1].width, 540);
  assert.equal(visibleMsgs[visibleMsgs.length - 1].height, 700);
});

test("Stale foreground execCommand completion & missing-chat hydration race never cross-contaminate active chat toolbar or swallow chatChanged", async () => {
  let resolveCmdA = null;
  const h = createIsolationHarness({
    activeChatId: "chat_a",
    onNativeMessage(msg, win) {
      if (msg.action === "execCommand" && msg.cmdId === "cmd_fg_race") {
        resolveCmdA = (result) => {
          win.__workbenchNativeBrowserEvent({
            type: "commandResult",
            cmdId: msg.cmdId,
            chatId: msg.chatId,
            target: "foreground",
            ok: true,
            result,
          });
        };
      }
    },
  });

  // Start foreground navigate on chat_a while viewing chat_a
  h.wb.openTab("chat_a", { kind: "browser", url: "https://a.example/v1", title: "A1" });
  const cmdP = h.wb.handleBrowserCommand({
    cmdId: "cmd_fg_race",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    params: { url: "https://a.example/v2" },
  });
  await waitMs(15);
  assert.ok(resolveCmdA, "execCommand should have been dispatched for chat_a");

  // User switches to chat_b (which has its own browser URL) BEFORE chat_a's command finishes
  h.switchChat("chat_b");
  h.wb.openTab("chat_b", { kind: "browser", url: "https://b.example/live", title: "B Live" });
  const urlInputB = h.getUrlInput("chat_b");
  assert.ok(urlInputB);
  urlInputB.value = "https://b.example/live";

  // Now chat_a's foreground command finishes late
  resolveCmdA({ url: "https://a.example/v2", title: "A2 Updated", loading: false });
  await cmdP;

  assert.equal(h.wb._automation.getChatState("chat_a").browser.url, "https://a.example/v2");
  assert.equal(
    h.wb._automation.getChatState("chat_a").tabs.find((t) => t.kind === "browser")?.title,
    "A2 Updated",
    "chat_a tab model title should still update in background",
  );
  assert.equal(
    urlInputB.value,
    "https://b.example/live",
    "Late command completion from chat_a must NEVER overwrite chat_b's visible URL bar",
  );

  // Returning to chat_a syncs its toolbar URL bar in place without destroying slotA
  h.switchChat("chat_a");
  assert.equal(h.getUrlInput("chat_a").value, "https://a.example/v2");

  // Hydration race: switching to a chatId not yet in state.chats must not swallow subsequent chatChanged once hydrated
  h.bridge.state.activeView = { kind: "chat", id: "chat_late" };
  h.wb.onWorkspaceRendered();
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);

  h.bridge.state.chats.push({ id: "chat_late", title: "Delayed Chat", resources: [], previewServers: [], members: [] });
  const lateCs = h.wb._automation.getOrCreateChatState("chat_late");
  lateCs.open = true;
  h.wb.onWorkspaceRendered();
  assert.equal(h.workbenchPane.classList.contains("hidden"), false, "Once delayed chat arrives, onWorkspaceRendered must render its workbench");
  assert.match(h.getTabsEl("chat_late").innerHTML, /新标签页/);
});

test("SplitView suspends and restores per-chat workbench slot without destroying it, blocks background DOM mutations during splitView, and still allows explicit click-to-open", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // 1. Open browser tab in chat_a, capture live iframe, then open members tab
  h.wb.openTab("chat_a", { kind: "browser", url: "https://split-a.example/", title: "Split A" });
  const slotA = h.getSlotEl("chat_a");
  const iframeA = h.getIframe("chat_a");
  const urlInputA = h.getUrlInput("chat_a");
  assert.ok(slotA && iframeA && urlInputA);
  await waitMs(20);
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);

  // 2. Enter splitView via suspend() -> hides pane & slotA WITHOUT destroying iframeA
  h.wb.suspend();
  h.bridge.state.splitView = true;
  h.wb.onWorkspaceRendered();
  await waitMs(20);

  assert.equal(h.wb.isOpen(), false, "isOpen() must be false during splitView");
  assert.equal(h.wb.isOpen("chat_a"), true, "chat_a open memory must be preserved across splitView");
  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(slotA.classList.contains("hidden"), true, "splitView must hide slotA via .hidden");
  assert.equal(h.getIframe("chat_a"), iframeA, "splitView must keep slotA live iframe intact");
  assert.equal(iframeA.src, "/api/browser-proxy/https/split-a.example/");

  // 3. Background SSE / chat / liveTick / native events during splitView must NEVER mutate hidden slot DOM or reveal pane
  const chatA = h.bridge.state.chats.find((c) => c.id === "chat_a");
  chatA.members = [{ id: "m1", label: "研发", role: "dev", status: "idle", runtime: {} }];
  urlInputA.value = "untouched";
  h.wb.onChatUpdated(chatA);
  h.wb.onPreviewServerEvent({ chatId: "chat_a", server: { id: "s1", status: "running", url: "http://127.0.0.1:4321" } });
  h.wb.onBrowserTelemetryEvent({ chatId: "chat_a", summary: { consoleTotal: 3, errorCount: 1 } });
  h.wb.onLiveTick(chatA);
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "foreground",
    url: "https://split-a.example/updated",
    title: "Split A Updated",
    loading: false,
  });

  assert.equal(h.workbenchPane.classList.contains("hidden"), true);
  assert.equal(slotA.classList.contains("hidden"), true);
  assert.equal(urlInputA.value, "untouched", "Hidden toolbar DOM must not be mutated during splitView");
  assert.equal(h.overviewHost.innerHTML, "", "Overview card must remain hidden during splitView");

  // 4. Exit splitView -> chat_a workbench automatically restores same slot & live iframe and syncs updated URL bar in place
  const countBeforeRestore = h.createdForegroundIframes.length;
  h.bridge.state.splitView = false;
  h.wb.onWorkspaceRendered();
  await waitMs(20);
  assert.equal(h.wb.isOpen(), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.equal(slotA.classList.contains("hidden"), false);
  assert.equal(h.getIframe("chat_a"), iframeA, "Exiting splitView must reuse live iframe without reload");
  assert.equal(h.createdForegroundIframes.length, countBeforeRestore);
  assert.equal(urlInputA.value, "https://split-a.example/updated", "Reveal syncs background navState URL into toolbar");

  // 5. While in splitView again, explicitly clicking workbench toggle on active chat exits splitView and OPENS workbench
  h.wb.suspend();
  h.bridge.state.splitView = true;
  h.wb.onWorkspaceRendered();
  const prevCloseCalls = h.getCloseSplitViewCalls();
  h.wb.toggleForChat("chat_a");
  assert.equal(h.getCloseSplitViewCalls(), prevCloseCalls + 1, "Explicit toggleForChat during splitView must exit splitView");
  assert.equal(h.bridge.state.splitView, false);
  assert.equal(h.wb.isOpen(), true, "Explicit toggleForChat during splitView must open workbench rather than hiding it");
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.equal(slotA.classList.contains("hidden"), false);
  assert.equal(h.getIframe("chat_a"), iframeA);
});

test("Calling openWorkbench / openWorkbenchTab while viewing non-chat pages (inbox/automations/new/plugin) records per-chat state only and never mounts or reveals DOM", async () => {
  const h = createIsolationHarness({ activeChatId: "chat_a" });
  h.wb.openTab("chat_a", { kind: "files", title: "文件" });
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  const slotA = h.getSlotEl("chat_a");

  for (const nonChatView of [
    { kind: "inbox", id: "inbox" },
    { kind: "automations", id: "automations" },
    { kind: "new", id: "new" },
    { kind: "plugin", id: "ext-demo" },
  ]) {
    h.wb.suspend();
    h.bridge.state.activeView = nonChatView;
    h.wb.onWorkspaceRendered();
    assert.equal(h.workbenchPane.classList.contains("hidden"), true);
    assert.equal(slotA.classList.contains("hidden"), true);

    const prevSyncLen = h.nativeMessages.length;
    const prevSplitCloseCalls = h.getCloseSplitViewCalls();

    h.wb.openTab("chat_b", { kind: "browser", url: `https://nonchat-${nonChatView.kind}.example/`, title: `From ${nonChatView.kind}` });
    h.wb.toggleForChat("chat_c");
    await waitMs(15);

    assert.equal(h.wb.isOpen(), false, `isOpen() must stay false on ${nonChatView.kind} view`);
    assert.equal(h.wb.isOpen("chat_b"), true, "Background openTab should still persist chat_b open flag");
    assert.equal(h.wb.isOpen("chat_c"), true, "Background openWorkbench should still persist chat_c open flag");
    assert.equal(h.workbenchPane.classList.contains("hidden"), true, `Workbench pane must stay hidden on ${nonChatView.kind}`);
    assert.equal(h.getSlotEl("chat_b"), null, `No slot DOM may be created for chat_b while on ${nonChatView.kind}`);
    assert.equal(h.getSlotEl("chat_c"), null, `No slot DOM may be created for chat_c while on ${nonChatView.kind}`);
    assert.equal(h.getCloseSplitViewCalls(), prevSplitCloseCalls, "Foreign/non-chat open must not call closeSplitViewForWorkbench");
    assert.equal(
      h.nativeMessages.slice(prevSyncLen).some((m) => m.action === "syncBounds" && m.visible === true),
      false,
      `Must never reveal native WKWebView while on ${nonChatView.kind}`,
    );
  }

  // Switching to chat_b later mounts and renders the recorded browser tab cleanly in chat_b's own slot
  h.switchChat("chat_b");
  await waitMs(25);
  assert.equal(h.wb.isOpen(), true);
  assert.equal(h.workbenchPane.classList.contains("hidden"), false);
  assert.equal(slotA.classList.contains("hidden"), true);
  assert.equal(h.getSlotEl("chat_b").classList.contains("hidden"), false);
  assert.match(h.getTabsEl("chat_b").innerHTML, /From plugin/);
  assert.match(h.getActiveBodyHtml("chat_b"), /nonchat-plugin\.example/);
});

test("Static contract: app.js drag regions support multi-slot, workbench.css defines .wb-chat-slot, workbench.js scopes queries per slot, and macos/main.swift guards z-order", () => {
  const appSrc = fs.readFileSync(APP_JS_PATH, "utf8");
  const swiftSrc = fs.readFileSync(MAIN_SWIFT_PATH, "utf8");
  const wbCss = fs.readFileSync(WORKBENCH_CSS_PATH, "utf8");
  const wbJs = fs.readFileSync(WORKBENCH_JS_PATH, "utf8");

  assert.match(appSrc, /window\.AgentWorkbench\?\.isOpen\?\.\(chat\.id\)/);
  assert.match(appSrc, /wbPane\.querySelectorAll\("\.wb-tabbar"\)/, "app.js ensureWorkbenchDragRegions must cover all per-chat slot tabbars");
  const suspendMatches = appSrc.match(/\(window\.AgentWorkbench\?\.suspend \|\| window\.AgentWorkbench\?\.close\)\?\.\(\)/g) || [];
  assert.ok(suspendMatches.length >= 5, `Expected >=5 suspend() call sites in app.js (shared openLazyStandalonePage + non-chat + split views), got ${suspendMatches.length}`);
  assert.match(appSrc, /function openLazyStandalonePage[\s\S]*?AgentWorkbench\?\.suspend[\s\S]*?openInboxPage[\s\S]*?openAutomationsPage[\s\S]*?openUsagePage/);
  assert.match(
    appSrc,
    /if \(!secView \|\| !state\.activeView\) \{[\s\S]*?state\.splitView = false;[\s\S]*?window\.AgentWorkbench\?\.onWorkspaceRendered\?\.\(\);[\s\S]*?return;/,
    "renderWorkspace split fallback branch must invoke AgentWorkbench.onWorkspaceRendered()",
  );

  assert.match(wbCss, /\.wb-chat-slot\s*\{/);
  assert.match(wbCss, /\.wb-chat-slot\.hidden\s*\{[\s\S]*?display:\s*none\s*!important;/);
  assert.doesNotMatch(
    wbJs,
    /document\.querySelector\("#workbenchPane\s/,
    "workbench.js must scope #workbenchPane internal queries through getChatSlot(chatId)",
  );

  assert.match(swiftSrc, /if let rawUrl = dict\["url"\] as\? String[\s\S]*?slot\.webView\.url == nil[\s\S]*?slot\.webView\.load\(URLRequest\(url: targetUrl\)\)/);
  assert.match(swiftSrc, /windowDidDeminiaturize[\s\S]*?if lastBrowserVisible \{\s*applyBrowserBounds\(\)\s*\}/);
  assert.match(swiftSrc, /bwvIdx < mainIdx[\s\S]*?container\.addSubview\(bwv, positioned: \.above, relativeTo: mainWV\)/);
});

test("Slim tabbar & '+' button: 2 top-level actions, direct new launcher tab, resets stale omnibox state, and removes add dropdown", async () => {
  const h = createIsolationHarness({ native: true, activeChatId: "chat_a" });
  h.wb.openTab("chat_a", { kind: "browser", url: "https://slim-tabbar.example/app", title: "App" });
  await waitMs(25);

  const slotA = h.getSlotEl("chat_a");
  const actionsEl = slotA.querySelector(".wb-tabbar-actions");
  assert.ok(actionsEl, "Tabbar must render .wb-tabbar-actions");
  assert.equal(actionsEl.children.length, 2, "Tabbar actions must contain exactly 2 top-level controls (+ button & hide button)");

  const addBtn = actionsEl.querySelector("[data-wb-tabbar-add-btn]");
  const addMenu = actionsEl.querySelector("[data-wb-tabbar-add-menu]");
  const hideBtn = actionsEl.querySelector("[data-wb-hide-panel]");
  assert.ok(addBtn && hideBtn, "Tabbar must render addBtn and hideBtn");
  assert.equal(addMenu, null, "Tabbar '+' dropdown menu must be removed");
  assert.equal(addBtn.hasAttribute("data-wb-new-tab"), true, "addBtn must carry data-wb-new-tab");
  assert.equal(addBtn.hasAttribute("aria-haspopup"), false, "addBtn must not have aria-haspopup");
  assert.equal(addBtn.hasAttribute("aria-expanded"), false, "addBtn must not have aria-expanded");
  assert.equal(addBtn.getAttribute("title"), "新建标签页");
  assert.equal(addBtn.getAttribute("aria-label"), "新建标签页");

  for (const attr of ["data-wb-new-browser-tab", "data-wb-open-terminal", "data-wb-open-files", "data-wb-open-review"]) {
    assert.equal(actionsEl.querySelector(`[${attr}]`), null, `Removed dropdown item [${attr}] must not exist in tabbar actions`);
  }

  // Seed stale omnibox state and open a browser dropdown before clicking '+'
  const cs = h.wb._automation.getChatState("chat_a");
  cs.omniboxQuery = "stale query";
  cs.omniboxFiles = [{ name: "old.js", relPath: "src/old.js", path: "/tmp/old.js" }];
  cs.omniboxSearching = true;
  cs.omniboxActiveIdx = 2;
  cs.omniboxTimer = setTimeout(() => {}, 5000);
  const browserTab = cs.tabs.find((t) => t.kind === "browser");
  const pane = h.wb._automation.getBrowserTabPane("chat_a", browserTab.id).paneEl;
  const moreMenu = pane.querySelector("[data-wb-browser-more-menu]");
  moreMenu.classList.remove("hidden");

  // Clicking '+' directly opens and activates an independent launcher tab, closes open dropdowns, clears omnibox state, and focuses input
  addBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(moreMenu.classList.contains("hidden"), true, "Clicking '+' must close open slot dropdowns");
  assert.equal(cs.omniboxQuery, "", "Clicking '+' must clear stale omniboxQuery");
  assert.equal(cs.omniboxFiles.length, 0, "Clicking '+' must clear stale omniboxFiles");
  assert.equal(cs.omniboxSearching, false, "Clicking '+' must clear stale omniboxSearching");
  assert.equal(cs.omniboxActiveIdx, 0, "Clicking '+' must reset omniboxActiveIdx");

  const activeTab1 = cs.tabs.find((t) => t.id === cs.activeTabId);
  assert.equal(activeTab1?.kind, "launcher", "Clicking '+' must open and activate a launcher tab");
  assert.equal(activeTab1?.title, "新标签页");
  const omniInput1 = slotA.querySelector("[data-wb-omnibox]");
  assert.ok(omniInput1, "New launcher tab must render [data-wb-omnibox]");
  assert.equal(omniInput1._focused, true, "Clicking '+' must focus the new tab omnibox input");

  // Clicking '+' again opens another independent launcher tab (replaceLauncher: false)
  addBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const launcherTabs = cs.tabs.filter((t) => t.kind === "launcher");
  assert.equal(launcherTabs.length, 2, "Clicking '+' twice must create 2 independent launcher tabs");
  assert.equal(cs.activeTabId, launcherTabs[1].id, "Second launcher tab must become active");
});

test("Slim browser top-right toolbar: 2 pure icon buttons, '···' menu with native avoidance, 6px error dot, live server count & bg sync sync", async () => {
  const chats = [
    {
      id: "chat_a",
      title: "对话 A",
      resources: [],
      previewServers: [{ id: "srv_1", status: "running", url: "https://ui.localhost", domain: "ui.localhost", port: 4321 }],
      members: [],
    },
  ];
  const h = createIsolationHarness({
    native: true,
    activeChatId: "chat_a",
    chats,
    onApi(rec) {
      if (rec.url.includes("/preview-servers")) {
        return { ok: true, servers: [...chats[0].previewServers] };
      }
      return undefined;
    },
  });
  h.wb.openTab("chat_a", { kind: "browser", url: "https://ui.localhost/home", title: "UI" });
  await waitMs(25);

  const html = h.getActiveBodyHtml("chat_a");
  assert.doesNotMatch(html, /data-wb-browser-inspect[^>]*>[\s\S]*?选取元素<\/span>/, "Inspect button must be pure icon without permanent '选取元素' text");

  const slotA = h.getSlotEl("chat_a");
  const moreBtn = slotA.querySelector("[data-wb-browser-more-btn]");
  const moreDot = slotA.querySelector("[data-wb-browser-more-dot]");
  const moreMenu = slotA.querySelector("[data-wb-browser-more-menu]");
  const badge = slotA.querySelector("[data-wb-devtools-badge]");
  const serversBtn = slotA.querySelector("[data-wb-browser-servers]");
  const serversCount = slotA.querySelector("[data-wb-servers-count]");
  const bgPill = slotA.querySelector("[data-wb-bg-pill]");
  const bgMenuSync = slotA.querySelector("[data-wb-bg-menu-sync]");
  assert.ok(moreBtn && moreDot && moreMenu && badge && bgPill && bgMenuSync);
  assert.equal(serversBtn, null, "More menu must NOT render [data-wb-browser-servers]");
  assert.equal(serversCount, null, "More menu must NOT render [data-wb-servers-count]");
  assert.doesNotMatch(html, /data-wb-browser-servers|data-wb-servers-box|隔离预览服务|启动预览服务/);

  assert.equal(moreMenu.classList.contains("wb-browser-dropdown"), true);
  assert.equal(moreDot.classList.contains("hidden"), true, "6px error dot stays hidden when zero errors");
  assert.equal(bgPill.classList.contains("hidden"), true, "Inline bg pill stays hidden when idle");
  assert.equal(bgMenuSync.classList.contains("hidden"), true, "Menu bg sync item stays hidden when no bg context");

  // Open '···' menu -> hides native WKWebView; outside click closes and restores WKWebView
  const beforeMore = h.nativeMessages.length;
  moreBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(moreMenu.classList.contains("hidden"), false);
  assert.equal(moreBtn.getAttribute("aria-expanded"), "true");
  assert.ok(
    h.nativeMessages.slice(beforeMore).some((m) => m.action === "syncBounds" && m.visible === false),
    "Opening '···' menu must hide native WKWebView",
  );

  const beforeOutside = h.nativeMessages.length;
  h.dispatchDocEvent("click", { target: { closest: () => null } });
  assert.equal(moreMenu.classList.contains("hidden"), true);
  assert.equal(moreBtn.getAttribute("aria-expanded"), "false");
  assert.ok(
    h.nativeMessages.slice(beforeOutside).some((m) => m.action === "syncBounds" && m.visible === true),
    "Outside click closing '···' menu must restore native WKWebView",
  );

  // Console error telemetry lights up restrained 6px dot on '···' button and updates menu badge
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    summary: { consoleTotal: 2, errorCount: 1, networkTotal: 1, failedNetworkCount: 0 },
  });
  assert.equal(moreDot.classList.contains("hidden"), false, "6px dot must appear when console/network errors exist");
  assert.equal(badge.classList.contains("hidden"), false);
  assert.equal(badge.classList.contains("is-err"), true);
  assert.equal(badge.textContent, "1");

  // Background URL while idle (bgBusy=false): inline pill stays hidden (zero toolbar clutter), while '···' menu sync item becomes visible
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    url: "https://bg.example/step",
    title: "BG Step",
    loading: false,
  });
  assert.equal(bgPill.classList.contains("hidden"), true, "Idle background page must keep inline bg pill hidden");
  assert.equal(bgMenuSync.classList.contains("hidden"), false, "'···' menu must reveal background sync toggle when bgUrl exists");
  assert.equal(bgMenuSync.disabled, false);

  h.wb.onBrowserTelemetryEvent({ chatId: "chat_a", clearedScope: "all" });
  assert.equal(moreDot.classList.contains("hidden"), true, "Clearing telemetry must hide 6px error dot");
  assert.equal(badge.classList.contains("hidden"), true, "Clearing telemetry must hide devtools badge");
  h.wb.onPreviewServerEvent({
    chatId: "chat_a",
    server: { id: "srv_2", status: "running", url: "https://ui2.localhost", domain: "ui2.localhost", port: 4322 },
  });
  assert.equal(slotA.querySelector("[data-wb-servers-count]"), null, "Removed preview server UI must stay absent after preview server events");
  assert.equal(slotA.querySelector("[data-wb-browser-servers]"), null, "Removed preview server menu item must stay absent after preview server events");
  assert.equal(h.wb._automation.getChatState("chat_a").previewServers.length, 2, "Preview server event state stays updated for address bar dropdown");
});

test("Zero-noise browser helper bar: hidden during normal Web/Native browsing, only visible in inspectMode (with exit button) or displayedError", async () => {
  const chats = [
    {
      id: "chat_a",
      title: "对话 A",
      resources: [],
      previewServers: [{ id: "srv_a", status: "running", url: "https://chat-a.localhost", domain: "chat-a.localhost", port: 4321 }],
      members: [],
    },
  ];
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a", chats });

  // 1. Same-origin proxied Web page -> helper bar must stay hidden (no proxy noise banner)
  h.wb.openTab("chat_a", { kind: "browser", url: "https://chat-a.localhost/app", title: "Local" });
  const slotA = h.getSlotEl("chat_a");
  const helperBar = slotA.querySelector("[data-wb-browser-helper]");
  const exitBtn = slotA.querySelector("[data-wb-exit-inspect]");
  const inspectBtn = slotA.querySelector("[data-wb-browser-inspect]");
  const iframeA = h.getIframe("chat_a");
  assert.equal(helperBar.classList.contains("hidden"), true, "Normal same-origin proxied Web visit must hide helper bar");
  assert.equal(exitBtn.classList.contains("hidden"), true);

  // 2. Enabling inspect mode shows helper bar with exit button; clicking exit turns inspectMode off and re-hides bar
  inspectBtn.dispatchEvent({ type: "click" });
  assert.equal(helperBar.classList.contains("hidden"), false);
  assert.equal(helperBar.classList.contains("is-inspect"), true);
  assert.equal(exitBtn.classList.contains("hidden"), false);

  exitBtn.dispatchEvent({ type: "click" });
  assert.equal(h.wb._automation.getChatState("chat_a").browser.inspectMode, false);
  assert.equal(helperBar.classList.contains("hidden"), true, "Exiting inspect mode must re-hide helper bar");
  assert.equal(exitBtn.classList.contains("hidden"), true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(iframeA.contentWindow.postedMessages.at(-1))),
    { data: { type: "workbench-inspect-mode", enabled: false }, origin: h.win.location.origin },
  );

  // 3. Cross-origin Web page -> helper bar still hidden (no Web degradation noise banner)
  h.wb.openTab("chat_a", { kind: "browser", url: "https://external.example/docs", title: "Ext", newTab: true });
  const panes = slotA.querySelectorAll("[data-wb-browser-tab-pane]");
  const extPane = panes[panes.length - 1];
  const extHelper = extPane.querySelector("[data-wb-browser-helper]");
  assert.equal(extHelper.classList.contains("hidden"), true, "Cross-origin Web visit must hide helper bar when no error");

  // 4. Real load error shows helper bar in error state
  const csA = h.wb._automation.getChatState("chat_a");
  const extTab = csA.tabs.find((t) => t.id === csA.activeTabId);
  const extBt = csA.browserTabs.get(extTab.id);
  extBt.error = "ERR_CONNECTION_REFUSED";
  h.wb.openTab("chat_a", { kind: "browser", url: "https://external.example/docs" });
  h.wb.onWorkspaceRendered();
  // Trigger toolbar update via navState error
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    tabId: extTab.id,
    source: "foreground",
    url: "https://external.example/docs",
    error: "ERR_CONNECTION_REFUSED",
    loading: false,
  });
  assert.equal(extHelper.classList.contains("hidden"), false, "Real load error must display helper bar");
  assert.equal(extHelper.classList.contains("is-error"), true);
});

test("Calm Monochrome CSS contract: flat 7px tabs, overflow:visible tabbar, 6px more-dot, shadowless URL capsule, slim overview card, zero colored left rails", () => {
  const wbCss = fs.readFileSync(WORKBENCH_CSS_PATH, "utf8");
  assert.match(wbCss, /\.wb-tabbar\s*\{[^}]*overflow:\s*visible;/s);
  assert.match(wbCss, /\.wb-tab\s*\{[^}]*height:\s*27px;[^}]*border-radius:\s*7px;/s);
  assert.match(wbCss, /\.wb-tab-close\s*\{[^}]*opacity:\s*0;/s);
  assert.match(wbCss, /\.wb-browser-more-dot\s*\{[^}]*width:\s*6px;[^}]*height:\s*6px;/s);
  assert.match(wbCss, /\.wb-browser-url\s*\{[^}]*box-shadow:\s*none;/s);
  assert.match(wbCss, /\.wb-overview-card\s*\{[^}]*width:\s*200px;/s);
  assert.doesNotMatch(wbCss, /border-left:\s*[2-9]px\s+solid/i, "No colored/thick left rails allowed");

  // Cascade regression guard: removed tabbar '+' menu dead styles must stay gone, while right-aligned '···' dropdown overrides .wb-browser-dropdown (left: 0)
  const baseIdx = wbCss.indexOf(".wb-browser-dropdown {");
  const moreMenuIdx = wbCss.indexOf(".wb-browser-dropdown.wb-browser-more-menu {");
  assert.ok(baseIdx >= 0, ".wb-browser-dropdown base rule must exist");
  assert.equal(wbCss.includes(".wb-tabbar-add-menu"), false, "Removed .wb-tabbar-add-menu dead CSS must not remain");
  assert.equal(wbCss.includes(".wb-tabbar-add-wrap"), false, "Removed .wb-tabbar-add-wrap dead CSS must not remain");
  assert.ok(moreMenuIdx > baseIdx, ".wb-browser-dropdown.wb-browser-more-menu must come after .wb-browser-dropdown");
  assert.match(
    wbCss,
    /\.wb-browser-dropdown\.wb-browser-more-menu\s*\{[^}]*left:\s*auto;[^}]*right:\s*0;[^}]*z-index:\s*60;/s,
    "Browser '···' menu must enforce left:auto, right:0, z-index:60",
  );
});

test("Web fallback generic browser proxy routing: previewServer priority, external/local/localhost/IPv6 encoding, round-trip decode & anti-double-wrap", () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });
  const { buildBrowserProxyUrl, decodeBrowserProxyUrl, isProxiedBrowserSrc, buildIframeSrcForUrl, normalizeNavUrl } = h.wb._test;

  assert.equal(typeof buildBrowserProxyUrl, "function");
  assert.equal(typeof decodeBrowserProxyUrl, "function");
  assert.equal(typeof isProxiedBrowserSrc, "function");

  const servers = [
    { id: "srv_ui", status: "running", domain: "ui.localhost", url: "https://ui.localhost", localUrl: "http://127.0.0.1:4321", port: 4321 },
  ];

  // 1. Running previewServer still takes priority via /api/preview-proxy/
  const previewRes = buildIframeSrcForUrl("https://ui.localhost/dashboard?tab=1#top", servers);
  assert.equal(previewRes.src, "/api/preview-proxy/srv_ui/dashboard?tab=1#top");
  assert.equal(previewRes.proxied, true);
  assert.equal(previewRes.proxyKind, "preview-proxy");
  assert.equal(previewRes.server?.id, "srv_ui");

  // 2. External HTTPS URL routes via /api/browser-proxy/
  const extUrl = "https://github.com/openai/codex?a=1#h";
  const extRes = buildIframeSrcForUrl(extUrl, servers);
  assert.equal(extRes.src, "/api/browser-proxy/https/github.com/openai/codex?a=1#h");
  assert.equal(extRes.proxied, true);
  assert.equal(extRes.proxyKind, "browser-proxy");
  assert.equal(extRes.server, null);
  assert.equal(decodeBrowserProxyUrl(extRes.src), extUrl);

  // 3. Unregistered local port & *.localhost route via /api/browser-proxy/
  const localUrl = "http://127.0.0.1:3000/app";
  const localRes = buildIframeSrcForUrl(localUrl, servers);
  assert.equal(localRes.src, "/api/browser-proxy/http/127.0.0.1:3000/app");
  assert.equal(localRes.proxied, true);
  assert.equal(localRes.proxyKind, "browser-proxy");
  assert.equal(decodeBrowserProxyUrl(localRes.src), localUrl);

  const subLocalhostUrl = normalizeNavUrl("other.localhost:5173/docs");
  assert.equal(subLocalhostUrl, "http://other.localhost:5173/docs");
  const subLocalhostRes = buildIframeSrcForUrl(subLocalhostUrl, servers);
  assert.equal(subLocalhostRes.src, "/api/browser-proxy/http/other.localhost:5173/docs");
  assert.equal(decodeBrowserProxyUrl(subLocalhostRes.src), subLocalhostUrl);

  // 4. IPv6 URL encodes [ and ] as %5B / %5D and round-trips cleanly
  const ipv6Url = "http://[::1]:3000/app?x=1#frag";
  const ipv6Encoded = buildBrowserProxyUrl(ipv6Url);
  assert.equal(ipv6Encoded, "/api/browser-proxy/http/%5B::1%5D:3000/app?x=1#frag");
  assert.equal(decodeBrowserProxyUrl(ipv6Encoded), ipv6Url);
  const ipv6Iframe = buildIframeSrcForUrl(ipv6Url, servers);
  assert.equal(ipv6Iframe.src, ipv6Encoded);
  assert.equal(ipv6Iframe.proxied, true);
  assert.equal(ipv6Iframe.proxyKind, "browser-proxy");

  // Full same-origin href & backend encodeURIComponent IPv6 segment also decode accurately; foreign origin or invalid scheme is rejected
  assert.equal(decodeBrowserProxyUrl(`${h.win.location.origin}${ipv6Encoded}`), ipv6Url);
  assert.equal(decodeBrowserProxyUrl("/api/browser-proxy/http/%5B%3A%3A1%5D%3A3000/app?x=1#frag"), ipv6Url);
  assert.equal(decodeBrowserProxyUrl("https://evil.example/api/browser-proxy/https/github.com/"), "");
  assert.equal(decodeBrowserProxyUrl("/api/browser-proxy/javascript/alert(1)/"), "");
  assert.equal(decodeBrowserProxyUrl("/api/preview-proxy/srv_ui/dashboard"), "");

  // 5. Self-pointing protection: never double-wrap workbench's own proxy paths
  const selfBrowserProxyFull = `${h.win.location.origin}/api/browser-proxy/https/github.com/openai/codex?a=1#h`;
  assert.equal(buildBrowserProxyUrl(selfBrowserProxyFull), "/api/browser-proxy/https/github.com/openai/codex?a=1#h");
  const noWrapBrowser = buildIframeSrcForUrl(selfBrowserProxyFull, servers);
  assert.equal(noWrapBrowser.src, "/api/browser-proxy/https/github.com/openai/codex?a=1#h");
  assert.equal(noWrapBrowser.proxied, true);
  assert.equal(noWrapBrowser.proxyKind, "browser-proxy");

  const selfPreviewProxyFull = `${h.win.location.origin}/api/preview-proxy/srv_ui/demo?x=1`;
  assert.equal(buildBrowserProxyUrl(selfPreviewProxyFull), "/api/preview-proxy/srv_ui/demo?x=1");
  const noWrapPreview = buildIframeSrcForUrl(selfPreviewProxyFull, servers);
  assert.equal(noWrapPreview.src, "/api/preview-proxy/srv_ui/demo?x=1");
  assert.equal(noWrapPreview.proxied, true);
  assert.equal(noWrapPreview.proxyKind, "preview-proxy");
  assert.equal(noWrapPreview.server?.id, "srv_ui");

  // Relative proxy paths also avoid double wrapping
  assert.equal(buildBrowserProxyUrl("/api/browser-proxy/https/example.com/"), "/api/browser-proxy/https/example.com/");
  assert.equal(isProxiedBrowserSrc("/api/preview-proxy/srv_ui/"), true);
  assert.equal(isProxiedBrowserSrc("/api/browser-proxy/https/github.com/"), true);
  assert.equal(isProxiedBrowserSrc(`${h.win.location.origin}/api/browser-proxy/https/github.com/`), true);
  assert.equal(isProxiedBrowserSrc("https://github.com/"), false);
  assert.equal(isProxiedBrowserSrc("about:blank"), false);
});

test("Web fallback proxy runtime sync: workbench-proxy-nav updates toolbar in place without iframe reload, workbench-proxy-open respects newTab, and onload decodes redirects", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // Open an external URL in Web fallback mode
  h.wb.openTab("chat_a", { kind: "browser", url: "https://github.com/openai", title: "OpenAI" });
  const slotA = h.getSlotEl("chat_a");
  const iframeA = h.getIframe("chat_a");
  const urlInputA = h.getUrlInput("chat_a");
  const csA = h.wb._automation.getChatState("chat_a");
  const tabA = csA.tabs.find((t) => t.kind === "browser");
  const btA = csA.browserTabs.get(tabA.id);

  assert.equal(iframeA.src, "/api/browser-proxy/https/github.com/openai");
  const iframeCountBefore = h.createdForegroundIframes.length;
  const srcBeforeNav = iframeA.src;

  // 1. workbench-proxy-nav updates bt.url / tab.url / bt.title / tab.title / urlInput and reports telemetry WITHOUT reloading iframe
  const apiCountBefore = h.apiCalls.length;
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: {
      type: "workbench-proxy-nav",
      url: "https://github.com/openai/codex?tab=readme#top",
      title: "openai/codex",
    },
  });

  assert.equal(h.getIframe("chat_a"), iframeA, "workbench-proxy-nav must reuse exact same iframe instance");
  assert.equal(h.createdForegroundIframes.length, iframeCountBefore, "workbench-proxy-nav must NEVER recreate iframe");
  assert.equal(iframeA.src, srcBeforeNav, "workbench-proxy-nav must NEVER mutate iframe.src or reload frame");
  assert.equal(btA.url, "https://github.com/openai/codex?tab=readme#top");
  assert.equal(tabA.url, "https://github.com/openai/codex?tab=readme#top");
  assert.equal(btA.title, "openai/codex");
  assert.equal(tabA.title, "openai/codex");
  assert.equal(urlInputA.value, "https://github.com/openai/codex?tab=readme#top");
  const tabTitleEl = h.getTabsEl("chat_a").querySelector(`[data-wb-tab="${tabA.id}"] .wb-tab-title`);
  assert.equal(tabTitleEl?.textContent, "openai/codex");

  const navTelemetry = h.apiCalls.slice(apiCountBefore).find((c) => c.url.endsWith("/browser/telemetry") && c.body?.navState?.url === "https://github.com/openai/codex?tab=readme#top");
  assert.ok(navTelemetry, "workbench-proxy-nav must report navState telemetry");
  assert.equal(navTelemetry.body.navState.title, "openai/codex");

  // 2. When urlInput is focused, workbench-proxy-nav must NOT overwrite what the user is typing
  h.doc.activeElement = urlInputA;
  urlInputA.value = "https://user-typing.example";
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: {
      type: "workbench-proxy-nav",
      url: "https://github.com/openai/codex/issues",
      title: "Issues · codex",
    },
  });
  assert.equal(btA.url, "https://github.com/openai/codex/issues");
  assert.equal(urlInputA.value, "https://user-typing.example", "Focused urlInput must not be overwritten by proxy-nav");
  h.doc.activeElement = null;

  // 3. iframe onload with /api/browser-proxy/... location automatically decodes redirected/clicked real URL & title
  iframeA.contentWindow.location = {
    pathname: "/api/browser-proxy/https/github.com/openai/codex/pulls",
    search: "?q=is%3Aopen",
    hash: "#list",
    href: `${h.win.location.origin}/api/browser-proxy/https/github.com/openai/codex/pulls?q=is%3Aopen#list`,
    reload() {},
  };
  iframeA.contentDocument.title = "Pull Requests · codex";
  iframeA.dispatchEvent({ type: "load" });
  assert.equal(btA.url, "https://github.com/openai/codex/pulls?q=is%3Aopen#list");
  assert.equal(tabA.url, "https://github.com/openai/codex/pulls?q=is%3Aopen#list");
  assert.equal(urlInputA.value, "https://github.com/openai/codex/pulls?q=is%3Aopen#list");
  assert.equal(btA.title, "Pull Requests · codex");
  assert.equal(tabA.title, "Pull Requests · codex");

  // 4. workbench-proxy-open respects newTab=false (same tab), newTab=true (new tab), rejects invalid scheme, never calls window.open
  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: { type: "workbench-proxy-open", url: "javascript:alert(1)", newTab: true },
  });
  assert.equal(csA.tabs.length, 1, "Invalid scheme in workbench-proxy-open must be ignored");

  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: { type: "workbench-proxy-open", url: "http://127.0.0.1:3000/dashboard", newTab: false },
  });
  assert.equal(csA.tabs.length, 1, "workbench-proxy-open with newTab:false must stay in current tab");
  assert.equal(btA.url, "http://127.0.0.1:3000/dashboard");
  assert.equal(iframeA.src, "/api/browser-proxy/http/127.0.0.1:3000/dashboard");
  assert.equal(urlInputA.value, "http://127.0.0.1:3000/dashboard");

  h.dispatchWindowMessage({
    origin: h.win.location.origin,
    source: iframeA.contentWindow,
    data: { type: "workbench-proxy-open", url: "https://docs.example.com/guide", newTab: true },
  });
  assert.equal(csA.tabs.length, 2, "workbench-proxy-open with newTab:true must open a new browser tab");
  const tab2 = csA.tabs.find((t) => t.id === csA.activeTabId);
  assert.notEqual(tab2.id, tabA.id);
  const panes = slotA.querySelectorAll("[data-wb-browser-tab-pane]");
  const iframe2 = panes[panes.length - 1].querySelector("[data-wb-browser-iframe]");
  assert.equal(iframe2.src, "/api/browser-proxy/https/docs.example.com/guide");
  assert.equal(h.windowOpenCalls.length, 0, "workbench-proxy-open must NEVER break out via window.open");
});

test("Web fallback UX & capabilities: IME Enter guard, back/forward/reload sync, inspect & bg/fg browser commands on generic /api/browser-proxy/ pages, and updated Web copy", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // 1. Blank browser tab in Web mode shows updated same-origin proxy hint & inspect tooltip
  h.wb.openTab("chat_a", { kind: "browser", title: "浏览器" });
  const emptyHtml = h.getActiveBodyHtml("chat_a");
  assert.match(emptyHtml, /输入网址或搜索/);
  assert.doesNotMatch(emptyHtml, /输入网址、搜索或启动预览服务|data-wb-servers-box|data-wb-browser-servers|隔离预览服务|启动预览服务/);
  const blankInspectBtn = h.getSlotEl("chat_a").querySelector("[data-wb-browser-inspect]");
  assert.equal(blankInspectBtn.disabled, true);
  assert.match(blankInspectBtn.title, /同源代理/);

  // 2. urlInput Enter during IME composition (isComposing: true) must NOT navigate
  const blankUrlInput = h.getUrlInput("chat_a");
  blankUrlInput.value = "https://github.com/openai/codex";
  let prevented = false;
  blankUrlInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, "IME composing Enter must not call preventDefault or trigger navigation");
  assert.equal(h.getIframe("chat_a"), null, "IME composing Enter must not navigate");

  // Normal Enter navigates via /api/browser-proxy/
  blankUrlInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  const iframeA = h.getIframe("chat_a");
  assert.ok(iframeA);
  assert.equal(iframeA.src, "/api/browser-proxy/https/github.com/openai/codex");

  // 3. Inspect button is enabled on generic /api/browser-proxy/ page and posts inspect mode to iframe
  const slotA = h.getSlotEl("chat_a");
  const inspectBtn = slotA.querySelector("[data-wb-browser-inspect]");
  assert.equal(inspectBtn.disabled, false, "Inspect button must be enabled for generic /api/browser-proxy/ pages");
  inspectBtn.dispatchEvent({ type: "click" });
  assert.equal(h.wb._automation.getChatState("chat_a").browser.inspectMode, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(iframeA.contentWindow.postedMessages.at(-1))),
    { data: { type: "workbench-inspect-mode", enabled: true }, origin: h.win.location.origin },
  );

  // 4. Back / Forward / Reload buttons work on proxied iframe and sync address bar
  let backCalls = 0;
  let fwdCalls = 0;
  let reloadCalls = 0;
  iframeA.contentWindow.location = {
    pathname: "/api/browser-proxy/https/github.com/openai/codex",
    search: "",
    hash: "",
    reload() {
      reloadCalls++;
    },
  };
  iframeA.contentWindow.history = {
    back() {
      backCalls++;
      iframeA.contentWindow.location.pathname = "/api/browser-proxy/https/github.com/openai";
      iframeA.contentDocument.title = "OpenAI";
    },
    forward() {
      fwdCalls++;
      iframeA.contentWindow.location.pathname = "/api/browser-proxy/https/github.com/openai/codex";
      iframeA.contentDocument.title = "Codex";
    },
  };

  slotA.querySelector('[data-wb-nav="back"]').dispatchEvent({ type: "click" });
  assert.equal(backCalls, 1);
  assert.equal(h.getUrlInput("chat_a").value, "https://github.com/openai");

  slotA.querySelector('[data-wb-nav="forward"]').dispatchEvent({ type: "click" });
  assert.equal(fwdCalls, 1);
  assert.equal(h.getUrlInput("chat_a").value, "https://github.com/openai/codex");

  slotA.querySelector('[data-wb-nav="reload"]').dispatchEvent({ type: "click" });
  assert.equal(reloadCalls, 1, "Reload on same-origin proxied iframe should invoke contentWindow.location.reload()");

  // 5. Foreground browser automation command succeeds on /api/browser-proxy/ iframe
  const origPost = iframeA.contentWindow.postMessage;
  iframeA.contentWindow.postMessage = (data, origin) => {
    origPost(data, origin);
    if (data?.type === "workbench-browser-cmd") {
      setTimeout(() => {
        h.dispatchWindowMessage({
          origin: h.win.location.origin,
          source: iframeA.contentWindow,
          data: {
            type: "workbench-browser-cmd-result",
            cmdId: data.cmdId,
            ok: true,
            result: { clicked: true, url: "/api/browser-proxy/https/github.com/openai/codex/releases", title: "Releases" },
          },
        });
      }, 5);
    }
  };
  await h.wb.handleBrowserCommand({
    cmdId: "cmd_proxy_fg_click",
    chatId: "chat_a",
    action: "click",
    target: "foreground",
    params: { selector: "a.releases" },
  });
  const fgAck = h.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "cmd_proxy_fg_click");
  assert.equal(fgAck?.body?.ok, true, "Foreground browser command must succeed on /api/browser-proxy/ page");
  assert.equal(h.getUrlInput("chat_a").value, "https://github.com/openai/codex/releases");

  // 6. Background browser automation navigate + dom command succeeds on generic /api/browser-proxy/ external URL
  const bgNavP = h.wb.handleBrowserCommand({
    cmdId: "cmd_proxy_bg_nav",
    chatId: "chat_b",
    action: "navigate",
    target: "background",
    params: { url: "https://example.org/docs" },
  });
  await waitMs(10);
  const bgEntry = h.wb._automation.getBgIframeEntry("chat_b");
  assert.ok(bgEntry?.iframe);
  assert.equal(bgEntry.src, "/api/browser-proxy/https/example.org/docs");
  bgEntry.iframe.contentDocument = { title: "Example Docs" };
  bgEntry.iframe.contentWindow = {
    postMessage(data, origin) {
      if (data?.type === "workbench-browser-cmd") {
        setTimeout(() => {
          h.dispatchWindowMessage({
            origin: h.win.location.origin,
            source: bgEntry.iframe.contentWindow,
            data: { type: "workbench-browser-cmd-result", cmdId: data.cmdId, ok: true, result: { nodes: 12 } },
          });
        }, 5);
      }
    },
  };
  bgEntry.iframe.dispatchEvent({ type: "load" });
  await bgNavP;

  await h.wb.handleBrowserCommand({
    cmdId: "cmd_proxy_bg_dom",
    chatId: "chat_b",
    action: "dom",
    target: "background",
    params: { mode: "interactive" },
  });
  const bgDomAck = h.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "cmd_proxy_bg_dom");
  assert.equal(bgDomAck?.body?.ok, true, "Background browser command must succeed on /api/browser-proxy/ page");
  assert.equal(bgDomAck?.body?.result?.nodes, 12);
});

test("Multi-tab switching × new UI & generic proxy intersections: closes '···'/URL dropdowns on switch, isolates proxy newTab/nav/scroll across tabs without reload, and keeps keyed renderTabBar + '···' bg sync menu coherent", async () => {
  // ---- 1. Switching tabs closes '···' / URL dropdowns and resets aria-expanded ----
  const h1 = createIsolationHarness({ native: true, activeChatId: "chat_a" });
  h1.wb.openTab("chat_a", { kind: "browser", url: "https://one.example/home", title: "Tab One" });
  h1.wb.openTab("chat_a", { kind: "browser", url: "https://two.example/home", title: "Tab Two", newTab: true });
  await waitMs(20);
  const cs1 = h1.wb._automation.getChatState("chat_a");
  const [t1, t2] = cs1.tabs;
  const slot1 = h1.getSlotEl("chat_a");
  const tabsEl1 = slot1.querySelector("[data-wb-tabs]");
  assert.equal(slot1.querySelector("[data-wb-tabbar-add-menu]"), null, "Tabbar '+' dropdown must not exist");
  const pane2 = h1.wb._automation.getBrowserTabPane("chat_a", t2.id).paneEl;
  const moreBtn2 = pane2.querySelector("[data-wb-browser-more-btn]");
  const moreMenu2 = pane2.querySelector("[data-wb-browser-more-menu]");
  const dropBtn2 = pane2.querySelector("[data-wb-url-drop-btn]");
  const drop2 = pane2.querySelector("[data-wb-url-dropdown]");

  // Open '···' menu then switch to t1 -> '···' menu closes & aria-expanded resets
  moreBtn2.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(moreMenu2.classList.contains("hidden"), false);
  assert.equal(moreBtn2.getAttribute("aria-expanded"), "true");
  tabsEl1.querySelector(`[data-wb-tab="${t1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await waitMs(20);
  assert.equal(cs1.activeTabId, t1.id);
  assert.equal(moreMenu2.classList.contains("hidden"), true, "Switching tab must close '···' menu");
  assert.equal(moreBtn2.getAttribute("aria-expanded"), "false");

  // Switch back to t2, open URL dropdown then close t2 -> URL dropdown closes cleanly
  tabsEl1.querySelector(`[data-wb-tab="${t2.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  await waitMs(20);
  dropBtn2.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(drop2.classList.contains("hidden"), false);
  h1.wb._automation.closeTab("chat_a", t2.id);
  assert.equal(cs1.activeTabId, t1.id);
  assert.equal(drop2.classList.contains("hidden"), true, "Closing active tab must close URL dropdown");

  // ---- 2. Generic reverse-proxy multi-tab switching (newTab:false + newTab:true + proxy-nav + scroll isolation) ----
  const h2 = createIsolationHarness({ native: false, activeChatId: "chat_a" });
  h2.wb.openTab("chat_a", { kind: "browser", url: "https://site-a.example/home", title: "Site A" });
  const cs2 = h2.wb._automation.getChatState("chat_a");
  const tabA = cs2.tabs[0];
  const paneA = h2.wb._automation.getBrowserTabPane("chat_a", tabA.id).paneEl;
  const iframeA = paneA.querySelector("[data-wb-browser-iframe]");
  assert.ok(iframeA);
  assert.equal(iframeA.src, "/api/browser-proxy/https/site-a.example/home");

  // Same-tab proxy open on Tab A (must NOT bump navNonce / cause reload when switching away and back!)
  h2.dispatchWindowMessage({
    origin: h2.win.location.origin,
    source: iframeA.contentWindow,
    data: { type: "workbench-proxy-open", url: "https://site-a.example/feed", newTab: false },
  });
  assert.equal(iframeA.src, "/api/browser-proxy/https/site-a.example/feed");
  assert.equal(paneA.querySelector("[data-wb-browser-url]").value, "https://site-a.example/feed");
  iframeA.contentWindow.scrollTo(0, 420);

  // target="_blank" proxy open -> opens Tab B
  h2.dispatchWindowMessage({
    origin: h2.win.location.origin,
    source: iframeA.contentWindow,
    data: { type: "workbench-proxy-open", url: "https://site-b.example/article", newTab: true },
  });
  assert.equal(cs2.tabs.length, 2);
  const tabB = cs2.tabs.find((t) => t.id === cs2.activeTabId);
  assert.notEqual(tabB.id, tabA.id);
  const paneB = h2.wb._automation.getBrowserTabPane("chat_a", tabB.id).paneEl;
  const iframeB = paneB.querySelector("[data-wb-browser-iframe]");
  assert.ok(iframeB);
  assert.equal(iframeB.src, "/api/browser-proxy/https/site-b.example/article");

  // SPA pushState / hash navigation in Tab B + distinct scroll position
  h2.dispatchWindowMessage({
    origin: h2.win.location.origin,
    source: iframeB.contentWindow,
    data: {
      type: "workbench-proxy-nav",
      url: "https://site-b.example/article#comments",
      title: "Article Comments",
    },
  });
  assert.equal(paneB.querySelector("[data-wb-browser-url]").value, "https://site-b.example/article#comments");
  assert.equal(tabB.title, "Article Comments");
  iframeB.contentWindow.scrollTo(0, 910);

  const iframeCountAfterTwoTabs = h2.createdForegroundIframes.length;
  const slot2 = h2.getSlotEl("chat_a");
  const tabsEl2 = slot2.querySelector("[data-wb-tabs]");
  const origNodeA = tabsEl2.querySelector(`[data-wb-tab="${tabA.id}"]`);
  const origNodeB = tabsEl2.querySelector(`[data-wb-tab="${tabB.id}"]`);

  // Switch Tab B -> Tab A: zero iframe recreation, exact URL/title/active state, restores Tab A scrollY=420
  origNodeA.dispatchEvent({ type: "click", target: { closest: () => null } });
  await waitMs(25);
  assert.equal(cs2.activeTabId, tabA.id);
  assert.equal(h2.createdForegroundIframes.length, iframeCountAfterTwoTabs, "Switching back to Tab A after newTab:false proxy open must reuse iframe zero-reload");
  assert.equal(paneA.querySelector("[data-wb-browser-iframe]"), iframeA);
  assert.equal(paneA.querySelector("[data-wb-browser-url]").value, "https://site-a.example/feed");
  assert.equal(iframeA.contentWindow.scrollY, 420, "Tab A scrollY must restore to 420 without leaking Tab B scroll");
  assert.equal(origNodeA.classList.contains("active"), true);
  assert.equal(origNodeB.classList.contains("active"), false);
  assert.equal(tabsEl2.querySelector(`[data-wb-tab="${tabA.id}"]`), origNodeA, "Keyed renderTabBar must preserve Tab A DOM node in-place");

  // Switch Tab A -> Tab B: zero iframe recreation, exact URL/title/active state, restores Tab B scrollY=910
  origNodeB.dispatchEvent({ type: "click", target: { closest: () => null } });
  await waitMs(25);
  assert.equal(cs2.activeTabId, tabB.id);
  assert.equal(h2.createdForegroundIframes.length, iframeCountAfterTwoTabs, "Switching back to Tab B must reuse iframe zero-reload");
  assert.equal(paneB.querySelector("[data-wb-browser-iframe]"), iframeB);
  assert.equal(paneB.querySelector("[data-wb-browser-url]").value, "https://site-b.example/article#comments");
  assert.equal(iframeB.contentWindow.scrollY, 910, "Tab B scrollY must restore to 910 without leaking Tab A scroll");
  assert.equal(origNodeB.classList.contains("active"), true);
  assert.equal(origNodeA.classList.contains("active"), false);

  // ---- 3. Web mode keyed renderTabBar + '···' bg sync menu coherence + non-active bg proxy-open non-hijack ----
  const h3 = createIsolationHarness({ native: false, activeChatId: "chat_a" });
  const cs3 = h3.wb._automation.getOrCreateChatState("chat_a");
  h3.wb.openTab("chat_a", { kind: "browser", title: "浏览器" });
  const bg1NavP = h3.wb.handleBrowserCommand({
    cmdId: "web_mbg_1",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    params: { url: "https://bg-one.example/page" },
  });
  await waitMs(10);
  const bg1Entry = h3.wb._automation.getBgIframeEntry("chat_a", "bg-1");
  bg1Entry.iframe.contentDocument = { title: "BG One" };
  bg1Entry.iframe.contentWindow = { postMessage() {} };
  bg1Entry.iframe.dispatchEvent({ type: "load" });
  await bg1NavP;

  const bg2NavP = h3.wb.handleBrowserCommand({
    cmdId: "web_mbg_2",
    chatId: "chat_a",
    action: "new_tab",
    target: "background",
    tabId: "bg-2",
    params: { url: "https://bg-two.example/page" },
  });
  await waitMs(10);
  const bg2Entry = h3.wb._automation.getBgIframeEntry("chat_a", "bg-2");
  bg2Entry.iframe.contentDocument = { title: "BG Two" };
  bg2Entry.iframe.contentWindow = { postMessage() {} };
  bg2Entry.iframe.dispatchEvent({ type: "load" });
  await bg2NavP;

  const tabBg1 = cs3.tabs.find((t) => h3.wb._automation.getBrowserTabState("chat_a", t.id)?.boundBgTabId === "bg-1");
  const tabBg2 = cs3.tabs.find((t) => h3.wb._automation.getBrowserTabState("chat_a", t.id)?.boundBgTabId === "bg-2");
  assert.ok(tabBg1 && tabBg2);
  assert.equal(cs3.activeTabId, tabBg2.id);

  // Manually switch to bg-1 -> pauses auto-follow, updates '···' menu sync item cleanly
  const slot3 = h3.getSlotEl("chat_a");
  const tabsEl3 = slot3.querySelector("[data-wb-tabs]");
  const bg1Node = tabsEl3.querySelector(`[data-wb-tab="${tabBg1.id}"]`);
  const bg2Node = tabsEl3.querySelector(`[data-wb-tab="${tabBg2.id}"]`);
  bg1Node.dispatchEvent({ type: "click", target: { closest: () => null } });
  await waitMs(20);
  assert.equal(cs3.activeTabId, tabBg1.id);
  assert.equal(cs3.browserShared.bgTabFollowPaused, true);

  const paneBg1 = h3.wb._automation.getBrowserTabPane("chat_a", tabBg1.id).paneEl;
  const bgMenuSync1 = paneBg1.querySelector("[data-wb-bg-menu-sync]");
  assert.equal(bgMenuSync1.classList.contains("hidden"), false);
  assert.equal(bgMenuSync1.querySelector("[data-wb-bg-menu-label]").textContent, "恢复后台同步");
  assert.equal(bgMenuSync1.querySelector("[data-wb-bg-menu-state]").textContent, "已暂停同步");
  assert.equal(bgMenuSync1.querySelector("[data-wb-bg-menu-dot]").classList.contains("is-active"), false);

  // Same-tab proxy-open on non-active bg-1 must update bg-1 without hijacking activeBgTabId="bg-2" or recreating tab nodes
  h3.dispatchWindowMessage({
    origin: h3.win.location.origin,
    source: bg1Entry.iframe.contentWindow,
    data: { type: "workbench-proxy-open", url: "https://bg-one.example/next", newTab: false },
  });
  assert.equal(cs3.browserShared.activeBgTabId, "bg-2", "Same-tab proxy-open on non-active bg-1 must NOT hijack activeBgTabId");
  assert.equal(cs3.activeTabId, tabBg1.id, "Must stay on user-selected bg-1 tab");
  assert.equal(tabsEl3.querySelector(`[data-wb-tab="${tabBg1.id}"]`), bg1Node, "Tab DOM node must survive in-place during bg update");
  assert.equal(tabsEl3.querySelector(`[data-wb-tab="${tabBg2.id}"]`), bg2Node, "Sibling tab DOM node must survive in-place");

  // Open '···' menu and click [data-wb-bg-menu-sync] -> closes menu, resumes follow, jumps cleanly to active bg-2
  const moreBtnBg1 = paneBg1.querySelector("[data-wb-browser-more-btn]");
  const moreMenuBg1 = paneBg1.querySelector("[data-wb-browser-more-menu]");
  moreBtnBg1.dispatchEvent({ type: "click", stopPropagation() {} });
  assert.equal(moreMenuBg1.classList.contains("hidden"), false);
  bgMenuSync1.dispatchEvent({ type: "click" });
  await waitMs(20);
  assert.equal(moreMenuBg1.classList.contains("hidden"), true, "Clicking bg sync item must close '···' menu");
  assert.equal(cs3.browserShared.bgTabFollowPaused, false);
  assert.equal(cs3.activeTabId, tabBg2.id, "Clicking '恢复后台同步' in '···' menu must jump to active bg-2 tab");
});

test("Overview card subtraction & Resources Flat List: idle hides progress/tool-calls, overview keeps only high-value deliverables, resources collapse process records by default", () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });
  const chatA = h.bridge.state.chats.find((c) => c.id === "chat_a");
  const csA = h.wb._automation.getOrCreateChatState("chat_a");
  csA.resourcesList = null;
  chatA.members = [{ id: "m1", role: "dev", label: "研发", runtime: { busy: false, pendingCount: 0 } }];
  chatA.timeline = [
    {
      id: "msg_1",
      ts: Date.now() - 5000,
      sender: { memberId: "m1", label: "研发" },
      workLog: [{ kind: "tool", toolName: "run_command", rawCommand: "node --test a.test.mjs" }],
    },
  ];

  // 1. Idle chat with only secondary process records & legacy noise -> Overview hides BOTH 对话资源 and 任务进度/工具调用
  chatA.resources = [
    {
      id: "res_noise_18766",
      kind: "browser",
      subtype: "local_url",
      title: "127.0.0.1:18766/api/chats",
      url: "http://127.0.0.1:18766/api/chats",
      source: "auto",
      pinned: false,
      manual: false,
    },
    {
      id: "res_sec_test",
      kind: "test",
      title: "单测 · a.test.mjs",
      command: "node --test a.test.mjs",
      status: "passed",
      source: "auto",
      tier: "secondary",
      updatedAt: Date.now() - 1000,
    },
    {
      id: "res_sec_local",
      kind: "browser",
      subtype: "local_url",
      title: "localhost:5173/demo",
      url: "http://localhost:5173/demo",
      source: "auto",
      tier: "secondary",
      updatedAt: Date.now() - 2000,
    },
  ];

  h.wb._test.renderOverviewInto(chatA, h.overviewHost, { force: true });
  assert.ok(h.overviewHost.innerHTML.includes("概览"), "Overview card header should render");
  assert.equal(h.overviewHost.innerHTML.includes("data-ov-res-section"), false, "Overview must hide 对话资源 when only secondary/noise resources exist");
  assert.equal(h.overviewHost.innerHTML.includes("data-ov-progress"), false, "Overview must hide 任务进度 when chat is idle");
  assert.equal(h.overviewHost.innerHTML.includes("工具调用"), false, "Overview must not render redundant 工具调用 noise footer");
  assert.equal(h.win.WorkbenchPane, h.win.AgentWorkbench, "window.WorkbenchPane must alias window.AgentWorkbench");
  assert.equal(h.win.WorkbenchPane.getPrimaryResourceCount(chatA), 0, "Shared primary resource count must exclude hidden/noise/secondary process records");

  // 2. Add high-value deliverables + busy worker -> Overview shows ONLY high-value deliverables and concise active progress (no 工具调用)
  chatA.resources.push(
    {
      id: "res_doc_primary",
      kind: "doc",
      subtype: "markdown",
      title: "架构设计方案",
      path: "/tmp/ws/DESIGN.md",
      source: "agent",
      tier: "primary",
      updatedAt: Date.now(),
    },
    {
      id: "res_mr_primary",
      kind: "artifact",
      subtype: "mr",
      title: "MR !404",
      url: "https://git.example.com/demo/-/merge_requests/404",
      source: "auto",
      tier: "primary",
      updatedAt: Date.now() - 500,
    },
  );
  chatA.members[0].runtime = { busy: true, startedAt: Date.now() - 3000, lastActivity: "编写单测" };
  csA.resourcesList = null;

  h.wb._test.renderOverviewInto(chatA, h.overviewHost, { force: true });
  assert.equal(h.overviewHost.innerHTML.includes("data-ov-res-section"), true, "Overview must show 对话资源 for high-value deliverables");
  assert.equal(h.overviewHost.innerHTML.includes("架构设计方案"), true);
  assert.equal(h.overviewHost.innerHTML.includes("MR !404"), true);
  assert.equal(h.overviewHost.innerHTML.includes("单测 · a.test.mjs"), false, "Overview must exclude auto secondary test commands");
  assert.equal(h.overviewHost.innerHTML.includes("localhost:5173/demo"), false, "Overview must exclude auto secondary local URLs");
  assert.equal(h.overviewHost.innerHTML.includes("data-ov-progress"), true, "Overview must show 任务进度 when worker is busy");
  assert.equal(h.overviewHost.innerHTML.includes("工具调用"), false, "Active progress must still omit redundant 工具调用 footer");
  assert.equal(h.win.WorkbenchPane.getPrimaryResourceCount(chatA), 2, "Shared primary resource count must match high-value deliverables");
  assert.equal(h.win.AgentWorkbench.getPrimaryResourceCount("chat_a"), 2, "getPrimaryResourceCount must also support chatId lookup");

  // 3. Resources panel Flat List, compact wrap-safe filter labels & collapsible 过程记录
  csA.resourcesLoaded = true;
  csA.resourcesList = chatA.resources;
  h.wb.openTab("chat_a", { kind: "resources", title: "资源中心" });
  const slotA = h.getSlotEl("chat_a");
  const stageA = slotA.querySelector("[data-wb-non-browser-stage]");
  assert.ok(stageA.innerHTML.includes("全部 (2)"), "Filter '全部 (N)' count must match getPrimaryResourceCount");
  assert.ok(stageA.innerHTML.includes(">文档<") && stageA.innerHTML.includes(">测试<") && stageA.innerHTML.includes(">页面<") && stageA.innerHTML.includes(">佐证<") && stageA.innerHTML.includes(">MR<"), "Compact filter labels must be used to avoid right-edge clipping at 1280px");
  assert.ok(stageA.innerHTML.includes("wb-res-list"), "Resources panel must use Flat List (.wb-res-list)");
  assert.ok(stageA.innerHTML.includes("wb-res-row"), "Resources panel must render flat rows (.wb-res-row)");
  assert.equal(stageA.innerHTML.includes("wb-res-card"), false, "Heavy .wb-res-card markup must be removed");
  assert.equal(stageA.innerHTML.includes("wb-res-grid"), false, "Heavy .wb-res-grid markup must be removed");
  assert.equal(stageA.innerHTML.includes("127.0.0.1:18766/api/chats"), false, "Client filter must hide legacy noisy auto URL");
  assert.ok(stageA.innerHTML.includes("架构设计方案"), "Primary resource must be visible in main list");
  assert.ok(stageA.innerHTML.includes("过程记录 (2)"), "Secondary process records must be grouped under collapsible 过程记录 (2)");
  assert.equal(stageA.innerHTML.includes("data-wb-res-secondary-list"), false, "过程记录 must be collapsed by default");

  // Toggle expand 过程记录 -> secondary items appear
  const toggleBtn = stageA.querySelector("[data-wb-res-toggle-process]");
  assert.ok(toggleBtn);
  toggleBtn.dispatchEvent({ type: "click" });
  assert.equal(stageA.innerHTML.includes("data-wb-res-secondary-list"), true, "Clicking 过程记录 must expand secondary flat rows");
  assert.ok(stageA.innerHTML.includes("单测 · a.test.mjs"));
  assert.ok(stageA.innerHTML.includes("localhost:5173/demo"));

  // 4. CSS tokens alignment check
  const wbCss = fs.readFileSync(WORKBENCH_CSS_PATH, "utf8");
  assert.match(wbCss, /\.wb-overview-card\s*\{[^}]*var\(--surface,\s*#ffffff\)/s);
  assert.match(wbCss, /html\.dark\s+\.wb-overview-card\s*\{[^}]*var\(--surface,\s*#282828\)/s);
  assert.match(wbCss, /\.wb-filter-pills\s*\{[^}]*flex-wrap:\s*wrap;/s, "Filter pills container must allow wrapping without clipping");
  assert.match(wbCss, /\.wb-res-row\s*\{/);
  assert.doesNotMatch(wbCss, /\.wb-res-card\s*\{/);
  assert.doesNotMatch(wbCss, /\.wb-res-grid\s*\{/);
});

test("onNativeBrowserActivityEvent foreground bringToFront & non-silent navigate: opens workbench, respects explicitTabId/newTab/reuseTab, protects boundBgTabId, and keeps nativeCurrentUrlByChat scoped", async () => {
  // ---- 1. Collapsed workbench + bringToFront:true opens workbench, rekeys speculative start tab to authoritative Swift tabId without duplicate tabs ----
  const h1 = createIsolationHarness({ native: true, activeChatId: "chat_a" });
  const csA = h1.wb._automation.getOrCreateChatState("chat_a");
  assert.equal(h1.wb.isOpen("chat_a"), false);

  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "fg_btf_1",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "",
    url: "https://login.example/start",
    title: "Login",
  });
  assert.equal(h1.wb.isOpen("chat_a"), true, "bringToFront:true must expand collapsed workbench for current chat");
  const startTabs = csA.tabs.filter((t) => t.kind === "browser");
  assert.equal(startTabs.length, 1);

  h1.nativeMessages.length = 0;
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_btf_1",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-native-1",
    activeForegroundTabId: "fg-native-1",
    ok: true,
    url: "https://login.example/qr",
    title: "扫码登录",
    loading: false,
  });
  const endTabs = csA.tabs.filter((t) => t.kind === "browser");
  assert.equal(endTabs.length, 1, "reconciling Swift authoritative tabId must not leave duplicate placeholder tab");
  assert.equal(endTabs[0].id, "fg-native-1");
  assert.equal(csA.activeTabId, "fg-native-1");
  assert.equal(csA.activeBrowserTabId, "fg-native-1");
  assert.equal(csA.browserTabs.get("fg-native-1")?.url, "https://login.example/qr");
  assert.equal(h1.wb._automation.getNativeCurrentUrl("chat_a", "fg-native-1"), "https://login.example/qr");
  assert.equal(
    h1.nativeMessages.some(
      (m) =>
        m.action === "syncBounds" &&
        m.visible === true &&
        m.displaySlot === "foreground" &&
        m.tabId === "fg-native-1" &&
        m.url === "https://login.example/qr",
    ),
    true,
    "bringToFront end must syncBounds directly onto authoritative foreground tab",
  );

  // ---- 2. bringToFront respects newTab:true, reuseTab:true, and NEVER overwrites a boundBgTabId tab ----
  // Seed a background-mapped tab (bg-1)
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_seed_1",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://bg-work.example/app",
    title: "BG Work",
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://bg-work.example/app", title: "BG Work", active: true, updatedAt: 100 }],
  });
  const bgTab = csA.tabs.find((t) => csA.browserTabs.get(t.id)?.boundBgTabId === "bg-1");
  assert.ok(bgTab);

  // bringToFront with explicitTabId hitting the bg-mapped tab must allocate a fresh unbound foreground tab instead of clobbering bgTab
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_protect_bg",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: bgTab.id,
    ok: true,
    url: "https://fresh-fg.example/page",
    title: "Fresh FG",
    loading: false,
  });
  assert.equal(csA.browserTabs.get(bgTab.id)?.boundBgTabId, "bg-1", "boundBgTabId tab must never be clobbered by foreground bringToFront");
  assert.equal(csA.browserTabs.get(bgTab.id)?.viewingBackground, true);
  assert.notEqual(csA.activeTabId, bgTab.id);
  const freshFgTab = csA.tabs.find((t) => t.id === csA.activeTabId);
  assert.equal(csA.browserTabs.get(freshFgTab.id)?.url, "https://fresh-fg.example/page");
  assert.equal(h1.wb._automation.getNativeCurrentUrl("chat_a", freshFgTab.id), "https://fresh-fg.example/page");

  // bringToFront with newTab:true creates a new tab even if active tab is unbound foreground
  const countBeforeNew = csA.tabs.filter((t) => t.kind === "browser").length;
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_new_tab",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    newTab: true,
    ok: true,
    url: "https://brand-new.example/doc",
    title: "Brand New",
    loading: false,
  });
  assert.equal(csA.tabs.filter((t) => t.kind === "browser").length, countBeforeNew + 1);
  const brandNewTabId = csA.activeTabId;
  assert.equal(csA.browserTabs.get(brandNewTabId)?.url, "https://brand-new.example/doc");

  // bringToFront with reuseTab:true reuses current unbound foreground tab in place
  const countBeforeReuse = csA.tabs.filter((t) => t.kind === "browser").length;
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_reuse_tab",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    reuseTab: true,
    ok: true,
    url: "https://reused-target.example/v2",
    title: "Reused V2",
    loading: false,
  });
  assert.equal(csA.tabs.filter((t) => t.kind === "browser").length, countBeforeReuse);
  assert.equal(csA.activeTabId, brandNewTabId);
  assert.equal(csA.browserTabs.get(brandNewTabId)?.url, "https://reused-target.example/v2");

  // Foreign chat (chat_b while viewing chat_a): bringToFront marks chat_b cs.open = true without mounting/stealing DOM for chat_b
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_foreign_btf",
    chatId: "chat_b",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-b-1",
    ok: true,
    url: "https://foreign-chat.example/",
    title: "Foreign",
    loading: false,
  });
  assert.equal(h1.wb.isOpen("chat_b"), true, "bringToFront on non-current chat must record cs.open = true so switching back opens workbench");
  assert.equal(h1.getSlotEl("chat_b"), null, "bringToFront on non-current chat must not mount DOM while viewing chat_a");
  assert.equal(h1.wb._automation.getChatState("chat_b")?.activeTabId, "fg-b-1");

  // ---- 3. Non-silent foreground navigate WITHOUT bringToFront: reveals explicit activeForegroundTabId when workbench is visible, and never mis-writes nativeCurrentUrlByChat when tabId is omitted ----
  // Park user on bgTab (viewingBackground=true), then run --target foreground navigate onto fg-native-1
  const slotA = h1.getSlotEl("chat_a");
  slotA.querySelector(`[data-wb-tab="${bgTab.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(csA.activeTabId, bgTab.id);
  h1.nativeMessages.length = 0;

  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_ctl_nav_1",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    tabId: "fg-native-1",
    activeForegroundTabId: "fg-native-1",
    ok: true,
    url: "https://login.example/dashboard",
    title: "Dashboard",
    loading: false,
  });
  assert.equal(csA.activeTabId, "fg-native-1", "explicit foreground navigate while workbench is open must switch out of background tab onto target foreground tab");
  assert.equal(csA.browserTabs.get("fg-native-1")?.viewingBackground, false);
  assert.equal(h1.wb._automation.getNativeCurrentUrl("chat_a", "fg-native-1"), "https://login.example/dashboard");
  assert.equal(
    h1.nativeMessages.some((m) => m.action === "syncBounds" && m.visible === true && m.displaySlot === "foreground" && m.tabId === "fg-native-1"),
    true,
  );

  // Ambiguous multi-tab foreground end with empty tabId and unmatched URL must NOT overwrite unrelated tab's nativeCurrentUrlByChat
  const prevBrandNewNativeUrl = h1.wb._automation.getNativeCurrentUrl("chat_a", brandNewTabId);
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "fg_ambig_empty_id",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    tabId: "",
    ok: true,
    url: "https://unknown-unmatched-slot.example/page",
    title: "Unknown",
    loading: false,
  });
  assert.equal(h1.wb._automation.getNativeCurrentUrl("chat_a", "fg-native-1"), "https://login.example/dashboard");
  assert.equal(h1.wb._automation.getNativeCurrentUrl("chat_a", brandNewTabId), prevBrandNewNativeUrl);
});

test("Background tabs UX: smart follow recovery, 6px neutral unread dot + gentle scrollIntoView, single-line notice bar actions & Calm Monochrome CSS redlines", async () => {
  const h = createIsolationHarness({ native: true, activeChatId: "chat_a" });
  const cs = h.wb._automation.getOrCreateChatState("chat_a");

  // 1. Collapsed workbench: opening background tab never opens workbench or triggers notice
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_1",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://bg.example/one",
    title: "BG One",
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://bg.example/one", title: "BG One", active: true, updatedAt: 100 }],
  });
  assert.equal(h.wb.isOpen("chat_a"), false, "background page must never expand collapsed workbench");

  // Expand workbench onto bg-1, then open bg-2 (auto-follows smoothly), then click back to bg-1 -> pauses auto-follow
  const tabBg1 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-1");
  assert.ok(tabBg1);
  h.wb.openTab("chat_a", { kind: "browser", url: "https://bg.example/one", title: "BG One" });
  assert.equal(h.wb.isOpen("chat_a"), true);

  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_2",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-2",
    ok: true,
    url: "https://bg.example/two",
    title: "BG Two",
    activeBackgroundTabId: "bg-2",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://bg.example/one", title: "BG One", active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://bg.example/two", title: "BG Two", active: true, updatedAt: 101 },
    ],
  });
  const tabBg2 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-2");
  assert.ok(tabBg2);
  assert.equal(cs.activeTabId, tabBg2.id, "unpaused flow should follow bg-1 -> bg-2");

  // Manually switch to older bg-1 -> bgTabFollowPaused becomes true
  const slotA = h.getSlotEl("chat_a");
  const tabsEl = slotA.querySelector("[data-wb-tabs]");
  tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(cs.activeTabId, tabBg1.id);
  assert.equal(cs.browserShared.bgTabFollowPaused, true);

  // 2. While paused on bg-1, new bg-3 opens -> unread dot, gentle scrollIntoView, and single-line notice bar appear + syncBounds fires
  h.nativeMessages.length = 0;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_3",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-3",
    ok: true,
    url: "https://bg.example/three",
    title: "BG Three",
    activeBackgroundTabId: "bg-3",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://bg.example/one", title: "BG One", active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://bg.example/two", title: "BG Two", active: false, updatedAt: 101 },
      { tabId: "bg-3", url: "https://bg.example/three", title: "BG Three", active: true, updatedAt: 102 },
    ],
  });
  const tabBg3 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-3");
  assert.ok(tabBg3);
  assert.equal(cs.activeTabId, tabBg1.id, "must not yank user away from bg-1 while follow is paused");
  assert.equal(cs.browserShared.unreadBgTabIds.has("bg-3"), true, "bg-3 must be marked unread");

  const tabBg3El = tabsEl.querySelector(`[data-wb-tab="${tabBg3.id}"]`);
  assert.ok(tabBg3El);
  let scrolledArgs = null;
  tabBg3El.scrollIntoView = (args) => {
    scrolledArgs = args;
  };
  await waitMs(25);
  assert.equal(tabBg3El.classList.contains("has-bg-unread"), true);
  assert.equal(tabBg3El.getAttribute("data-wb-bg-unread"), "true");
  assert.ok(tabBg3El.querySelector(".wb-tab-unread-dot"), "unread tab must render 6px monochrome unread dot");
  assert.deepEqual({ ...scrolledArgs }, { inline: "nearest", block: "nearest" }, "new background tab should gently scrollIntoView");

  const paneBg1 = h.wb._automation.getBrowserTabPane("chat_a", tabBg1.id).paneEl;
  const noticeSlot1 = paneBg1.querySelector("[data-wb-bg-notice-slot]");
  assert.ok(noticeSlot1);
  assert.equal(noticeSlot1.classList.contains("hidden"), false, "single-line notice bar must appear beneath .wb-browser-bar");
  assert.equal(noticeSlot1.querySelector(".wb-bg-notice-title")?.textContent, "BG Three");
  assert.ok(
    h.nativeMessages.some((m) => m.action === "syncBounds" && m.visible === true),
    "showing bg notice bar must sync native WKWebView bounds",
  );

  // Clicking "关闭" hides notice bar, triggers syncBounds, and preserves unread dot on tab bar
  h.nativeMessages.length = 0;
  noticeSlot1.querySelector("[data-wb-bg-notice-dismiss]").dispatchEvent({ type: "click" });
  await waitMs(25);
  assert.equal(noticeSlot1.classList.contains("hidden"), true);
  assert.equal(cs.browserShared.bgNotice, null);
  assert.equal(cs.browserShared.unreadBgTabIds.has("bg-3"), true, "dismissing notice bar keeps unread dot until tab is viewed");
  assert.ok(
    h.nativeMessages.some((m) => m.action === "syncBounds" && m.visible === true),
    "hiding bg notice bar must sync native WKWebView bounds",
  );

  // 3. New bg-4 arrives -> notice shows "2 个未查看"; clicking "查看" jumps to bg-4, clears bg-4 unread & hides notice while preserving bgTabFollowPaused=true
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_4",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-4",
    ok: true,
    url: "https://bg.example/four",
    title: "BG Four",
    activeBackgroundTabId: "bg-4",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://bg.example/one", title: "BG One", active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://bg.example/two", title: "BG Two", active: false, updatedAt: 101 },
      { tabId: "bg-3", url: "https://bg.example/three", title: "BG Three", active: false, updatedAt: 102 },
      { tabId: "bg-4", url: "https://bg.example/four", title: "BG Four", active: true, updatedAt: 103 },
    ],
  });
  const tabBg4 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-4");
  assert.ok(tabBg4);
  assert.equal(noticeSlot1.classList.contains("hidden"), false);
  assert.equal(noticeSlot1.querySelector(".wb-bg-notice-count")?.textContent, "2 个未查看");

  noticeSlot1.querySelector("[data-wb-bg-notice-view]").dispatchEvent({ type: "click" });
  await waitMs(25);
  assert.equal(cs.activeTabId, tabBg4.id, "clicking 查看 must jump directly to bg-4");
  assert.equal(cs.browserShared.unreadBgTabIds.has("bg-4"), false, "entering bg-4 must clear its unread marker");
  assert.equal(cs.browserShared.bgTabFollowPaused, true, "查看 peeks at the tab without forcing resume follow");
  assert.equal(tabsEl.querySelector(`[data-wb-tab="${tabBg4.id}"] .wb-tab-unread-dot`), null);

  // 4. Smart follow recovery (a): manually clicking activeBgTabId (bg-4) after switching away to bg-3 clears bg-3 unread and unpauses on bg-4
  tabsEl.querySelector(`[data-wb-tab="${tabBg3.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(cs.browserShared.unreadBgTabIds.has("bg-3"), false, "clicking bg-3 clears its unread marker");
  assert.equal(cs.browserShared.bgTabFollowPaused, true);
  tabsEl.querySelector(`[data-wb-tab="${tabBg4.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(cs.browserShared.bgTabFollowPaused, false, "manually switching back to latest activeBgTabId must auto-resume follow");

  // 5. Clicking "恢复跟随" on a notice bar jumps to target bg tab AND unpauses follow so next bg tab follows smoothly
  tabsEl.querySelector(`[data-wb-tab="${tabBg1.id}"]`).dispatchEvent({ type: "click", target: { closest: () => null } });
  assert.equal(cs.browserShared.bgTabFollowPaused, true);
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_5",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-5",
    ok: true,
    url: "https://bg.example/five",
    title: "BG Five",
    activeBackgroundTabId: "bg-5",
    backgroundTabs: [
      { tabId: "bg-1", url: "https://bg.example/one", title: "BG One", active: false, updatedAt: 100 },
      { tabId: "bg-2", url: "https://bg.example/two", title: "BG Two", active: false, updatedAt: 101 },
      { tabId: "bg-3", url: "https://bg.example/three", title: "BG Three", active: false, updatedAt: 102 },
      { tabId: "bg-4", url: "https://bg.example/four", title: "BG Four", active: false, updatedAt: 103 },
      { tabId: "bg-5", url: "https://bg.example/five", title: "BG Five", active: true, updatedAt: 104 },
    ],
  });
  const tabBg5 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-5");
  assert.ok(tabBg5);
  assert.equal(noticeSlot1.classList.contains("hidden"), false);
  noticeSlot1.querySelector("[data-wb-bg-notice-follow]").dispatchEvent({ type: "click" });
  await waitMs(25);
  assert.equal(cs.activeTabId, tabBg5.id);
  assert.equal(cs.browserShared.bgTabFollowPaused, false, "clicking 恢复跟随 must reset bgTabFollowPaused");

  // Subsequent bg-6 now auto-follows smoothly
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_6",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-6",
    ok: true,
    url: "https://bg.example/six",
    title: "BG Six",
    activeBackgroundTabId: "bg-6",
    backgroundTabs: [
      { tabId: "bg-5", url: "https://bg.example/five", title: "BG Five", active: false, updatedAt: 104 },
      { tabId: "bg-6", url: "https://bg.example/six", title: "BG Six", active: true, updatedAt: 105 },
    ],
  });
  const tabBg6 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-6");
  assert.ok(tabBg6);
  assert.equal(cs.activeTabId, tabBg6.id, "subsequent bg tab should smoothly follow after 恢复跟随");

  // 6. Smart follow recovery on blank browser tab: follows when unfocused, NEVER steals focus when typing inside pane
  h.wb.openTab("chat_a", { kind: "browser", title: "浏览器", newTab: true });
  const blankTab = cs.tabs.find((t) => t.id === cs.activeTabId);
  assert.ok(blankTab);
  const blankPane = h.wb._automation.getBrowserTabPane("chat_a", blankTab.id).paneEl;
  const blankUrlInput = blankPane.querySelector("[data-wb-browser-url]");
  h.doc.activeElement = blankUrlInput;
  cs.browserShared.bgTabFollowPaused = true;

  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_7",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-7",
    ok: true,
    url: "https://bg.example/seven",
    title: "BG Seven",
    activeBackgroundTabId: "bg-7",
    backgroundTabs: [
      { tabId: "bg-6", url: "https://bg.example/six", title: "BG Six", active: false, updatedAt: 105 },
      { tabId: "bg-7", url: "https://bg.example/seven", title: "BG Seven", active: true, updatedAt: 106 },
    ],
  });
  assert.equal(cs.activeTabId, blankTab.id, "must NEVER steal focus when user is focused inside blank browser pane");
  assert.equal(h.doc.activeElement, blankUrlInput);

  // Blur blank pane -> next bg-8 auto-unpauses and follows smoothly
  h.doc.activeElement = null;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "bg_ux_8",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-8",
    ok: true,
    url: "https://bg.example/eight",
    title: "BG Eight",
    activeBackgroundTabId: "bg-8",
    backgroundTabs: [
      { tabId: "bg-7", url: "https://bg.example/seven", title: "BG Seven", active: false, updatedAt: 106 },
      { tabId: "bg-8", url: "https://bg.example/eight", title: "BG Eight", active: true, updatedAt: 107 },
    ],
  });
  const tabBg8 = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-8");
  assert.ok(tabBg8);
  assert.equal(cs.browserShared.bgTabFollowPaused, false, "unfocused blank browser tab must auto-resume follow");
  assert.equal(cs.activeTabId, tabBg8.id, "unfocused blank browser tab should follow newly opened bg-8");

  // 7. Calm Monochrome CSS redlines on new styles in src/ui/styles.css
  const stylesCss = fs.readFileSync(path.join(ROOT, "src", "ui", "styles.css"), "utf8");
  const bgNoticeSectionStart = stylesCss.indexOf("Workbench Background Tab Unread Dot & Single-Line Notice Bar");
  assert.ok(bgNoticeSectionStart >= 0, "styles.css must define background tab unread & notice styles");
  const sectionCss = stylesCss.slice(bgNoticeSectionStart);
  assert.match(sectionCss, /\.wb-tab-unread-dot\s*\{[^}]*width:\s*6px\s*;[^}]*height:\s*6px\s*;/s);
  assert.match(sectionCss, /\.wb-bg-notice-banner\s*\{[^}]*min-height:\s*32px\s*;/s);
  assert.match(sectionCss, /html\.dark\s+\.wb-tab-unread-dot/);
  assert.match(sectionCss, /html\.dark\s+\.wb-bg-notice-banner/);
  assert.ok(!/border-left/i.test(sectionCss), "forbidden border-left rail in bg notice CSS");
  assert.ok(!/\bdashed\b/i.test(sectionCss), "forbidden dashed border in bg notice CSS");
  assert.ok(!/@keyframes|\banimation\s*:|\b(?:pulse|glow|spin)\b|rotate\s*\(/i.test(sectionCss), "forbidden pulse/glow/spin animation in bg notice CSS");
  assert.ok(!/var\(--red\b|var\(--red-fg\b|var\(--red-soft\b/i.test(sectionCss), "forbidden harsh red styling in bg notice CSS");
  assert.ok(!/[→✓✔✕✗]/.test(sectionCss), "forbidden decorative symbols in bg notice CSS");
});

test("QA P1-1, P1-2 & Web handleBrowserCommand regressions: boundBgTabId start->end no duplicate tab, Swift reuse alignment + closeBrowserTab cleanup, and Web foreground fg-N/newTab result.tabId", async () => {
  // ---- 1. [P1-1] bringToFront:true with explicitTabId pointing to a boundBgTabId tab across start -> end must NOT create duplicate tab ----
  const h1 = createIsolationHarness({ native: true, activeChatId: "chat_a" });
  const cs1 = h1.wb._automation.getOrCreateChatState("chat_a");

  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_seed_bg",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://bg-only.example/work",
    title: "BG Work",
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://bg-only.example/work", title: "BG Work", active: true, updatedAt: 100 }],
  });
  const bgTab = cs1.tabs.find((t) => cs1.browserTabs.get(t.id)?.boundBgTabId === "bg-1");
  assert.ok(bgTab);

  // start hits bgTab (boundBgTabId="bg-1") -> creates 1 fresh unbound foreground tab
  h1.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "p1_dup_guard",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: bgTab.id,
    url: "https://auth.example/step1",
    title: "Auth Step 1",
  });
  const tabsAfterStart = cs1.tabs.filter((t) => t.kind === "browser");
  assert.equal(tabsAfterStart.length, 2, "start must create exactly 1 fresh foreground tab beside bg-1");
  const createdOnStartTab = tabsAfterStart.find((t) => t.id !== bgTab.id);
  assert.ok(createdOnStartTab);
  assert.equal(cs1.activeTabId, createdOnStartTab.id);

  // end arrives with the same explicitTabId (bgTab.id) -> MUST reuse createdOnStartTab instead of creating a 3rd tab
  h1.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_dup_guard",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: bgTab.id,
    ok: true,
    url: "https://auth.example/step2",
    title: "Auth Step 2",
    loading: false,
  });
  const tabsAfterEnd = cs1.tabs.filter((t) => t.kind === "browser");
  assert.equal(tabsAfterEnd.length, 2, "P1-1: end hitting boundBgTabId must reuse released.startTabId without creating a 3rd duplicate tab");
  assert.equal(cs1.activeTabId, createdOnStartTab.id);
  assert.equal(cs1.browserTabs.get(createdOnStartTab.id)?.url, "https://auth.example/step2");
  assert.equal(cs1.browserTabs.get(createdOnStartTab.id)?.title, "Auth Step 2");
  assert.equal(cs1.browserTabs.get(bgTab.id)?.boundBgTabId, "bg-1", "boundBgTabId tab must remain untouched");
  assert.equal(cs1.browserTabs.get(bgTab.id)?.viewingBackground, true);

  // ---- 2. [P1-2a] Default bringToFront (!newTab && !reuseTab) with empty activeForegroundTabId reuses existing unbound foreground tab (aligned with Swift) ----
  const h2 = createIsolationHarness({ native: true, activeChatId: "chat_a" });
  const cs2 = h2.wb._automation.getOrCreateChatState("chat_a");
  h2.wb.openTab("chat_a", { kind: "browser", url: "https://existing-fg.example/old", title: "Existing FG" });
  const existingFgTab = cs2.tabs.find((t) => t.kind === "browser");
  assert.ok(existingFgTab);
  h2.nativeMessages.length = 0;

  h2.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "p1_2_reuse_align",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "",
    activeForegroundTabId: "",
    url: "https://new-dest.example/login",
    title: "New Dest",
  });
  assert.equal(
    cs2.tabs.filter((t) => t.kind === "browser").length,
    1,
    "P1-2: default bringToFront with empty activeForegroundTabId must reuse existing unbound foreground tab instead of creating speculative placeholder",
  );
  assert.equal(cs2.activeTabId, existingFgTab.id);

  h2.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_2_reuse_align",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: existingFgTab.id,
    activeForegroundTabId: existingFgTab.id,
    ok: true,
    url: "https://new-dest.example/login",
    title: "New Dest Ready",
    loading: false,
  });
  assert.equal(cs2.tabs.filter((t) => t.kind === "browser").length, 1);
  assert.equal(cs2.activeTabId, existingFgTab.id);
  assert.equal(cs2.browserTabs.get(existingFgTab.id)?.url, "https://new-dest.example/login");
  assert.equal(
    h2.nativeMessages.some((m) => m.action === "closeBrowserTab"),
    false,
    "reusing existing foreground tab directly should produce zero placeholder teardown churn",
  );

  // ---- 3. [P1-2b] rekeyCreatedForegroundTab & discardCreatedForegroundPlaceholderTab must send closeBrowserTab to prevent Swift slot leak ----
  // Case 3a: start creates speculative tab (newTab:true, tabId:""), end reports authoritative new slot "fg-2" -> rekey sends closeBrowserTab(oldId) before syncBounds("fg-2")
  h2.nativeMessages.length = 0;
  h2.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "p1_2_rekey_close",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    newTab: true,
    tabId: "",
    url: "https://rekey-target.example/page",
  });
  const speculativeRekeyId = cs2.activeTabId;
  assert.notEqual(speculativeRekeyId, existingFgTab.id);
  h2.nativeMessages.length = 0;

  h2.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_2_rekey_close",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    newTab: true,
    tabId: "fg-2",
    activeForegroundTabId: "fg-2",
    ok: true,
    url: "https://rekey-target.example/page",
    title: "Rekey Target",
    loading: false,
  });
  assert.equal(cs2.activeTabId, "fg-2");
  assert.equal(cs2.tabs.some((t) => t.id === speculativeRekeyId), false);
  const rekeyCloseIdx = h2.nativeMessages.findIndex(
    (m) => m.action === "closeBrowserTab" && m.chatId === "chat_a" && m.tabId === speculativeRekeyId,
  );
  const rekeySyncIdx = h2.nativeMessages.findIndex(
    (m) => m.action === "syncBounds" && m.visible === true && m.tabId === "fg-2",
  );
  assert.ok(rekeyCloseIdx >= 0, "P1-2: rekeyCreatedForegroundTab must emit closeBrowserTab for old speculative tabId");
  assert.ok(rekeySyncIdx > rekeyCloseIdx, "closeBrowserTab(oldId) must run before syncBounds(newId)");

  // Case 3b: start creates speculative tab (newTab:true, tabId:""), end unexpectedly resolves onto existingFgTab.id -> discard emits closeBrowserTab(placeholderId)
  h2.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "p1_2_discard_close",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    newTab: true,
    tabId: "",
    url: "https://discard-target.example/page",
  });
  const speculativeDiscardId = cs2.activeTabId;
  assert.notEqual(speculativeDiscardId, existingFgTab.id);
  assert.notEqual(speculativeDiscardId, "fg-2");
  h2.nativeMessages.length = 0;

  h2.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1_2_discard_close",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: existingFgTab.id,
    activeForegroundTabId: existingFgTab.id,
    ok: true,
    url: "https://discard-target.example/page",
    title: "Discard Target",
    loading: false,
  });
  assert.equal(cs2.activeTabId, existingFgTab.id);
  assert.equal(cs2.tabs.some((t) => t.id === speculativeDiscardId), false);
  assert.equal(
    h2.nativeMessages.some(
      (m) => m.action === "closeBrowserTab" && m.chatId === "chat_a" && m.tabId === speculativeDiscardId,
    ),
    true,
    "P1-2: discardCreatedForegroundPlaceholderTab must emit closeBrowserTab to prevent Swift slot leak",
  );

  // ---- 4. Web non-native handleBrowserCommand: explicit missing fg-N & payload.newTab === true create foreground tabs and report result.tabId + command-result tabId ----
  const hw = createIsolationHarness({ native: false, activeChatId: "chat_a" });
  const csw = hw.wb._automation.getOrCreateChatState("chat_a");

  // 4a. Missing explicitTabId "fg-1" on foreground navigate -> creates tab "fg-1", loads iframe, returns tabId:"fg-1"
  const webNav1P = hw.wb.handleBrowserCommand({
    cmdId: "web_fg_alloc_1",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    tabId: "fg-1",
    params: { url: "https://web-fg.example/one" },
  });
  await waitMs(140);
  const paneFg1 = hw.wb._automation.getBrowserTabPane("chat_a", "fg-1")?.paneEl;
  assert.ok(paneFg1, "Web handleBrowserCommand must materialize missing foreground explicitTabId fg-1");
  const iframeFg1 = paneFg1.querySelector("[data-wb-browser-iframe]");
  assert.ok(iframeFg1);
  iframeFg1.contentDocument.title = "Web FG One";
  iframeFg1.dispatchEvent({ type: "load" });
  await webNav1P;

  assert.equal(csw.activeTabId, "fg-1");
  const ackFg1 = hw.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "web_fg_alloc_1");
  assert.equal(ackFg1?.body?.ok, true);
  assert.equal(ackFg1?.body?.tabId, "fg-1");
  assert.equal(ackFg1?.body?.result?.tabId, "fg-1");
  assert.equal(ackFg1?.body?.result?.url, "https://web-fg.example/one");

  // 4b. payload.newTab === true without explicitTabId -> keeps fg-1 intact, creates a new foreground tab, returns its tabId
  const webNav2P = hw.wb.handleBrowserCommand({
    cmdId: "web_fg_newtab_2",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    newTab: true,
    params: { url: "https://web-fg.example/two" },
  });
  await waitMs(140);
  const browserTabsW = csw.tabs.filter((t) => t.kind === "browser");
  assert.equal(browserTabsW.length, 2, "payload.newTab:true must create a second foreground tab in Web mode");
  const newWebFgTab = browserTabsW.find((t) => t.id !== "fg-1");
  assert.ok(newWebFgTab);
  const paneFg2 = hw.wb._automation.getBrowserTabPane("chat_a", newWebFgTab.id)?.paneEl;
  const iframeFg2 = paneFg2?.querySelector("[data-wb-browser-iframe]");
  assert.ok(iframeFg2);
  iframeFg2.contentDocument.title = "Web FG Two";
  iframeFg2.dispatchEvent({ type: "load" });
  await webNav2P;

  assert.equal(csw.browserTabs.get("fg-1")?.url, "https://web-fg.example/one", "fg-1 must stay untouched");
  const ackFg2 = hw.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "web_fg_newtab_2");
  assert.equal(ackFg2?.body?.ok, true);
  assert.equal(ackFg2?.body?.tabId, newWebFgTab.id);
  assert.equal(ackFg2?.body?.result?.tabId, newWebFgTab.id);
  assert.equal(ackFg2?.body?.result?.url, "https://web-fg.example/two");

  // 4c. action:"new_tab" with explicit tabId:"fg-3" and empty URL -> creates blank foreground tab "fg-3" and returns tabId:"fg-3"
  await hw.wb.handleBrowserCommand({
    cmdId: "web_fg_blank_newtab",
    chatId: "chat_a",
    action: "new_tab",
    target: "foreground",
    tabId: "fg-3",
    params: {},
  });
  assert.equal(csw.activeTabId, "fg-3");
  const ackFg3 = hw.apiCalls.find((c) => c.url.endsWith("/browser/command-result") && c.body?.cmdId === "web_fg_blank_newtab");
  assert.equal(ackFg3?.body?.ok, true);
  assert.equal(ackFg3?.body?.tabId, "fg-3");
  assert.equal(ackFg3?.body?.result?.tabId, "fg-3");
});

test("Foreground tabs hydration & telemetry sync: restores fg-1~fg-4 on chat entry/SSE reconnect, supports activeForegroundTabId+foregroundNavState fallback, syncs nativeCurrentUrlByChat without reload, and keeps collapsed workbench/focused input intact", async () => {
  let tabsResp = {
    ok: true,
    tabs: [{ tabId: "bg-1", url: "https://bg.example/worker", title: "BG Worker", loading: false, active: true, updatedAt: 90 }],
    activeBackgroundTabId: "bg-1",
    foregroundTabs: [
      { tabId: "fg-1", url: "https://one.example/home", title: "Page One", loading: false, active: false, updatedAt: 100 },
      { tabId: "fg-2", url: "https://two.example/docs", title: "Page Two", loading: false, active: false, updatedAt: 101 },
      { tabId: "fg-3", url: "https://three.example/login", title: "Page Three", loading: false, active: true, updatedAt: 102 },
      { tabId: "fg-4", url: "https://four.example/app", title: "Page Four", loading: true, active: false, updatedAt: 103 },
    ],
    activeForegroundTabId: "fg-3",
    foregroundNavState: { url: "https://three.example/login", title: "Page Three", loading: false },
  };

  // 1. Entering chat_a hydrates fg-1~fg-4 + bg-1 passively without expanding collapsed workbench
  const h = createIsolationHarness({
    native: true,
    activeChatId: "chat_a",
    onApi(rec) {
      if (rec.method === "GET" && rec.url === "/api/chats/chat_a/browser/tabs") {
        return tabsResp;
      }
      if (rec.method === "GET" && rec.url === "/api/chats/chat_b/browser/tabs") {
        return {
          ok: true,
          tabs: [],
          activeBackgroundTabId: "",
          foregroundTabs: [],
          activeForegroundTabId: "fg-legacy-1",
          foregroundNavState: { url: "https://legacy.example/panel", title: "Legacy Panel", loading: false },
        };
      }
    },
  });

  // Wait for initial onWorkspaceRendered -> hydrateBackgroundTabsIfNeeded("chat_a") to finish
  await waitMs(20);

  const csA = h.wb._automation.getChatState("chat_a");
  assert.ok(csA, "hydration must initialize chat_a state when foregroundTabs are present");
  assert.equal(h.wb.isOpen("chat_a"), false, "passive hydration must NEVER expand a collapsed workbench");
  assert.equal(h.getSlotEl("chat_a"), null, "collapsed workbench must not mount DOM during passive hydration");

  const fgTabIds = Array.from(
    csA.tabs
      .filter((t) => t.kind === "browser" && !csA.browserTabs.get(t.id)?.boundBgTabId)
      .map((t) => t.id),
  );
  assert.deepEqual(fgTabIds, ["fg-1", "fg-2", "fg-3", "fg-4"], "all four foreground tabs must hydrate into tab bar without lone launcher residue");
  assert.equal(csA.tabs.some((t) => t.kind === "launcher"), false, "lone launcher must be replaced by hydrated foreground tabs");
  assert.equal(csA.activeTabId, "fg-3", "activeTabId must align to activeForegroundTabId when no content tab was active");
  assert.equal(csA.activeBrowserTabId, "fg-3", "activeBrowserTabId must align to activeForegroundTabId");
  assert.equal(csA.browserTabs.get("fg-4")?.loading, true);

  // nativeCurrentUrlByChat must be seeded for all 4 hydrated foreground tabs
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-1"), "https://one.example/home");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-2"), "https://two.example/docs");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-3"), "https://three.example/login");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-4"), "https://four.example/app");

  // Background tab bg-1 also coexists without hijacking any foreground tab
  const bgTab = csA.tabs.find((t) => csA.browserTabs.get(t.id)?.boundBgTabId === "bg-1");
  assert.ok(bgTab, "background tab bg-1 must coexist alongside hydrated foreground tabs");

  // 2. Expanding workbench reveals fg-3 and switching to fg-1 emits ZERO duplicate navigate commands
  h.nativeMessages.length = 0;
  h.wb.toggleForChat("chat_a");
  await waitMs(25);
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.equal(csA.activeTabId, "fg-3");
  assert.equal(
    h.nativeMessages.some((m) => m.action === "navigate"),
    false,
    "expanding workbench onto hydrated fg-3 must NOT emit duplicate navigate that reloads existing page/modals",
  );
  assert.equal(
    h.nativeMessages.some(
      (m) =>
        m.action === "syncBounds" &&
        m.visible === true &&
        m.displaySlot === "foreground" &&
        m.tabId === "fg-3" &&
        m.url === "https://three.example/login",
    ),
    true,
    "expanding workbench must syncBounds onto hydrated fg-3 directly",
  );

  // Clicking hydrated fg-1 tab also avoids duplicate navigate
  h.nativeMessages.length = 0;
  const tabsElA = h.getTabsEl("chat_a");
  tabsElA.querySelector('[data-wb-tab="fg-1"]').dispatchEvent({ type: "click", target: { closest: () => null } });
  await waitMs(25);
  assert.equal(csA.activeTabId, "fg-1");
  assert.equal(
    h.nativeMessages.some((m) => m.action === "navigate"),
    false,
    "switching to hydrated fg-1 must NOT emit duplicate navigate",
  );
  assert.equal(
    h.nativeMessages.some((m) => m.action === "syncBounds" && m.visible === true && m.tabId === "fg-1"),
    true,
  );

  // 3. SSE reconnect (force hydrate): gently updates existing tabs without stealing focus/user URL input, adds fg-5, and ignores boundBgTabId collision
  const fg1Pane = h.wb._automation.getBrowserTabPane("chat_a", "fg-1").paneEl;
  const fg1UrlInput = fg1Pane.querySelector("[data-wb-browser-url]");
  fg1UrlInput.value = "https://user-typing.example/draft";
  h.doc.activeElement = fg1UrlInput;

  tabsResp = {
    ok: true,
    tabs: [{ tabId: "bg-1", url: "https://bg.example/worker", title: "BG Worker", loading: false, active: true, updatedAt: 120 }],
    activeBackgroundTabId: "bg-1",
    foregroundTabs: [
      { tabId: "fg-1", url: "https://one.example/server-redirect", title: "Page One Updated", loading: false, active: false, updatedAt: 200 },
      { tabId: "fg-2", url: "https://two.example/docs-v2", title: "Page Two V2", loading: false, active: false, updatedAt: 201 },
      { tabId: "fg-5", url: "https://five.example/new", title: "Page Five", loading: false, active: true, updatedAt: 202 },
      // Deliberate collision against bg-mapped tab id must be ignored
      { tabId: bgTab.id, url: "https://clobber.example/nope", title: "Clobber", loading: false, active: false, updatedAt: 203 },
    ],
    activeForegroundTabId: "fg-5",
    foregroundNavState: { url: "https://five.example/new", title: "Page Five", loading: false },
  };

  h.wb.reconcileNativeBrowserActivity({ reason: "sse_reconnect" });
  await waitMs(25);

  assert.equal(csA.activeTabId, "fg-1", "SSE reconnect hydrate must NOT steal active tab from user");
  assert.equal(fg1UrlInput.value, "https://user-typing.example/draft", "focused URL input must NOT be reset during gentle update");
  assert.equal(csA.browserTabs.get("fg-1")?.url, "https://one.example/home", "URL of tab whose input is focused must not be clobbered");
  assert.equal(csA.browserTabs.get("fg-1")?.title, "Page One Updated", "title can still refresh gently");
  assert.equal(csA.browserTabs.get("fg-2")?.url, "https://two.example/docs-v2");
  assert.equal(csA.browserTabs.get("fg-2")?.title, "Page Two V2");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-2"), "https://two.example/docs-v2");
  assert.equal(csA.browserTabs.get("fg-5")?.url, "https://five.example/new");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-5"), "https://five.example/new");
  assert.equal(csA.browserTabs.get(bgTab.id)?.boundBgTabId, "bg-1", "boundBgTabId tab must never be clobbered by foregroundTabs snapshot");
  assert.notEqual(csA.browserTabs.get(bgTab.id)?.url, "https://clobber.example/nope");
  h.doc.activeElement = null;

  // 4. onBrowserTelemetryEvent with foregroundTabs updates existing title/URL and adds fg-6 without stealing active tab or opening collapsed chat
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    foregroundTabs: [
      { tabId: "fg-1", url: "https://one.example/after-blur", title: "After Blur", loading: false, active: false, updatedAt: 300 },
      { tabId: "fg-6", url: "https://six.example/telemetry", title: "Telemetry Tab", loading: false, active: true, updatedAt: 301 },
    ],
    activeForegroundTabId: "fg-6",
  });
  assert.equal(csA.activeTabId, "fg-1", "telemetry foregroundTabs sync must NEVER steal active tab");
  assert.equal(csA.browserTabs.get("fg-1")?.url, "https://one.example/after-blur");
  assert.equal(csA.browserTabs.get("fg-1")?.title, "After Blur");
  assert.equal(fg1UrlInput.value, "https://one.example/after-blur");
  assert.equal(csA.tabs.some((t) => t.id === "fg-6"), true);
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-6"), "https://six.example/telemetry");

  // Collapsed chat_c receiving telemetry foregroundTabs stays collapsed
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_c",
    foregroundTabs: [{ tabId: "fg-c-1", url: "https://c.example/live", title: "C Live", loading: false, active: true, updatedAt: 305 }],
    activeForegroundTabId: "fg-c-1",
  });
  assert.equal(h.wb.isOpen("chat_c"), false, "telemetry foregroundTabs must NEVER open a collapsed chat workbench");
  assert.equal(h.wb._automation.getChatState("chat_c")?.tabs.some((t) => t.id === "fg-c-1"), true);
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_c", "fg-c-1"), "https://c.example/live");

  // 5. Fallback hydration when foregroundTabs is empty but activeForegroundTabId + foregroundNavState.url exist (chat_b)
  await h.wb._automation.hydrateBackgroundTabsIfNeeded("chat_b", { force: true });
  const csB = h.wb._automation.getChatState("chat_b");
  assert.ok(csB);
  assert.equal(h.wb.isOpen("chat_b"), false);
  assert.equal(csB.activeTabId, "fg-legacy-1");
  assert.equal(csB.activeBrowserTabId, "fg-legacy-1");
  assert.equal(csB.browserTabs.get("fg-legacy-1")?.url, "https://legacy.example/panel");
  assert.equal(csB.browserTabs.get("fg-legacy-1")?.title, "Legacy Panel");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_b", "fg-legacy-1"), "https://legacy.example/panel");
});

test("Non-current chat foreground bringToFront sets cs.open = true without disturbing current view and reveals target foreground tab immediately upon switching back", async () => {
  const h = createIsolationHarness({ native: true, activeChatId: "chat_a" });

  // Open chat_a on its own browser page first
  h.wb.openTab("chat_a", { kind: "browser", url: "https://chat-a.example/work", title: "Chat A Work" });
  await waitMs(25);
  assert.equal(h.wb.isOpen("chat_a"), true);
  assert.equal(h.wb.isOpen("chat_b"), false);
  h.nativeMessages.length = 0;

  // Non-current chat_b receives foreground bringToFront (start -> end) while user stays on chat_a
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "foreign_btf_1",
    chatId: "chat_b",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-b-qr",
    url: "https://sso.example/qr",
    title: "SSO QR",
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "foreign_btf_1",
    chatId: "chat_b",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-b-qr",
    activeForegroundTabId: "fg-b-qr",
    ok: true,
    url: "https://sso.example/qr-ready",
    title: "SSO 扫码确认",
    loading: false,
    foregroundTabs: [
      { tabId: "fg-b-0", url: "https://sso.example/home", title: "SSO Home", loading: false, active: false, updatedAt: 100 },
      { tabId: "fg-b-qr", url: "https://sso.example/qr-ready", title: "SSO 扫码确认", loading: false, active: true, updatedAt: 101 },
    ],
  });

  // chat_b records cs.open = true and activeTabId = fg-b-qr, WITHOUT disturbing chat_a DOM or native browser
  const csB = h.wb._automation.getChatState("chat_b");
  assert.equal(csB?.open, true, "non-current chat bringToFront must persist cs.open = true");
  assert.equal(h.wb.isOpen("chat_b"), true);
  assert.equal(csB?.activeTabId, "fg-b-qr");
  assert.equal(csB?.activeBrowserTabId, "fg-b-qr");
  assert.equal(csB?.tabs.some((t) => t.id === "fg-b-0"), true, "companion foregroundTabs in end payload should also hydrate into tab bar");
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_b", "fg-b-qr"), "https://sso.example/qr-ready");
  assert.equal(h.getSlotEl("chat_b"), null, "must NOT mount DOM for non-current chat_b while viewing chat_a");
  assert.equal(h.getSlotEl("chat_a")?.classList.contains("hidden"), false, "chat_a workbench slot must stay visible");
  assert.equal(
    h.nativeMessages.some((m) => m.chatId === "chat_b" && m.visible === true),
    false,
    "must NOT emit visible native syncBounds for foreign chat_b while viewing chat_a",
  );

  // Also verify bringToFront while viewing a non-chat page (e.g. inbox) sets cs.open = true on chat_c
  h.bridge.state.activeView = { kind: "inbox", id: "" };
  h.wb.onWorkspaceRendered();
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "inbox_btf_c",
    chatId: "chat_c",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-c-auth",
    activeForegroundTabId: "fg-c-auth",
    ok: true,
    url: "https://auth.c.example/verify",
    title: "C Verify",
    loading: false,
  });
  assert.equal(h.wb.isOpen("chat_c"), true, "bringToFront while on non-chat view must still record cs.open = true");
  assert.equal(h.workbenchPane.classList.contains("hidden"), true, "workbenchPane must remain hidden on non-chat view");

  // Switching into chat_b auto-expands workbench directly onto fg-b-qr with zero redundant navigate
  h.nativeMessages.length = 0;
  h.switchChat("chat_b");
  await waitMs(25);

  assert.equal(h.workbenchPane.classList.contains("hidden"), false, "switching back to chat_b must reveal workbench automatically");
  assert.equal(h.getSlotEl("chat_b")?.classList.contains("hidden"), false);
  assert.equal(csB.activeTabId, "fg-b-qr");
  assert.equal(
    h.nativeMessages.some((m) => m.chatId === "chat_b" && m.action === "navigate"),
    false,
    "switching back to chat_b must NOT emit redundant navigate over already-loaded fg-b-qr",
  );
  assert.equal(
    h.nativeMessages.some(
      (m) =>
        m.chatId === "chat_b" &&
        m.action === "syncBounds" &&
        m.visible === true &&
        m.displaySlot === "foreground" &&
        m.tabId === "fg-b-qr" &&
        m.url === "https://sso.example/qr-ready",
    ),
    true,
    "switching back to chat_b must reveal fg-b-qr via syncBounds immediately",
  );
});

test("Closing foreground browser tab sends DELETE ?target=foreground and blocks concurrent hydrate/telemetry resurrection while keeping bg-mapped/fromServer behavior isolated", async () => {
  let resolveDeferredHydrate = null;
  let deferNextTabsFetch = false;
  let serverTabsPayload = {
    ok: true,
    tabs: [{ tabId: "bg-1", url: "https://bg.example/1", title: "BG 1", loading: false, active: true, updatedAt: 100 }],
    activeBackgroundTabId: "bg-1",
    foregroundTabs: [
      { tabId: "fg-1", url: "https://fg.example/1", title: "FG 1", loading: false, active: false, updatedAt: 100 },
      { tabId: "fg-2", url: "https://fg.example/2", title: "FG 2", loading: false, active: true, updatedAt: 101 },
      { tabId: "fg-3", url: "https://fg.example/3", title: "FG 3", loading: false, active: false, updatedAt: 102 },
    ],
    activeForegroundTabId: "fg-2",
    foregroundNavState: { url: "https://fg.example/2", title: "FG 2", loading: false },
  };

  const h = createIsolationHarness({
    native: true,
    activeChatId: "chat_a",
    onApi(rec) {
      if (rec.method === "GET" && rec.url === "/api/chats/chat_a/browser/tabs") {
        if (deferNextTabsFetch) {
          deferNextTabsFetch = false;
          return new Promise((resolve) => {
            resolveDeferredHydrate = () => resolve(serverTabsPayload);
          });
        }
        return serverTabsPayload;
      }
      if (rec.method === "DELETE" && rec.url.includes("/api/chats/chat_a/browser/tabs/")) {
        return { ok: true };
      }
    },
  });

  // Initial hydrate restores fg-1, fg-2, fg-3 + bg-1
  await waitMs(20);
  const cs = h.wb._automation.getChatState("chat_a");
  assert.equal(cs.tabs.some((t) => t.id === "fg-2"), true);
  const bgTab = cs.tabs.find((t) => cs.browserTabs.get(t.id)?.boundBgTabId === "bg-1");
  assert.ok(bgTab);

  // Start a concurrent force hydrate BEFORE closing fg-2
  deferNextTabsFetch = true;
  const inflightHydrateP = h.wb._automation.hydrateBackgroundTabsIfNeeded("chat_a", { force: true });
  assert.ok(resolveDeferredHydrate, "concurrent hydrate request should be in flight");

  // User closes foreground tab fg-2 -> must send DELETE ?target=foreground and record tombstone
  h.apiCalls.length = 0;
  h.wb._automation.closeTab("chat_a", "fg-2");

  const delFg2 = h.apiCalls.find(
    (c) => c.method === "DELETE" && c.url === "/api/chats/chat_a/browser/tabs/fg-2?target=foreground",
  );
  assert.ok(delFg2, "closing non-bg foreground browser tab must call DELETE .../browser/tabs/fg-2?target=foreground");
  assert.equal(cs.tabs.some((t) => t.id === "fg-2"), false);
  assert.equal(cs.browserShared.closedFgTabIds?.has("fg-2"), true);

  // Resolve the stale concurrent hydrate that still contains fg-2 (even as activeForegroundTabId) -> fg-2 MUST NOT resurrect
  resolveDeferredHydrate();
  await inflightHydrateP;
  assert.equal(cs.tabs.some((t) => t.id === "fg-2"), false, "in-flight concurrent hydrate must NOT resurrect just-closed fg-2");
  assert.notEqual(cs.activeTabId, "fg-2");

  // Immediate follow-up force hydrate & telemetry event still containing fg-2 must also NOT resurrect fg-2
  await h.wb._automation.hydrateBackgroundTabsIfNeeded("chat_a", { force: true });
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    foregroundTabs: serverTabsPayload.foregroundTabs,
    activeForegroundTabId: "fg-2",
  });
  assert.equal(cs.tabs.some((t) => t.id === "fg-2"), false, "short-lived closedFgTabIds tombstone must block stale hydrate/telemetry resurrection");

  // Closing with fromServer: true must NOT call DELETE
  h.apiCalls.length = 0;
  h.wb._automation.closeTab("chat_a", "fg-3", { fromServer: true });
  assert.equal(
    h.apiCalls.some((c) => c.method === "DELETE" && c.url.includes("fg-3")),
    false,
    "closeTab with fromServer:true must not echo DELETE back to server",
  );

  // Closing a boundBgTabId tab must continue sending ?skipDispatch=1 and NEVER ?target=foreground
  h.apiCalls.length = 0;
  h.wb._automation.closeTab("chat_a", bgTab.id);
  assert.equal(
    h.apiCalls.some((c) => c.method === "DELETE" && c.url === "/api/chats/chat_a/browser/tabs/bg-1?skipDispatch=1"),
    true,
    "closing bg-mapped tab must keep ?skipDispatch=1 endpoint",
  );
  assert.equal(
    h.apiCalls.some((c) => c.method === "DELETE" && c.url.includes("target=foreground")),
    false,
    "closing bg-mapped tab must NOT send target=foreground",
  );

  // Explicit agent bringToFront reopening fg-2 clears tombstone and recreates fg-2 cleanly
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "reopen_fg2",
    chatId: "chat_a",
    action: "navigate",
    target: "foreground",
    bringToFront: true,
    tabId: "fg-2",
    activeForegroundTabId: "fg-2",
    ok: true,
    url: "https://fg.example/2-reopened",
    title: "FG 2 Reopened",
    loading: false,
  });
  assert.equal(cs.tabs.some((t) => t.id === "fg-2"), true, "explicit bringToFront reopen must clear tombstone and create fg-2");
  assert.equal(cs.browserShared.closedFgTabIds.has("fg-2"), false);
  assert.equal(cs.browserTabs.get("fg-2")?.url, "https://fg.example/2-reopened");
});

test("P1-F1: server-broadcast foreground closedTabId and evictedForegroundTabIds clean up zombie tabs across clients (including last tab with foregroundTabs:[]), emit closeBrowserTab without DELETE echo, and isolate background/boundBgTabId", async () => {
  // ---- 1. Cross-client foreground close via browser_telemetry (non-last tab + last tab with foregroundTabs:[]) ----
  let hydrateFgSnapshot = [
    { tabId: "fg-1", url: "https://fg.example/1", title: "FG 1", loading: false, active: false, updatedAt: 100 },
    { tabId: "fg-2", url: "https://fg.example/2", title: "FG 2", loading: false, active: true, updatedAt: 101 },
  ];
  const h = createIsolationHarness({
    native: true,
    activeChatId: "chat_a",
    onApi(rec) {
      if (rec.method === "GET" && rec.url === "/api/chats/chat_a/browser/tabs") {
        return {
          ok: true,
          tabs: [],
          activeBackgroundTabId: "",
          foregroundTabs: hydrateFgSnapshot,
          activeForegroundTabId: "fg-2",
          foregroundNavState: { url: "https://fg.example/2", title: "FG 2", loading: false },
        };
      }
      if (rec.method === "GET" && rec.url === "/api/chats/chat_b/browser/tabs") {
        return {
          ok: true,
          tabs: [],
          activeBackgroundTabId: "",
          foregroundTabs: [{ tabId: "fg-solo", url: "https://solo.example/page", title: "Solo", loading: false, active: true, updatedAt: 100 }],
          activeForegroundTabId: "fg-solo",
          foregroundNavState: { url: "https://solo.example/page", title: "Solo", loading: false },
        };
      }
    },
  });

  await waitMs(20);
  h.wb.toggleForChat("chat_a");
  await waitMs(20);
  const csA = h.wb._automation.getChatState("chat_a");
  assert.equal(csA.activeTabId, "fg-2");
  assert.equal(csA.tabs.some((t) => t.id === "fg-2"), true);

  // Client A closes fg-2 -> server broadcasts browser_telemetry(source:"foreground", closedTabId:"fg-2", foregroundTabs:[fg-1])
  h.apiCalls.length = 0;
  h.nativeMessages.length = 0;
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    source: "foreground",
    tabId: "fg-2",
    closedTabId: "fg-2",
    activeForegroundTabId: "fg-1",
    foregroundTabs: [{ tabId: "fg-1", url: "https://fg.example/1", title: "FG 1 Updated", loading: false, active: true, updatedAt: 200 }],
  });
  await waitMs(20);

  assert.equal(csA.tabs.some((t) => t.id === "fg-2"), false, "client B must remove fg-2 on foreground browser_telemetry closedTabId");
  assert.equal(csA.browserTabs.has("fg-2"), false);
  assert.equal(h.wb._automation.getNativeCurrentUrl("chat_a", "fg-2"), null);
  assert.equal(csA.browserShared.closedFgTabIds?.has("fg-2"), true, "must mark closedFgTabIds before closing to block stale hydrate");
  assert.equal(csA.activeTabId, "fg-1", "closing active fg-2 must switch cleanly to remaining fg-1");
  assert.equal(csA.browserTabs.get("fg-1")?.title, "FG 1 Updated");
  assert.equal(
    h.nativeMessages.some((m) => m.action === "closeBrowserTab" && m.chatId === "chat_a" && m.tabId === "fg-2"),
    true,
    "native client B must emit closeBrowserTab to tear down fg-2 WKWebView",
  );
  assert.equal(
    h.apiCalls.some((c) => c.method === "DELETE"),
    false,
    "server-originated foreground close must use fromServer:true and NEVER echo DELETE",
  );

  // Stale concurrent hydrate still carrying fg-2 must NOT resurrect fg-2
  await h.wb._automation.hydrateBackgroundTabsIfNeeded("chat_a", { force: true });
  assert.equal(csA.tabs.some((t) => t.id === "fg-2"), false, "stale hydrate must not resurrect server-closed fg-2");

  // ---- 2. Closing the LAST foreground tab (foregroundTabs: []) must STILL clean up and collapse ----
  h.switchChat("chat_b");
  await waitMs(20);
  h.wb.toggleForChat("chat_b");
  await waitMs(20);
  const csB = h.wb._automation.getChatState("chat_b");
  assert.equal(h.wb.isOpen("chat_b"), true);
  assert.equal(csB.tabs.length, 1);
  assert.equal(csB.tabs[0].id, "fg-solo");

  h.apiCalls.length = 0;
  h.nativeMessages.length = 0;
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_b",
    source: "foreground",
    tabId: "fg-solo",
    closedTabId: "fg-solo",
    activeForegroundTabId: "",
    foregroundTabs: [],
  });
  await waitMs(20);

  assert.equal(csB.tabs.length, 0, "closing last foreground tab with foregroundTabs:[] must still remove zombie tab");
  assert.equal(h.wb.isOpen("chat_b"), false, "closing last tab must collapse workbench cleanly");
  assert.equal(csB.browserShared.closedFgTabIds?.has("fg-solo"), true);
  assert.equal(
    h.nativeMessages.some((m) => m.action === "closeBrowserTab" && m.chatId === "chat_b" && m.tabId === "fg-solo"),
    true,
    "closing last foreground tab must destroy native WKWebView via closeBrowserTab",
  );
  assert.equal(
    h.apiCalls.some((c) => c.method === "DELETE"),
    false,
    "server-broadcast last-tab close must NOT echo DELETE",
  );
  // Stale hydrate must not resurrect fg-solo
  await h.wb._automation.hydrateBackgroundTabsIfNeeded("chat_b", { force: true });
  assert.equal(csB.tabs.some((t) => t.id === "fg-solo"), false);

  // ---- 3. evictedForegroundTabIds (telemetry & native activity start/end) + browser_native_activity foreground close_tab ----
  h.switchChat("chat_a");
  await waitMs(20);
  // Seed fg-ev1, fg-ev2, fg-act-close + a boundBgTabId mirror bg-1
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    source: "foreground",
    foregroundTabs: [
      { tabId: "fg-ev1", url: "https://ev.example/1", title: "EV 1", loading: false, active: false, updatedAt: 210 },
      { tabId: "fg-ev2", url: "https://ev.example/2", title: "EV 2", loading: false, active: false, updatedAt: 211 },
      { tabId: "fg-act-close", url: "https://ev.example/close", title: "Act Close", loading: false, active: false, updatedAt: 212 },
    ],
    activeForegroundTabId: "fg-1",
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1f1_seed_bg",
    chatId: "chat_a",
    action: "navigate",
    target: "background",
    tabId: "bg-1",
    ok: true,
    url: "https://bg.example/protected",
    title: "BG Protected",
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://bg.example/protected", title: "BG Protected", active: true, updatedAt: 215 }],
  });
  const bgTab = csA.tabs.find((t) => csA.browserTabs.get(t.id)?.boundBgTabId === "bg-1");
  assert.ok(bgTab);
  assert.equal(csA.tabs.some((t) => t.id === "fg-ev1"), true);
  assert.equal(csA.tabs.some((t) => t.id === "fg-ev2"), true);
  assert.equal(csA.tabs.some((t) => t.id === "fg-act-close"), true);

  // 3a. browser_telemetry evictedForegroundTabIds removes fg-ev1, ignores boundBgTabId collision, never echoes DELETE
  h.apiCalls.length = 0;
  h.nativeMessages.length = 0;
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    source: "foreground",
    evictedForegroundTabIds: ["fg-ev1", bgTab.id],
    foregroundTabs: [
      { tabId: "fg-1", url: "https://fg.example/1", title: "FG 1 Updated", loading: false, active: true, updatedAt: 220 },
      { tabId: "fg-ev2", url: "https://ev.example/2", title: "EV 2", loading: false, active: false, updatedAt: 211 },
      { tabId: "fg-act-close", url: "https://ev.example/close", title: "Act Close", loading: false, active: false, updatedAt: 212 },
    ],
    activeForegroundTabId: "fg-1",
  });
  assert.equal(csA.tabs.some((t) => t.id === "fg-ev1"), false, "telemetry evictedForegroundTabIds must close fg-ev1");
  assert.equal(csA.browserShared.closedFgTabIds?.has("fg-ev1"), true);
  assert.equal(
    h.nativeMessages.some((m) => m.action === "closeBrowserTab" && m.tabId === "fg-ev1"),
    true,
  );
  assert.equal(csA.tabs.some((t) => t.id === bgTab.id), true, "evictedForegroundTabIds must NEVER close a boundBgTabId tab");
  assert.equal(csA.browserShared.closedFgTabIds?.has(bgTab.id), false);
  assert.equal(h.apiCalls.some((c) => c.method === "DELETE"), false);

  // 3b. browser_native_activity start+end with evictedForegroundTabIds removes fg-ev2 once (idempotent on end)
  h.nativeMessages.length = 0;
  h.wb.onNativeBrowserActivityEvent({
    phase: "start",
    cmdId: "p1f1_evict_cmd",
    chatId: "chat_a",
    action: "new_tab",
    target: "foreground",
    tabId: "fg-new",
    url: "https://ev.example/new",
    evictedForegroundTabIds: ["fg-ev2"],
  });
  assert.equal(csA.tabs.some((t) => t.id === "fg-ev2"), false, "native activity start evictedForegroundTabIds must close fg-ev2");
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "closeBrowserTab" && m.tabId === "fg-ev2").length,
    1,
  );
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1f1_evict_cmd",
    chatId: "chat_a",
    action: "new_tab",
    target: "foreground",
    tabId: "fg-new",
    activeForegroundTabId: "fg-new",
    ok: true,
    url: "https://ev.example/new",
    title: "New FG",
    loading: false,
    evictedForegroundTabIds: ["fg-ev2"],
    foregroundTabs: [
      { tabId: "fg-1", url: "https://fg.example/1", title: "FG 1 Updated", loading: false, active: false, updatedAt: 220 },
      { tabId: "fg-act-close", url: "https://ev.example/close", title: "Act Close", loading: false, active: false, updatedAt: 212 },
      { tabId: "fg-new", url: "https://ev.example/new", title: "New FG", loading: false, active: true, updatedAt: 230 },
    ],
  });
  assert.equal(
    h.nativeMessages.filter((m) => m.action === "closeBrowserTab" && m.tabId === "fg-ev2").length,
    1,
    "re-seeing already-removed fg-ev2 on end must be idempotent without duplicate closeBrowserTab",
  );

  // 3c. browser_native_activity target:"foreground" action:"close_tab" closes fg-act-close cleanly (even with remaining tab url in payload)
  h.apiCalls.length = 0;
  h.nativeMessages.length = 0;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1f1_fg_close_tab",
    chatId: "chat_a",
    action: "close_tab",
    target: "foreground",
    tabId: "fg-act-close",
    closedTabId: "fg-act-close",
    ok: true,
    url: "https://fg.example/1",
    title: "FG 1 Updated",
    activeForegroundTabId: "fg-1",
    foregroundTabs: [
      { tabId: "fg-1", url: "https://fg.example/1", title: "FG 1 Updated", loading: false, active: true, updatedAt: 240 },
      { tabId: "fg-new", url: "https://ev.example/new", title: "New FG", loading: false, active: false, updatedAt: 230 },
    ],
  });
  assert.equal(csA.tabs.some((t) => t.id === "fg-act-close"), false, "foreground activity action:close_tab must close fg-act-close");
  assert.equal(csA.browserShared.closedFgTabIds?.has("fg-act-close"), true);
  assert.equal(
    h.nativeMessages.some((m) => m.action === "closeBrowserTab" && m.tabId === "fg-act-close"),
    true,
  );
  assert.equal(h.apiCalls.some((c) => c.method === "DELETE"), false);

  // Also verify action:"close_tab" with foregroundTabs:[] and omitted closedTabId falls back to tabId on chat_c
  h.switchChat("chat_c");
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_c",
    source: "foreground",
    foregroundTabs: [{ tabId: "fg-c-only", url: "https://c-only.example/", title: "C Only", loading: false, active: true, updatedAt: 245 }],
    activeForegroundTabId: "fg-c-only",
  });
  h.wb.toggleForChat("chat_c");
  await waitMs(20);
  const csC = h.wb._automation.getChatState("chat_c");
  assert.equal(csC.tabs.some((t) => t.id === "fg-c-only"), true);
  h.nativeMessages.length = 0;
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1f1_fg_close_last_c",
    chatId: "chat_c",
    action: "close_tab",
    target: "foreground",
    tabId: "fg-c-only",
    ok: true,
    url: "",
    activeForegroundTabId: "",
    foregroundTabs: [],
  });
  assert.equal(csC.tabs.length, 0, "foreground activity close_tab with foregroundTabs:[] must close last foreground tab");
  assert.equal(h.wb.isOpen("chat_c"), false);
  assert.equal(
    h.nativeMessages.some((m) => m.action === "closeBrowserTab" && m.chatId === "chat_c" && m.tabId === "fg-c-only"),
    true,
  );

  // ---- 4. Strict scope isolation: background closedTabId NEVER closes foreground tab, and foreground close NEVER closes boundBgTabId ----
  h.switchChat("chat_a");
  await waitMs(20);
  assert.equal(csA.tabs.some((t) => t.id === "fg-1"), true);
  assert.equal(csA.tabs.some((t) => t.id === bgTab.id), true);
  h.nativeMessages.length = 0;

  // 4a. browser_telemetry with source:"background" (and empty source) + closedTabId:"fg-1" must NEVER close foreground fg-1
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    source: "background",
    closedTabId: "fg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://bg.example/protected", title: "BG Protected", active: true, updatedAt: 250 }],
  });
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    closedTabId: "fg-1",
  });
  assert.equal(csA.tabs.some((t) => t.id === "fg-1"), true, "non-foreground telemetry closedTabId must NEVER close foreground tab fg-1");
  assert.equal(csA.browserShared.closedFgTabIds?.has("fg-1"), false);

  // 4b. browser_native_activity with target:"background" + action:"close_tab" + closedTabId:"fg-1" must NEVER close foreground fg-1
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1f1_bg_scope_guard",
    chatId: "chat_a",
    action: "close_tab",
    target: "background",
    tabId: "fg-1",
    closedTabId: "fg-1",
    ok: true,
    activeBackgroundTabId: "bg-1",
    backgroundTabs: [{ tabId: "bg-1", url: "https://bg.example/protected", title: "BG Protected", active: true, updatedAt: 255 }],
  });
  assert.equal(csA.tabs.some((t) => t.id === "fg-1"), true, "background native activity closedTabId must NEVER close foreground tab fg-1");
  assert.equal(csA.browserShared.closedFgTabIds?.has("fg-1"), false);

  // 4c. Foreground telemetry/activity closedTabId targeting a boundBgTabId tab must NEVER close it
  h.wb.onBrowserTelemetryEvent({
    chatId: "chat_a",
    source: "foreground",
    closedTabId: bgTab.id,
    foregroundTabs: [],
  });
  h.wb.onNativeBrowserActivityEvent({
    phase: "end",
    cmdId: "p1f1_fg_vs_bg_guard",
    chatId: "chat_a",
    action: "close_tab",
    target: "foreground",
    tabId: bgTab.id,
    closedTabId: bgTab.id,
    ok: true,
    foregroundTabs: [],
  });
  assert.equal(csA.tabs.some((t) => t.id === bgTab.id), true, "foreground close events must NEVER close a boundBgTabId tab");
  assert.equal(csA.browserTabs.get(bgTab.id)?.boundBgTabId, "bg-1");
  assert.equal(csA.browserShared.closedFgTabIds?.has(bgTab.id), false);
  assert.equal(
    h.nativeMessages.some((m) => m.action === "closeBrowserTab" && (m.tabId === "fg-1" || m.tabId === bgTab.id)),
    false,
  );
});

test("Overlay intersection helpers handle margin, invalid viewport, missing rect, collapsed elements, and multi-element queries", () => {
  const h = createIsolationHarness({ activeChatId: "chat_a" });
  const { rectsIntersectWithMargin, hasIntersectingElement } = h.wb._test;
  const vp = { left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 };

  // Margin boundary checks (default margin = 4)
  assert.equal(rectsIntersectWithMargin({ left: 120, top: 400, width: 300, height: 220 }, vp, 4), false);
  assert.equal(rectsIntersectWithMargin({ left: 516, top: 400, width: 300, height: 220 }, vp, 4), false); // right=816 === 820-4
  assert.equal(rectsIntersectWithMargin({ left: 517, top: 400, width: 300, height: 220 }, vp, 4), true); // right=817 > 820-4
  assert.equal(rectsIntersectWithMargin({ left: 800, top: 400, width: 100, height: 220 }, vp, 4), true); // overlapping
  assert.equal(rectsIntersectWithMargin({ left: 820, top: 96, width: 0, height: 100 }, vp, 4), false);
  assert.equal(rectsIntersectWithMargin({ left: 820, top: 96, width: 100, height: 100, right: null, bottom: null }, vp, 4), true);

  // hasIntersectingElement behavior
  assert.equal(hasIntersectingElement([], vp), false);
  assert.equal(hasIntersectingElement([{}], null), true, "invalid viewportRect falls back conservatively");
  assert.equal(hasIntersectingElement([{}], { left: 0, top: 0, width: 0, height: 0 }), true, "zero viewportRect falls back conservatively");
  assert.equal(hasIntersectingElement([{}], vp), true, "missing getBoundingClientRect falls back conservatively");
  assert.equal(
    hasIntersectingElement(
      [{ getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) }],
      vp,
    ),
    false,
    "collapsed 0x0 element must be skipped",
  );
  assert.equal(
    hasIntersectingElement(
      [
        { getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) },
        { getBoundingClientRect: () => ({ left: 80, top: 200, width: 260, height: 200 }) },
        { getBoundingClientRect: () => ({ left: 810, top: 150, width: 200, height: 180 }) },
      ],
      vp,
    ),
    true,
    "must inspect all matching elements and return true if a later element intersects",
  );
});

test("Non-overlapping left popovers keep right native browser visible while intersecting/fullscreen overlays trigger overlay hide, freeze frame, and late-frame rejection", async () => {
  const rectByEl = new WeakMap();
  const h = createIsolationHarness({
    activeChatId: "chat_a",
    getViewportRect: () => ({ left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 }),
  });

  const makeOverlay = (tag, { id = "", className = "", attr = "", rect = null } = {}) => {
    const el = h.doc.createElement(tag);
    if (id) el.id = id;
    if (className) el.className = className;
    if (attr) el.setAttribute(attr, "");
    if (rect) {
      el.getBoundingClientRect = () => {
        let cur = el;
        while (cur) {
          if (cur.classList?.contains?.("hidden")) return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
          cur = cur.parentNode;
        }
        return rectByEl.get(el) || rect;
      };
      rectByEl.set(el, rect);
    }
    el.classList.add("hidden");
    h.doc.body.appendChild(el);
    return el;
  };

  h.wb.openTab("chat_a", { kind: "browser", url: "https://overlay-test.example/home", title: "Overlay" });
  await waitMs(25);
  const bt = h.wb._automation.getBrowserTabState("chat_a");
  assert.ok(bt?.tabId);
  assert.ok(h.wb.getNativeBrowserBounds(), "native browser should start visible");

  // 1. Every left-side non-overlapping local popover keeps visible: true and emits ZERO visible: false
  const leftRect = { left: 140, top: 520, width: 320, height: 220, right: 460, bottom: 740 };
  const localOverlays = [
    makeOverlay("div", { attr: "data-t3-popover", rect: leftRect }),
    makeOverlay("div", { attr: "data-slash-popover", rect: leftRect }),
    makeOverlay("div", { attr: "data-mention-popover", rect: leftRect }),
    makeOverlay("div", { className: "popover-menu", rect: leftRect }),
    makeOverlay("div", { attr: "data-queue-popover", rect: leftRect }),
  ];

  const startIdx = h.nativeMessages.length;
  for (const ov of localOverlays) {
    ov.classList.remove("hidden");
    h.wb.syncNativeBrowserBounds({ force: false });
    assert.ok(h.wb.getNativeBrowserBounds(), `non-overlapping popover must keep native browser visible (${ov.className})`);
    ov.classList.add("hidden");
    h.wb.syncNativeBrowserBounds({ force: false });
  }
  const leftHideMsgs = h.nativeMessages.slice(startIdx).filter((m) => m.action === "syncBounds" && m.visible === false);
  assert.equal(leftHideMsgs.length, 0, "left non-overlapping popovers must NEVER send visible: false");

  // 2. Intersecting [data-t3-popover] triggers overlay hide with captureFreezeFrame: true and calm static label
  const crossingPop = localOverlays[0];
  rectByEl.set(crossingPop, { left: 640, top: 500, width: 260, height: 200, right: 900, bottom: 700 });
  const beforeCross = h.nativeMessages.length;
  crossingPop.classList.remove("hidden");
  h.wb.syncNativeBrowserBounds();
  const crossHide = h.nativeMessages.slice(beforeCross).find((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(crossHide, "intersecting [data-t3-popover] must hide native browser");
  assert.equal(crossHide.hideReason, "overlay");
  assert.equal(crossHide.captureFreezeFrame, true);
  assert.equal(crossHide.displaySlot, "foreground");
  assert.equal(crossHide.slot, "foreground");
  assert.equal(crossHide.url, "https://overlay-test.example/home");
  assert.equal(bt.nativeHideReason, "overlay");

  const slotEl = h.getSlotEl("chat_a");
  const placeholder = slotEl.querySelector("[data-wb-native-placeholder]");
  const freezeImg = slotEl.querySelector("[data-wb-freeze-img]");
  const label = slotEl.querySelector("[data-wb-native-stage-label]");
  assert.equal(label.textContent, "弹层展开中，浏览器视图已暂时避让");
  assert.equal(label.textContent.includes("原生浏览器视口同步中"), false);
  assert.equal(label.classList.contains("shimmer-text"), false);
  assert.equal(freezeImg.classList.contains("hidden"), true);
  assert.equal(placeholder.classList.contains("has-freeze-frame"), false);

  // Invalid or wrong-slot freezeFrame events are ignored
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: bt.tabId,
    displaySlot: "foreground",
    url: "https://overlay-test.example/home",
    dataUrl: "https://not-a-data-url.example/x.png",
  });
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: bt.tabId,
    displaySlot: "background",
    url: "https://overlay-test.example/home",
    dataUrl: "data:image/png;base64,WRONGSLOT",
  });
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: bt.tabId,
    displaySlot: "foreground",
    url: "https://other.example/stale",
    dataUrl: "data:image/png;base64,STALEURL",
  });
  assert.equal(bt.freezeFrame, null);
  assert.equal(freezeImg.classList.contains("hidden"), true);

  // Valid freezeFrame displays image and hides label
  const dataUrl1 = "data:image/png;base64,FREEZEFRAME1";
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: bt.tabId,
    displaySlot: "foreground",
    url: "https://overlay-test.example/home",
    dataUrl: dataUrl1,
    width: 520,
    height: 680,
  });
  assert.equal(freezeImg.getAttribute("src"), dataUrl1);
  assert.equal(freezeImg.classList.contains("hidden"), false);
  assert.equal(label.classList.contains("hidden"), true);
  assert.equal(placeholder.classList.contains("has-freeze-frame"), true);

  // Closing popover restores visible: true, clears freezeFrame, and resets syncing label
  const beforeRestore = h.nativeMessages.length;
  crossingPop.classList.add("hidden");
  h.wb.syncNativeBrowserBounds();
  const restoreMsg = h.nativeMessages.slice(beforeRestore).find((m) => m.action === "syncBounds" && m.visible === true);
  assert.ok(restoreMsg, "closing popover must restore visible: true");
  assert.equal(bt.nativeHideReason, "");
  assert.equal(bt.freezeFrame, null);
  assert.equal(freezeImg.classList.contains("hidden"), true);
  assert.equal(placeholder.classList.contains("has-freeze-frame"), false);
  assert.equal(label.classList.contains("hidden"), false);
  assert.equal(label.classList.contains("shimmer-text"), true);
  assert.equal(label.textContent, "原生浏览器视口同步中 (https://overlay-test.example/home)");

  // Late freezeFrame arriving after visible: true must be discarded
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: bt.tabId,
    displaySlot: "foreground",
    url: "https://overlay-test.example/home",
    dataUrl: "data:image/png;base64,LATEFRAME",
  });
  assert.equal(bt.freezeFrame, null);
  assert.equal(freezeImg.classList.contains("hidden"), true);

  // 3. Intersecting .wb-browser-dropdown triggers overlay hide
  const drop = slotEl.querySelector("[data-wb-url-dropdown]");
  drop.getBoundingClientRect = () => ({ left: 840, top: 82, width: 320, height: 180, right: 1160, bottom: 262 });
  const beforeDrop = h.nativeMessages.length;
  drop.classList.remove("hidden");
  h.wb.syncNativeBrowserBounds();
  const dropHide = h.nativeMessages.slice(beforeDrop).find((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(dropHide);
  assert.equal(dropHide.hideReason, "overlay");
  assert.equal(dropHide.captureFreezeFrame, true);
  drop.classList.add("hidden");
  h.wb.syncNativeBrowserBounds();

  // 4. Fullscreen overlays (.modal-backdrop, .cref-modal-backdrop, #t3ImageLightbox) always block even with offscreen/empty rect
  const fullscreenEls = [
    makeOverlay("div", { className: "modal-backdrop", rect: { left: 0, top: 0, width: 10, height: 10 } }),
    makeOverlay("div", { className: "cref-modal-backdrop", rect: { left: 0, top: 0, width: 10, height: 10 } }),
    makeOverlay("div", { id: "t3ImageLightbox", rect: { left: 0, top: 0, width: 10, height: 10 } }),
  ];
  for (const fsEl of fullscreenEls) {
    const idx = h.nativeMessages.length;
    fsEl.classList.remove("hidden");
    h.wb.syncNativeBrowserBounds();
    const hideMsg = h.nativeMessages.slice(idx).find((m) => m.action === "syncBounds" && m.visible === false);
    assert.ok(hideMsg, `fullscreen overlay ${fsEl.id || fsEl.className} must hide native browser`);
    assert.equal(hideMsg.hideReason, "overlay");
    assert.equal(hideMsg.captureFreezeFrame, true);
    fsEl.classList.add("hidden");
    h.wb.syncNativeBrowserBounds();
    assert.ok(h.wb.getNativeBrowserBounds());
  }

  // 5. hideNativeBrowserImmediately with reason:"overlay" sends captureFreezeFrame:true and dedups subsequent MutationObserver sync
  const beforeImmOverlay = h.nativeMessages.length;
  h.wb.hideNativeBrowserImmediately("", { reason: "overlay" });
  const immOverlayMsgs = h.nativeMessages.slice(beforeImmOverlay).filter((m) => m.action === "syncBounds");
  assert.equal(immOverlayMsgs.length, 1);
  assert.equal(immOverlayMsgs[0].hideReason, "overlay");
  assert.equal(immOverlayMsgs[0].captureFreezeFrame, true);
  fullscreenEls[0].classList.remove("hidden");
  h.wb.syncNativeBrowserBounds();
  assert.equal(
    h.nativeMessages.slice(beforeImmOverlay).filter((m) => m.action === "syncBounds").length,
    1,
    "subsequent syncNativeBrowserBounds with same overlay hide key must not emit duplicate syncBounds",
  );
  fullscreenEls[0].classList.add("hidden");
  h.wb.syncNativeBrowserBounds();

  // 6. Non-overlay hides (default hideNativeBrowserImmediately, servers drawer, switching to files tab) NEVER send captureFreezeFrame: true
  const beforePlainHide = h.nativeMessages.length;
  h.wb.hideNativeBrowserImmediately("chat_a");
  const plainHide = h.nativeMessages.slice(beforePlainHide).find((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(plainHide);
  assert.equal(plainHide.captureFreezeFrame, undefined);
  assert.equal(plainHide.hideReason, undefined);

  h.wb.syncNativeBrowserBounds({ force: true });
  const beforeDrawer = h.nativeMessages.length;
  bt.serversDrawerOpen = true;
  h.wb.syncNativeBrowserBounds();
  const drawerHide = h.nativeMessages.slice(beforeDrawer).find((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(drawerHide);
  assert.equal(drawerHide.captureFreezeFrame, undefined);
  assert.equal(drawerHide.hideReason, undefined);
  bt.serversDrawerOpen = false;
  h.wb.syncNativeBrowserBounds();

  const beforeTabSwitch = h.nativeMessages.length;
  h.wb.openTab("chat_a", { kind: "files", title: "文件" });
  const tabHideMsgs = h.nativeMessages.slice(beforeTabSwitch).filter((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(tabHideMsgs.length >= 1);
  assert.equal(tabHideMsgs.some((m) => m.captureFreezeFrame === true || m.hideReason === "overlay"), false);
});

test("Web background iframe mode also uses rect intersection for local popovers", () => {
  const h = createIsolationHarness({
    native: false,
    activeChatId: "chat_bg_ov",
    chats: [{ id: "chat_bg_ov", title: "BG", resources: [], previewServers: [], members: [] }],
    getViewportRect: () => ({ left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 }),
  });

  h.wb.openTab("chat_bg_ov", { kind: "browser", url: "https://fg.example/", title: "FG" });
  const bgEntry = h.wb._automation.getOrCreateBgIframe("chat_bg_ov", "bg-1");
  bgEntry.url = "https://bg.example/";
  bgEntry.src = "https://bg.example/";
  const cs = h.wb._automation.getChatState("chat_bg_ov");
  cs.browserShared.bgTabs.set("bg-1", {
    tabId: "bg-1",
    url: "https://bg.example/",
    title: "BG",
    loading: false,
    updatedAt: Date.now(),
  });
  cs.browserShared.activeBgTabId = "bg-1";
  const bt = h.wb._automation.getBrowserTabState("chat_bg_ov");
  bt.boundBgTabId = "bg-1";
  bt.viewingBackground = true;

  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg_ov"), true);
  assert.equal(bgEntry.iframe.style.opacity, "1");

  const leftPop = h.doc.createElement("div");
  leftPop.setAttribute("data-t3-popover", "");
  let popRect = { left: 100, top: 500, width: 300, height: 220, right: 400, bottom: 720 };
  leftPop.getBoundingClientRect = () => popRect;
  h.doc.body.appendChild(leftPop);

  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg_ov"), true, "non-overlapping popover must keep Web bg iframe visible");
  assert.equal(bgEntry.iframe.style.opacity, "1");

  popRect = { left: 680, top: 500, width: 220, height: 200, right: 900, bottom: 700 };
  assert.equal(h.wb._automation.syncWebBgIframeBounds("chat_bg_ov"), false, "intersecting popover must hide Web bg iframe offscreen");
  assert.equal(bgEntry.iframe.style.opacity, "0");
});

test("QA overlay & freeze-frame regressions: P1-1 snapshot URL clear, P1-4 unbound bgTabId check, P1-3 bg freezeFrame lookup, P2-1 bg nav A->B->A clear, P2-2 sc-popover/sidebar-ctx-menu, and P2-3 visibility hidden normal hide", async () => {
  const h = createIsolationHarness({
    activeChatId: "chat_a",
    getViewportRect: () => ({ left: 820, top: 96, width: 520, height: 680, right: 1340, bottom: 776 }),
  });

  // Setup foreground browser tab and enter overlay hide with freeze frame A
  h.wb.openTab("chat_a", { kind: "browser", url: "https://fg.example/page-a", title: "FG A" });
  await waitMs(25);
  const cs = h.wb._automation.getChatState("chat_a");
  const fgTab = cs.tabs.find((t) => t.id === cs.activeTabId);
  const fgBt = h.wb._automation.getBrowserTabState("chat_a", fgTab.id);
  const slotEl = h.getSlotEl("chat_a");

  const modal = h.doc.createElement("div");
  modal.className = "modal-backdrop hidden";
  h.doc.body.appendChild(modal);

  modal.classList.remove("hidden");
  h.wb.syncNativeBrowserBounds();
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: fgTab.id,
    displaySlot: "foreground",
    url: "https://fg.example/page-a",
    dataUrl: "data:image/png;base64,FG_FRAME_A",
  });
  let freezeImg = slotEl.querySelector("[data-wb-freeze-img]");
  let label = slotEl.querySelector("[data-wb-native-stage-label]");
  assert.equal(freezeImg.getAttribute("src"), "data:image/png;base64,FG_FRAME_A");
  assert.equal(freezeImg.classList.contains("hidden"), false);

  // [P1-1] applyServerForegroundTabsSnapshot updating A -> B must clear freezeFrame and update placeholder
  h.wb._automation.applyServerForegroundTabsSnapshot("chat_a", {
    foregroundTabs: [{ tabId: fgTab.id, url: "https://fg.example/page-b", title: "FG B", loading: false, active: true }],
    activeForegroundTabId: fgTab.id,
  });
  assert.equal(fgBt.url, "https://fg.example/page-b");
  assert.equal(fgBt.freezeFrame, null, "P1-1: snapshot URL change A->B must clear stale freezeFrame");
  assert.equal(freezeImg.classList.contains("hidden"), true, "P1-1: stale freeze image must be hidden immediately");
  assert.equal(label.classList.contains("hidden"), false);
  assert.equal(label.textContent, "弹层展开中，浏览器视图已暂时避让");

  // Restore visible and verify [P2-2] .sc-popover and .sidebar-ctx-menu trigger overlay hide only when intersecting
  modal.classList.add("hidden");
  h.wb.syncNativeBrowserBounds();
  assert.ok(h.wb.getNativeBrowserBounds());

  for (const cls of ["sc-popover", "sidebar-ctx-menu"]) {
    const pop = h.doc.createElement("div");
    pop.className = `${cls} hidden`;
    let rect = { left: 60, top: 200, width: 240, height: 180, right: 300, bottom: 380 };
    pop.getBoundingClientRect = () =>
      pop.classList.contains("hidden") ? { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 } : rect;
    h.doc.body.appendChild(pop);

    // Non-overlapping left side keeps visible
    pop.classList.remove("hidden");
    h.wb.syncNativeBrowserBounds();
    assert.ok(h.wb.getNativeBrowserBounds(), `P2-2: non-overlapping .${cls} must keep native browser visible`);

    // Intersecting right side triggers overlay hide with captureFreezeFrame: true
    rect = { left: 780, top: 200, width: 220, height: 180, right: 1000, bottom: 380 };
    const before = h.nativeMessages.length;
    h.wb.syncNativeBrowserBounds();
    const hideMsg = h.nativeMessages.slice(before).find((m) => m.action === "syncBounds" && m.visible === false);
    assert.ok(hideMsg, `P2-2: intersecting .${cls} must hide native browser`);
    assert.equal(hideMsg.hideReason, "overlay");
    assert.equal(hideMsg.captureFreezeFrame, true);

    pop.classList.add("hidden");
    h.wb.syncNativeBrowserBounds();
    assert.ok(h.wb.getNativeBrowserBounds());
  }

  // [P2-3] document.visibilityState === "hidden" uses normal hide (NOT overlay / captureFreezeFrame / overlay placeholder text)
  const beforeVisHide = h.nativeMessages.length;
  h.doc.visibilityState = "hidden";
  h.wb.syncNativeBrowserBounds();
  const visHide = h.nativeMessages.slice(beforeVisHide).find((m) => m.action === "syncBounds" && m.visible === false);
  assert.ok(visHide, "P2-3: hidden document must hide native browser");
  assert.equal(visHide.hideReason, undefined, "P2-3: visibilityState=hidden must not set hideReason='overlay'");
  assert.equal(visHide.captureFreezeFrame, undefined, "P2-3: visibilityState=hidden must not request freeze frame");
  assert.equal(fgBt.nativeHideReason, "", "P2-3: visibilityState=hidden must not enter overlay hideReason");
  assert.notEqual(label.textContent, "弹层展开中，浏览器视图已暂时避让");
  h.doc.visibilityState = "visible";
  h.wb.syncNativeBrowserBounds({ force: true });
  assert.ok(h.wb.getNativeBrowserBounds());

  // [P1-4] Unbound background tab following activeBgTabId ("bg-2") rejects stale "bg-1" freezeFrame
  cs.browserShared.bgTabs.set("bg-1", {
    tabId: "bg-1",
    url: "https://bg.example/same",
    title: "BG1",
    loading: false,
    updatedAt: 100,
  });
  cs.browserShared.bgTabs.set("bg-2", {
    tabId: "bg-2",
    url: "https://bg.example/same",
    title: "BG2",
    loading: false,
    updatedAt: 200,
  });
  cs.browserShared.activeBgTabId = "bg-2";
  fgBt.boundBgTabId = "";
  fgBt.viewingBackground = true;
  h.wb.syncNativeBrowserBounds({ force: true });

  modal.classList.remove("hidden");
  h.wb.syncNativeBrowserBounds();
  assert.equal(fgBt.nativeHideReason, "overlay");

  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: fgTab.id,
    displaySlot: "background",
    bgTabId: "bg-1",
    url: "https://bg.example/same",
    dataUrl: "data:image/png;base64,STALE_BG1",
  });
  assert.equal(fgBt.freezeFrame, null, "P1-4: unbound tab following bg-2 must reject bg-1 freezeFrame");

  // [P1-3] displaySlot:"background" with empty tabId or tabId:"bg-2" resolves and displays frame
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: "",
    displaySlot: "background",
    bgTabId: "bg-2",
    url: "https://bg.example/same",
    dataUrl: "data:image/png;base64,BG2_EMPTY_TABID",
  });
  assert.equal(fgBt.freezeFrame?.dataUrl, "data:image/png;base64,BG2_EMPTY_TABID");

  // Switch activeBgTabId bg-2 -> bg-1 while fgBt is unbound: clears bg-2 freezeFrame and keeps it cleared when switching back
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    tabId: "bg-1",
    url: "https://bg.example/same",
    title: "BG1",
    loading: false,
    makeActive: true,
    deliveredToServer: true,
  });
  assert.equal(fgBt.freezeFrame, null, "switching activeBgTabId must clear unbound tab stale freezeFrame");

  // Accept tabId:"bg-1" directly (Swift sending bg tabId in tabId field)
  fgBt.boundBgTabId = "bg-1";
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: "bg-1",
    displaySlot: "background",
    url: "https://bg.example/same",
    dataUrl: "data:image/png;base64,BG1_VIA_BG_TABID",
  });
  assert.equal(fgBt.freezeFrame?.dataUrl, "data:image/png;base64,BG1_VIA_BG_TABID");

  // Bound bg-1 tab frame must NOT be cleared when another bg tab becomes active
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    tabId: "bg-2",
    url: "https://bg.example/same",
    title: "BG2",
    loading: false,
    makeActive: true,
    deliveredToServer: true,
  });
  assert.equal(fgBt.freezeFrame?.dataUrl, "data:image/png;base64,BG1_VIA_BG_TABID", "bound bg-1 tab frame must survive bg-2 becoming active");

  // [P1-3 guard] Closed/unknown UI tabId ("tab-closed") on background slot must NOT fall back to active tab
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: "tab-closed",
    displaySlot: "background",
    bgTabId: "bg-1",
    url: "https://bg.example/same",
    dataUrl: "data:image/png;base64,SHOULD_IGNORE",
  });
  assert.equal(fgBt.freezeFrame?.dataUrl, "data:image/png;base64,BG1_VIA_BG_TABID");

  // [P2-1] Background navState A -> B clears associated bt.freezeFrame so B -> A cannot resurrect stale A
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    tabId: "bg-1",
    url: "https://bg.example/page-b",
    title: "BG1 B",
    loading: false,
    deliveredToServer: true,
  });
  assert.equal(fgBt.freezeFrame, null, "P2-1: bg navState A->B must clear freezeFrame");
  freezeImg = slotEl.querySelector("[data-wb-freeze-img]");
  label = slotEl.querySelector("[data-wb-native-stage-label]");
  assert.equal(freezeImg.classList.contains("hidden"), true);
  assert.equal(label.textContent, "弹层展开中，浏览器视图已暂时避让");

  // Navigating B -> A must NOT resurrect stale A freezeFrame
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    tabId: "bg-1",
    url: "https://bg.example/same",
    title: "BG1 A again",
    loading: false,
    deliveredToServer: true,
  });
  assert.equal(fgBt.freezeFrame, null, "P2-1: bg navState B->A must NOT resurrect cleared A frame");
  assert.equal(freezeImg.classList.contains("hidden"), true);

  // [P2-1 legacy branch] Unbound tab following legacy shared.bgUrl clears frame on A -> B -> A
  fgBt.boundBgTabId = "";
  cs.browserShared.activeBgTabId = "";
  cs.browserShared.bgTabs.clear();
  cs.browserShared.bgUrl = "https://legacy-bg.example/a";
  fgBt.viewingBackground = true;
  h.wb._automation.handleNativeBrowserEvent({
    type: "freezeFrame",
    chatId: "chat_a",
    tabId: fgTab.id,
    displaySlot: "background",
    url: "https://legacy-bg.example/a",
    dataUrl: "data:image/png;base64,LEGACY_A",
  });
  assert.equal(fgBt.freezeFrame?.dataUrl, "data:image/png;base64,LEGACY_A");
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    url: "https://legacy-bg.example/b",
    title: "Legacy B",
    loading: false,
    deliveredToServer: true,
  });
  assert.equal(fgBt.freezeFrame, null, "P2-1: legacy bg navState A->B must clear freezeFrame");
  h.wb._automation.handleNativeBrowserEvent({
    type: "navState",
    chatId: "chat_a",
    source: "background",
    url: "https://legacy-bg.example/a",
    title: "Legacy A",
    loading: false,
    deliveredToServer: true,
  });
  assert.equal(fgBt.freezeFrame, null, "P2-1: legacy bg navState B->A must NOT resurrect stale A frame");
});

test("URL detection & Google search helpers: looksLikeUrl, buildGoogleSearchUrl, resolveBrowserInputUrl boundary matrix", () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });
  const { looksLikeUrl, buildGoogleSearchUrl, resolveBrowserInputUrl, normalizeNavUrl } = h.wb._test;

  assert.equal(typeof looksLikeUrl, "function");
  assert.equal(typeof buildGoogleSearchUrl, "function");
  assert.equal(typeof resolveBrowserInputUrl, "function");

  // Valid URLs / hosts / loopback / IPv4 / IPv6 / punycode
  for (const u of [
    "https://example.com",
    "http://example.com/path?q=1#top",
    "example.com",
    "sub.domain.co.uk/docs",
    "other.localhost:5173/docs",
    "localhost",
    "localhost:3000",
    "localhost:3000/app?x=1#h",
    "127.0.0.1:8080/health",
    "0.0.0.0:9000",
    "[::1]",
    "[::1]:5173/path",
    "192.168.1.1",
    "10.0.0.1:8080/api",
    "xn--fsqu00a.xn--0zwm56d",
    "docs.rs/tokio",
  ]) {
    assert.equal(looksLikeUrl(u), true, `Expected looksLikeUrl(${JSON.stringify(u)}) to be true`);
  }

  // Non-URLs: whitespace, version numbers, invalid IPv4, source filenames, search queries, invalid explicit scheme
  for (const q of [
    "",
    "   ",
    "https://",
    "https://exa mple.com",
    "hello\tworld",
    "hello\nworld",
    "3.14",
    "v2.0",
    "python3.12",
    "1.2.3",
    "999.999.999.999",
    "a.b",
    "foo-.com",
    "workbench.js",
    "package.json",
    "README.md",
    "localhost:99999",
    "openai api",
    "中文搜索",
    "site:github.com react",
    "filetype:pdf",
    "define:closure",
    "error: connection refused",
    "javascript: what is closure",
  ]) {
    assert.equal(looksLikeUrl(q), false, `Expected looksLikeUrl(${JSON.stringify(q)}) to be false`);
  }

  assert.equal(buildGoogleSearchUrl(""), "");
  assert.equal(buildGoogleSearchUrl("   "), "");
  assert.equal(buildGoogleSearchUrl("openai api"), "https://www.google.com/search?q=openai%20api");
  assert.equal(
    buildGoogleSearchUrl("site:github.com react"),
    "https://www.google.com/search?q=site%3Agithub.com%20react",
  );

  // resolveBrowserInputUrl: loopback query/hash keeps http://
  for (const [input, expected] of [
    ["localhost:3000?x=1", "http://localhost:3000/?x=1"],
    ["localhost:3000#h", "http://localhost:3000/#h"],
    ["localhost?x=1", "http://localhost/?x=1"],
    ["127.0.0.1:8080?a=1", "http://127.0.0.1:8080/?a=1"],
    ["0.0.0.0:9000#h", "http://0.0.0.0:9000/#h"],
    ["[::1]:5173?x=1", "http://[::1]:5173/?x=1"],
    ["[::1]:5173#h", "http://[::1]:5173/#h"],
  ]) {
    assert.equal(looksLikeUrl(input), true, `Expected looksLikeUrl(${JSON.stringify(input)}) to be true`);
    assert.equal(normalizeNavUrl(input), expected, `Expected normalizeNavUrl(${JSON.stringify(input)}) to keep http://`);
    assert.equal(resolveBrowserInputUrl(input), expected, `Expected resolveBrowserInputUrl(${JSON.stringify(input)}) to keep http://`);
  }

  // Common non-TLD source/config/data/archive filenames route to Google search
  for (const filename of ["app.vue", "config.toml", "error.log", "data.csv", "schema.sql", "main.cpp", "a.zip"]) {
    assert.equal(looksLikeUrl(filename), false, `Expected looksLikeUrl(${JSON.stringify(filename)}) to be false`);
    assert.equal(
      resolveBrowserInputUrl(filename),
      `https://www.google.com/search?q=${encodeURIComponent(filename)}`,
      `Expected resolveBrowserInputUrl(${JSON.stringify(filename)}) to use Google search`,
    );
  }

  // resolveBrowserInputUrl: valid URL -> normalized URL, query -> Google search, dangerous schemes / control whitespace -> ""
  assert.equal(resolveBrowserInputUrl(""), "");
  assert.equal(resolveBrowserInputUrl("example.com"), "https://example.com/");
  assert.equal(resolveBrowserInputUrl("localhost:3000/app"), "http://localhost:3000/app");
  assert.equal(resolveBrowserInputUrl("v2.0"), "https://www.google.com/search?q=v2.0");
  assert.equal(resolveBrowserInputUrl("workbench.js"), "https://www.google.com/search?q=workbench.js");
  assert.equal(resolveBrowserInputUrl("中文搜索"), `https://www.google.com/search?q=${encodeURIComponent("中文搜索")}`);
  assert.equal(
    resolveBrowserInputUrl("site:github.com react"),
    "https://www.google.com/search?q=site%3Agithub.com%20react",
  );
  assert.equal(
    resolveBrowserInputUrl("filetype:pdf"),
    "https://www.google.com/search?q=filetype%3Apdf",
  );
  assert.equal(
    resolveBrowserInputUrl("define:closure"),
    "https://www.google.com/search?q=define%3Aclosure",
  );
  assert.equal(
    resolveBrowserInputUrl("error: connection refused"),
    "https://www.google.com/search?q=error%3A%20connection%20refused",
  );
  assert.equal(
    resolveBrowserInputUrl("javascript: what is closure"),
    "https://www.google.com/search?q=javascript%3A%20what%20is%20closure",
  );

  for (const blocked of [
    "javascript:alert(1)",
    "JavaScript:void(0)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "vbscript:msgbox(1)",
    "blob:https://example.com/uuid",
    "about:blank",
    "foo\nbar",
    "foo\tbar",
  ]) {
    assert.equal(resolveBrowserInputUrl(blocked), "", `Expected ${JSON.stringify(blocked)} to be blocked`);
  }
});

test("Browser address bar & launcher Omnibox: non-URL defaults to Google search, URLs open directly, tools remain selectable, IME & dangerous schemes guarded", async () => {
  const h = createIsolationHarness({ native: false, activeChatId: "chat_a" });

  // 1. Blank browser tab copy & address bar Enter -> Google search
  h.wb.openTab("chat_a", { kind: "browser", title: "浏览器" });
  const cs = h.wb._automation.getChatState("chat_a");
  const browserTab = cs.tabs[0];
  const pane = h.wb._automation.getBrowserTabPane("chat_a", browserTab.id).paneEl;
  const urlInput = pane.querySelector("[data-wb-browser-url]");
  assert.equal(urlInput.getAttribute("placeholder"), "搜索 Google 或输入网址...");
  const activeBodyHtml = h.getActiveBodyHtml("chat_a");
  assert.match(activeBodyHtml, /输入网址或搜索/);
  assert.doesNotMatch(activeBodyHtml, /输入网址、搜索或启动预览服务|data-wb-servers-box|data-wb-browser-servers|隔离预览服务|启动预览服务/);

  // Dangerous scheme in address bar shows toast and does not navigate
  urlInput.value = "javascript:alert(1)";
  urlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(browserTab.url, "");
  assert.ok(
    h.toasts.some((t) => t.isErr && t.msg.includes("仅支持有效的 http:// 或 https:// 网址")),
    "Dangerous scheme in address bar must show validation toast",
  );

  // Non-URL in address bar navigates to Google search with "<query> - Google" tab title
  urlInput.value = "node test runner";
  urlInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(browserTab.url, "https://www.google.com/search?q=node%20test%20runner");
  assert.equal(browserTab.title, "node test runner - Google");

  // 2. Launcher Omnibox: placeholder, default Google search at index 0, IME guard, tool selection, direct URL, dangerous scheme toast
  const slotA = h.getSlotEl("chat_a");
  const addBtn = slotA.querySelector("[data-wb-tabbar-add-btn]");
  addBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const omniInput = slotA.querySelector("[data-wb-omnibox]");
  const omniList = slotA.querySelector("[data-wb-omni-list]");
  assert.equal(omniInput.getAttribute("placeholder"), "输入网址、Google 搜索，或检索文件与工具...");

  // Non-URL query inserts Google search as index 0 (default active)
  omniInput.value = "终端";
  omniInput.dispatchEvent({ type: "input" });
  const itemsAfterQuery = omniList.querySelectorAll("[data-omni-idx]");
  assert.ok(itemsAfterQuery.length >= 2, "Matching query must include Google search plus matching tool command");
  assert.equal(itemsAfterQuery[0].textContent, "使用 Google 搜索 “终端”");
  assert.equal(itemsAfterQuery[0].classList.contains("active"), true);
  assert.equal(itemsAfterQuery[1].textContent, "终端");

  // IME composing Enter must NOT submit
  const tabsCountBeforeIme = cs.tabs.length;
  omniInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true, preventDefault() {} });
  omniInput.dispatchEvent({ type: "keydown", key: "Enter", keyCode: 229, preventDefault() {} });
  assert.equal(cs.tabs.length, tabsCountBeforeIme, "IME composing Enter must not navigate");
  assert.equal(cs.tabs.find((t) => t.id === cs.activeTabId)?.kind, "launcher");

  // ArrowDown selects matching tool ("终端"), Enter opens terminal & clears omnibox state
  omniInput.dispatchEvent({ type: "keydown", key: "ArrowDown", preventDefault() {} });
  omniInput.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(cs.tabs.find((t) => t.id === cs.activeTabId)?.kind, "terminal");
  assert.equal(cs.omniboxQuery, "");
  assert.equal(cs.omniboxFiles.length, 0);
  assert.equal(cs.omniboxSearching, false);
  assert.equal(cs.omniboxActiveIdx, 0);

  // New launcher tab: non-URL Enter defaults to Google search and clears omnibox state
  addBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const omniInput2 = slotA.querySelector("[data-wb-omnibox]");
  omniInput2.value = "v2.0 release";
  omniInput2.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  const searchTab = cs.tabs.find((t) => t.id === cs.activeTabId);
  assert.equal(searchTab?.kind, "browser");
  assert.equal(searchTab?.url, "https://www.google.com/search?q=v2.0%20release");
  assert.equal(searchTab?.title, "v2.0 release - Google");
  assert.equal(cs.omniboxQuery, "");
  assert.equal(cs.omniboxActiveIdx, 0);

  // New launcher tab: direct URL opens directly without Google search
  addBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const omniInput3 = slotA.querySelector("[data-wb-omnibox]");
  omniInput3.value = "example.com/docs";
  omniInput3.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  const directTab = cs.tabs.find((t) => t.id === cs.activeTabId);
  assert.equal(directTab?.kind, "browser");
  assert.equal(directTab?.url, "https://example.com/docs");
  assert.equal(cs.omniboxQuery, "");

  // New launcher tab: dangerous scheme shows toast and stays on launcher
  addBtn.dispatchEvent({ type: "click", stopPropagation() {} });
  const omniInput4 = slotA.querySelector("[data-wb-omnibox]");
  const toastLenBefore = h.toasts.length;
  omniInput4.value = "javascript:alert(1)";
  omniInput4.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(cs.tabs.find((t) => t.id === cs.activeTabId)?.kind, "launcher");
  assert.ok(
    h.toasts.slice(toastLenBefore).some((t) => t.isErr && t.msg.includes("仅支持有效的 http:// 或 https:// 网址")),
    "Dangerous scheme in Omnibox must show validation toast",
  );
  clearTimeout(cs.omniboxTimer);

  // 3. Regression: URL-shaped input must NOT short-circuit ArrowDown selection of matching resources
  const hRes = createIsolationHarness({
    native: false,
    activeChatId: "chat_a",
    chats: [
      {
        id: "chat_a",
        title: "对话 A",
        resources: [{ id: "res_docs", kind: "browser", title: "Example Docs", url: "https://example.com/docs" }],
        previewServers: [],
        members: [],
      },
    ],
  });
  hRes.wb.openTab("chat_a", { kind: "launcher", title: "新标签页" });
  const csRes = hRes.wb._automation.getChatState("chat_a");
  const slotRes = hRes.getSlotEl("chat_a");
  const addBtnRes = slotRes.querySelector("[data-wb-tabbar-add-btn]");
  const omniRes1 = slotRes.querySelector("[data-wb-omnibox]");
  omniRes1.value = "example.com";
  omniRes1.dispatchEvent({ type: "input" });
  const resItems = slotRes.querySelector("[data-wb-omni-list]").querySelectorAll("[data-omni-idx]");
  assert.equal(resItems[0].textContent, "在浏览器打开 https://example.com/");
  assert.equal(resItems[1].textContent, "Example Docs");
  omniRes1.dispatchEvent({ type: "keydown", key: "ArrowDown", preventDefault() {} });
  omniRes1.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(csRes.tabs.find((t) => t.id === csRes.activeTabId)?.url, "https://example.com/docs");

  addBtnRes.dispatchEvent({ type: "click", stopPropagation() {} });
  const omniRes2 = slotRes.querySelector("[data-wb-omnibox]");
  omniRes2.value = "example.com";
  omniRes2.dispatchEvent({ type: "input" });
  omniRes2.dispatchEvent({ type: "keydown", key: "Enter", preventDefault() {} });
  assert.equal(csRes.tabs.find((t) => t.id === csRes.activeTabId)?.url, "https://example.com/");
  clearTimeout(csRes.omniboxTimer);
});
