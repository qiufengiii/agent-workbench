import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import {
  splitMarkdownBlocks,
  IncrementalStreamMarkdownRenderer,
} from "../src/ui/modules/stream-markdown-engine.js";
import {
  HydratedChatLru,
  BatchedScrollCoordinator,
  createLoadOlderSentinel,
  WorkLogLazyLoader,
} from "../src/ui/modules/timeline-window-controller.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

/* ==================== Minimal Mock DOM ==================== */

class MockClassList {
  constructor(el) {
    this._el = el;
  }
  _set() {
    return new Set(String(this._el._className || "").split(/\s+/).filter(Boolean));
  }
  _commit(set) {
    this._el._className = Array.from(set).join(" ");
  }
  contains(cls) {
    return this._set().has(cls);
  }
  add(...names) {
    const s = this._set();
    for (const n of names) if (n) s.add(n);
    this._commit(s);
  }
  remove(...names) {
    const s = this._set();
    for (const n of names) s.delete(n);
    this._commit(s);
  }
  toggle(name, force) {
    const s = this._set();
    const next = force === undefined ? !s.has(name) : Boolean(force);
    if (next) s.add(name);
    else s.delete(name);
    this._commit(s);
    return next;
  }
}

class MockElement {
  constructor(tagName, ownerDocument = null) {
    this.nodeType = 1;
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._className = "";
    this._innerHTML = "";
    this.innerHTMLWrites = 0;
    this.classList = new MockClassList(this);
    this._listeners = new Map();
    this.isConnected = true;
    this.scrollTop = 0;
    this.scrollHeight = 1000;
    this.clientHeight = 400;
  }
  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v ?? "");
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = String(v ?? "");
    this.innerHTMLWrites += 1;
    if (this._innerHTML === "") {
      for (const ch of this.childNodes) ch.parentNode = null;
      this.childNodes = [];
    }
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }
  setAttribute(name, val) {
    this._attrs.set(name, String(val));
  }
  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }
  removeAttribute(name) {
    this._attrs.delete(name);
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, ref) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  closest() {
    return null;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
}

class MockDocument {
  createElement(tag) {
    return new MockElement(tag, this);
  }
}

/* ==================== stream-markdown-engine.js ==================== */

test("splitMarkdownBlocks handles blank lines, backtick/tilde fences, unclosed fences, and inline code", () => {
  assert.deepEqual(splitMarkdownBlocks(""), []);

  const input = [
    "# Heading",
    "",
    "Paragraph with ```inline``` triple ticks.",
    "",
    "```js",
    "const a = 1;",
    "",
    "const b = 2;",
    "```",
    "",
    "~~~md",
    "nested blank",
    "",
    "still inside tilde fence",
    "~~~",
    "Tail after fence",
  ].join("\n");

  assert.deepEqual(splitMarkdownBlocks(input), [
    "# Heading",
    "Paragraph with ```inline``` triple ticks.",
    "```js\nconst a = 1;\n\nconst b = 2;\n```",
    "~~~md\nnested blank\n\nstill inside tilde fence\n~~~",
    "Tail after fence",
  ]);

  // 4-backtick fence must not be closed by 3-backtick inner line; unclosed stays intact as tail
  const unclosed = "Intro\n\n````md\n```js\nconsole.log(1);\n```\n\nstill open";
  assert.deepEqual(splitMarkdownBlocks(unclosed), [
    "Intro",
    "````md\n```js\nconsole.log(1);\n```\n\nstill open",
  ]);

  // CRLF normalization
  assert.deepEqual(splitMarkdownBlocks("Line A\r\n\r\nLine B\r\n"), ["Line A", "Line B"]);
});

test("splitMarkdownBlocks & IncrementalStreamMarkdownRenderer keep indented fences attached and respect close indent bounds", () => {
  // List + 5-space indented fence (with internal blank line) + trailing list item stay in 1 block (Defect #2)
  const indentedSample = [
    "2. **触发跳转的精确逻辑**",
    "   - `chunk-content.js` 调用 `sso.getLoginStatus()`：",
    "     ```js",
    "     const { status, loginUrl } = await sso.getLoginStatus();",
    "",
    "     if (!status) {",
    "       location.href = loginUrl;",
    "     }",
    "     ```",
    "   - `chunk-micro-runtime.js` 中继续...",
  ].join("\n");
  assert.deepEqual(splitMarkdownBlocks(indentedSample), [indentedSample]);

  // Defect #1: outer fences must NOT be prematurely closed by deeper-indented inner fences
  const outer0Inner4 = [
    "```markdown",
    "- 示例",
    "    ```js",
    "    const x = 1;",
    "",
    "    const y = 2;",
    "    ```",
    "    // 仍在示例内",
    "```",
  ].join("\n");
  assert.deepEqual(splitMarkdownBlocks(outer0Inner4), [outer0Inner4]);

  const outer4Inner8 = [
    "    ```markdown",
    "        ```js",
    "        const x = 1;",
    "",
    "        ```",
    "        // 仍在内层",
    "    ```",
  ].join("\n");
  assert.deepEqual(splitMarkdownBlocks(outer4Inner8), [outer4Inner8]);

  const outer0InnerTab = ["```markdown", "\t```", "  \t```", "", "still inside", "```"].join("\n");
  assert.deepEqual(splitMarkdownBlocks(outer0InnerTab), [outer0InnerTab]);

  // Standalone indent=4 fence tolerates indent=0 close; tab/tilde/4-backtick fences stay intact across blank lines
  const mixedDoc = [
    "- tab",
    "\t```py",
    "\tdef f():",
    "",
    "\t\treturn 1",
    "\t```",
    "",
    "    ```js",
    "    const a = 1;",
    "```",
    "",
    "        ~~~~yaml",
    "        a: 1",
    "",
    "        b: 2",
    "        ~~~~",
    "",
    "    ````md",
    "    ```js",
    "    const x = 1;",
    "",
    "    ```",
    "    ````",
  ].join("\n");
  assert.deepEqual(splitMarkdownBlocks(mixedDoc), [
    "- tab\n\t```py\n\tdef f():\n\n\t\treturn 1\n\t```",
    "    ```js\n    const a = 1;\n```",
    "        ~~~~yaml\n        a: 1\n\n        b: 2\n        ~~~~",
    "    ````md\n    ```js\n    const x = 1;\n\n    ```\n    ````",
  ]);

  // Incremental delta fast path: committed intro + blank line + attached 5-space fence block + standalone tab fence
  const doc = new MockDocument();
  const container = doc.createElement("div");
  const mdLru = new Map();
  const renderer = new IncrementalStreamMarkdownRenderer({
    container,
    document: doc,
    renderBlockHtml(blockText, opts = {}) {
      if (!opts.bypassCache && mdLru.has(blockText)) return mdLru.get(blockText);
      const html = `<div>${blockText}</div>`;
      if (!opts.bypassCache) mdLru.set(blockText, html);
      return html;
    },
  });

  const frames = [
    "Header\n\n",
    "2. **触发跳转的精确逻辑**\n   - `chunk-content.js`：\n     ```js\n",
    "     const { status, loginUrl } = await sso.getLoginStatus();\n\n",
    "     if (!status) {\n       location.href = loginUrl;\n     }\n",
    "     ```\n",
    "   - `chunk-micro-runtime.js` 中继续...\n\n",
    "\t```sh\n\techo hi\n\n\techo bye\n",
    "\t```",
  ];
  let acc = "";
  for (const ch of frames) {
    acc += ch;
    renderer.update(acc);
  }
  const midStats = renderer.getStats();
  assert.equal(midStats.fullRebuilds, 0, "indented fence appends must stay on O(delta) fast path");
  assert.equal(midStats.committedBlocks, 2);
  assert.equal(mdLru.size, 2, "partial streaming indented fence tails must not pollute _mdLru");

  const endStats = renderer.finalize(acc);
  assert.equal(endStats.fullRebuilds, 0);
  assert.equal(endStats.committedBlocks, 3);
  assert.deepEqual(renderer.getCommittedBlocks(), [
    "Header",
    "2. **触发跳转的精确逻辑**\n   - `chunk-content.js`：\n     ```js\n     const { status, loginUrl } = await sso.getLoginStatus();\n\n     if (!status) {\n       location.href = loginUrl;\n     }\n     ```\n   - `chunk-micro-runtime.js` 中继续...",
    "\t```sh\n\techo hi\n\n\techo bye\n\t```",
  ]);
});

test("IncrementalStreamMarkdownRenderer streams 200 frames without O(N^2) reparsing or _mdLru pollution", () => {
  const doc = new MockDocument();
  const container = doc.createElement("div");

  const mdLru = new Map();
  const parseLog = [];
  let totalParsedChars = 0;

  const renderer = new IncrementalStreamMarkdownRenderer({
    container,
    document: doc,
    renderBlockHtml(blockText, opts = {}) {
      parseLog.push({ blockText, bypassCache: Boolean(opts.bypassCache), isTail: Boolean(opts.isTail) });
      totalParsedChars += blockText.length;
      if (!opts.bypassCache && mdLru.has(blockText)) return mdLru.get(blockText);
      const html = `<p>${blockText.length}:${blockText.slice(0, 12)}</p>`;
      if (!opts.bypassCache) mdLru.set(blockText, html);
      return html;
    },
  });

  // Build 4 committed blocks (~800 chars each) and stream 200 incremental frames
  const prefixBlocks = [
    `# Section 1\n${"Alpha ".repeat(140).trim()}`,
    `## Section 2\n${"Beta ".repeat(140).trim()}`,
    `\`\`\`js\n${"const x = 1;\n\n".repeat(55)}\`\`\``,
    `## Section 4\n${"Gamma ".repeat(140).trim()}`,
  ];
  const fullPrefix = `${prefixBlocks.join("\n\n")}\n\n`;
  let naiveTotalChars = 0;
  let capturedNodes = null;
  let accumulated = fullPrefix;

  for (let frame = 0; frame < 200; frame++) {
    accumulated += `tok${frame} `;
    naiveTotalChars += accumulated.length;
    renderer.update(accumulated);
    if (frame === 0) {
      capturedNodes = container.children.slice(0, 4);
      assert.equal(capturedNodes.length, 4);
    }
  }

  // Every committed node reference must remain identical across all 200 frames (0 replacements)
  for (let i = 0; i < 4; i++) {
    assert.equal(container.children[i], capturedNodes[i], `committed block ${i} node must stay untouched`);
    assert.equal(container.children[i].className, "gc-md-block");
    assert.equal(container.children[i].innerHTMLWrites, 1, `committed block ${i} must write innerHTML once`);
  }

  const stats = renderer.getStats();
  assert.equal(stats.committedBlocks, 4);
  assert.equal(stats.fullRebuilds, 0);
  // 4 committed blocks parsed once + 200 tail frames = 204 parses total
  assert.equal(stats.reparsedBlocks, 204);
  // Total chars parsed must be far smaller than naive full-document O(N^2) reparse
  assert.ok(
    totalParsedChars < naiveTotalChars / 5,
    `expected incremental chars (${totalParsedChars}) << naive (${naiveTotalChars})`,
  );

  // _mdLru must contain ONLY the 4 committed blocks — zero partial streaming tails!
  assert.equal(mdLru.size, 4);
  for (const b of prefixBlocks) {
    assert.equal(mdLru.has(b), true);
  }
  const tailCalls = parseLog.filter((entry) => entry.isTail);
  assert.equal(tailCalls.length, 200);
  assert.ok(tailCalls.every((entry) => entry.bypassCache === true));

  // Unclosed code fence updates inside single tail node without splitting
  const withOpenFence = `${accumulated}\n\n\`\`\`py\ndef f():\n\n    return 1`;
  renderer.update(withOpenFence);
  assert.equal(container.children[container.children.length - 1].className, "gc-md-block gc-md-block-tail");
  assert.equal(renderer.getStats().committedBlocks, 5);

  // Finalize promotes tail node cleanly with bypassCache: false
  const closedText = `${withOpenFence}\n\`\`\``;
  const finalStats = renderer.finalize(closedText);
  assert.equal(finalStats.committedBlocks, 6);
  assert.equal(container.children.some((n) => n.className.includes("gc-md-block-tail")), false);
  assert.equal(mdLru.size, 6);

  // Rollback when text shrinks/mutates
  const shorterText = `${prefixBlocks[0]}\n\nRewritten tail`;
  const rbStats = renderer.update(shorterText);
  assert.equal(rbStats.committedBlocks, 1);
  assert.ok(rbStats.fullRebuilds >= 1);
  assert.equal(container.children.length, 2);

  // Reset clears DOM and stats
  renderer.reset();
  assert.equal(container.children.length, 0);
  assert.deepEqual(renderer.getStats(), { committedBlocks: 0, reparsedBlocks: 0, fullRebuilds: 0 });
});

/* ==================== timeline-window-controller.js ==================== */

test("HydratedChatLru evicts oldest idle chats and protects visible and busy chats", () => {
  const evicted = [];
  const lru = new HydratedChatLru({
    maxHydrated: 3,
    onEvict: (id) => evicted.push(id),
  });

  const makeChat = (id, busy = false) => ({
    id,
    _summary: false,
    timeline: [{ id: `${id}-m1` }, { id: `${id}-m2` }],
    resources: [{ id: `${id}-r1` }],
    members: [{ id: "m1", runtime: { busy } }],
  });

  const c1 = makeChat("c1"); // active (protected)
  const c2 = makeChat("c2", true); // busy (protected)
  const c3 = makeChat("c3"); // eligible oldest
  const c4 = makeChat("c4"); // recently touched
  const c5 = makeChat("c5"); // newest

  lru.setActiveChatId("c1");
  lru.touch("c1", c1);
  lru.touch("c2", c2);
  lru.touch("c3", c3);
  lru.touch("c4", c4);
  lru.touch("c5", c5);

  // Over capacity (5 > 3): c1 is visible, c2 is busy, so c3 and c4 are evicted while c1, c2, c5 stay
  assert.deepEqual(evicted, ["c3", "c4"]);
  assert.equal(c1._summary, false);
  assert.equal(c1.timeline.length, 2);
  assert.equal(c2._summary, false);
  assert.equal(c2.timeline.length, 2);
  assert.equal(c3._summary, true);
  assert.deepEqual(c3.timeline, []);
  assert.deepEqual(c3.resources, []);
  assert.equal(c3.messageCount, 2);
  assert.equal(c3.resourceCount, 1);
  assert.equal(c5._summary, false);
  assert.equal(lru.size, 3);
});

test("BatchedScrollCoordinator executes all reads before writes in a single frame", () => {
  const rafQueue = [];
  const order = [];
  const coord = new BatchedScrollCoordinator({
    requestFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelFrame: () => {},
  });

  const scroller = { scrollHeight: 1200, scrollTop: 760, clientHeight: 400 };
  const stickyEl = new MockElement("div");

  coord.read(() => {
    order.push("read1");
    coord.write(() => order.push("writeFromRead1"));
  });
  coord.write(() => order.push("write1"));
  coord.updateStickyScroll({ scroller, stickyEl, stickyClass: "is-stuck", thresholdPx: 80, followBottom: true });
  coord.readRect({ getBoundingClientRect: () => ({ height: 42 }) }, (rect) => {
    order.push(`readRect:${rect.height}`);
    coord.write(() => {
      order.push("writeFromRect");
      coord.read(() => order.push("nextFrameRead"));
    });
  });

  assert.equal(rafQueue.length, 1, "all ops in tick must share a single rAF");
  rafQueue.shift()();

  // Every read ran before every write in frame 1; read queued during write moved to frame 2
  const lastReadIdx = Math.max(order.indexOf("read1"), order.indexOf("readRect:42"));
  const firstWriteIdx = Math.min(
    order.indexOf("write1"),
    order.indexOf("writeFromRead1"),
    order.indexOf("writeFromRect"),
  );
  assert.ok(lastReadIdx < firstWriteIdx, `reads must precede writes, got ${JSON.stringify(order)}`);
  assert.equal(order.includes("nextFrameRead"), false);
  assert.equal(scroller.scrollTop, 800);
  assert.equal(stickyEl.classList.contains("is-stuck"), false);
  assert.equal(rafQueue.length, 1);

  rafQueue.shift()();
  assert.equal(order.includes("nextFrameRead"), true);
});

test("createLoadOlderSentinel triggers once per overlap, respects hasMore, and cleans up", async () => {
  const doc = new MockDocument();
  const scroller = doc.createElement("div");
  let obsCb = null;
  let disconnected = false;
  let loadCalls = 0;
  let resolveLoad;

  const sentinel = createLoadOlderSentinel({
    scroller,
    document: doc,
    createObserver: (cb) => {
      obsCb = cb;
      return {
        observe() {},
        disconnect() {
          disconnected = true;
        },
      };
    },
    onLoadMore: () => {
      loadCalls += 1;
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    },
  });

  assert.equal(scroller.firstChild, sentinel.element);
  obsCb([{ isIntersecting: true }]);
  obsCb([{ isIntersecting: true }]);
  assert.equal(loadCalls, 1);
  assert.equal(sentinel.isLoading(), true);

  resolveLoad();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sentinel.isLoading(), false);

  sentinel.setHasMore(false);
  assert.equal(sentinel.element.classList.contains("hidden"), true);
  obsCb([{ isIntersecting: true }]);
  assert.equal(loadCalls, 1);

  sentinel.destroy();
  assert.equal(disconnected, true);
  assert.equal(scroller.childNodes.length, 0);
});

test("WorkLogLazyLoader deduplicates in-flight calls, caches results, and retries after errors", async () => {
  let calls = 0;
  let shouldFail = false;
  let resolvePending;
  const loader = new WorkLogLazyLoader({
    maxEntries: 2,
    fetchWorkLog: (chatId, msgId) => {
      calls += 1;
      if (shouldFail) return Promise.reject(new Error("boom"));
      return new Promise((resolve) => {
        resolvePending = () => resolve([{ kind: "tool", chatId, msgId }]);
      });
    },
  });

  const p1 = loader.load("c1", "m1");
  const p2 = loader.load("c1", "m1");
  assert.equal(p1, p2);
  assert.equal(calls, 1);
  resolvePending();
  const r1 = await p1;
  assert.deepEqual(r1, [{ kind: "tool", chatId: "c1", msgId: "m1" }]);

  // Cached hit
  const r2 = await loader.load("c1", "m1");
  assert.equal(calls, 1);
  assert.equal(r2, r1);
  assert.equal(loader.getStats().hits, 1);
  assert.equal(loader.getStats().deduped, 1);

  // Error must not poison cache
  shouldFail = true;
  await assert.rejects(() => loader.load("c2", "m2"), /boom/);
  assert.equal(loader.has("c2", "m2"), false);

  // LRU maxEntries = 2
  shouldFail = false;
  const p3 = loader.load("c2", "m2");
  resolvePending();
  await p3;
  const p4 = loader.load("c3", "m3");
  resolvePending();
  await p4;
  assert.equal(loader.has("c1", "m1"), false);
  assert.equal(loader.has("c2", "m2"), true);
  assert.equal(loader.has("c3", "m3"), true);
});

/* ==================== locked-use-panel.js hidden gating ==================== */

test("locked-use-panel skips innerHTML rewrites while hidden and deduplicates unchanged summaries", () => {
  const code = fs.readFileSync(path.join(REPO_ROOT, "src/ui/locked-use-panel.js"), "utf8");
  const mountEl = new MockElement("div");
  const bannerEl = new MockElement("div");
  bannerEl.classList.add("hidden");
  const modalEl = new MockElement("div");
  modalEl.classList.add("hidden");
  const remoteTabEl = new MockElement("section");

  const fakeDoc = {
    readyState: "complete",
    getElementById: (id) => {
      if (id === "lockedUseSettingsMount") return mountEl;
      if (id === "lockedUseActiveBanner") return bannerEl;
      if (id === "settingsModal") return modalEl;
      if (id === "settings-panel-remote") return remoteTabEl;
      return null;
    },
    addEventListener() {},
    querySelector: () => null,
  };
  const mod = { exports: {} };
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    document: fakeDoc,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, status: { enabled: true, ready: true, nativeConnected: true } }) }),
    console,
    setTimeout,
    clearTimeout,
  });
  ctx.globalThis = ctx;
  vm.runInContext(code, ctx);
  const panel = mod.exports;

  // Startup while hidden: zero writes to settings mount
  assert.equal(mountEl.innerHTMLWrites, 0);

  // 20 heartbeats while settings modal is closed -> still 0 writes!
  for (let i = 0; i < 20; i++) {
    panel.applySummary({ enabled: true, ready: true, nativeConnected: true, activeLeaseCount: i % 2 });
  }
  assert.equal(mountEl.innerHTMLWrites, 0);

  // onOpenTab() renders immediately (even before openModal removes .hidden from settingsModal)
  panel.onOpenTab();
  assert.equal(mountEl.innerHTMLWrites, 1);
  assert.match(mountEl.innerHTML, /Locked Use/);

  // Simulate modal open & remote tab active: unchanged summaries still do 0 writes
  modalEl.classList.remove("hidden");
  remoteTabEl.classList.add("active");
  panel.applySummary({ enabled: true, ready: true, nativeConnected: true, activeLeaseCount: 1 });
  assert.equal(mountEl.innerHTMLWrites, 1);

  // Changing lease count updates once
  panel.applySummary({ enabled: true, ready: true, nativeConnected: true, activeLeaseCount: 3 });
  assert.equal(mountEl.innerHTMLWrites, 2);

  // Switching away from remote tab stops writes again
  remoteTabEl.classList.remove("active");
  panel.applySummary({ enabled: true, ready: true, nativeConnected: true, activeLeaseCount: 4 });
  assert.equal(mountEl.innerHTMLWrites, 2);
});

/* ==================== inbox-panel.js hidden & detached gating ==================== */

test("inbox-panel skips detached DOM rebuilds and stops background GET /api/inbox polling while closed", async () => {
  const code = fs.readFileSync(path.join(REPO_ROOT, "src/ui/inbox-panel.js"), "utf8");
  const pendingTimers = [];
  let timerSeq = 1;
  const apiCalls = [];

  const sandbox = {
    window: {},
    globalThis: {},
    setTimeout: (fn) => {
      const id = timerSeq++;
      pendingTimers.push({ id, fn });
      return id;
    },
    clearTimeout: (id) => {
      const idx = pendingTimers.findIndex((t) => t.id === id);
      if (idx >= 0) pendingTimers.splice(idx, 1);
    },
    console,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const panel = sandbox.window.WorkbenchInboxPanel;

  panel.init({
    api: async (url) => {
      apiCalls.push(url);
      return { items: [], total: 0, badgeCount: 0 };
    },
  });

  // Closed (no host attached): domain events must NOT schedule GET /api/inbox
  panel.handleEvent({ type: "chat_updated" });
  panel.handleEvent({ type: "chat_created" });
  panel.handleEvent({ type: "permission_requested" });
  panel.handleEvent({ type: "automation_failed" });
  assert.equal(pendingTimers.length, 0);
  assert.equal(apiCalls.length, 0);

  // SSE inbox_updated push still updates badge count while closed
  panel.handleEvent({
    type: "inbox_updated",
    items: [{ id: "q1", type: "pending_question", priority: "critical", title: "Confirm?" }],
    total: 1,
    badgeCount: 1,
  });
  assert.equal(panel.getBadgeCount(), 1);

  // Detached hostEl (isConnected === false) gets cleared and skipped
  const detachedHost = new MockElement("div");
  detachedHost.innerHTML = "<div>stale</div>";
  detachedHost.isConnected = false;
  panel.renderInto(detachedHost);
  assert.equal(detachedHost.innerHTML, "");
  assert.equal(apiCalls.length, 0);

  // Re-opening on an attached host flushes 1 refresh for dirty state
  const liveHost = new MockElement("div");
  liveHost.isConnected = true;
  panel.renderInto(liveHost);
  await Promise.resolve();
  assert.equal(apiCalls.length, 1);
  assert.equal(apiCalls[0], "/api/inbox");

  // While open, chat_updated schedules debounced refresh
  panel.handleEvent({ type: "chat_updated" });
  assert.equal(pendingTimers.length, 1);
  pendingTimers.shift().fn();
  await Promise.resolve();
  assert.equal(apiCalls.length, 2);

  // Once detached again, no further DOM rebuilds or requests happen
  liveHost.isConnected = false;
  panel.handleEvent({ type: "chat_updated" });
  assert.equal(pendingTimers.length, 0);
  panel.handleEvent({ type: "inbox_updated", items: [], total: 0, badgeCount: 0 });
  assert.equal(liveHost.innerHTML, "");
  assert.equal(panel.getBadgeCount(), 0);
});

/* ==================== CSS & workbench.js invariants ==================== */

test("styles.css, workbench.css, and workbench.js preserve rendering performance invariants", () => {
  const stylesCss = fs.readFileSync(path.join(REPO_ROOT, "src/ui/styles.css"), "utf8");
  const wbCss = fs.readFileSync(path.join(REPO_ROOT, "src/ui/workbench.css"), "utf8");
  const wbJs = fs.readFileSync(path.join(REPO_ROOT, "src/ui/workbench.js"), "utf8");

  assert.match(stylesCss, /\.gc-row\[data-prose-hydrated="1"\]:not\(\.gc-row-live\):not\(\.actions-open\):not\(\.search-jump-highlight\)/);
  assert.match(stylesCss, /\.gc-row\.gc-row-streaming,\s*\.gc-row\.has-dispatch-open\s*\{\s*content-visibility:\s*visible;/);
  assert.match(stylesCss, /contain-intrinsic-size:\s*auto\s+120px;/);

  const shimmerBlock = stylesCss.match(/\.shimmer-text\s*\{[\s\S]*?\}/);
  assert.ok(shimmerBlock);
  assert.doesNotMatch(shimmerBlock[0], /background-position|background-clip/);
  assert.doesNotMatch(stylesCss, /-webkit-text-fill-color:\s*transparent/);

  const ovCard = wbCss.match(/\.wb-overview-card\s*\{[\s\S]*?\}/);
  assert.ok(ovCard);
  assert.doesNotMatch(ovCard[0], /backdrop-filter/);

  assert.match(wbJs, /function syncOverlayMutationObserver\(\)/);
  assert.match(wbJs, /wb\.mutationObserver\.disconnect\(\)/);
  assert.match(wbJs, /activeChat\.members\.some\(\(m\) => Boolean\(m\?\.runtime\?\.busy \|\| m\?\.runtime\?\.inTurn\)\)/);
});
