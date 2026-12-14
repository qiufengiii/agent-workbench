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

  // Handle :not(...) pseudo-classes
  const notRegex = /:not\(([^()]+)\)/g;
  let m;
  while ((m = notRegex.exec(rest)) !== null) {
    if (matchesSimpleSelector(el, m[1])) return false;
  }
  rest = rest.replace(notRegex, "");

  // Handle :last-child
  if (rest.includes(":last-child")) {
    const siblings = el.parentNode ? el.parentNode.children : [];
    if (!siblings.length || siblings[siblings.length - 1] !== el) return false;
    rest = rest.replace(/:last-child/g, "");
  }

  // Extract attribute selectors [attr] or [attr="val"]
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

  // Extract id #foo
  const idMatch = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.getAttribute("id") !== idMatch[1]) return false;
    rest = rest.replace(/#[a-zA-Z0-9_-]+/g, "");
  }

  // Extract classes .foo.bar
  const classMatches = rest.match(/\.([a-zA-Z0-9_-]+)/g) || [];
  for (const cls of classMatches) {
    if (!el.classList.contains(cls.slice(1))) return false;
  }
  rest = rest.replace(/\.[a-zA-Z0-9_-]+/g, "").trim();

  // Remaining is optional tag name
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
        const val = am[2] !== undefined ? decodeEntities(am[2]) : am[3] !== undefined ? decodeEntities(am[3]) : am[4] !== undefined ? decodeEntities(am[4]) : "";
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
    this.classList = new MiniClassList(this);
    this._listeners = new Map();
    this._innerHTML = "";
    this._innerHtmlSetCount = 0;
    this.value = "";
    this.disabled = false;
    this.selectionStart = null;
    this.selectionEnd = null;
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

  get firstElementChild() {
    return this.children[0] || null;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(val) {
    this._innerHtmlSetCount++;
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
    for (const node of chain) {
      const fns = node._listeners.get(`${ev.type}:bub`) || [];
      for (const fn of fns) fn(ev);
      if (ev._stopped) break;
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
  }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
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
  getElementById(id) {
    return this.body.querySelector(`#${id}`);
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
  dispatchKeydown(init) {
    const ev = {
      type: "keydown",
      key: "",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      defaultPrevented: false,
      _stopped: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this._stopped = true;
      },
      ...init,
    };
    const cap = this._listeners.get("keydown:cap") || [];
    for (const fn of cap) {
      fn(ev);
      if (ev._stopped) return ev;
    }
    const bub = this._listeners.get("keydown:bub") || [];
    for (const fn of bub) {
      fn(ev);
      if (ev._stopped) return ev;
    }
    return ev;
  }
}

function createAuqSandbox() {
  const doc = new MiniDocument();
  const timers = [];
  let nextTimerId = 1;

  const win = {
    WorkbenchGlobalSearch: { isOpen: () => false },
    WorkbenchChatRefPicker: { isOpen: () => false },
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
    flushTimers: () => {
      const pending = timers.splice(0, timers.length);
      for (const t of pending) {
        if (!t.cleared) t.fn();
      }
    },
    encodeURIComponent,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    JSON,
    Promise,
    Error,
  };

  const src = readUi("ask-user-question.js");
  vm.runInNewContext(src, sandbox, { filename: "src/ui/ask-user-question.js" });

  // Mount standard composer container with dock host + chat textarea
  const pane = doc.createElement("div");
  pane.classList.add("pane-slot");
  pane.setAttribute("id", "primaryPane");
  const composerContainer = doc.createElement("div");
  composerContainer.classList.add("composer-container", "t3-composer-container");
  const host = doc.createElement("div");
  host.classList.add("auq-dock-host", "hidden");
  host.setAttribute("data-ask-user-question-host", "");
  const composerInput = doc.createElement("textarea");
  composerInput.setAttribute("data-composer-input", "");
  composerContainer.appendChild(host);
  composerContainer.appendChild(composerInput);
  pane.appendChild(composerContainer);
  doc.body.appendChild(pane);

  return {
    window: win,
    document: doc,
    auq: win.WorkbenchAskUserQuestion,
    pane,
    composerContainer,
    host,
    composerInput,
    flushTimers: sandbox.flushTimers,
  };
}

function makeSampleChat(pendingQuestions) {
  return {
    id: "chat_test_1",
    title: "实现 AskUserQuestion",
    status: "active",
    pendingQuestions,
  };
}

function makeMultiQuestionPrompt(id = "auq_1") {
  return {
    id,
    chatId: "chat_test_1",
    memberId: "mem_mod",
    memberLabel: "主管理",
    memberRole: "moderator",
    title: "确认技术方案细节",
    context: "请在实施前确认交互风格与范围，避免返工。",
    status: "pending",
    source: "group_action",
    createdAt: 1700000000000,
    questions: [
      {
        id: "q_style",
        header: "交互形态",
        question: "提问卡片希望采用哪种停靠方式？",
        multiSelect: false,
        allowOther: true,
        otherPlaceholder: "描述你的自定义停靠方案",
        options: [
          {
            id: "opt_dock",
            label: "(Recommended) 输入框正上方停靠",
            description: "参考 ChatGPT 与 Antigravity，自然浮起且不遮挡输入",
            recommended: false,
          },
          {
            id: "opt_modal",
            label: "居中模态弹窗",
            description: "强打断，需关闭后才可查看对话",
          },
        ],
      },
      {
        id: "q_features",
        header: "附加能力",
        question: "需要同时支持哪些快捷交互？（可多选）",
        multiSelect: true,
        allowOther: true,
        options: [
          { id: "opt_kbd", label: "数字键 1-9 与方向键", recommended: true },
          { id: "opt_collapse", label: "折叠为紧凑状态条（推荐）" },
        ],
      },
    ],
  };
}

// ==================== Tests ====================

test("normalizeOption detects explicit recommended flag and (Recommended)/(推荐) label prefixes/suffixes", () => {
  const { auq } = createAuqSandbox();
  const { normalizeOption } = auq._internal;

  const a = normalizeOption({ id: "a", label: "(Recommended) Use SQLite" }, 0);
  assert.equal(a.recommended, true);
  assert.equal(a.displayLabel, "Use SQLite");

  const b = normalizeOption({ id: "b", label: "（推荐）方案 B" }, 1);
  assert.equal(b.recommended, true);
  assert.equal(b.displayLabel, "方案 B");

  const c = normalizeOption({ id: "c", label: "方案 C (推荐)" }, 2);
  assert.equal(c.recommended, true);
  assert.equal(c.displayLabel, "方案 C");

  const d = normalizeOption({ id: "d", label: "保持默认", recommended: true }, 3);
  assert.equal(d.recommended, true);
  assert.equal(d.displayLabel, "保持默认");

  const e = normalizeOption({ id: "e", label: "普通选项" }, 4);
  assert.equal(e.recommended, false);
  assert.equal(e.displayLabel, "普通选项");
});

test("multi-question pager, single-select 140ms auto-advance, multi-select checkboxes, minimal DOM invariants, and submit API contract", async () => {
  const { auq, pane, host, flushTimers } = createAuqSandbox();
  const prompt = makeMultiQuestionPrompt("auq_multi_1");
  const apiCalls = [];
  const updatedChats = [];
  const toasts = [];

  const chat = makeSampleChat([prompt]);
  const opts = {
    api: async (url, req) => {
      apiCalls.push({ url, method: req.method, body: JSON.parse(req.body) });
      return { ok: true, question: { ...prompt, status: "answered" }, chat: { ...chat, pendingQuestions: [] } };
    },
    onChatUpdated: (c) => updatedChats.push(c),
    showToast: (msg) => toasts.push(msg),
  };

  auq.syncHost(pane, chat, opts);
  assert.equal(host.classList.contains("hidden"), false, "dock host should be visible");

  // Minimal visual invariants: no heavy header/stepper/context/kbd-hints/desc/kbd boxes
  assert.equal(host.querySelector(".auq-header"), null, "must remove heavy .auq-header bar");
  assert.equal(host.querySelector(".auq-header-icon"), null, "must remove .auq-header-icon");
  assert.equal(host.querySelector(".auq-member-badge"), null, "must remove .auq-member-badge");
  assert.equal(host.querySelector(".auq-context"), null, "must remove .auq-context strip");
  assert.equal(host.querySelector(".auq-stepper"), null, "must remove .auq-stepper pill tabs");
  assert.equal(host.querySelector(".auq-kbd-hints"), null, "must remove .auq-kbd-hints footer text");
  assert.equal(host.querySelector(".auq-option-desc"), null, "must remove second-line option descriptions");
  assert.equal(host.querySelector("kbd"), null, "must not render <kbd> boxes for option indices");

  // Top row shows direct question text + compact pager 1/2
  assert.match(host.querySelector(".auq-question-text").textContent, /提问卡片希望采用哪种停靠方式/);
  assert.equal(host.querySelector("[data-auq-step-count]").textContent, "1/2");
  assert.equal(host.querySelector(".auq-card").getAttribute("data-auq-active-step"), "0");

  // Single-select row: plain number index, borderless rec tag, description moved to native title
  const opt0 = host.querySelector('[data-auq-opt-index="0"]');
  assert.equal(opt0.querySelector(".auq-opt-num").textContent, "1");
  assert.equal(opt0.querySelector(".auq-checkbox"), null, "single-select must not render checkbox");
  assert.equal(opt0.querySelector(".auq-rec-tag").textContent, "推荐");
  assert.equal(opt0.getAttribute("title"), "参考 ChatGPT 与 Antigravity，自然浮起且不遮挡输入");

  // Inline borderless "Other" input is directly present without nested toggle/box
  const inlineOtherInput = host.querySelector("[data-auq-other-input]");
  assert.ok(inlineOtherInput, "inline other input should be rendered directly in the list");

  // Multi-question & not last step & incomplete => primary button is "下一题" (action=next-step)
  let primaryBtn = host.querySelector("[data-auq-primary-btn]");
  assert.equal(primaryBtn.getAttribute("data-auq-action"), "next-step");
  assert.equal(primaryBtn.disabled, false);
  assert.equal(primaryBtn.querySelector("[data-auq-primary-label]").textContent, "下一题");

  // Step 1: click first preset option -> selects it & schedules 140ms auto-advance to Step 2
  opt0.click();
  assert.equal(host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-selected"), true);
  assert.ok(host.querySelector('[data-auq-opt-index="0"] .auq-opt-check svg'), "selected single option should show trailing checkmark SVG");

  // Flush 140ms auto-advance timer -> now on Step 2 (multi-select)
  flushTimers();
  assert.equal(host.querySelector(".auq-card").getAttribute("data-auq-active-step"), "1");
  assert.equal(host.querySelector("[data-auq-step-count]").textContent, "2/2");
  assert.equal(host.querySelector(".auq-inline-hint").textContent, "可多选");
  assert.ok(host.querySelector('[data-auq-opt-index="0"] .auq-checkbox'), "multi-select renders minimal checkbox");
  assert.equal(host.querySelector('[data-auq-opt-index="0"] .auq-opt-num'), null, "multi-select must not render number index");

  // On last step, incomplete => primary button is disabled "提交"
  primaryBtn = host.querySelector("[data-auq-primary-btn]");
  assert.equal(primaryBtn.getAttribute("data-auq-action"), "submit");
  assert.equal(primaryBtn.disabled, true);
  assert.equal(primaryBtn.querySelector("[data-auq-primary-label]").textContent, "提交");

  // Select two checkboxes + type directly into inline "Other" input on Step 2
  host.querySelector('[data-auq-opt-index="0"]').click();
  host.querySelector('[data-auq-opt-index="1"]').click();
  assert.equal(host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-selected"), true);
  assert.equal(host.querySelector('[data-auq-opt-index="1"]').classList.contains("is-selected"), true);

  const otherInput = host.querySelector("[data-auq-other-input]");
  assert.ok(otherInput, "inline other input should be ready on multi-select step");
  otherInput.focus();
  otherInput.dispatchEvent({ type: "focusin" });
  otherInput.value = "还要支持深浅色切换";
  otherInput.dispatchEvent({ type: "input" });
  assert.equal(host.querySelector('[data-auq-other-row="1"]').classList.contains("is-selected"), true);

  // Submit button should now be enabled
  primaryBtn = host.querySelector('[data-auq-action="submit"]');
  assert.equal(primaryBtn.disabled, false);

  // Click submit -> verify exact POST contract
  primaryBtn.click();
  await new Promise((r) => setImmediate(r));

  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0].url, "/api/chats/chat_test_1/questions/auq_multi_1/answer");
  assert.equal(apiCalls[0].method, "POST");
  assert.deepEqual(apiCalls[0].body, {
    answers: [
      {
        questionId: "q_style",
        selectedOptionIds: ["opt_dock"],
        selectedLabels: ["输入框正上方停靠"],
        otherText: "",
      },
      {
        questionId: "q_features",
        selectedOptionIds: ["opt_kbd", "opt_collapse"],
        selectedLabels: ["数字键 1-9 与方向键", "折叠为紧凑状态条"],
        otherText: "还要支持深浅色切换",
      },
    ],
    note: "",
    async: true,
  });
  assert.equal(updatedChats.length, 1);
  assert.equal(toasts.includes("已提交回答"), true);
});

test("SSE syncHost with identical pendingQuestions does NOT rebuild DOM or lose inline custom input focus/draft", () => {
  const { auq, pane, host, document } = createAuqSandbox();
  const prompt = makeMultiQuestionPrompt("auq_sse_1");
  const chat = makeSampleChat([prompt]);

  auq.syncHost(pane, chat);

  // Pre-select preset option 0, then click directly into inline other input -> activates in-place with 0 DOM rebuilds
  host.querySelector('[data-auq-opt-index="0"]').click();
  const renderCountBeforeInlineClick = host._innerHtmlSetCount;
  const otherInput = host.querySelector("[data-auq-other-input]");
  otherInput.focus();
  otherInput.click();
  otherInput.dispatchEvent({ type: "focusin" });
  assert.equal(host._innerHtmlSetCount, renderCountBeforeInlineClick, "focusing inline other input must not rebuild DOM");
  assert.equal(host.querySelector('[data-auq-other-row="1"]').classList.contains("is-selected"), true);
  assert.equal(host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-selected"), false);
  assert.equal(document.activeElement, otherInput, "focus must stay on inline custom input");

  // Type into custom input -> must patch in-place without rebuilding host.innerHTML
  otherInput.value = "输入到一半的自定义方案";
  otherInput.dispatchEvent({ type: "input" });
  assert.equal(host._innerHtmlSetCount, renderCountBeforeInlineClick, "typing in custom input must not rebuild DOM");

  // Simulate 5 rapid SSE chat_updated / live tick refreshes with cloned equivalent pendingQuestions
  for (let i = 0; i < 5; i++) {
    const clonedChat = JSON.parse(JSON.stringify(chat));
    const didRender = auq.syncHost(pane, clonedChat);
    assert.equal(didRender, false, "unchanged pendingQuestions signature must skip re-render");
  }
  assert.equal(host._innerHtmlSetCount, renderCountBeforeInlineClick, "SSE refreshes must cause 0 DOM rebuilds");
  assert.equal(document.activeElement, otherInput, "focus must stay on custom input across SSE refreshes");

  // Now simulate a 2nd prompt arriving in queue (structural change) -> draft & custom text must survive!
  const secondPrompt = {
    ...makeMultiQuestionPrompt("auq_sse_2"),
    title: "第二个排队提问",
  };
  const chatWithTwo = makeSampleChat([prompt, secondPrompt]);
  const didRender = auq.syncHost(pane, chatWithTwo);
  assert.equal(didRender, true);
  assert.equal(host.querySelector(".auq-queue-count").textContent, "1/2", "inline queue counter 1/2 should appear");
  const restoredInput = host.querySelector("[data-auq-other-input]");
  assert.equal(restoredInput.value, "输入到一半的自定义方案", "custom input draft must survive queue update");
});

test("primary footer button toggles in-place between next-step and submit when answering via inline input", () => {
  const { auq, pane, host } = createAuqSandbox();
  const prompt = makeMultiQuestionPrompt("auq_primary_toggle");
  auq.syncHost(pane, makeSampleChat([prompt]));

  // Jump to Step 2 via top-right pager and answer it first
  host.querySelector('[data-auq-step-pager] [data-auq-action="next-step"]').click();
  assert.equal(host.querySelector("[data-auq-step-count]").textContent, "2/2");
  host.querySelector('[data-auq-opt-index="0"]').click();

  // Go back to Step 1 (still unanswered -> not allComplete -> primary button is "下一题")
  host.querySelector('[data-auq-step-pager] [data-auq-action="prev-step"]').click();
  assert.equal(host.querySelector("[data-auq-step-count]").textContent, "1/2");
  const primaryBtn = host.querySelector("[data-auq-primary-btn]");
  assert.equal(primaryBtn.getAttribute("data-auq-action"), "next-step");
  assert.equal(primaryBtn.querySelector("[data-auq-primary-label]").textContent, "下一题");

  // Type into inline other input on Step 1 -> allComplete flips true -> primary button upgrades in-place to "提交"
  const rendersBefore = host._innerHtmlSetCount;
  const inp = host.querySelector("[data-auq-other-input]");
  inp.focus();
  inp.value = "自定义悬浮方式";
  inp.dispatchEvent({ type: "input" });
  assert.equal(host._innerHtmlSetCount, rendersBefore, "in-place primary button upgrade must not rebuild DOM");
  assert.equal(primaryBtn.getAttribute("data-auq-action"), "submit");
  assert.equal(primaryBtn.disabled, false);
  assert.equal(primaryBtn.querySelector("[data-auq-primary-label]").textContent, "提交");

  // Clearing text drops back to "下一题" in-place
  inp.value = "   ";
  inp.dispatchEvent({ type: "input" });
  assert.equal(primaryBtn.getAttribute("data-auq-action"), "next-step");
  assert.equal(primaryBtn.querySelector("[data-auq-primary-label]").textContent, "下一题");
});

test("collapse/expand compact bar and queue switcher preserve per-prompt drafts independently", () => {
  const { auq, pane, host } = createAuqSandbox();
  const p1 = makeMultiQuestionPrompt("auq_q1");
  const p2 = {
    id: "auq_q2",
    chatId: "chat_test_1",
    memberId: "mem_dev",
    memberLabel: "研发·后端",
    memberRole: "dev",
    title: "确认接口错误码",
    status: "pending",
    questions: [
      {
        id: "q_err",
        question: "重复提交时返回什么状态码？",
        multiSelect: false,
        allowOther: false,
        options: [
          { id: "opt_409", label: "409 Conflict", recommended: true },
          { id: "opt_200", label: "200 幂等返回" },
        ],
      },
    ],
  };

  auq.syncHost(pane, makeSampleChat([p1, p2]));

  // Select option on p1
  host.querySelector('[data-auq-opt-index="1"]').click();

  // Switch to p2 via queue next
  host.querySelector('[data-auq-action="queue-next"]').click();
  assert.equal(host.querySelector(".auq-queue-count").textContent, "2/2");
  assert.match(host.querySelector(".auq-question-text").textContent, /重复提交时返回什么状态码/);
  assert.equal(host.querySelector('[data-auq-other-row="1"]'), null, "allowOther=false must omit custom row");

  // Collapse p2 -> minimal single-line bar with dot + question summary + expand + close
  host.querySelector('[data-auq-action="collapse"]').click();
  assert.ok(host.querySelector("[data-auq-collapsed-bar]"), "should render compact collapsed bar");
  assert.match(host.querySelector(".auq-collapsed-title").textContent, /重复提交时返回什么状态码/);
  assert.match(host.querySelector(".auq-collapsed-expand").textContent, /展开/);
  assert.match(host.innerHTML, /2\/2/);

  // Expand p2 and switch back to p1 -> p1 selection preserved
  host.querySelector('[data-auq-action="expand"]').click();
  host.querySelector('[data-auq-action="queue-prev"]').click();
  assert.equal(host.querySelector(".auq-queue-count").textContent, "1/2");
  assert.equal(host.querySelector('[data-auq-opt-index="1"]').classList.contains("is-selected"), true);
});

test("keyboard navigation handles 1-9, arrows, Space, Enter, Esc blur-then-collapse, and respects composer/modal/IME guards", async () => {
  const { auq, pane, host, composerInput, document } = createAuqSandbox();
  const prompt = {
    id: "auq_kbd_1",
    chatId: "chat_test_1",
    memberId: "mem_mod",
    memberLabel: "主管理",
    title: "键盘交互验证",
    status: "pending",
    questions: [
      {
        id: "q1",
        header: "步骤1",
        question: "选择部署方式",
        multiSelect: false,
        allowOther: true,
        options: [
          { id: "o1", label: "开发版隔离端口" },
          { id: "o2", label: "Docker 容器" },
        ],
      },
      {
        id: "q2",
        header: "步骤2",
        question: "确认验证策略",
        multiSelect: false,
        allowOther: true,
        options: [
          { id: "o3", label: "运行定向单测" },
          { id: "o4", label: "人工验收" },
        ],
      },
    ],
  };

  let submittedBody = null;
  auq.syncHost(pane, makeSampleChat([prompt]), {
    api: async (_url, req) => {
      submittedBody = JSON.parse(req.body);
      return { ok: true, chat: makeSampleChat([]) };
    },
  });

  // Guard 1: Composer textarea focused -> keys MUST NOT be intercepted
  composerInput.focus();
  const evInComposer = document.dispatchKeydown({ key: "1" });
  assert.equal(evInComposer.defaultPrevented, false);
  assert.equal(host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-selected"), false);

  // Guard 2: IME composing -> MUST NOT be intercepted
  document.body.focus();
  const evIme = document.dispatchKeydown({ key: "1", isComposing: true });
  assert.equal(evIme.defaultPrevented, false);

  // Guard 3: Modal open -> Escape MUST NOT collapse card
  const fakeModal = document.createElement("div");
  fakeModal.classList.add("modal-backdrop");
  document.body.appendChild(fakeModal);
  const evModalEsc = document.dispatchKeydown({ key: "Escape" });
  assert.equal(evModalEsc.defaultPrevented, false);
  assert.equal(host.querySelector("[data-auq-collapsed-bar]"), null);
  fakeModal.remove();

  // Key "3" selects the "Other" row (index 2) and focuses custom input
  const ev3 = document.dispatchKeydown({ key: "3" });
  assert.equal(ev3.defaultPrevented, true);
  const otherInput = host.querySelector("[data-auq-other-input]");
  assert.equal(document.activeElement, otherInput);

  // Typing "1" inside other input MUST NOT be intercepted
  const evTypeDigit = document.dispatchKeydown({ key: "1" });
  assert.equal(evTypeDigit.defaultPrevented, false);

  // First Esc inside other input blurs it WITHOUT collapsing panel
  otherInput.value = "自定义方式";
  otherInput.dispatchEvent({ type: "input" });
  const evEsc1 = document.dispatchKeydown({ key: "Escape" });
  assert.equal(evEsc1.defaultPrevented, true);
  assert.notEqual(document.activeElement, otherInput, "first Esc should blur custom input");
  assert.equal(host.querySelector("[data-auq-collapsed-bar]"), null, "first Esc should NOT collapse panel");

  // ArrowRight switches to Step 2
  const evRight = document.dispatchKeydown({ key: "ArrowRight" });
  assert.equal(evRight.defaultPrevented, true);
  assert.equal(host.querySelector(".auq-card").getAttribute("data-auq-active-step"), "1");
  assert.equal(host.querySelector("[data-auq-step-count]").textContent, "2/2");

  // ArrowDown focuses index 0 first (no accidental initial highlight), second ArrowDown moves to index 1 ("人工验收"), Space selects it
  assert.equal(host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-focused"), false);
  document.dispatchKeydown({ key: "ArrowDown" });
  assert.equal(host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-focused"), true);
  document.dispatchKeydown({ key: "ArrowDown" });
  assert.equal(host.querySelector('[data-auq-opt-index="1"]').classList.contains("is-focused"), true);
  document.dispatchKeydown({ key: " " });
  assert.equal(host.querySelector('[data-auq-opt-index="1"]').classList.contains("is-selected"), true);

  // Second Esc (outside input) collapses panel
  document.dispatchKeydown({ key: "Escape" });
  assert.ok(host.querySelector("[data-auq-collapsed-bar]"), "second Esc should collapse panel");

  // Expand back and press Enter to submit
  host.querySelector('[data-auq-action="expand"]').click();
  document.dispatchKeydown({ key: "Enter" });
  await new Promise((r) => setImmediate(r));
  assert.ok(submittedBody, "Enter on completed last step should submit");
  assert.equal(submittedBody.answers[0].otherText, "自定义方式");
  assert.deepEqual(submittedBody.answers[1].selectedOptionIds, ["o4"]);
});

test("dismiss API contract & submit error recovery preserve user draft", async () => {
  const { auq, pane, host } = createAuqSandbox();
  const prompt = {
    id: "auq_err_1",
    chatId: "chat_test_1",
    memberId: "mem_mod",
    memberLabel: "主管理",
    title: "错误重试验证",
    status: "pending",
    questions: [
      {
        id: "q1",
        question: "是否继续？",
        multiSelect: false,
        options: [{ id: "yes", label: "继续" }],
      },
    ],
  };

  let failOnce = true;
  const calls = [];
  auq.syncHost(pane, makeSampleChat([prompt]), {
    api: async (url, req) => {
      calls.push({ url, body: JSON.parse(req.body) });
      if (url.endsWith("/answer") && failOnce) {
        failOnce = false;
        throw new Error("网络临时抖动");
      }
      return { ok: true, dismissed: true, chat: makeSampleChat([]) };
    },
  });

  // Select option and trigger failing submit
  host.querySelector('[data-auq-opt-index="0"]').click();
  host.querySelector('[data-auq-action="submit"]').click();
  await new Promise((r) => setImmediate(r));

  assert.match(host.innerHTML, /网络临时抖动/, "error banner should display failure reason");
  assert.equal(
    host.querySelector('[data-auq-opt-index="0"]').classList.contains("is-selected"),
    true,
    "failed submit must preserve selected option",
  );
  assert.equal(host.querySelector('[data-auq-action="submit"]').disabled, false, "submit button should re-enable after error");

  // Now dismiss -> verify exact dismiss endpoint & payload
  host.querySelector('.auq-footer [data-auq-action="dismiss"]').click();
  await new Promise((r) => setImmediate(r));

  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "/api/chats/chat_test_1/questions/auq_err_1/dismiss");
  assert.deepEqual(calls[1].body, { reason: "user_dismissed", notifyAgent: false });
});

test("renderAnsweredCardHtml renders structured Q&A summary card and escapes HTML safely", () => {
  const { auq } = createAuqSandbox();

  assert.equal(auq.renderAnsweredCardHtml(null), "");
  assert.equal(auq.renderAnsweredCardHtml({ items: [] }), "");

  const html = auq.renderAnsweredCardHtml({
    questionPromptId: "auq_done_1",
    title: "确认发布方案 <script>alert(1)</script>",
    memberId: "mem_mod",
    memberLabel: "主管理",
    items: [
      {
        questionId: "q1",
        header: "目标环境",
        question: "发布到哪个环境？",
        multiSelect: false,
        selectedLabels: ["Staging 预发"],
        otherText: "",
      },
      {
        questionId: "q2",
        header: "附加检查",
        question: "需要运行哪些检查？",
        multiSelect: true,
        selectedLabels: ["单测", "Lint"],
        otherText: "补充 <img src=x onerror=1>",
      },
    ],
    note: "今晚前完成",
  });

  assert.match(html, /class="auq-answered-card"/);
  assert.match(html, /class="auq-ans-row"/);
  assert.equal(html.includes("auq-ans-item"), false, "answered card must not render nested item boxes");
  assert.equal(html.includes("auq-ans-chip"), false, "answered card must not render heavy pill chips");
  assert.match(html, /@主管理/);
  assert.match(html, /Staging 预发/);
  assert.match(html, /单测、Lint/);
  assert.match(html, /今晚前完成/);
  assert.equal(html.includes("<script>"), false, "must escape script tags");
  assert.equal(html.includes("<img "), false, "must escape injected html tags");
});

test("index.html, app.js, ask-user-question.css, and mobile.css satisfy all integration and theme invariants", () => {
  const indexHtml = readUi("index.html");
  const appSrc = readUi("app.js");
  const auqCss = readUi("ask-user-question.css");
  const mobileCss = readUi("mobile.css");

  // 1. Asset load order in index.html
  const cssPos = indexHtml.indexOf('href="/ask-user-question.css"');
  const mobileCssPos = indexHtml.indexOf('href="/mobile.css"');
  assert.ok(cssPos > 0 && mobileCssPos > cssPos, "ask-user-question.css must load before mobile.css");

  const jsPos = indexHtml.indexOf('src="/ask-user-question.js"');
  const appJsPos = indexHtml.indexOf('src="/app.js"');
  assert.ok(jsPos > 0 && appJsPos > jsPos, "ask-user-question.js must load before app.js");

  // 2. app.js integration hooks
  assert.match(appSrc, /askQuestionHostHtml\s*=\s*""/);
  assert.match(appSrc, /data-ask-user-question-host/);
  const composerFnStart = appSrc.indexOf("function renderT3ComposerHtml(");
  const hostIdx = appSrc.indexOf("${askQuestionHostHtml}", composerFnStart);
  const attachedIdx = appSrc.indexOf('<div class="composer-attached-bar hidden" data-attached-bar></div>', composerFnStart);
  assert.ok(
    composerFnStart > 0 && hostIdx > composerFnStart && attachedIdx > hostIdx,
    "askQuestionHostHtml must be placed directly before composer-attached-bar inside renderT3ComposerHtml",
  );
  assert.match(appSrc, /window\.WorkbenchAskUserQuestion\?\.syncHost\?\./);
  assert.match(appSrc, /item\.meta\?\.askUserQuestionResponse/);
  assert.match(appSrc, /window\.WorkbenchAskUserQuestion\?\.renderAnsweredCardHtml/);
  assert.match(appSrc, /sidebar-role-pill ask-pending/);
  assert.match(appSrc, /window\.WorkbenchAskUserQuestion\?\.clearChatDrafts\?\./);

  // 3. CSS light/dark theme, animation, scroll containment, and mobile rules
  assert.match(auqCss, /@keyframes auqSlideUp/);
  assert.match(auqCss, /html\.dark \.auq-card/);
  assert.match(auqCss, /\.auq-body[\s\S]*max-height:/);
  assert.match(auqCss, /\.sidebar-role-pill\.ask-pending/);
  assert.match(mobileCss, /\.auq-dock-host/);
  assert.match(mobileCss, /\.auq-other-input[\s\S]*font-size:\s*16px/);
});

test("app.js sidebar row helper shows pending question badge and amber dot for chats with pendingQuestions", () => {
  const appSrc = readUi("app.js");
  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  const sbStart = appSrc.indexOf("function getChatPendingQuestionCount(");
  const sbEnd = appSrc.indexOf("let _lastCollabSidebarStructSig =", sbStart);
  assert.ok(escStart >= 0 && escEnd > escStart && sbStart >= 0 && sbEnd > sbStart);

  const auqEnv = createAuqSandbox();
  const sandbox = {
    window: auqEnv.window,
    state: {
      activeView: { kind: "new" },
      secondaryView: null,
      splitView: false,
    },
    SVG: { folderMove: "<svg/>" },
    getLinkedSession: () => null,
    normalizeChatRecovery: () => null,
    formatRecoveryReason: () => "",
    fmtShortAgo: () => "刚刚",
    renderStatusIndicator: (busy, color) => `<span data-busy="${busy}" data-dot="${color}"></span>`,
    Array,
    Number,
    Boolean,
    String,
  };

  vm.runInNewContext(
    `${appSrc.slice(escStart, escEnd)}\n${appSrc.slice(sbStart, sbEnd)}`,
    sandbox,
    { filename: "app-sidebar-auq-harness.js" },
  );

  const chatPending = {
    id: "chat_p1",
    title: "有待确认提问的对话",
    status: "active",
    busy: false,
    updatedAt: Date.now(),
    members: [{ id: "m1", label: "主管理", role: "moderator", runtime: {} }],
    pendingQuestions: [makeMultiQuestionPrompt("auq_sb_1"), makeMultiQuestionPrompt("auq_sb_2")],
  };

  assert.equal(sandbox.getChatPendingQuestionCount(chatPending), 2);
  assert.equal(sandbox.collabChatDotColor(chatPending), "amber");
  const rowHtml = sandbox.renderCollabChatRowHtml(chatPending);
  assert.match(rowHtml, /has-pending-question/);
  assert.match(rowHtml, /sidebar-role-pill ask-pending/);
  assert.match(rowHtml, /待确认 2/);

  const chatNone = { ...chatPending, id: "chat_p2", pendingQuestions: [] };
  assert.equal(sandbox.getChatPendingQuestionCount(chatNone), 0);
  assert.equal(sandbox.collabChatDotColor(chatNone), "");
  assert.equal(sandbox.renderCollabChatRowHtml(chatNone).includes("ask-pending"), false);

  const chatArchived = { ...chatPending, status: "archived" };
  assert.equal(sandbox.getChatPendingQuestionCount(chatArchived), 0);
  assert.equal(sandbox.collabChatDotColor(chatArchived), "");
});

test("app.js renderCollabTimelineItemsHtml renders owner askUserQuestionResponse as structured answered card", () => {
  const appSrc = readUi("app.js");
  const escStart = appSrc.indexOf("function esc(");
  const escEnd = appSrc.indexOf("function fmtTime(", escStart);
  const tlStart = appSrc.indexOf("function renderCollabTimelineItemsHtml(");
  const tlEnd = appSrc.indexOf("function renderCollabChatPane(", tlStart);
  assert.ok(escStart >= 0 && escEnd > escStart && tlStart >= 0 && tlEnd > tlStart);

  const auqEnv = createAuqSandbox();
  const sandbox = {
    window: auqEnv.window,
    state: {
      expandTraces: false,
      chatWorkerExpandState: new Map(),
    },
    SVG: new Proxy({}, { get: () => "<svg/>" }),
    fmtGroupDividerTime: () => "今天",
    fmtTime: () => "12:00:00",
    fmtTimeShort: () => "12:00",
    fmtDuration: () => "1s",
    renderSystemTimelineItemHtml: () => "",
    renderSystemGroupHtml: () => "",
    renderCollapsibleProseHtml: ({ innerHtml }) => `<div class="prose-wrap">${innerHtml}</div>`,
    renderOwnerGroupText: (t) => `RAW:${t}`,
    renderMessageAttachmentsHtml: () => "",
    renderRoleAvatar: () => '<span class="av"></span>',
    aggregateWorkLogMeta: () => ({ diffStats: null }),
    renderWorkerSummaryCardHtml: () => "",
    renderWorkLogGroup: () => "",
    renderMemberActionsHtml: () => "",
    getMemberInstanceBadge: () => "",
    getMemberTooltip: () => "",
    shouldShowRoleBadge: () => false,
    renderSafeMarkdown: (t) => t,
    Array,
    Map,
    String,
    Number,
    Boolean,
  };

  vm.runInNewContext(
    `${appSrc.slice(escStart, escEnd)}\n${appSrc.slice(tlStart, tlEnd)}`,
    sandbox,
    { filename: "app-timeline-auq-harness.js" },
  );

  const res = sandbox.renderCollabTimelineItemsHtml({
    chat: { id: "chat_test_1", members: [] },
    items: [
      {
        id: "ev_owner_ans",
        kind: "owner",
        ts: 1700000001000,
        text: "原始回退文本（不应与卡片重复渲染）",
        meta: {
          askUserQuestionResponse: {
            questionPromptId: "auq_1",
            title: "确认技术方案细节",
            memberId: "mem_mod",
            memberLabel: "主管理",
            items: [
              {
                questionId: "q_style",
                header: "交互形态",
                question: "提问卡片希望采用哪种停靠方式？",
                multiSelect: false,
                selectedLabels: ["输入框正上方停靠"],
                otherText: "",
              },
            ],
            note: "",
          },
        },
      },
      {
        id: "ev_owner_plain",
        kind: "owner",
        ts: 1700000002000,
        text: "普通主人消息",
      },
    ],
    members: [],
    memberById: new Map(),
  });

  assert.match(res.html, /gc-bubble-auq-response/);
  assert.match(res.html, /auq-answered-card/);
  assert.match(res.html, /输入框正上方停靠/);
  assert.equal(res.html.includes("RAW:原始回退文本"), false, "answered card should replace duplicate raw fallback text");
  assert.match(res.html, /RAW:普通主人消息/, "normal owner messages must keep existing rendering");
});
