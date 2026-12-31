import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, "..", "src", "ui");

function readUi(rel) {
  return fs.readFileSync(path.join(UI_DIR, rel), "utf8");
}

// ==================== Minimal DOM Harness ====================

function decodeEntities(str) {
  return String(str ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function matchesSimple(el, simple) {
  if (!el || el.nodeType !== 1) return false;
  let rest = simple.trim();
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  let m;
  while ((m = attrRe.exec(rest)) !== null) {
    const val = el.getAttribute(m[1]);
    if (val === null) return false;
    const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    if (hasVal && val !== (m[2] ?? m[3] ?? m[4])) return false;
  }
  rest = rest.replace(attrRe, "");
  const cls = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
  for (const c of cls) if (!el.classList.contains(c.slice(1))) return false;
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();
  if (rest && rest !== "*" && el.tagName.toLowerCase() !== rest.toLowerCase()) return false;
  return true;
}

function matchesSelector(el, sel) {
  for (const part of String(sel || "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const toks = part.split(/\s+/).filter(Boolean);
    if (!toks.length || !matchesSimple(el, toks[toks.length - 1])) continue;
    let cur = el.parentNode;
    let i = toks.length - 2;
    while (i >= 0 && cur) { if (matchesSimple(cur, toks[i])) i--; cur = cur.parentNode; }
    if (i < 0) return true;
  }
  return false;
}

class MiniEl {
  constructor(tag = "div") {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.dataset = {};
    this._listeners = new Map();
    this._innerHTML = "";
    this.disabled = false;
    this.style = {};
    this.classList = {
      _set: new Set(),
      add: (...ns) => { for (const n of ns) if (n) this.classList._set.add(n); this._attrs.set("class", [...this.classList._set].join(" ")); },
      remove: (...ns) => { for (const n of ns) this.classList._set.delete(n); this._attrs.set("class", [...this.classList._set].join(" ")); },
      toggle: (n, f) => { const next = f === undefined ? !this.classList._set.has(n) : Boolean(f); next ? this.classList.add(n) : this.classList.remove(n); return next; },
      contains: (n) => this.classList._set.has(n),
    };
  }
  get className() { return this.getAttribute("class") || ""; }
  set className(v) { this.setAttribute("class", String(v ?? "")); }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v) { this._innerHTML = String(v ?? ""); parseHtmlInto(this, this._innerHTML); }
  get textContent() { return this.childNodes.map((n) => n.textContent || "").join(""); }
  set textContent(v) { this.childNodes = [{ nodeType: 3, textContent: String(v ?? ""), parentNode: this }]; this._innerHTML = String(v ?? ""); }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.childNodes.push(c); return c; }
  removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); if (c) c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  setAttribute(k, v) {
    const val = String(v ?? "");
    this._attrs.set(k, val);
    if (k === "class") this.classList._set = new Set(val.split(/\s+/).filter(Boolean));
    if (k === "disabled") this.disabled = true;
    if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = val;
  }
  getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; }
  hasAttribute(k) { return this._attrs.has(k); }
  removeAttribute(k) { this._attrs.delete(k); if (k === "disabled") this.disabled = false; if (k.startsWith("data-")) delete this.dataset[k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())]; }
  closest(sel) { let c = this; while (c && c.nodeType === 1) { if (matchesSelector(c, sel)) return c; c = c.parentNode; } return null; }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => { for (const c of n.childNodes) { if (c.nodeType === 1) { if (matchesSelector(c, sel)) out.push(c); walk(c); } } };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, []); this._listeners.get(t).push(fn); }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    let cur = this;
    while (cur) { for (const fn of [...(cur._listeners?.get?.(ev.type) || [])]) fn(ev); if (ev._stopped) break; cur = cur.parentNode; }
  }
  click() { this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() { this._stopped = true; } }); }
}

function parseHtmlInto(parent, html) {
  parent.childNodes = [];
  const stack = [parent];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(String(html || ""))) !== null) {
    const cur = stack[stack.length - 1];
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      for (let i = stack.length - 1; i > 0; i--) if (stack[i].tagName === m[1].toUpperCase()) { stack.length = i; break; }
      continue;
    }
    if (m[2]) {
      const el = new MiniEl(m[2]);
      const ar = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = ar.exec(m[3] || "")) !== null) el.setAttribute(am[1], decodeEntities(am[2] ?? am[3] ?? am[4] ?? ""));
      cur.appendChild(el);
      if (!m[4]) stack.push(el);
      continue;
    }
    if (m[5] !== undefined) cur.childNodes.push({ nodeType: 3, textContent: decodeEntities(m[5]), parentNode: cur });
  }
}

function loadInlineMedia() {
  const win = {};
  const doc = { createElement: (tag) => new MiniEl(tag) };
  const sandbox = { window: win, document: doc, globalThis: null, Map, Set, WeakMap, WeakSet, Array, Object, String, Number, Boolean, Math, RegExp, URL, decodeURIComponent, encodeURIComponent, console };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readUi("modules/chat-inline-media.js"), sandbox, { filename: "chat-inline-media.js" });
  return { api: win.WorkbenchChatInlineMedia, doc, win };
}

function loadLightbox() {
  const body = new MiniEl("body");
  const win = { addEventListener() {}, innerWidth: 1280, innerHeight: 800 };
  const doc = { body, createElement: (tag) => new MiniEl(tag), getElementById: () => null };
  const sandbox = { window: win, document: doc, globalThis: null, Map, Set, Array, Object, String, Number, Boolean, Math, setTimeout, clearTimeout, Date };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(readUi("image-lightbox.js"), sandbox, { filename: "image-lightbox.js" });
  return { api: win.WorkbenchImageLightbox, body };
}

// ==================== 1. UMD & Index Building ====================

test("exports complete API on window, CJS, and globalThis ESM import", async () => {
  const { api } = loadInlineMedia();
  const mod = { exports: {} };
  vm.runInNewContext(readUi("modules/chat-inline-media.js"), { module: mod, exports: mod.exports, Map, Set, WeakMap, WeakSet, URL, RegExp, decodeURIComponent, encodeURIComponent });
  await import("../src/ui/modules/chat-inline-media.js");
  for (const fn of [
    "buildChatImageIndex", "resolveImageResourceForMarkdown", "collectMessageInlineImages",
    "planTimelineInlineMedia", "renderInlineMediaHtml", "bindInlineMedia",
    "applyBrowserQrEvent", "syncBrowserQrDock", "renderBrowserQrDockHtml", "isAsciiQrCode", "clearChat",
  ]) {
    assert.equal(typeof api[fn], "function", `window missing ${fn}`);
    assert.equal(typeof mod.exports[fn], "function", `CJS missing ${fn}`);
    assert.equal(typeof globalThis.WorkbenchChatInlineMedia[fn], "function", `globalThis missing ${fn}`);
  }
});

test("buildChatImageIndex indexes images, excludes hidden/video/non-image evidence, and resolves bare filenames", () => {
  const { api } = loadInlineMedia();
  const chat = {
    id: "chat_1",
    defaultCwd: "/repo",
    resources: [
      { id: "r_shot", kind: "evidence", subtype: "image", title: "滚动账本截图", path: "/tmp/growth_ledger_maxh_1440_scrolled.png", rawUrl: "/api/chats/chat_1/files/raw?path=%2Ftmp%2Fgrowth_ledger_maxh_1440_scrolled.png", mimeType: "image/png", createdAt: 1000 },
      { id: "r_vid", kind: "evidence", subtype: "video", path: "/tmp/demo.mp4", mimeType: "video/mp4", createdAt: 1100 },
      { id: "r_hidden", kind: "evidence", subtype: "image", hidden: true, path: "/tmp/hidden.png", mimeType: "image/png", createdAt: 1200 },
      { id: "r_log", kind: "evidence", path: "/tmp/debug.log", createdAt: 1300 },
      { id: "r_qr", kind: "evidence", subtype: "qrcode", title: "微信登录二维码", path: "/tmp/page_login.png", rawUrl: "/api/chats/chat_1/files/raw?path=%2Ftmp%2Fpage_login.png", meta: { isQrCode: true, qrCropUrl: "/api/chats/chat_1/resources/r_qr/qr-image", qrSource: "browser", pageUrl: "https://login.example.com/qr" }, createdAt: 1400 },
      { id: "r_mime", kind: "artifact", path: "/tmp/noext_img", mimeType: "image/webp", rawUrl: "/api/chats/chat_1/files/raw?path=%2Ftmp%2Fnoext_img", createdAt: 1500 },
    ],
  };

  const idx = api.buildChatImageIndex(chat);
  assert.equal(idx.items.length, 3);
  assert.ok(idx.mediaSig && idx.mediaSig !== "0");
  assert.equal(api.resolveImageResourceForMarkdown("growth_ledger_maxh_1440_scrolled.png", chat, idx)?.src, "/api/chats/chat_1/files/raw?path=%2Ftmp%2Fgrowth_ledger_maxh_1440_scrolled.png");
  assert.equal(api.resolveImageResourceForMarkdown("GROWTH_LEDGER_MAXH_1440_SCROLLED.PNG", chat, idx)?.resourceId, "r_shot");
  assert.equal(api.resolveImageResourceForMarkdown("page_login.png", chat, idx)?.src, "/api/chats/chat_1/resources/r_qr/qr-image");
  assert.equal(api.resolveImageResourceForMarkdown("page_login.png", chat, idx)?.isQr, true);
  assert.equal(api.resolveImageResourceForMarkdown("javascript:alert(1)", chat, idx), null);
  assert.equal(api.resolveImageResourceForMarkdown("data:image/png;base64,abc", chat, idx), null);
});

// ==================== 2. collectMessageInlineImages ====================

test("collectMessageInlineImages extracts inline code, file://, https://, plain names, attachments, actions, workLog while deduping and skipping fenced code", () => {
  const { api } = loadInlineMedia();
  const chat = {
    id: "c1",
    defaultCwd: "/ws",
    resources: [
      { id: "r1", kind: "evidence", path: "/ws/shots/growth_ledger_maxh_1440_scrolled.png", rawUrl: "/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Fgrowth_ledger_maxh_1440_scrolled.png", mimeType: "image/png", meta: { memberLabel: "测试验收" } },
      { id: "r2", kind: "evidence", path: "/ws/shots/already_shown.png", rawUrl: "/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Falready_shown.png", mimeType: "image/png" },
      { id: "r3", kind: "evidence", path: "/ws/shots/action_reg.webp", rawUrl: "/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Faction_reg.webp", mimeType: "image/webp" },
      { id: "r4", kind: "evidence", path: "/ws/shots/plain_match_report.png", rawUrl: "/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Fplain_match_report.png", mimeType: "image/png" },
    ],
  };
  const idx = api.buildChatImageIndex(chat);
  const item = {
    id: "m1",
    kind: "member",
    sender: { label: "研发-前端" },
    text: [
      "已修复，见 `growth_ledger_maxh_1440_scrolled.png` 和示例 `foo.png`。",
      "本地路径：`/abs/local_check.png` 与 `./rel/sub.jpg`。",
      "链接：[桌面截图](file:///tmp/from_link.png) 与裸链 file:///tmp/bare_shot.png 和 https://cdn.example.com/ok.webp。",
      "纯文本命中：plain_match_report.png 已经验收。",
      "```md",
      "代码块里不要抓 `in_fence.png` 或 file:///tmp/in_fence2.png",
      "```",
    ].join("\n"),
    attachments: [
      { kind: "image", name: "att.png", url: "/api/attachments/att_1.png" },
      { kind: "element", name: "btn", screenshotUrl: "/api/attachments/el_1.png" },
    ],
    actions: [{ type: "register_resource", resourceId: "r3" }],
    workLog: [{ kind: "tool", output: "saved /tmp/wl_output.png" }],
  };

  const renderedProseHtml = '<p><img class="md-img" src="/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Falready_shown.png" data-md-img-path="/ws/shots/already_shown.png" /></p>';
  const imgs = api.collectMessageInlineImages(chat, item, idx, { renderedProseHtml, isOwner: false });
  const srcs = imgs.map((x) => x.src);

  assert.ok(srcs.includes("/api/attachments/att_1.png"));
  assert.ok(srcs.includes("/api/attachments/el_1.png"));
  assert.ok(srcs.includes("/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Faction_reg.webp"));
  assert.ok(srcs.includes("/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Fgrowth_ledger_maxh_1440_scrolled.png"));
  assert.ok(srcs.includes("/api/chats/c1/files/raw?path=%2Fws%2Fshots%2Fplain_match_report.png"));
  assert.ok(srcs.includes("https://cdn.example.com/ok.webp"));
  assert.ok(imgs.some((x) => x.openPath === "/tmp/from_link.png" && x.silentFallback === true));
  assert.ok(imgs.some((x) => x.openPath === "/tmp/bare_shot.png" && x.silentFallback === true));
  assert.ok(imgs.some((x) => x.openPath === "/abs/local_check.png" && x.silentFallback === true));
  assert.ok(imgs.some((x) => x.openPath === "/ws/rel/sub.jpg" && x.silentFallback === true));
  assert.ok(imgs.some((x) => x.openPath === "/tmp/wl_output.png" && x.silentFallback === true));
  assert.ok(!imgs.some((x) => x.basename === "already_shown.png"), "must not duplicate rendered md-img");
  assert.ok(!imgs.some((x) => x.basename === "foo.png"), "unverified bare filename must not render");
  assert.ok(!imgs.some((x) => /in_fence/.test(x.basename)), "must skip fenced code blocks");
});

// ==================== 3. planTimelineInlineMedia ====================

test("planTimelineInlineMedia attributes 100% of visible image resources by messageId, timestamp, or tailImages", () => {
  const { api } = loadInlineMedia();
  const chat = {
    id: "c2",
    resources: [
      { id: "r_msg", kind: "evidence", path: "/s/by_msg.png", rawUrl: "/api/chats/c2/files/raw?path=%2Fs%2Fby_msg.png", mimeType: "image/png", meta: { messageId: "m2" }, createdAt: 9000 },
      { id: "r_ts1", kind: "evidence", path: "/s/by_ts1.png", rawUrl: "/api/chats/c2/files/raw?path=%2Fs%2Fby_ts1.png", mimeType: "image/png", createdAt: 1000 },
      { id: "r_ts2", kind: "evidence", path: "/s/by_ts2.png", rawUrl: "/api/chats/c2/files/raw?path=%2Fs%2Fby_ts2.png", mimeType: "image/png", createdAt: 3500 },
      { id: "r_tail", kind: "evidence", path: "/s/after_all.png", rawUrl: "/api/chats/c2/files/raw?path=%2Fs%2Fafter_all.png", mimeType: "image/png", createdAt: 20000 },
      { id: "r_ref", kind: "evidence", path: "/s/referenced.png", rawUrl: "/api/chats/c2/files/raw?path=%2Fs%2Freferenced.png", mimeType: "image/png", createdAt: 20000 },
    ],
  };
  const items = [
    { id: "m1", kind: "member", ts: 2000, text: "已核查 referenced.png" },
    { id: "m2", kind: "member", ts: 8000, text: "收口说明" },
  ];
  const idx = api.buildChatImageIndex(chat);
  const plan = api.planTimelineInlineMedia(chat, items, idx);

  assert.deepEqual([...plan.byMessageId.get("m1").map((x) => x.id)], ["r_ref", "r_ts1", "r_ts2"]);
  assert.deepEqual([...plan.byMessageId.get("m2").map((x) => x.id)], ["r_msg"]);
  assert.deepEqual([...plan.tailImages.map((x) => x.id)], ["r_tail"]);
});

// ==================== 4. QR Card, Normal Grid & XSS Escaping ====================

test("renderInlineMediaHtml renders QR cards with white quiet zone, crop/full/browser actions, single-image carousel, and XSS escaping", () => {
  const { api } = loadInlineMedia();
  const html = api.renderInlineMediaHtml([
    {
      id: "r_qr", dedupeKey: "rid:r_qr", isQr: true, isQrCrop: true, isBrowserQr: true,
      src: "/api/chats/c1/resources/r_qr/qr-image", qrCropUrl: "/api/chats/c1/resources/r_qr/qr-image",
      fullSrc: "/api/chats/c1/files/raw?path=%2Ftmp%2Ffull.png",
      title: '登录<script>"qr', hintText: "请扫码<img onerror=1>", pageUrl: "https://auth.example.com/login",
      memberLabel: "测试验收", openPath: "/tmp/full.png",
    },
    {
      id: "r_img", dedupeKey: "rid:r_img", isQr: false,
      src: "/api/chats/c1/files/raw?path=%2Ftmp%2Fui.png",
      name: "ui.png", memberLabel: "测试验收", openPath: "/tmp/ui.png",
    },
  ], { chatId: "c1", sectionLabel: "对话图片" });

  assert.ok(html.includes('class="cim-qr-pad"'));
  assert.ok(html.includes('data-preview-qr="1"'));
  assert.ok(html.includes(">放大扫码<"));
  assert.ok(html.includes(">查看原图<"));
  assert.ok(html.includes(">刷新<"));
  assert.ok(html.includes(">查看原页<"));
  assert.ok(html.includes('data-wb-open-url="https://auth.example.com/login"'));
  assert.ok(html.includes('class="cim-carousel is-single"'));
  assert.ok(!html.includes('class="cim-grid"'));
  assert.ok(!html.includes("data-cim-prev"));
  assert.ok(!html.includes("data-cim-next"));
  assert.ok(!html.includes("data-cim-counter"));
  assert.ok(!html.includes("data-cim-dots"));
  assert.ok(html.includes('data-wb-open-file="/tmp/ui.png"'));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<img onerror=1>"));
  assert.ok(html.includes("&lt;script&gt;&quot;qr"));
});

// ==================== 5. Live Browser QR Dock & Silent Fallback ====================

test("Live Browser QR Dock handles detected/updated/actions/cleared lifecycle and XSS escaping", async () => {
  const { api } = loadInlineMedia();
  const container = new MiniEl("div");
  const host = new MiniEl("div");
  host.setAttribute("data-browser-qr-dock-host", "");
  host.classList.add("hidden");
  container.appendChild(host);

  const calls = [];
  const openedUrls = [];
  const chat = { id: "chat_qr", activeBrowserQrs: [] };
  const opts = {
    api: async (url, init) => { calls.push([init?.method || "GET", url]); return { ok: true }; },
    onOpenUrl: (cid, u) => openedUrls.push([cid, u]),
    onQrsChanged: (cid, qrs) => { chat.activeBrowserQrs = qrs; },
  };

  // detected
  api.applyBrowserQrEvent({
    phase: "detected",
    chatId: "chat_qr",
    qr: {
      key: "qr_1", chatId: "chat_qr", imageUrl: "/api/chats/chat_qr/resources/r1/qr-image",
      title: '扫码<script>"', pageUrl: "https://sso.example.com/qr", watchId: "w_99", watchReason: "等待登录",
    },
  });
  api.syncBrowserQrDock(container, chat, opts);
  assert.equal(host.classList.contains("hidden"), false);
  assert.ok(host.innerHTML.includes("sso.example.com"));
  assert.ok(host.innerHTML.includes("等待登录"));
  assert.ok(!host.innerHTML.includes("<script>"));
  assert.ok(host.innerHTML.includes('data-preview-qr="1"'));

  // open url, scan, resume, dismiss
  host.querySelector("[data-qr-dock-open]").click();
  assert.deepEqual(openedUrls, [["chat_qr", "https://sso.example.com/qr"]]);

  const flush = () => new Promise((r) => setImmediate(r));
  host.querySelector("[data-qr-dock-scan]").click();
  await flush();
  assert.deepEqual(calls[0], ["POST", "/api/chats/chat_qr/browser/qrs/scan"]);

  host.querySelector("[data-qr-dock-resume]").click();
  await flush();
  assert.deepEqual(calls[1], ["POST", "/api/chats/chat_qr/browser/watches/w_99/resume"]);

  host.querySelector("[data-qr-dock-dismiss]").click();
  await flush();
  assert.deepEqual(calls[2], ["DELETE", "/api/chats/chat_qr/browser/qrs/qr_1"]);
  assert.equal(host.classList.contains("hidden"), true);
  assert.equal(chat.activeBrowserQrs.length, 0);

  // cleared via SSE
  api.applyBrowserQrEvent({ phase: "detected", chatId: "chat_qr", qr: { key: "qr_2", imageUrl: "/api/chats/chat_qr/resources/r2/qr-image", title: "QR2" } });
  api.syncBrowserQrDock(container, chat, opts);
  assert.equal(host.classList.contains("hidden"), false);
  api.applyBrowserQrEvent({ phase: "cleared", chatId: "chat_qr", activeQrs: [] });
  api.syncBrowserQrDock(container, chat, opts);
  assert.equal(host.classList.contains("hidden"), true);
});

test("bindInlineMedia silently removes failed silentFallback tiles and shows fallback for real resource errors", () => {
  const { api } = loadInlineMedia();
  const root = new MiniEl("div");
  root.innerHTML = api.renderInlineMediaHtml([
    { dedupeKey: "p1", src: "/api/chats/c1/files/raw?path=%2Fmissing.png", name: "missing.png", silentFallback: true },
  ]);
  api.bindInlineMedia(root);
  root.querySelector("img").dispatchEvent({ type: "error" });
  assert.equal(root.querySelector(".cim-tile"), null);
  assert.equal(root.querySelector(".cim-group"), null);

  const root2 = new MiniEl("div");
  root2.innerHTML = api.renderInlineMediaHtml([
    { dedupeKey: "r1", src: "/api/chats/c1/files/raw?path=%2Freal.png", name: "real.png", silentFallback: false },
  ]);
  api.bindInlineMedia(root2);
  root2.querySelector("img").dispatchEvent({ type: "error" });
  assert.equal(root2.querySelector("img").style.display, "none");
  assert.equal(root2.querySelector(".cim-img-fallback")?.textContent, "图片暂不可用");
});

// ==================== 6. ASCII QR, Lightbox QR Mode, SSE Delta & Calm Monochrome CSS ====================

test("isAsciiQrCode detects Unicode block QR codes and rejects regular text", () => {
  const { api } = loadInlineMedia();
  const qr = [
    "█▀▀▀▀▀█ ▄ █▀▀▀▀▀█",
    "█ ███ █ █ █ ███ █",
    "█ ▀▀▀ █ ▄ █ ▀▀▀ █",
    "▀▀▀▀▀▀▀ █ ▀▀▀▀▀▀▀",
    "█▄▄█▄▀█▀▄ █▄▀▄█▄█",
    "█▀▀▀▀▀█ ▀▄█ █ ▄ █",
  ].join("\n");
  assert.equal(api.isAsciiQrCode(qr), true);
  assert.equal(api.isAsciiQrCode("const x = 1;\nconsole.log(x);"), false);
});

test("Image Lightbox toggles is-qr-preview class cleanly for QR previews", () => {
  const { api, body } = loadLightbox();
  api.open("/api/chats/c1/resources/r1/qr-image", "QR", { isQr: true });
  const img = body.querySelector(".t3-lightbox-img");
  assert.equal(img.classList.contains("is-qr-preview"), true);
  api.close();
  assert.equal(img.classList.contains("is-qr-preview"), false);
  api.open("/api/chats/c1/files/raw?path=%2Fa.png", "Normal");
  assert.equal(img.classList.contains("is-qr-preview"), false);
});

test("sse-delta-client preserves and updates activeBrowserQrs across summary merge and meta delta", async () => {
  const { mergeSummaryIntoHydratedChat, applyChatMetaDelta } = await import("../src/ui/modules/sse-delta-client.js");
  const prev = { id: "c1", _summary: false, timeline: [], activeBrowserQrs: [{ key: "k1", imageUrl: "/api/chats/c1/resources/r1/qr-image" }] };
  const merged = mergeSummaryIntoHydratedChat(prev, { id: "c1", _summary: true, activeBrowserQrs: undefined });
  assert.equal(merged.activeBrowserQrs.length, 1);

  const nextQrs = [{ key: "k2", imageUrl: "/api/chats/c1/resources/r2/qr-image" }];
  assert.equal(applyChatMetaDelta(merged, { activeBrowserQrs: nextQrs }), true);
  assert.equal(merged.activeBrowserQrs[0].key, "k2");
  assert.equal(applyChatMetaDelta(merged, { activeBrowserQrs: null }), false);
  assert.equal(merged.activeBrowserQrs[0].key, "k2");
});

test("CSS strictly obeys Calm Monochrome redlines, object-fit: contain, and pure-white QR quiet zone in light & dark themes", () => {
  const cimCss = readUi("modules/chat-inline-media.css");
  const lbCss = readUi("image-lightbox.css");
  assert.ok(!/border-left\s*:\s*[2-9]px\s+solid/i.test(cimCss), "must not have colored left bar");
  assert.ok(!/dashed/i.test(cimCss), "must not use dashed borders");
  assert.ok(!/@keyframes|animation\s*:/i.test(cimCss), "must not use pulse/spin animations");
  assert.ok(/object-fit\s*:\s*contain/.test(cimCss), "must use object-fit: contain");
  assert.ok(/html\.dark\s+\.cim-qr-pad[\s\S]*?background\s*:\s*#ffffff/i.test(cimCss), "QR pad must stay white in dark mode");
  assert.ok(/html\.dark\s+\.prose\s+pre\.md-qr-ascii[\s\S]*?background\s*:\s*#ffffff/i.test(cimCss), "ASCII QR must stay white in dark mode");
  assert.ok(/html\.dark\s+\.t3-lightbox-img\.is-qr-preview[\s\S]*?background\s*:\s*#ffffff/i.test(lbCss), "lightbox QR must stay white in dark mode");
  assert.ok(!/\.cim-grid\b/.test(cimCss), "legacy .cim-grid styles must be removed");
  assert.match(cimCss, /\.cim-carousel-track\s*\{[\s\S]*?overflow-x:\s*auto[\s\S]*?scroll-snap-type:\s*x mandatory[\s\S]*?overscroll-behavior-x:\s*contain[\s\S]*?scrollbar-width:\s*none/);
  assert.match(cimCss, /\.cim-tile\s*\{[\s\S]*?flex:\s*0 0 100%[\s\S]*?scroll-snap-align:\s*start/);
  assert.match(cimCss, /\.cim-carousel\.is-single\s+\.cim-carousel-nav[\s\S]*?display:\s*none/);
  assert.match(cimCss, /\.cim-carousel-nav\s*\{[\s\S]*?rgba\(16,\s*16,\s*20,\s*0\.64\)[\s\S]*?backdrop-filter:\s*blur\(8px\)/);
  assert.match(cimCss, /\.cim-carousel-dot\.is-active\s*\{[\s\S]*?background:\s*var\(--text\)/);
  assert.match(cimCss, /\.cim-carousel-dot\s*\{[\s\S]*?background:\s*var\(--border-strong\)/);
  assert.match(cimCss, /\.cim-carousel-counter\s*\{[\s\S]*?color:\s*var\(--text-muted\)/);
});

// ==================== 6b. Horizontal Image Carousel ====================

test("carousel renders single vs multi-image vs >10 images while keeping QR cards independent", () => {
  const { api } = loadInlineMedia();
  const mkImg = (i) => ({ id: `i${i}`, dedupeKey: `rid:i${i}`, isQr: false, src: `/api/chats/c1/files/raw?path=%2Fs%2F${i}.png`, name: `shot_${i}.png`, openPath: `/s/${i}.png` });

  // Multi-image + QR card
  const root = new MiniEl("div");
  root.innerHTML = api.renderInlineMediaHtml([
    { id: "qr1", dedupeKey: "rid:qr1", isQr: true, src: "/api/chats/c1/resources/qr1/qr-image", title: "扫码登录" },
    mkImg(1), mkImg(2), mkImg(3),
  ], { chatId: "c1" });
  const qr = root.querySelector(".cim-qr-card");
  const carousel = root.querySelector(".cim-carousel");
  assert.ok(qr && !qr.closest(".cim-carousel"), "QR card must stay outside carousel");
  assert.ok(carousel && !carousel.classList.contains("is-single"));
  assert.equal(carousel.querySelectorAll(".cim-tile").length, 3);
  assert.equal(carousel.querySelectorAll("[data-preview-img]").length, 3);
  assert.equal(carousel.querySelector("[data-cim-prev]").hasAttribute("disabled"), true);
  assert.equal(carousel.querySelector("[data-cim-next]").hasAttribute("disabled"), false);
  assert.equal(carousel.querySelector("[data-cim-counter]").textContent, "1 / 3");
  const dots = carousel.querySelectorAll("[data-cim-dot]");
  assert.equal(dots.length, 3);
  assert.equal(dots[0].classList.contains("is-active"), true);
  assert.equal(dots[0].getAttribute("aria-current"), "true");
  assert.equal(dots[1].classList.contains("is-active"), false);

  // >10 images omits dots but keeps counter
  const many = new MiniEl("div");
  many.innerHTML = api.renderInlineMediaHtml(Array.from({ length: 12 }, (_, i) => mkImg(i + 1)), { chatId: "c1" });
  assert.equal(many.querySelector("[data-cim-counter]").textContent, "1 / 12");
  assert.equal(many.querySelector("[data-cim-dots]"), null);
});

test("carousel handles arrow clicks, dot jumps, scroll sync, event isolation, and idempotent binding", () => {
  const { api } = loadInlineMedia();
  const mkImg = (i) => ({ id: `i${i}`, dedupeKey: `rid:i${i}`, src: `/api/chats/c1/files/raw?path=%2Fs%2F${i}.png`, name: `img_${i}.png` });
  const root = new MiniEl("div");
  let parentClicks = 0;
  root.addEventListener("click", () => { parentClicks += 1; });
  root.innerHTML = api.renderInlineMediaHtml([mkImg(1), mkImg(2), mkImg(3)], { chatId: "c1" });

  const carousel = root.querySelector("[data-cim-carousel]");
  const track = carousel.querySelector("[data-cim-track]");
  const prev = carousel.querySelector("[data-cim-prev]");
  const next = carousel.querySelector("[data-cim-next]");
  const counter = carousel.querySelector("[data-cim-counter]");
  const scrollCalls = [];
  track.clientWidth = 400;
  track.scrollLeft = 0;
  track.scrollTo = (arg) => { scrollCalls.push(arg); };

  api.bindInlineMedia(root);
  api.bindInlineMedia(root); // idempotent

  // Click next (smooth scroll intermediate tick must not flicker back to 0)
  next.click();
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].left, 400);
  assert.equal(scrollCalls[0].behavior, "smooth");
  assert.equal(counter.textContent, "2 / 3");
  assert.equal(prev.disabled, false);
  assert.equal(next.disabled, false);
  assert.equal(parentClicks, 0, "arrow click must stop propagation");
  let dots = carousel.querySelectorAll("[data-cim-dot]");
  assert.equal(dots[0].classList.contains("is-active"), false);
  assert.equal(dots[0].getAttribute("aria-current"), null);
  assert.equal(dots[1].classList.contains("is-active"), true);
  assert.equal(dots[1].getAttribute("aria-current"), "true");

  // Intermediate smooth scroll frame stays at 2 / 3
  track.scrollLeft = 120;
  track.dispatchEvent({ type: "scroll" });
  assert.equal(counter.textContent, "2 / 3");

  // Arrival clears pending target
  track.scrollLeft = 400;
  track.dispatchEvent({ type: "scroll" });
  assert.equal(counter.textContent, "2 / 3");

  // Jump via dot to index 2 (last slide)
  dots[2].click();
  assert.equal(scrollCalls.length, 2);
  assert.equal(scrollCalls[1].left, 800);
  assert.equal(scrollCalls[1].behavior, "smooth");
  assert.equal(counter.textContent, "3 / 3");
  assert.equal(next.disabled, true);
  assert.equal(parentClicks, 0, "dot click must stop propagation");

  // Manual wheel swipe clears pending and syncs scroll position back to index 0
  track.dispatchEvent({ type: "wheel" });
  track.scrollLeft = 0;
  track.dispatchEvent({ type: "scroll" });
  assert.equal(counter.textContent, "1 / 3");
  assert.equal(prev.disabled, true);
  assert.equal(next.disabled, false);

  // scrollend syncs cleanly
  track.scrollLeft = 800;
  track.dispatchEvent({ type: "scrollend" });
  assert.equal(counter.textContent, "3 / 3");

  // Fallback without scrollTo mutates scrollLeft directly
  const rootNoScrollTo = new MiniEl("div");
  rootNoScrollTo.innerHTML = api.renderInlineMediaHtml([mkImg(1), mkImg(2)], { chatId: "c1" });
  const t2 = rootNoScrollTo.querySelector("[data-cim-track]");
  t2.clientWidth = 300;
  t2.scrollLeft = 0;
  api.bindInlineMedia(rootNoScrollTo);
  rootNoScrollTo.querySelector("[data-cim-next]").click();
  assert.equal(t2.scrollLeft, 300);
  assert.equal(rootNoScrollTo.querySelector("[data-cim-counter]").textContent, "2 / 2");
  rootNoScrollTo.querySelector("[data-cim-prev]").click();
  assert.equal(t2.scrollLeft, 0);
  assert.equal(rootNoScrollTo.querySelector("[data-cim-counter]").textContent, "1 / 2");
});

test("carousel degrades gracefully when silent fallback images fail (3->2->1->0, preserves QR card, 12->10 creates dots)", () => {
  const { api } = loadInlineMedia();
  const mkSilent = (i) => ({ id: `s${i}`, dedupeKey: `rid:s${i}`, src: `/api/chats/c1/files/raw?path=%2Fs%2F${i}.png`, name: `s_${i}.png`, silentFallback: true });

  const root = new MiniEl("div");
  root.innerHTML = api.renderInlineMediaHtml([
    { id: "qr1", dedupeKey: "rid:qr1", isQr: true, src: "/api/chats/c1/resources/qr1/qr-image", title: "QR" },
    mkSilent(1), mkSilent(2), mkSilent(3),
  ], { chatId: "c1" });
  api.bindInlineMedia(root);
  const carousel = root.querySelector("[data-cim-carousel]");
  const track = carousel.querySelector("[data-cim-track]");
  track.clientWidth = 400;
  track.scrollLeft = 800; // viewing 3rd slide
  track.dispatchEvent({ type: "scrollend" });
  assert.equal(carousel.querySelector("[data-cim-counter]").textContent, "3 / 3");

  // Fail 3rd slide -> 2 / 2, dots shrink to 2
  carousel.querySelectorAll(".cim-tile img")[2].dispatchEvent({ type: "error" });
  assert.equal(carousel.querySelectorAll(".cim-tile").length, 2);
  assert.equal(carousel.querySelector("[data-cim-counter]").textContent, "2 / 2");
  assert.equal(carousel.querySelectorAll("[data-cim-dot]").length, 2);
  assert.equal(carousel.querySelector("[data-cim-next]").disabled, true);
  assert.equal(track.scrollLeft, 400);

  // Fail another slide -> degrades to single card without arrows/bar
  carousel.querySelectorAll(".cim-tile img")[1].dispatchEvent({ type: "error" });
  assert.equal(carousel.classList.contains("is-single"), true);
  assert.equal(carousel.querySelector("[data-cim-prev]"), null);
  assert.equal(carousel.querySelector("[data-cim-next]"), null);
  assert.equal(carousel.querySelector("[data-cim-counter]"), null);

  // Fail last slide -> carousel removed, QR card and .cim-group stay intact
  carousel.querySelector(".cim-tile img").dispatchEvent({ type: "error" });
  assert.equal(root.querySelector(".cim-carousel"), null);
  assert.ok(root.querySelector(".cim-group"));
  assert.ok(root.querySelector(".cim-qr-card"));

  // 12 -> 10 dynamically populates dots
  const many = new MiniEl("div");
  many.innerHTML = api.renderInlineMediaHtml(Array.from({ length: 12 }, (_, i) => mkSilent(i + 1)), { chatId: "c1" });
  api.bindInlineMedia(many);
  assert.equal(many.querySelector("[data-cim-dots]"), null);
  many.querySelectorAll(".cim-tile img")[11].dispatchEvent({ type: "error" });
  many.querySelectorAll(".cim-tile img")[10].dispatchEvent({ type: "error" });
  assert.equal(many.querySelector("[data-cim-counter]").textContent, "1 / 10");
  assert.equal(many.querySelectorAll("[data-cim-dot]").length, 10);
});

// ==================== 7. Integration Regressions (Dock Preview, Scan Target, Browser QR Dedupe) ====================

test("regression: syncBrowserQrDock invokes onRendered only on DOM updates and app.js wires bindImagePreviewClicks", () => {
  const { api } = loadInlineMedia();
  const container = new MiniEl("div");
  const host = new MiniEl("div");
  host.setAttribute("data-browser-qr-dock-host", "");
  host.classList.add("hidden");
  container.appendChild(host);

  const renderedHosts = [];
  const chat = {
    id: "chat_rend",
    activeBrowserQrs: [{ key: "q1", imageUrl: "/api/chats/chat_rend/resources/r1/qr-image?v=1", title: "扫码登录", target: "background", tabId: "bg-7", updatedAt: 10 }],
  };
  const opts = { onRendered: (h) => renderedHosts.push(h) };
  api.syncBrowserQrDock(container, chat, opts);
  assert.equal(renderedHosts.length, 1);
  assert.equal(renderedHosts[0], host);

  // Same signature tick must not re-render or duplicate-bind
  api.syncBrowserQrDock(container, chat, opts);
  assert.equal(renderedHosts.length, 1);

  // Changing tabId triggers re-render + onRendered
  api.applyBrowserQrEvent({
    phase: "updated",
    chatId: "chat_rend",
    qr: { key: "q1", imageUrl: "/api/chats/chat_rend/resources/r1/qr-image?v=2", title: "扫码登录", target: "background", tabId: "bg-8", updatedAt: 10 },
  });
  api.syncBrowserQrDock(container, chat, opts);
  assert.equal(renderedHosts.length, 2);

  // Verify app.js binds image preview clicks in syncBrowserQrDockForContainer
  const appSrc = readUi("app.js");
  assert.match(appSrc, /function syncBrowserQrDockForContainer[\s\S]{0,400}onRendered:\s*\(host\)\s*=>\s*bindImagePreviewClicks\(host\)/);
});

test("regression: QR refresh passes target and tabId in POST body for both inline card and live dock", async () => {
  const { api } = loadInlineMedia();
  const calls = [];
  const mockApi = async (url, init) => { calls.push({ url, method: init?.method, body: init?.body }); return { ok: true }; };
  const flush = () => new Promise((r) => setImmediate(r));

  // Inline QR card
  const cardRoot = new MiniEl("div");
  cardRoot.innerHTML = api.renderInlineMediaHtml([{
    id: "r_bg", dedupeKey: "rid:r_bg", isQr: true, isBrowserQr: true,
    src: "/api/chats/c_scan/resources/r_bg/qr-image", title: "后台二维码",
    pageUrl: "https://login.example.com", target: "background", tabId: "bg-42",
  }], { chatId: "c_scan" });
  const cardScanBtn = cardRoot.querySelector("[data-cim-qr-scan]");
  assert.equal(cardScanBtn.getAttribute("data-qr-target"), "background");
  assert.equal(cardScanBtn.getAttribute("data-qr-tab-id"), "bg-42");
  api.bindInlineMedia(cardRoot, { api: mockApi });
  cardScanBtn.click();
  await flush();
  assert.deepEqual(calls[0], {
    url: "/api/chats/c_scan/browser/qrs/scan",
    method: "POST",
    body: JSON.stringify({ target: "background", tabId: "bg-42" }),
  });

  // Live Browser QR Dock (background tab + fallback empty payload)
  const container = new MiniEl("div");
  const host = new MiniEl("div");
  host.setAttribute("data-browser-qr-dock-host", "");
  container.appendChild(host);
  api.syncBrowserQrDock(container, {
    id: "c_scan",
    activeBrowserQrs: [
      { key: "k_bg", imageUrl: "/api/chats/c_scan/resources/r_bg/qr-image", title: "后台码", target: "background", tabId: "bg-99" },
      { key: "k_any", imageUrl: "/api/chats/c_scan/resources/r_any/qr-image", title: "通用码" },
    ],
  }, { api: mockApi });

  const dockBtns = host.querySelectorAll("[data-qr-dock-scan]");
  assert.equal(dockBtns.length, 2);
  assert.equal(dockBtns[0].getAttribute("data-qr-target"), "background");
  assert.equal(dockBtns[0].getAttribute("data-qr-tab-id"), "bg-99");
  dockBtns[0].click();
  await flush();
  assert.deepEqual(calls[1], {
    url: "/api/chats/c_scan/browser/qrs/scan",
    method: "POST",
    body: JSON.stringify({ target: "background", tabId: "bg-99" }),
  });

  dockBtns[1].click();
  await flush();
  assert.deepEqual(calls[2], {
    url: "/api/chats/c_scan/browser/qrs/scan",
    method: "POST",
    body: JSON.stringify({}),
  });
});

test("regression: auto-captured browser QRs stay out of tail strip (active or expired), remain inline when cited, and qrCropUrl ?v= changes mediaSig", () => {
  const { api } = loadInlineMedia();
  const chat = {
    id: "c_dedupe",
    resources: [
      {
        id: "r_bqr_active", kind: "evidence", subtype: "qrcode", title: "活跃浏览器码",
        path: "/tmp/browser_qr_active.png", rawUrl: "/api/chats/c_dedupe/files/raw?path=%2Ftmp%2Fbrowser_qr_active.png",
        meta: { isQrCode: true, qrSource: "browser", active: true, qrCropUrl: "/api/chats/c_dedupe/resources/r_bqr_active/qr-image?v=1" },
        createdAt: 1000, updatedAt: 1000,
      },
      {
        id: "r_bqr_expired", kind: "evidence", subtype: "qrcode", title: "已过期浏览器码",
        path: "/tmp/browser_qr_expired.png", rawUrl: "/api/chats/c_dedupe/files/raw?path=%2Ftmp%2Fbrowser_qr_expired.png",
        meta: { isQrCode: true, qrSource: "browser", active: false, qrCropUrl: "/api/chats/c_dedupe/resources/r_bqr_expired/qr-image?v=1" },
        createdAt: 9000, updatedAt: 9000,
      },
      {
        id: "r_bqr_cited", kind: "evidence", subtype: "qrcode", title: "被正文引用浏览器码",
        path: "/tmp/browser_qr_cited.png", rawUrl: "/api/chats/c_dedupe/files/raw?path=%2Ftmp%2Fbrowser_qr_cited.png",
        meta: { isQrCode: true, qrSource: "browser", active: false, qrCropUrl: "/api/chats/c_dedupe/resources/r_bqr_cited/qr-image?v=1" },
        createdAt: 9500, updatedAt: 9500,
      },
      {
        id: "r_normal", kind: "evidence", path: "/tmp/regular_shot.png",
        rawUrl: "/api/chats/c_dedupe/files/raw?path=%2Ftmp%2Fregular_shot.png", mimeType: "image/png",
        createdAt: 12000, updatedAt: 12000,
      },
    ],
  };

  const idx1 = api.buildChatImageIndex(chat);
  const plan = api.planTimelineInlineMedia(chat, [{ id: "m1", kind: "member", ts: 2000, text: "请看 browser_qr_cited.png" }], idx1);
  assert.deepEqual([...plan.byMessageId.get("m1").map((x) => x.id)], ["r_bqr_cited"]);
  assert.deepEqual([...plan.tailImages.map((x) => x.id)], ["r_normal"]);

  // Verify qrCropUrl ?v= change invalidates mediaSig even when updatedAt is unchanged
  const chatV2 = {
    ...chat,
    resources: chat.resources.map((r) =>
      r.id === "r_bqr_active"
        ? { ...r, meta: { ...r.meta, qrCropUrl: "/api/chats/c_dedupe/resources/r_bqr_active/qr-image?v=2" } }
        : r,
    ),
  };
  const idx2 = api.buildChatImageIndex(chatV2);
  assert.notEqual(idx2.mediaSig, idx1.mediaSig);

  // Verify syncTailMediaForContainer in app.js excludes isAutoBrowserQr
  const appSrc = readUi("app.js");
  assert.match(appSrc, /const tail = idx\.items\.filter\(\(it\) => !it\.isAutoBrowserQr &&/);
});

test("regression: orphan sub-role resources never attach to owner bubbles; prefer moderator member or tailImages", () => {
  const { api } = loadInlineMedia();
  const chat = {
    id: "c_orphan",
    resources: [
      { id: "r_w1", kind: "evidence", path: "/s/worker_shot_one.png", rawUrl: "/api/chats/c_orphan/files/raw?path=%2Fs%2Fworker_shot_one.png", mimeType: "image/png", meta: { messageId: "msg_worker_1", memberLabel: "研发-子角色" }, createdAt: 2000 },
      { id: "r_w2", kind: "evidence", path: "/s/worker_shot_two.png", rawUrl: "/api/chats/c_orphan/files/raw?path=%2Fs%2Fworker_shot_two.png", mimeType: "image/png", meta: { messageId: "msg_worker_1", memberLabel: "研发-子角色" }, createdAt: 2500 },
      { id: "r_w3", kind: "evidence", path: "/s/worker_after_mod.png", rawUrl: "/api/chats/c_orphan/files/raw?path=%2Fs%2Fworker_after_mod.png", mimeType: "image/png", meta: { messageId: "msg_worker_2", memberLabel: "研发-子角色" }, createdAt: 15000 },
    ],
  };
  const idx = api.buildChatImageIndex(chat);

  // Case A: Only owner message exists (1s before worker shots) -> must go to tailImages, never owner bubble
  const ownerOnlyPlan = api.planTimelineInlineMedia(chat, [{ id: "msg_owner_1", kind: "owner", ts: 1000, text: "帮我看看" }], idx);
  assert.equal(ownerOnlyPlan.byMessageId.has("msg_owner_1"), false);
  assert.deepEqual([...ownerOnlyPlan.tailImages.map((x) => x.id)], ["r_w1", "r_w2", "r_w3"]);

  // Case B: Owner at 1000, hidden worker msg, moderator reply at 8000 -> r_w1 & r_w2 attach to moderator, r_w3 goes to tailImages
  const withModPlan = api.planTimelineInlineMedia(chat, [
    { id: "msg_owner_1", kind: "owner", ts: 1000, text: "帮我看看" },
    { id: "msg_mod_1", kind: "member", ts: 8000, sender: { role: "moderator", label: "主管理" }, text: "已收口" },
  ], idx);
  assert.equal(withModPlan.byMessageId.has("msg_owner_1"), false);
  assert.deepEqual([...withModPlan.byMessageId.get("msg_mod_1").map((x) => x.id)], ["r_w1", "r_w2"]);
  assert.deepEqual([...withModPlan.tailImages.map((x) => x.id)], ["r_w3"]);

  // Case C: Both sub-role member and moderator follow -> prefer moderator reply
  const preferModPlan = api.planTimelineInlineMedia(
    { id: "c_p", resources: [chat.resources[0]] },
    [
      { id: "m_sub", kind: "member", ts: 2200, sender: { role: "dev", label: "研发" }, text: "处理中" },
      { id: "m_mod", kind: "member", ts: 2400, sender: { role: "moderator", label: "主管理" }, text: "汇总" },
    ],
  );
  assert.deepEqual([...preferModPlan.byMessageId.get("m_mod").map((x) => x.id)], ["r_w1"]);
  assert.equal(preferModPlan.byMessageId.has("m_sub"), false);
});

test("regression: balanced-paren and space/angle markdown links, qr-image ?v= tail dedupe, and visual CSS rules", () => {
  const { api } = loadInlineMedia();
  const chat = { id: "c_links", defaultCwd: "/ws", resources: [] };
  const imgs = api.collectMessageInlineImages(chat, {
    id: "m1",
    kind: "member",
    text: [
      "带括号链接：[图1](https://cdn.example.com/shots/report_(1).png)",
      "带空格尖括号：[图2](<file:///tmp/my shot.png>)",
      "带空格路径：[图3](file:///tmp/dir with space/out.webp)",
    ].join("\n"),
  });
  assert.ok(imgs.some((x) => x.src === "https://cdn.example.com/shots/report_(1).png"));
  assert.ok(imgs.some((x) => x.openPath === "/tmp/my shot.png"));
  assert.ok(imgs.some((x) => x.openPath === "/tmp/dir with space/out.webp"));

  // Check app.js normalizes /qr-image query variants in syncTailMediaForContainer
  const appSrc = readUi("app.js");
  assert.match(appSrc, /const normQr = \(u\) =>/);
  assert.match(appSrc, /!normQr\(it\.src\) \|\| !shown\.has\(normQr\(it\.src\)\)/);

  // Check CSS visual fixes
  const cimCss = readUi("modules/chat-inline-media.css");
  const lbCss = readUi("image-lightbox.css");
  assert.match(cimCss, /\.cim-qr-card\s*\{[\s\S]*?max-width:\s*580px/);
  assert.match(cimCss, /\.cim-btn:focus-visible/);
  assert.match(lbCss, /\.t3-lightbox-img\.is-qr-preview[\s\S]*?object-fit:\s*contain/);
  assert.match(lbCss, /\.t3-lightbox-img\.is-qr-preview[\s\S]*?background-clip:\s*padding-box/);
});
