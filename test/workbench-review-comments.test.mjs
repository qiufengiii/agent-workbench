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

// Minimal DOM stub sufficient to load and verify mermaid-lite, terminal-tab, and workbench helpers
function createMiniDom() {
  class MiniClassList {
    constructor(el) {
      this._el = el;
      this._set = new Set();
    }
    _syncFromStr(str) {
      this._set = new Set(String(str || "").split(/\s+/).filter(Boolean));
    }
    _syncToAttr() {
      this._el._attrs.set("class", [...this._set].join(" "));
    }
    add(...cls) {
      cls.forEach((c) => c && this._set.add(c));
      this._syncToAttr();
    }
    remove(...cls) {
      cls.forEach((c) => this._set.delete(c));
      this._syncToAttr();
    }
    contains(c) {
      return this._set.has(c);
    }
    toggle(c, force) {
      if (force === true) this.add(c);
      else if (force === false) this.remove(c);
      else if (this.contains(c)) this.remove(c);
      else this.add(c);
    }
  }

  class MiniElement {
    constructor(tagName, ownerDocument) {
      this.tagName = String(tagName || "DIV").toUpperCase();
      this.nodeType = 1;
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.childNodes = [];
      this._attrs = new Map();
      this.dataset = {};
      this.style = { setProperty() {} };
      this.classList = new MiniClassList(this);
      this._listeners = new Map();
      this._rawHtml = "";
      this.isConnected = true;
    }
    get className() {
      return this._attrs.get("class") || "";
    }
    set className(v) {
      this.classList._syncFromStr(v);
      this._attrs.set("class", String(v || ""));
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get textContent() {
      if (this.childNodes.length === 0) return this._text || "";
      return this.childNodes.map((c) => (c.nodeType === 3 ? c.data : c.textContent)).join("");
    }
    set textContent(val) {
      this.childNodes = [];
      this._text = String(val ?? "");
    }
    get innerHTML() {
      return this._rawHtml;
    }
    set innerHTML(html) {
      this._rawHtml = String(html ?? "");
      this.childNodes = [];
      const trimmed = this._rawHtml.trim();
      if (/^<div\b/i.test(trimmed)) {
        const divMatch = trimmed.match(/^<div([^>]*)>([\s\S]*)<\/div>$/i);
        if (divMatch) {
          const div = this.ownerDocument.createElement("div");
          applyAttrs(div, divMatch[1]);
          div._rawHtml = divMatch[2];
          this.appendChild(div);
          return;
        }
      }
      const preRe = /<pre([^>]*)>\s*<code([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi;
      let m;
      while ((m = preRe.exec(this._rawHtml)) !== null) {
        const pre = this.ownerDocument.createElement("pre");
        applyAttrs(pre, m[1]);
        const code = this.ownerDocument.createElement("code");
        applyAttrs(code, m[2]);
        code.textContent = decodeEntities(m[3]);
        pre.appendChild(code);
        this.appendChild(pre);
      }
    }
    setAttribute(k, v) {
      this._attrs.set(k, String(v));
      if (k === "class") this.classList._syncFromStr(v);
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    appendChild(child) {
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    replaceWith(newEl) {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) {
        newEl.parentNode = this.parentNode;
        this.parentNode.childNodes.splice(idx, 1, newEl);
      }
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel.startsWith(".") && cur.classList?.contains(sel.slice(1))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matchesBasic(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
  }

  function decodeEntities(s) {
    return String(s || "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function applyAttrs(el, rawAttrs) {
    const re = /([a-zA-Z0-9_-]+)(?:="([^"]*)"|='([^']*)')?/g;
    let m;
    while ((m = re.exec(String(rawAttrs || ""))) !== null) {
      el.setAttribute(m[1], m[2] ?? m[3] ?? "");
    }
  }

  function matchesBasic(el, sel) {
    const s = String(sel || "").trim();
    if (s.startsWith(".")) return el.classList.contains(s.slice(1));
    if (s.startsWith("[") && s.endsWith("]")) {
      const attr = s.slice(1, -1);
      return el.getAttribute(attr) !== null;
    }
    return el.tagName === s.toUpperCase();
  }

  const doc = {
    body: null,
    createElement(tag) {
      return new MiniElement(tag, doc);
    },
    getElementById() {
      return null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
  };
  doc.body = doc.createElement("body");
  return doc;
}

function loadUiSandbox() {
  const doc = createMiniDom();
  const win = {
    document: doc,
    location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:18766" },
    innerWidth: 1280,
    localStorage: {
      _map: new Map(),
      getItem(k) { return this._map.has(k) ? this._map.get(k) : null; },
      setItem(k, v) { this._map.set(k, String(v)); },
    },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(fn) { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    navigator: { clipboard: { writeText: async () => {} } },
  };
  win.window = win;

  const ctx = vm.createContext({
    window: win,
    document: doc,
    location: win.location,
    localStorage: win.localStorage,
    navigator: win.navigator,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Element: Object,
    console,
  });

  vm.runInContext(readUi("mermaid-lite.js"), ctx, { filename: "mermaid-lite.js" });
  vm.runInContext(readUi("terminal-tab.js"), ctx, { filename: "terminal-tab.js" });
  vm.runInContext(readUi("workbench.js"), ctx, { filename: "workbench.js" });

  return { win, doc };
}

test("Workbench review comments: formats multi-file diff comments and plan annotations cleanly", () => {
  const { win } = loadUiSandbox();
  const { formatReviewCommentsForChat, formatPlanAnnotationsForChat, buildDiffLineRangeLabel } =
    win.AgentWorkbench._review;

  assert.equal(formatReviewCommentsForChat([]), "");
  assert.equal(formatReviewCommentsForChat([{ filePath: "a.js", comment: "   " }]), "");

  const formatted = formatReviewCommentsForChat([
    {
      id: "rc_1",
      filePath: "src/git-ops.mjs",
      lineLabel: "L42-L45",
      snippet: "+const safe = path.resolve(root, filePath);\n+if (!isInside(root, safe)) throw err;",
      comment: "这里建议补充对符号链接逃逸的校验",
    },
    {
      id: "rc_2",
      filePath: "src/ui/workbench.js",
      lineLabel: "L120",
      snippet: "-oldHandler();\n+newHandler();",
      comment: "需要处理接口返回 404 时的降级提示",
    },
  ]);

  assert.ok(formatted.includes("2 条批注（涉及 2 个文件）"));
  assert.ok(formatted.includes("### 1. `src/git-ops.mjs:L42-L45`"));
  assert.ok(formatted.includes("```diff\n+const safe = path.resolve(root, filePath);"));
  assert.ok(formatted.includes("**批注**：这里建议补充对符号链接逃逸的校验"));
  assert.ok(formatted.includes("### 2. `src/ui/workbench.js:L120`"));
  assert.ok(formatted.includes("**批注**：需要处理接口返回 404 时的降级提示"));

  assert.equal(buildDiffLineRangeLabel([{ newLine: 18 }]), "L18");
  assert.equal(buildDiffLineRangeLabel([{ newLine: 10 }, { newLine: 15 }]), "L10-L15");

  const planText = formatPlanAnnotationsForChat("docs/plan.md", [
    { quote: "阶段一先改写主入口\n并删除旧路由", comment: "请保留旧路由做灰度回退" },
  ]);
  assert.ok(planText.includes("docs/plan.md"));
  assert.ok(planText.includes("> 阶段一先改写主入口\n> 并删除旧路由"));
  assert.ok(planText.includes("**批注**：请保留旧路由做灰度回退"));
});

test("WorkbenchMermaidLite: renders flowchart, sequenceDiagram, and stateDiagram to clean offline SVG", () => {
  const { win } = loadUiSandbox();
  const mm = win.WorkbenchMermaidLite;
  assert.ok(mm && typeof mm.renderToSvg === "function" && typeof mm.hydrateContainer === "function");

  // 1. Flowchart TD + subgraph + edge labels + cycle
  const flowSvg = mm.renderToSvg(`
    flowchart TD
      subgraph Backend [后端模块]
        A[收到请求] -->|校验通过| B{是否命中缓存}
        B -->|是| C([直接返回])
        B -.->|否| D[(读取数据库)]
        D --> A
      end
  `);
  assert.ok(flowSvg.startsWith("<svg "));
  assert.ok(flowSvg.includes("mm-kind-flowchart"));
  assert.ok(flowSvg.includes("收到请求"));
  assert.ok(flowSvg.includes("校验通过"));
  assert.ok(flowSvg.includes("后端模块"));
  assert.ok(flowSvg.includes("<polygon"));

  // 2. Graph LR (including top-level & fan-in AND literal & inside labels)
  const lrSvg = mm.renderToSvg(`
    graph LR
      Client((浏览器)) ==> Server[Admin Server] --> PTY[pty-helper.py]
      Dev[R&D] & QA[QA & Ops] --> Ship[Release]
  `);
  assert.ok(lrSvg.startsWith("<svg "));
  assert.ok(lrSvg.includes("<circle"));
  assert.ok(lrSvg.includes("Admin Server"));
  assert.ok(lrSvg.includes("R&amp;D"));
  assert.ok(lrSvg.includes("QA &amp; Ops"));
  assert.ok(lrSvg.includes("Release"));

  // 3. Sequence Diagram
  const seqSvg = mm.renderToSvg(`
    sequenceDiagram
      autonumber
      actor U as 用户
      participant WB as 工作台
      U->>WB: 点击添加批注
      Note over U,WB: 可跨多文件累积
      alt 存在批注
        WB-->>U: 汇总发给对话
      else 空队列
        WB->>WB: 忽略空提交
      end
  `);
  assert.ok(seqSvg.startsWith("<svg "));
  assert.ok(seqSvg.includes("mm-kind-sequence"));
  assert.ok(seqSvg.includes("1. 点击添加批注"));
  assert.ok(seqSvg.includes("可跨多文件累积"));

  // 4. State Diagram
  const stateSvg = mm.renderToSvg(`
    stateDiagram-v2
      [*] --> Idle
      Idle --> Running : start
      Running --> Exited : exit 0
      Exited --> [*]
  `);
  assert.ok(stateSvg.startsWith("<svg "));
  assert.ok(stateSvg.includes("mm-kind-state"));
  assert.ok(stateSvg.includes("mm-state-start"));
  assert.ok(stateSvg.includes("mm-state-end-outer"));
  assert.ok(stateSvg.includes("Running"));
});

test("WorkbenchMermaidLite: prevents XSS and gracefully degrades unsupported diagrams on hydrateContainer", () => {
  const { win, doc } = loadUiSandbox();
  const mm = win.WorkbenchMermaidLite;

  // XSS payloads in labels & edge labels must be escaped and stripped of tags
  const xssSvg = mm.renderToSvg(`
    flowchart TD
      A["<script>alert(1)</script>SafeText"] -->|<img src=x onerror=alert(2)>edge| B[ok & "safe"]
  `);
  assert.ok(xssSvg.startsWith("<svg "));
  assert.ok(!xssSvg.includes("<script"), "must never emit raw script tag");
  assert.ok(!xssSvg.includes("<img"), "must never emit raw img tag");
  assert.ok(!xssSvg.includes("onerror="), "must never emit event handler attributes");
  assert.ok(xssSvg.includes("SafeText"));
  assert.ok(xssSvg.includes("&amp;"));

  // Unsupported syntax degrades cleanly
  const unsupported = "gantt\n  title 里程碑\n  section Dev\n  Task A :a1, 2026-01-01, 5d";
  assert.equal(mm.renderToSvg(unsupported), "");

  const container = doc.createElement("div");
  container.innerHTML = [
    '<pre data-lang="mermaid"><code class="lang-mermaid">flowchart LR\nA[Start] --&gt; B[End]</code></pre>',
    `<pre data-lang="mermaid"><code class="lang-mermaid">${unsupported}</code></pre>`,
    '<pre data-lang="js"><code class="lang-js">const x = 1;</code></pre>',
  ].join("");

  const hydratedCount = mm.hydrateContainer(container);
  assert.equal(hydratedCount, 2);

  const cards = container.querySelectorAll(".wb-mermaid-card");
  assert.equal(cards.length, 2);
  assert.equal(cards[0].getAttribute("data-mermaid-mode"), "diagram");
  assert.equal(cards[1].getAttribute("data-mermaid-mode"), "source");
  assert.ok(cards[1].classList.contains("is-fallback"));

  // Idempotent on second call
  assert.equal(mm.hydrateContainer(container), 0);
});

test("WorkbenchTerminalTab: ANSI color/control rendering, XSS escaping, and Workbench event forwarding", () => {
  const { win } = loadUiSandbox();

  // ANSI color + carriage return overwrite + OSC strip + XSS escape
  const raw =
    "\x1b]0;WindowTitle\x07\x1b[32;1mPASS\x1b[0m <script>x()</script>\r\n" +
    "loading 10%\rloaded 100%\r\n" +
    "\x1b[38;2;12;34;56mRGB\x1b[0m";
  const html = win.WorkbenchTerminalTab._renderAnsiToHtml(raw);

  assert.ok(html.includes("PASS"));
  assert.ok(html.includes("font-weight:650"));
  assert.ok(html.includes("rgb(12,34,56)"));
  assert.ok(!html.includes("WindowTitle"), "OSC sequences should be stripped");
  assert.ok(!html.includes("<script>"), "terminal output must escape HTML");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("loaded 100%"));
  assert.ok(!html.includes("loading 10%"), "carriage return should overwrite line");

  // Workbench forwards onTerminalEvent to WorkbenchTerminalTab.handleEvent
  const received = [];
  const origHandle = win.WorkbenchTerminalTab.handleEvent;
  win.WorkbenchTerminalTab.handleEvent = (ev) => received.push(ev);
  try {
    win.AgentWorkbench.onTerminalEvent({ type: "terminal_output", chatId: "c1", termId: "t1", data: "hi" });
    assert.equal(received.length, 1);
    assert.equal(received[0].data, "hi");
  } finally {
    win.WorkbenchTerminalTab.handleEvent = origHandle;
  }
});
