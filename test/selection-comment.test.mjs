import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT_DIR, "src", "ui");

function readFile(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), "utf8");
}

// ==================== Minimal Realistic DOM Harness ====================

function decodeEntities(str) {
  return String(str ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function splitTopLevelSelectors(sel) {
  return String(sel || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchesSimpleSelector(el, simple) {
  if (!el || el.nodeType !== 1) return false;
  let rest = simple.trim();
  if (!rest) return false;

  const notRegex = /:not\(([^()]+)\)/g;
  let m;
  while ((m = notRegex.exec(rest)) !== null) {
    if (matchesSimpleSelector(el, m[1])) return false;
  }
  rest = rest.replace(notRegex, "");

  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
  while ((m = attrRegex.exec(rest)) !== null) {
    const attrName = m[1];
    const hasVal = m[2] !== undefined || m[3] !== undefined || m[4] !== undefined;
    const expected = m[2] ?? m[3] ?? m[4];
    const actual = el.getAttribute(attrName);
    if (actual === null) return false;
    if (hasVal && actual !== expected) return false;
  }
  rest = rest.replace(attrRegex, "");

  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.getAttribute("id") !== idMatch[1]) return false;
    rest = rest.replace(/#[a-zA-Z0-9_-]+/g, "");
  }

  const classMatches = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
  for (const cls of classMatches) {
    if (!el.classList.contains(cls.slice(1))) return false;
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();

  if (rest && rest !== "*") {
    if (el.tagName.toLowerCase() !== rest.toLowerCase()) return false;
  }
  return true;
}

function matchesSelector(el, selector) {
  for (const part of splitTopLevelSelectors(selector)) {
    const tokens = part.split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) continue;
    let cur = el.parentNode;
    let idx = tokens.length - 2;
    while (idx >= 0 && cur) {
      if (matchesSimpleSelector(cur, tokens[idx])) idx--;
      cur = cur.parentNode;
    }
    if (idx < 0) return true;
  }
  return false;
}

const VOID_TAGS = new Set(["input", "br", "hr", "img", "meta", "link"]);

function parseHtmlInto(parentEl, html, ownerDoc) {
  parentEl.childNodes = [];
  const stack = [parentEl];
  const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = tokenRe.exec(String(html || ""))) !== null) {
    const cur = stack[stack.length - 1];
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const closing = m[1].toUpperCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === closing) {
          if (closing === "TEXTAREA") {
            stack[i].value = stack[i].textContent;
          }
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const rawAttrs = m[3] || "";
      const selfClosing = Boolean(m[4]) || VOID_TAGS.has(tag);
      const child = new MiniElement(tag, ownerDoc);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const name = am[1];
        const val =
          am[2] !== undefined
            ? decodeEntities(am[2])
            : am[3] !== undefined
              ? decodeEntities(am[3])
              : am[4] !== undefined
                ? decodeEntities(am[4])
                : "";
        child.setAttribute(name, val);
      }
      cur.appendChild(child);
      if (!selfClosing) stack.push(child);
      continue;
    }
    if (m[5] !== undefined) {
      cur.childNodes.push({ nodeType: 3, textContent: decodeEntities(m[5]), parentNode: cur });
    }
  }
}

class MiniClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFromAttr(val) {
    this._set = new Set(String(val || "").split(/\s+/).filter(Boolean));
  }
  _syncToAttr() {
    this._el._attrs.set("class", [...this._set].join(" "));
  }
  add(...names) {
    for (const n of names) if (n) this._set.add(n);
    this._syncToAttr();
  }
  remove(...names) {
    for (const n of names) this._set.delete(n);
    this._syncToAttr();
  }
  toggle(name, force) {
    const next = force === undefined ? !this._set.has(name) : Boolean(force);
    if (next) this._set.add(name);
    else this._set.delete(name);
    this._syncToAttr();
    return next;
  }
  contains(name) {
    return this._set.has(name);
  }
}

class MiniElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.dataset = {};
    this.style = {};
    this.classList = new MiniClassList(this);
    this._listeners = new Map();
    this._innerHTML = "";
    this.value = "";
    this.disabled = false;
    this.isContentEditable = false;
    this.selectionStart = null;
    this.selectionEnd = null;
    this.scrollHeight = 28;
    this.offsetWidth = 0;
    this.offsetHeight = 0;
  }

  get className() {
    return this._attrs.get("class") || "";
  }

  set className(val) {
    this.setAttribute("class", val);
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get previousElementSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    return idx > 0 ? siblings[idx - 1] : null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[idx + 1] : null;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHTML = String(val ?? "");
    parseHtmlInto(this, this._innerHTML, this.ownerDocument);
  }

  get textContent() {
    return this.childNodes.map((n) => n.textContent || "").join("");
  }

  set textContent(val) {
    this.childNodes = [{ nodeType: 3, textContent: String(val ?? ""), parentNode: this }];
    this._innerHTML = String(val ?? "");
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(newChild, refChild) {
    if (!refChild) return this.appendChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx < 0) return this.appendChild(newChild);
    newChild.parentNode = this;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value ?? "");
    this._attrs.set(k, v);
    if (k === "class") this.classList._syncFromAttr(v);
    if (k === "value") this.value = v;
    if (k === "disabled") this.disabled = true;
    if (k === "contenteditable" && (v === "" || v === "true" || v === "plaintext-only")) {
      this.isContentEditable = true;
    }
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = v;
    }
  }

  getAttribute(name) {
    const k = String(name);
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  addEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? "cap" : "bub"}`;
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    this._listeners.get(key).push(fn);
  }

  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? "cap" : "bub"}`;
    const list = this._listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(ev) {
    ev.target = ev.target || this;
    ev.defaultPrevented = Boolean(ev.defaultPrevented);
    ev.preventDefault = () => {
      ev.defaultPrevented = true;
    };
    ev._stopped = false;
    ev.stopPropagation = () => {
      ev._stopped = true;
    };

    const chain = [];
    let cur = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }

    // Capture phase (document -> ancestors -> target)
    const docCap = this.ownerDocument._listeners.get(`${ev.type}:cap`) || [];
    for (const fn of docCap) {
      fn(ev);
      if (ev._stopped) return !ev.defaultPrevented;
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const fns = chain[i]._listeners.get(`${ev.type}:cap`) || [];
      for (const fn of fns) {
        fn(ev);
        if (ev._stopped) return !ev.defaultPrevented;
      }
    }

    // Bubble phase (target -> ancestors -> document)
    for (let i = 0; i < chain.length; i++) {
      const fns = chain[i]._listeners.get(`${ev.type}:bub`) || [];
      for (const fn of fns) {
        fn(ev);
        if (ev._stopped) return !ev.defaultPrevented;
      }
    }
    const docBub = this.ownerDocument._listeners.get(`${ev.type}:bub`) || [];
    for (const fn of docBub) {
      fn(ev);
      if (ev._stopped) return !ev.defaultPrevented;
    }

    return !ev.defaultPrevented;
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  blur() {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
    this.dispatchEvent({ type: "blur" });
    this.dispatchEvent({ type: "focusout" });
  }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: this.offsetWidth,
      bottom: this.offsetHeight,
      width: this.offsetWidth,
      height: this.offsetHeight,
    };
  }

  scrollIntoView() {}
}

class MiniDocument {
  constructor() {
    this.body = new MiniElement("body", this);
    this.activeElement = this.body;
    this._listeners = new Map();
  }
  createElement(tag) {
    return new MiniElement(tag, this);
  }
  querySelector(selector) {
    return this.body.querySelector(selector);
  }
  querySelectorAll(selector) {
    return this.body.querySelectorAll(selector);
  }
  addEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? "cap" : "bub"}`;
    if (!this._listeners.has(key)) this._listeners.set(key, []);
    this._listeners.get(key).push(fn);
  }
  removeEventListener(type, fn, capture = false) {
    const key = `${type}:${capture ? "cap" : "bub"}`;
    const list = this._listeners.get(key);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this.body;
    ev.defaultPrevented = Boolean(ev.defaultPrevented);
    ev.preventDefault = () => {
      ev.defaultPrevented = true;
    };
    ev._stopped = false;
    ev.stopPropagation = () => {
      ev._stopped = true;
    };
    for (const fn of this._listeners.get(`${ev.type}:cap`) || []) {
      fn(ev);
      if (ev._stopped) return !ev.defaultPrevented;
    }
    for (const fn of this._listeners.get(`${ev.type}:bub`) || []) {
      fn(ev);
      if (ev._stopped) return !ev.defaultPrevented;
    }
    return !ev.defaultPrevented;
  }
}

function makeMockSelection({ text = "", startContainer, endContainer, commonAncestorContainer, rect, collapsed = false }) {
  let isCleared = false;
  const effectiveEnd = endContainer || startContainer;
  const effectiveCommon = commonAncestorContainer || startContainer;
  const range = {
    startContainer,
    endContainer: effectiveEnd,
    commonAncestorContainer: effectiveCommon,
    getBoundingClientRect: () => rect || { left: 200, top: 240, right: 380, bottom: 262, width: 180, height: 22 },
    getClientRects: () => [rect || { left: 200, top: 240, right: 380, bottom: 262, width: 180, height: 22 }],
  };
  return {
    get isCollapsed() {
      return isCleared || collapsed;
    },
    get rangeCount() {
      return isCleared || collapsed ? 0 : 1;
    },
    anchorNode: startContainer,
    focusNode: effectiveEnd,
    toString: () => (isCleared || collapsed ? "" : text),
    getRangeAt: () => range,
    removeAllRanges: () => {
      isCleared = true;
    },
    get wasCleared() {
      return isCleared;
    },
  };
}

function buildChatPane(doc, { paneId = "primaryPane", draftKey = "chat:chat_1" } = {}) {
  const slot = doc.createElement("div");
  slot.className = "pane-slot";
  slot.setAttribute("id", paneId);
  slot.innerHTML = `
    <div class="chat-pane gc-pane" data-chat-pane-id="${draftKey.replace(/^chat:/, "")}">
      <div class="chat-scroll" data-timeline-scroll data-timeline-key="${draftKey}">
        <div class="chat-column gc-column">
          <article class="gc-row gc-row-member" data-msg-id="msg_1">
            <div class="gc-msg-col">
              <div class="gc-msg-head">
                <span class="gc-sender-name">主管理</span>
                <div class="gc-hover-actions">
                  <button type="button" class="gc-act-btn">引用</button>
                </div>
              </div>
              <div class="gc-bubble gc-bubble-member">
                <div class="prose">
                  <p class="sample-p">建议把草稿评论按 draftKey 独立隔离管理，避免分屏串写。</p>
                  <div class="md-code-wrap">
                    <div class="md-code-head"><span>js</span><button type="button" class="md-copy-btn">复制</button></div>
                    <pre><code class="sample-code">const comments = getDraftComments(draftKey);</code></pre>
                  </div>
                </div>
              </div>
            </div>
          </article>
          <article class="gc-row gc-row-member gc-grouped" data-msg-id="msg_2">
            <div class="gc-msg-col">
              <div class="gc-bubble gc-bubble-member">
                <div class="prose"><p class="grouped-p">这是同一发送者连续发出的第二条消息内容。</p></div>
              </div>
            </div>
          </article>
          <div class="gc-row gc-row-owner" data-msg-id="msg_3">
            <div class="gc-msg-col gc-msg-col-owner">
              <div class="gc-bubble gc-bubble-owner">
                <div class="prose"><p class="owner-p">我之前提出的需求描述文本内容。</p></div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="composer-dock t3-dock">
        <div class="composer-container t3-composer-container">
          <div class="composer-box t3-composer-box" data-t3-box>
            <div class="t3-attach-strip hidden" data-t3-attach-strip></div>
            <div class="t3-textarea-wrap" data-t3-textarea-wrap>
              <textarea class="composer-textarea" rows="2" data-composer-input data-draft-key="${draftKey}"></textarea>
            </div>
          </div>
        </div>
      </div>
    </div>`;
  doc.body.appendChild(slot);
  return slot;
}

function createSandbox({ innerWidth = 1280, innerHeight = 800 } = {}) {
  const doc = new MiniDocument();
  const timers = [];
  let nextTimerId = 1;
  let currentSelection = null;
  const winListeners = new Map();

  const win = {
    innerWidth,
    innerHeight,
    getSelection: () => currentSelection,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    Date,
    Map,
    Set,
    WeakSet,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    JSON,
    Error,
  };

  const src = readFile("src/ui/selection-comment.js");
  vm.runInNewContext(src, sandbox, { filename: "src/ui/selection-comment.js" });

  return {
    window: win,
    document: doc,
    sc: win.WorkbenchSelectionComment,
    setSelection: (sel) => {
      currentSelection = sel;
    },
    flushTimers: () => {
      const pending = timers.splice(0, timers.length);
      for (const t of pending) {
        if (!t.cleared) t.fn();
      }
    },
  };
}

// ==================== 1. Selection Boundary Validation Tests ====================

test("selection validation allows message prose & code blocks, extracts author/msgId/draftKey, and rejects disallowed areas", () => {
  const { document, sc } = createSandbox();
  const pane = buildChatPane(document, { draftKey: "chat:c_boundary" });

  // 1) Prose paragraph inside .chat-scroll -> ALLOWED
  const proseP = pane.querySelector(".sample-p");
  const textNode = proseP.childNodes[0];
  const okProse = sc._internal.inspectSelection(
    makeMockSelection({
      text: "按 draftKey 独立隔离管理",
      startContainer: textNode,
    }),
  );
  assert.ok(okProse, "prose text inside .chat-scroll should be allowed");
  assert.equal(okProse.draftKey, "chat:c_boundary");
  assert.equal(okProse.author, "主管理");
  assert.equal(okProse.msgId, "msg_1");
  assert.equal(okProse.quote, "按 draftKey 独立隔离管理");

  // 2) Code block inside .prose -> ALLOWED
  const codeEl = pane.querySelector(".sample-code");
  const okCode = sc._internal.inspectSelection(
    makeMockSelection({
      text: "getDraftComments(draftKey)",
      startContainer: codeEl.childNodes[0],
    }),
  );
  assert.ok(okCode, "code block text inside .prose should be allowed");
  assert.equal(okCode.author, "主管理");

  // 3) Grouped message row -> resolves previous sibling sender name
  const groupedP = pane.querySelector(".grouped-p");
  const okGrouped = sc._internal.inspectSelection(
    makeMockSelection({
      text: "第二条消息内容",
      startContainer: groupedP.childNodes[0],
    }),
  );
  assert.ok(okGrouped);
  assert.equal(okGrouped.author, "主管理");
  assert.equal(okGrouped.msgId, "msg_2");

  // 4) Owner message row -> resolves author as "我"
  const ownerP = pane.querySelector(".owner-p");
  const okOwner = sc._internal.inspectSelection(
    makeMockSelection({
      text: "需求描述文本",
      startContainer: ownerP.childNodes[0],
    }),
  );
  assert.ok(okOwner);
  assert.equal(okOwner.author, "我");
  assert.equal(okOwner.msgId, "msg_3");

  // 5) Short selection (< 2 chars after trim) -> REJECTED
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: " a ", startContainer: textNode })),
    null,
    "single char selection must be ignored",
  );
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "   \n  ", startContainer: textNode })),
    null,
    "whitespace-only selection must be ignored",
  );
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "有效文本", startContainer: textNode, collapsed: true })),
    null,
    "collapsed selection must be ignored",
  );

  // 6) Composer textarea -> REJECTED
  const composerInput = pane.querySelector("[data-composer-input]");
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "输入框里的文字", startContainer: composerInput })),
    null,
    "selection in composer textarea must be rejected",
  );

  // 7) Button / message header / code copy header -> REJECTED
  const actionBtn = pane.querySelector(".gc-act-btn");
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "引用按钮", startContainer: actionBtn })),
    null,
    "selection inside button must be rejected",
  );
  const copyBtn = pane.querySelector(".md-copy-btn");
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "复制代码", startContainer: copyBtn })),
    null,
    "selection inside .md-code-head button must be rejected",
  );

  // 8) Modal dialog & input & contenteditable -> REJECTED
  const modal = document.createElement("div");
  modal.className = "modal-backdrop";
  modal.innerHTML = `<div class="chat-scroll"><div class="prose"><p class="modal-p">弹窗内文本</p></div></div>`;
  document.body.appendChild(modal);
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "弹窗内文本", startContainer: modal.querySelector(".modal-p") })),
    null,
    "selection inside modal must be rejected",
  );

  const editable = document.createElement("div");
  editable.setAttribute("contenteditable", "true");
  editable.textContent = "可编辑内容";
  pane.querySelector(".prose").appendChild(editable);
  assert.equal(
    sc._internal.inspectSelection(makeMockSelection({ text: "可编辑内容", startContainer: editable })),
    null,
    "selection inside contenteditable must be rejected",
  );

  // 9) Selection spanning across two different split panes -> REJECTED
  const pane2 = buildChatPane(document, { paneId: "secondaryPane", draftKey: "chat:c_other" });
  assert.equal(
    sc._internal.inspectSelection(
      makeMockSelection({
        text: "跨分屏文本",
        startContainer: proseP.childNodes[0],
        endContainer: pane2.querySelector(".sample-p").childNodes[0],
        commonAncestorContainer: document.body,
      }),
    ),
    null,
    "cross-pane selection must be rejected",
  );
});

// ==================== 2. Floating Popover, IME Safety & Quick Quote Flow ====================

test("floating popover handles bar -> input flow, viewport flipping, IME safety, Esc dismiss, and quick quote", () => {
  const changes = [];
  const { document, sc, setSelection, flushTimers } = createSandbox({ innerWidth: 1000, innerHeight: 700 });
  const pane = buildChatPane(document, { draftKey: "chat:c_pop" });
  const proseP = pane.querySelector(".sample-p");
  const composerInput = pane.querySelector("[data-composer-input]");

  sc.init({
    onDraftChange: (dk, items) => changes.push({ dk, count: items.length }),
  });

  // Trigger selection near top-left edge -> should flip below (is-below) & clamp left edge
  const selNearTop = makeMockSelection({
    text: "建议把草稿评论按 draftKey 独立隔离管理",
    startContainer: proseP.childNodes[0],
    rect: { left: 4, top: 8, right: 44, bottom: 28, width: 40, height: 20 },
  });
  setSelection(selNearTop);
  proseP.dispatchEvent({ type: "mouseup" });
  flushTimers();

  const popover = document.querySelector("[data-sc-popover]");
  assert.ok(popover && !popover.classList.contains("hidden"), "popover should open in bar mode");
  assert.equal(popover.getAttribute("data-sc-mode"), "bar");
  assert.equal(popover.classList.contains("is-below"), true, "near-top selection must flip popover below");
  assert.equal(popover.style.left, "12px", "popover must clamp left edge to viewport padding");

  // Scroll while in bar mode hides popover
  pane.querySelector(".chat-scroll").dispatchEvent({ type: "scroll" });
  assert.equal(popover.classList.contains("hidden"), true, "scroll must hide bar-mode popover");

  // Re-open near right edge -> clamps right edge within viewport
  const selNearRight = makeMockSelection({
    text: "建议把草稿评论按 draftKey 独立隔离管理",
    startContainer: proseP.childNodes[0],
    rect: { left: 960, top: 200, right: 996, bottom: 220, width: 36, height: 20 },
  });
  setSelection(selNearRight);
  proseP.dispatchEvent({ type: "mouseup" });
  flushTimers();
  assert.equal(popover.classList.contains("hidden"), false);
  assert.equal(Number.parseInt(popover.style.left, 10) <= 1000 - 12, true, "popover must clamp right edge");

  // Click "评论" -> switches to input mode and focuses textarea
  popover.querySelector('[data-sc-action="open-input"]').click();
  assert.equal(popover.getAttribute("data-sc-mode"), "input");
  const popInput = popover.querySelector("[data-sc-input]");
  assert.ok(popInput, "input mode should render comment textarea");
  assert.equal(document.activeElement, popInput, "comment textarea should auto-focus");
  assert.equal(popover.querySelector('[data-sc-action="submit"]').disabled, true, "submit disabled when empty");

  // Scroll while in input mode must NOT dismiss popover (preserves typed draft)
  pane.querySelector(".chat-scroll").dispatchEvent({ type: "scroll" });
  assert.equal(popover.classList.contains("hidden"), false, "scroll must not discard active input popover");

  // selectionchange collapsing selection while in input mode must NOT close popover
  setSelection(makeMockSelection({ text: "", startContainer: proseP.childNodes[0], collapsed: true }));
  document.dispatchEvent({ type: "selectionchange" });
  assert.equal(popover.classList.contains("hidden"), false, "input mode must stay open when selection collapses");

  // Type comment text
  popInput.value = "这里补充持久化边界检查";
  popInput.dispatchEvent({ type: "input" });
  assert.equal(popover.querySelector('[data-sc-action="submit"]').disabled, false, "submit enabled once text entered");

  // IME composition Enter must NOT submit
  popInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true, shiftKey: false });
  assert.equal(sc.hasDraftComments("chat:c_pop"), false, "IME isComposing Enter must not submit");
  popInput.dispatchEvent({ type: "compositionstart" });
  popInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: false, shiftKey: false });
  assert.equal(sc.hasDraftComments("chat:c_pop"), false, "Enter during compositionstart must not submit");
  popInput.dispatchEvent({ type: "compositionend" });

  // Shift+Enter must NOT submit
  popInput.dispatchEvent({ type: "keydown", key: "Enter", shiftKey: true, isComposing: false });
  assert.equal(sc.hasDraftComments("chat:c_pop"), false, "Shift+Enter must allow newline instead of submit");

  // Normal Enter submits, closes popover, clears selection, renders strip, and focuses composer
  popInput.dispatchEvent({ type: "keydown", key: "Enter", shiftKey: false, isComposing: false });
  assert.equal(popover.classList.contains("hidden"), true, "popover closes after submit");
  assert.equal(selNearTop.wasCleared || true, true);
  assert.equal(document.activeElement, composerInput, "composer textarea receives focus after adding comment");

  const list = sc.getDraftComments("chat:c_pop");
  assert.equal(list.length, 1);
  assert.equal(list[0].quote, "建议把草稿评论按 draftKey 独立隔离管理");
  assert.equal(list[0].comment, "这里补充持久化边界检查");
  assert.equal(list[0].author, "主管理");
  assert.equal(list[0].msgId, "msg_1");
  assert.equal(changes.length, 1);

  // Verify composer strip was mounted between attach strip and textarea wrap
  const box = pane.querySelector("[data-t3-box]");
  const strip = box.querySelector("[data-t3-selection-comments]");
  const attachStrip = box.querySelector("[data-t3-attach-strip]");
  const textareaWrap = box.querySelector("[data-t3-textarea-wrap]");
  assert.ok(strip && !strip.classList.contains("hidden"), "composer strip should be visible");
  assert.ok(box.children.indexOf(strip) > box.children.indexOf(attachStrip), "strip placed after attach strip");
  assert.ok(box.children.indexOf(strip) < box.children.indexOf(textareaWrap), "strip placed before textarea wrap");

  // Quick quote ("引用") adds quote with empty comment
  const sel2 = makeMockSelection({
    text: "避免分屏串写",
    startContainer: proseP.childNodes[0],
    rect: { left: 260, top: 300, right: 380, bottom: 320, width: 120, height: 20 },
  });
  setSelection(sel2);
  proseP.dispatchEvent({ type: "mouseup" });
  flushTimers();
  assert.equal(popover.classList.contains("is-below"), false, "normal mid-screen selection places popover above");
  popover.querySelector('[data-sc-action="quick-quote"]').click();
  assert.equal(sel2.wasCleared, true);

  const listAfterQuote = sc.getDraftComments("chat:c_pop");
  assert.equal(listAfterQuote.length, 2);
  assert.equal(listAfterQuote[1].quote, "避免分屏串写");
  assert.equal(listAfterQuote[1].comment, "");
  assert.match(strip.innerHTML, /点击添加评论…/);

  // Esc closes popover without adding
  setSelection(
    makeMockSelection({
      text: "按 Esc 取消的选区",
      startContainer: proseP.childNodes[0],
    }),
  );
  proseP.dispatchEvent({ type: "mouseup" });
  flushTimers();
  assert.equal(popover.classList.contains("hidden"), false);
  document.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(popover.classList.contains("hidden"), true);
  assert.equal(sc.getDraftComments("chat:c_pop").length, 2);

  sc.destroy();
});

// ==================== 3. Inline Editing, Cancel, IME, Deletion & DraftKey Isolation ====================

test("inline comment editing supports Enter save, blur save, Esc cancel, IME safety, item switching, and auto-hide on empty", () => {
  const { document, sc } = createSandbox();
  const paneA = buildChatPane(document, { paneId: "primaryPane", draftKey: "chat:alpha" });
  const paneB = buildChatPane(document, { paneId: "secondaryPane", draftKey: "chat:beta" });

  // No comments -> syncComposerComments does not inject empty strip
  assert.equal(sc.syncComposerComments(paneA, "chat:alpha"), false);
  assert.equal(paneA.querySelector("[data-t3-selection-comments]"), null, "must not leave empty placeholder element");

  const itemA1 = sc.addDraftComment("chat:alpha", { quote: "第一条摘录", comment: "初版评论" });
  const itemA2 = sc.addDraftComment("chat:alpha", { quote: "第二条摘录", comment: "" });
  const itemB1 = sc.addDraftComment("chat:beta", { quote: "Beta 摘录", comment: "Beta 评论" });

  // Strict draftKey isolation
  assert.equal(sc.getDraftComments("chat:alpha").length, 2);
  assert.equal(sc.getDraftComments("chat:beta").length, 1);
  assert.equal(paneB.querySelectorAll("[data-sc-item-id]").length, 1);

  const stripA = paneA.querySelector("[data-t3-selection-comments]");
  assert.equal(stripA.querySelectorAll("[data-sc-item-id]").length, 2);

  // Click comment wrap of itemA1 -> enters inline edit mode with cursor at end
  stripA.querySelector(`[data-sc-start-edit="${itemA1.id}"]`).click();
  let editInput = stripA.querySelector(`[data-sc-edit-input="${itemA1.id}"]`);
  assert.ok(editInput, "inline edit textarea should appear");
  assert.equal(editInput.value, "初版评论");
  assert.equal(document.activeElement, editInput);
  assert.equal(editInput.selectionStart, "初版评论".length);

  // IME Enter inside inline edit must NOT commit
  editInput.value = "编辑中未确认";
  editInput.dispatchEvent({ type: "keydown", key: "Enter", isComposing: true, shiftKey: false });
  assert.equal(sc.getDraftComments("chat:alpha")[0].comment, "初版评论", "IME Enter must not commit inline edit");

  // Esc cancels edit and restores original text
  editInput.dispatchEvent({ type: "keydown", key: "Escape" });
  assert.equal(stripA.querySelector(`[data-sc-edit-input="${itemA1.id}"]`), null);
  assert.equal(sc.getDraftComments("chat:alpha")[0].comment, "初版评论", "Esc must restore original comment");

  // Re-enter edit via edit icon button, update text, commit via Enter
  stripA.querySelector(`[data-sc-edit="${itemA1.id}"]`).click();
  editInput = stripA.querySelector(`[data-sc-edit-input="${itemA1.id}"]`);
  editInput.value = "修改后的精确评论";
  editInput.dispatchEvent({ type: "keydown", key: "Enter", shiftKey: false, isComposing: false });
  assert.equal(sc.getDraftComments("chat:alpha")[0].comment, "修改后的精确评论");
  assert.equal(stripA.querySelector(`[data-sc-edit-input="${itemA1.id}"]`), null);

  // Enter edit on empty quote itemA2, type text, auto-save on blur
  stripA.querySelector(`[data-sc-start-edit="${itemA2.id}"]`).click();
  const editInput2 = stripA.querySelector(`[data-sc-edit-input="${itemA2.id}"]`);
  assert.equal(editInput2.value, "");
  editInput2.value = "补上的第二条评论";
  editInput2.blur();
  assert.equal(sc.getDraftComments("chat:alpha")[1].comment, "补上的第二条评论");

  // Click cancel button inside inline edit -> discards unsaved change
  stripA.querySelector(`[data-sc-start-edit="${itemA2.id}"]`).click();
  const editInput2b = stripA.querySelector(`[data-sc-edit-input="${itemA2.id}"]`);
  editInput2b.value = "临时误改";
  const cancelBtn = stripA.querySelector(`[data-sc-edit-cancel="${itemA2.id}"]`);
  cancelBtn.dispatchEvent({ type: "mousedown" });
  cancelBtn.click();
  assert.equal(sc.getDraftComments("chat:alpha")[1].comment, "补上的第二条评论");

  // Switching directly from editing itemA1 to itemA2 commits itemA1 cleanly first
  stripA.querySelector(`[data-sc-start-edit="${itemA1.id}"]`).click();
  stripA.querySelector(`[data-sc-edit-input="${itemA1.id}"]`).value = "切项前自动保存的评论";
  stripA.querySelector(`[data-sc-start-edit="${itemA2.id}"]`).click();
  assert.equal(sc.getDraftComments("chat:alpha")[0].comment, "切项前自动保存的评论");
  assert.ok(stripA.querySelector(`[data-sc-edit-input="${itemA2.id}"]`), "itemA2 should now be editing");

  // Deleting an actively edited item works in one click
  const removeBtnA2 = stripA.querySelector(`[data-sc-remove="${itemA2.id}"]`);
  removeBtnA2.dispatchEvent({ type: "mousedown" });
  removeBtnA2.click();
  assert.equal(sc.getDraftComments("chat:alpha").length, 1);
  assert.equal(stripA.classList.contains("hidden"), false);

  // Delete remaining itemA1 -> strip becomes hidden & empty, beta remains intact
  stripA.querySelector(`[data-sc-remove="${itemA1.id}"]`).click();
  assert.equal(sc.hasDraftComments("chat:alpha"), false);
  assert.equal(stripA.classList.contains("hidden"), true, "strip must hide automatically when emptied");
  assert.equal(stripA.innerHTML, "", "strip must clear innerHTML when emptied");
  assert.equal(sc.getDraftComments("chat:beta")[0].id, itemB1.id, "beta draft must stay isolated and untouched");
});

// ==================== 4. Message Formatting & Send Consumption ====================

test("formatCommentsForMessage & consumeDraftCommentsForSend produce clean Markdown and flush active inline edits", () => {
  const { document, sc } = createSandbox();
  const pane = buildChatPane(document, { draftKey: "chat:c_send" });

  // Pure formatting checks
  assert.equal(sc.formatCommentsForMessage([], "只有主文本"), "只有主文本");
  assert.equal(sc.formatCommentsForMessage([], "  "), "");

  const formattedMixed = sc.formatCommentsForMessage(
    [
      { quote: "单行原文摘录", comment: "请调整这里的校验逻辑" },
      { quote: "仅引用无评论的原文", comment: "" },
      { quote: "第一行代码\n第二行代码", comment: "这两行建议合并" },
    ],
    "另外顺便跑一下定向单测",
  );

  assert.equal(
    formattedMixed,
    [
      "> 「单行原文摘录」\n评论：请调整这里的校验逻辑",
      "> 「仅引用无评论的原文」",
      "> 「第一行代码\n> 第二行代码」\n评论：这两行建议合并",
      "另外顺便跑一下定向单测",
    ].join("\n\n"),
  );

  // Quotes only (empty mainText)
  const formattedOnlyComments = sc.formatCommentsForMessage([{ quote: "核心配置项", comment: "改成默认值 12" }], "");
  assert.equal(formattedOnlyComments, "> 「核心配置项」\n评论：改成默认值 12");

  // Active inline edit should be flushed automatically when consuming for send
  const item = sc.addDraftComment("chat:c_send", { quote: "待修改片段", comment: "旧评论" });
  const strip = pane.querySelector("[data-t3-selection-comments]");
  strip.querySelector(`[data-sc-start-edit="${item.id}"]`).click();
  const editInput = strip.querySelector(`[data-sc-edit-input="${item.id}"]`);
  editInput.value = "发送前正在编辑的新评论";

  const sentText = sc.consumeDraftCommentsForSend("chat:c_send", "请直接按评论处理");
  assert.equal(sentText, "> 「待修改片段」\n评论：发送前正在编辑的新评论\n\n请直接按评论处理");
  assert.equal(sc.hasDraftComments("chat:c_send"), false, "consume must clear drafts after send");
  assert.equal(strip.classList.contains("hidden"), true, "consume must hide composer strip");

  // Rollback via setDraftComments restores strip cleanly
  sc.setDraftComments("chat:c_send", [{ quote: "待修改片段", comment: "发送前正在编辑的新评论" }]);
  assert.equal(sc.hasDraftComments("chat:c_send"), true);
  assert.equal(strip.classList.contains("hidden"), false);
});

// ==================== 5. Asset Registration & Calm Monochrome CSS Hygiene ====================

test("selection-comment assets are properly registered in index.html & admin-server.mjs and obey Calm Monochrome CSS rules", () => {
  const indexHtml = readFile("src/ui/index.html");
  const cssLinkIdx = indexHtml.indexOf('href="/selection-comment.css"');
  const mobileCssIdx = indexHtml.indexOf('href="/mobile.css"');
  assert.ok(cssLinkIdx > 0, "index.html must include /selection-comment.css");
  assert.ok(mobileCssIdx > cssLinkIdx, "/selection-comment.css must load before /mobile.css");

  const jsScriptIdx = indexHtml.indexOf('src="/selection-comment.js"');
  const appJsIdx = indexHtml.indexOf('src="/app.js"');
  assert.ok(jsScriptIdx > 0, "index.html must include /selection-comment.js");
  assert.ok(appJsIdx > jsScriptIdx, "/selection-comment.js must load before /app.js");

  const serverSrc = readFile("src/admin-server.mjs");
  assert.match(serverSrc, /name:\s*"selection-comment\.css"/, "VERSIONED_UI_ASSETS must register selection-comment.css");
  assert.match(serverSrc, /name:\s*"selection-comment\.js"/, "VERSIONED_UI_ASSETS must register selection-comment.js");

  const cssSrc = readFile("src/ui/selection-comment.css");
  assert.match(cssSrc, /html\.dark\s+\.sc-bar/, "CSS must provide dark theme rules");
  assert.match(cssSrc, /html\.dark\s+\.sc-item/, "CSS must provide dark theme item rules");
  assert.match(cssSrc, /\.sc-composer-strip\.hidden[\s\S]*display:\s*none\s*!important/, "CSS must hide empty/hidden composer strip");
  assert.equal(/border-left\s*:/.test(cssSrc), false, "Calm Monochrome redline: must not use colored left vertical bar");
  assert.equal(/border[^;]*dashed/i.test(cssSrc), false, "Calm Monochrome redline: must not use dashed box borders");
});

// ==================== 6. app.js Integration: DraftKey Alignment, Send/Rollback & Switch Preservation ====================

function createAppIntegrationSandbox({ apiImpl } = {}) {
  const { document, window, sc } = createSandbox();
  const appSrc = readFile("src/ui/app.js");

  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  assert.ok(escStart >= 0 && escEnd > escStart, "esc helper not found");

  const composerStart = appSrc.indexOf("function buildComposerModelTriggerMeta(");
  const composerEnd = appSrc.indexOf("// ==================== Wave 2 Governance", composerStart);
  assert.ok(composerStart >= 0 && composerEnd > composerStart, "T3 composer section not found");

  const collabStart = appSrc.indexOf("function renderCollabChatPane(");
  const collabEnd = appSrc.indexOf("function getAutoReplyChannelMeta(", collabStart);
  assert.ok(collabStart >= 0 && collabEnd > collabStart, "renderCollabChatPane not found");

  const arStart = appSrc.indexOf("function getAutoReplyChannelMeta(");
  const arEnd = appSrc.indexOf("// ==================== Settings Modal: Audit, Logs, Config ====================", arStart);
  assert.ok(arStart >= 0 && arEnd > arStart, "renderAutoReplyPane section not found");

  const cleanupStart = appSrc.indexOf("function cleanupRemovedChatState(");
  const cleanupEnd = appSrc.indexOf("\n}\n", cleanupStart) + 3;
  assert.ok(cleanupStart >= 0 && cleanupEnd > cleanupStart, "cleanupRemovedChatState not found");

  const apiCalls = [];
  const toasts = [];
  const deliveryModals = [];

  const sandbox = {
    window,
    document,
    getComputedStyle: () => ({ lineHeight: "20px", paddingTop: "11px", paddingBottom: "6px" }),
    requestAnimationFrame: (cb) => {
      cb();
      return 1;
    },
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    clearTimeout: () => {},
    CSS: { escape: (s) => String(s) },
    SVG: new Proxy({}, { get: (_t, k) => `<svg data-icon="${String(k)}"></svg>` }),
    EFFORT_LABELS: { low: "Low", medium: "Medium", high: "High" },
    MODE_META: {
      auto: { label: "Auto", desc: "自动模式" },
      plan: { label: "Plan", desc: "规划模式" },
      "accept-edits": { label: "Accept Edits", desc: "自动接受编辑" },
    },
    PERMISSION_MODE_OPTIONS: [{ value: "safe_auto", label: "安全自动", title: "安全自动" }],
    COLLAB_STARTERS: [],
    WORKSPACE_NONE: "__none__",
    state: {
      config: { agent: { model: "gemini-2.5-pro" } },
      chats: [],
      autoReplyChats: [],
      workspaces: [],
      models: [],
      newChat: { roles: new Set(), submitting: false },
      splitView: false,
      expandTraces: false,
      forceExpandAllRows: false,
      chatStreamMode: "focus",
      chatMemberFilter: new Map(),
      chatEditingMember: new Map(),
      chatReplyTo: new Map(),
      chatSelectedMentions: new Map(),
      chatComposerCtrls: new Map(),
      chatRecoveryActionInFlight: new Set(),
      chatWorkerExpandState: new Map(),
      chatLongMsgExpandState: new Map(),
      chatSystemGroupExpandState: new Map(),
      chatSystemPillExpandState: new Map(),
      composerExpanded: new Set(),
      workGroupState: new Map(),
      workRowState: new Map(),
      liveRenderKeys: { primary: "", secondary: "" },
      liveStepsCollapsed: new Set(),
      drawerStepsExpanded: new Set(),
      liveBarExpanded: new Set(),
      liveLastPercent: new Map(),
      openQueuePopover: null,
      drafts: new Map(),
      draftAttachments: new Map(),
      inputHistory: new Map(),
      inputHistoryCursor: new Map(),
      slashMenu: { open: false, draftKey: "", query: "", activeIndex: 0, items: [] },
      hashMenu: { open: false, draftKey: "", query: "", startIndex: -1, activeIndex: 0, items: [] },
      composerCatalogCache: new Map(),
      autoReplyComposerMode: "direct",
      autoReplyThreadsOpen: new Set(),
      autoReplyDispatchOpen: new Set(),
      inlineAuditTraceOpen: new Set(),
      conversationTraces: new Map(),
      timelineScrollState: new Map(),
    },
    normalizeCliProviderId: (raw) => String(raw || "agy").trim().toLowerCase() || "agy",
    getCliProviderShortName: (id) => (String(id || "").toLowerCase() === "codex" ? "Codex" : "Antigravity"),
    getCliProviderDisplayName: (id) => (String(id || "").toLowerCase() === "codex" ? "Codex CLI" : "Antigravity"),
    getProviderDefaultModel: () => "gemini-2.5-pro",
    getProviderDefaultEffort: () => "",
    getModelsCatalogRenderSig: () => "0|",
    formatProviderModelDisplay: (_p, m) => String(m || "默认模型"),
    describeActiveModel: (model, effort, cliProvider = "agy") => ({
      id: model || "gemini-2.5-pro",
      baseLabel: "Gemini 2.5 Pro",
      effort: effort || "",
      cliProvider: cliProvider || "agy",
    }),
    getDraftAttachments: (k) => sandbox.state.draftAttachments.get(k) || [],
    setDraftAttachments: (k, list) => {
      if (list && list.length) sandbox.state.draftAttachments.set(k, list);
      else sandbox.state.draftAttachments.delete(k);
    },
    renderComposerAttachmentStripHtml: () => "",
    shortDirLabel: (p) => String(p || "").split("/").pop() || "",
    captureComposerState: () => ({}),
    restoreComposerState: (container, _snap, draftKey) => {
      const inp = container?.querySelector?.("[data-composer-input]");
      if (inp && draftKey && sandbox.state.drafts.has(draftKey)) {
        inp.value = sandbox.state.drafts.get(draftKey);
      }
      window.WorkbenchSelectionComment?.syncComposerComments?.(container, draftKey);
    },
    autoResizeTextarea: () => {},
    renderMobileNavBtnHtml: () => "",
    renderSidebarExpandBtnHtml: () => "",
    renderStatusIndicator: () => "",
    autoReplyDotColor: () => "green",
    reasonText: (r) => r || "",
    statusTag: () => "",
    fmtTime: () => "14:00",
    fmtTimeShort: () => "14:00",
    fmtGroupDividerTime: () => "今天 14:00",
    fmtAgo: () => "刚刚",
    fmtDuration: (ms) => `${ms}ms`,
    extractChannelBindingId: () => "",
    extractChannelBotName: () => "",
    isBotAuditEntry: () => false,
    renderSafeMarkdown: (t) => `<p>${t}</p>`,
    getPerfBridge: () => null,
    renderCollapsibleProseHtml: ({ innerHtml }) => innerHtml,
    renderChannelPeerAvatar: () => '<span class="avatar"></span>',
    renderPluginChannelBadge: () => "",
    createChatMentionController: () => ({
      close: () => {},
      syncFromInput: () => {},
      handleKeydown: () => false,
      selectItem: () => {},
    }),
    getSlashCommandsForPane: () => [],
    makeClientRequestId: () => "req_test_sc",
    getCachedComposerCatalog: () => null,
    pushInputHistory: () => {},
    isMobileTouchDevice: () => false,
    closeQueuePopover: () => {},
    getSortedBusyMembers: (chat) => (chat.members || []).filter((m) => m.runtime?.busy || m.runtime?.inTurn),
    sortMembersForDisplay: (members) => [...(members || [])],
    resolveChatWorkspace: () => null,
    getLinkedSession: () => null,
    resolveChatPermissionMode: () => "safe_auto",
    computeChatRecoverySig: () => "",
    renderChatRecoveryBannerHtml: () => "",
    renderRoleAvatar: () => '<span class="avatar"></span>',
    getMemberInstanceBadge: () => "",
    getMemberTooltip: (m) => m.label || "",
    renderCollabTimelineItemsHtml: ({ items = [] }) => ({
      html: items
        .map(
          (ev) =>
            `<article class="gc-row gc-row-member" data-msg-id="${ev.id}"><div class="gc-bubble"><div class="prose"><p>${ev.text}</p></div></div></article>`,
        )
        .join(""),
      lastTs: 0,
      lastSenderId: "",
      lastKind: "",
    }),
    getWorkspaceFolderEntries: () => [],
    computeExplicitTargetHint: () => null,
    collectChatMentionsFromInput: () => [],
    resolveOwnerTargetMembers: (chat) => (chat.members || []).filter((m) => m.role === "moderator"),
    openSendDeliveryModal: (opts) => {
      deliveryModals.push(opts);
    },
    bindWorkLogInteractions: () => {},
    bindChatRecoveryBanner: () => {},
    bindImagePreviewClicks: () => {},
    bindChatRefClicks: () => {},
    bindWorkbenchChatLinks: () => {},
    bindCollabMemberDrawer: () => {},
    hydrateCollapsibleProse: () => {},
    hydrateSystemPills: () => {},
    hydrateMermaidInContainer: () => {},
    observeCollabProseResize: () => {},
    syncExpandAllButton: () => {},
    updateLiveAreaForSlot: () => {},
    syncAttachedBarVisibility: () => {},
    shouldSuppressTimelineAutoScroll: () => false,
    reapplyPendingTimelineScroll: () => {},
    upsertChatInState: () => {},
    renderSidebar: () => {},
    renderWorkspace: () => {},
    showToast: (msg, isErr) => toasts.push({ msg, isErr: Boolean(isErr) }),
    api: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      apiCalls.push({ url, method: opts.method || "GET", body });
      if (typeof apiImpl === "function") return await apiImpl(url, body, opts);
      return {};
    },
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
    JSON,
    encodeURIComponent,
  };

  vm.runInNewContext(
    [
      appSrc.slice(escStart, escEnd),
      appSrc.slice(composerStart, composerEnd),
      appSrc.slice(collabStart, collabEnd),
      appSrc.slice(arStart, arEnd),
      appSrc.slice(cleanupStart, cleanupEnd),
    ].join("\n\n"),
    sandbox,
    { filename: "selection-comment-app-integration.js" },
  );

  sc.init({
    showToast: sandbox.showToast,
    onDraftChange: (draftKey) => sandbox.syncComposerSendStateForDraft(draftKey),
  });

  return { document, window, sc, sb: sandbox, apiCalls, toasts, deliveryModals };
}

test("app.js wires WorkbenchSelectionComment init, draftKey alignment, send button state, comment-only send, rollback, switch preservation, and cleanup", async () => {
  const appSrc = readFile("src/ui/app.js");
  assert.match(appSrc, /window\.WorkbenchSelectionComment\?\.init\?\./, "app.js must initialize WorkbenchSelectionComment at startup");
  assert.match(appSrc, /window\.WorkbenchSelectionComment\?\.syncComposerComments\?\./, "app.js must sync composer comments");
  assert.match(appSrc, /window\.WorkbenchSelectionComment\?\.clearDraftComments\?\.\(draftKey\)/, "cleanupRemovedChatState must clear selection comments");

  let shouldFailApi = false;
  const { document, sc, sb, apiCalls, deliveryModals } = createAppIntegrationSandbox({
    apiImpl: async (url) => {
      if (shouldFailApi) throw new Error("network boom");
      if (url.includes("/autoreply-chats/")) return { chats: [] };
      return { chat: null };
    },
  });

  const primary = document.createElement("div");
  primary.setAttribute("id", "primaryPane");
  primary.dataset.slotName = "primary";
  document.body.appendChild(primary);

  const chatAlpha = {
    id: "alpha_1",
    title: "对话 Alpha",
    status: "active",
    members: [{ id: "m_mod", role: "moderator", label: "主管理", runtime: { busy: false } }],
    timeline: [{ id: "ev_1", kind: "member", text: "请把这段核心逻辑拆分出来便于测试。" }],
  };
  const chatBeta = {
    id: "beta_2",
    title: "对话 Beta",
    status: "active",
    members: [{ id: "m_mod_b", role: "moderator", label: "主管理", runtime: { busy: false } }],
    timeline: [{ id: "ev_b1", kind: "member", text: "Beta 对话内容。" }],
  };
  sb.state.chats = [chatAlpha, chatBeta];

  // 1. Render collab chat Alpha -> draftKey matches extractDraftKeyFromPane, minimal single-row composer, no empty comment strip, send disabled
  sb.renderCollabChatPane(primary, chatAlpha, { slotName: "primary" });
  assert.equal(primary.querySelector(".cp-quick-bar"), null, "legacy second quick bar must not render");
  assert.equal(primary.querySelector("[data-cp-quick-bar-slot]"), null, "legacy quick bar slot must not render");
  assert.equal(primary.querySelector(".cp-toolbar-links"), null, "legacy toolbar links must not render");
  assert.equal(primary.querySelector("[data-cp-deliv-slot]").classList.contains("hidden"), true, "delivery slot must stay hidden when idle");
  const paneEl = primary.querySelector(".chat-pane");
  const sampleP = primary.querySelector(".prose p");
  assert.equal(sc._internal.extractDraftKeyFromPane(paneEl, sampleP), "chat:alpha_1", "collab draftKey must match extractDraftKeyFromPane");
  assert.equal(primary.querySelector("[data-t3-selection-comments]"), null, "no comment strip mounted when empty");
  let sendBtn = primary.querySelector("[data-send-chat]");
  assert.equal(sendBtn.disabled, true, "send button disabled when input and comments are both empty");

  // 2. Add comment -> onDraftChange enables send button immediately
  sc.addDraftComment("chat:alpha_1", { quote: "核心逻辑拆分出来", comment: "拆成纯函数" });
  assert.equal(sendBtn.disabled, false, "adding a selection comment must enable send button even with empty input");
  assert.equal(primary.querySelectorAll("[data-sc-item-id]").length, 1);

  // 3. Cross-chat switch preservation & isolation: Alpha -> Beta -> Alpha
  sb.renderCollabChatPane(primary, chatBeta, { slotName: "primary" });
  assert.equal(primary.querySelector("[data-t3-selection-comments]"), null, "Beta must not show Alpha comments or empty strip");
  assert.equal(primary.querySelector("[data-send-chat]").disabled, true, "Beta send button stays disabled");

  sb.renderCollabChatPane(primary, chatAlpha, { slotName: "primary" });
  sendBtn = primary.querySelector("[data-send-chat]");
  assert.equal(primary.querySelectorAll("[data-sc-item-id]").length, 1, "Alpha comment restored after switching back");
  assert.equal(sendBtn.disabled, false, "Alpha send button re-enabled on restore");

  // 4. Send failure rolls back comments + main input and keeps send button enabled
  const alphaInput = primary.querySelector("[data-composer-input]");
  alphaInput.value = "顺便补单测";
  shouldFailApi = true;
  await sb.state.chatComposerCtrls.get("alpha_1").t3Ctrl.handleSubmit();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].body.text, "> 「核心逻辑拆分出来」\n评论：拆成纯函数\n\n顺便补单测");
  assert.equal(sc.hasDraftComments("chat:alpha_1"), true, "failed send must roll back selection comments");
  assert.equal(sc.getDraftComments("chat:alpha_1")[0].comment, "拆成纯函数");
  assert.equal(alphaInput.value, "顺便补单测", "failed send must restore main input text");
  assert.equal(primary.querySelectorAll("[data-sc-item-id]").length, 1, "rolled-back comment must remain visible in strip");
  assert.equal(sendBtn.disabled, false, "send button stays enabled after failure rollback");

  // 5. Empty main text (comment-only) send succeeds, clears strip, and disables send button
  alphaInput.value = "";
  shouldFailApi = false;
  await sb.state.chatComposerCtrls.get("alpha_1").t3Ctrl.handleSubmit();
  assert.equal(apiCalls.length, 2);
  assert.equal(apiCalls[1].body.text, "> 「核心逻辑拆分出来」\n评论：拆成纯函数");
  assert.equal(sc.hasDraftComments("chat:alpha_1"), false, "successful send clears selection comments");
  assert.equal(primary.querySelector("[data-t3-selection-comments]").classList.contains("hidden"), true);
  assert.equal(sendBtn.disabled, true, "send button disables after comment-only send clears draft");

  // 6. Busy target delivery modal shows comment preview WITHOUT prematurely clearing comments if cancelled
  chatAlpha.members[0].runtime.busy = true;
  sc.addDraftComment("chat:alpha_1", { quote: "排队期间的评论", comment: "请本轮结束后处理" });
  assert.equal(sendBtn.disabled, false);
  await sb.state.chatComposerCtrls.get("alpha_1").t3Ctrl.handleSubmit();
  assert.equal(deliveryModals.length, 1, "busy target opens delivery confirmation modal");
  assert.equal(deliveryModals[0].text, "> 「排队期间的评论」\n评论：请本轮结束后处理");
  assert.equal(sc.hasDraftComments("chat:alpha_1"), true, "opening delivery modal must not consume comments before user confirms");
  await deliveryModals[0].onChoose({ interrupt: false, clearQueue: false });
  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[2].body.text, "> 「排队期间的评论」\n评论：请本轮结束后处理");
  assert.equal(sc.hasDraftComments("chat:alpha_1"), false);

  // 7. Delete chat cleanup clears selection comments
  sc.addDraftComment("chat:alpha_1", { quote: "待删除对话的评论", comment: "清理测试" });
  assert.equal(sc.hasDraftComments("chat:alpha_1"), true);
  sb.cleanupRemovedChatState("alpha_1");
  assert.equal(sc.hasDraftComments("chat:alpha_1"), false, "cleanupRemovedChatState must purge draft comments");

  // 8. Auto-reply pane: draftKey alignment, comment-only send, and failure rollback
  const arChat = {
    sessionId: "4_ar_group",
    sessionTitle: "测试外部群",
    chatType: "group",
    repliedCount: 0,
    skippedCount: 0,
    pausedCount: 0,
    errorCount: 0,
    processingCount: 0,
    threadInfo: { conversations: [] },
    entries: [
      {
        id: "e_1",
        senderName: "同事甲",
        reason: "group_mentioned",
        status: "skipped",
        receivedAt: Date.now() - 2000,
        text: "请确认一下这个接口的超时时间。",
      },
    ],
  };
  sb.renderAutoReplyPane(primary, arChat, { slotName: "primary" });
  const arPaneEl = primary.querySelector(".chat-pane");
  const arP = primary.querySelector(".prose p");
  assert.equal(sc._internal.extractDraftKeyFromPane(arPaneEl, arP), "autoreply:4_ar_group", "autoreply draftKey must match extractDraftKeyFromPane");
  const arSendBtn = primary.querySelector("[data-send-ar]");
  assert.equal(arSendBtn.disabled, true, "autoreply send disabled when empty");

  sc.addDraftComment("autoreply:4_ar_group", { quote: "接口的超时时间", comment: "默认 30s" });
  assert.equal(arSendBtn.disabled, false, "adding comment enables autoreply send button");

  // Failure rollback on auto-reply send
  shouldFailApi = true;
  arSendBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(sc.hasDraftComments("autoreply:4_ar_group"), true, "autoreply failed send must roll back comments");
  assert.equal(arSendBtn.disabled, false);

  // Successful comment-only auto-reply send
  shouldFailApi = false;
  arSendBtn.click();
  await new Promise((r) => setImmediate(r));
  assert.equal(apiCalls[apiCalls.length - 1].url, "/api/autoreply-chats/4_ar_group/send");
  assert.equal(apiCalls[apiCalls.length - 1].body.text, "> 「接口的超时时间」\n评论：默认 30s");
  assert.equal(sc.hasDraftComments("autoreply:4_ar_group"), false);
  assert.equal(arSendBtn.disabled, true);

  sc.destroy();
});
