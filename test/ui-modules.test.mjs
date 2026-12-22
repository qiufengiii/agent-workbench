import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyChatMetaDelta,
  applyMessageAppended,
  applyMessageUpdated,
  applyMemberProgress,
  applyWorkLogPatch,
  StreamStateStore,
  createFocusReporter,
  dispatchSseDeltaEvent,
} from "../src/ui/modules/sse-delta-client.js";
import {
  DEFAULT_FLUSH_INTERVAL_MS,
  StreamBubbleController,
  isContainerNearBottom,
  normalizeStreamingActivity,
  stripStreamingProtocolTail,
  classifyStreamFocus,
  formatParallelMemberStatus,
} from "../src/ui/modules/stream-bubble.js";
import {
  patchKeyedList,
  setTextIfChanged,
  setClassIfChanged,
  toggleClassIfChanged,
  setDatasetIfChanged,
  setAttrIfChanged,
} from "../src/ui/modules/dom-patcher.js";
import {
  buildPrefixSums,
  findIndexAtOffset,
  computeVirtualWindow,
  TimelineVirtualizer,
} from "../src/ui/modules/timeline-virtualizer.js";
import {
  normalizePerfSummary,
  renderPerfMetricsHtml,
  mountPerfHud,
} from "../src/ui/modules/perf-hud.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODULES_DIR = path.resolve(__dirname, "..", "src", "ui", "modules");

/* ==================== Minimal Mock DOM for Node Tests ==================== */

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
    const shouldAdd = force === undefined ? !s.has(name) : Boolean(force);
    if (shouldAdd) s.add(name);
    else s.delete(name);
    this._commit(s);
    return shouldAdd;
  }
}

class MockTextNode {
  constructor(value, ownerDocument) {
    this.nodeType = 3;
    this.nodeValue = String(value ?? "");
    this.parentNode = null;
    this.ownerDocument = ownerDocument;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? "");
  }
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.nodeType = 1;
    this.tagName = String(tagName || "div").toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._className = "";
    this._textContent = "";
    this._innerHTML = "";
    this.style = {};
    this.dataset = {};
    this.classList = new MockClassList(this);
    this._listeners = new Map();

    // Scroll & geometry metrics (controllable in tests)
    this.scrollTop = 0;
    this.clientHeight = 600;
    this._scrollHeight = null;
    this.offsetHeight = 140;

    // Instrumentation counters for minimal-mutation assertions
    this._counters = {
      innerHTMLWrites: 0,
      textWrites: 0,
      insertBeforeCalls: 0,
      appendChildCalls: 0,
      removeChildCalls: 0,
    };
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.childNodes.length
      ? this.parentNode.childNodes[idx + 1]
      : null;
  }

  get className() {
    return this._className;
  }
  set className(v) {
    this._className = String(v ?? "");
  }

  get textContent() {
    if (this.childNodes.length > 0) {
      return this.childNodes.map((n) => n.textContent || "").join("");
    }
    return this._textContent;
  }
  set textContent(v) {
    this._counters.textWrites++;
    this.childNodes.forEach((c) => {
      c.parentNode = null;
    });
    this.childNodes = [];
    this._textContent = String(v ?? "");
    this._innerHTML = "";
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._counters.innerHTMLWrites++;
    this._innerHTML = String(v ?? "");
    this._textContent = "";
    this.childNodes.forEach((c) => {
      c.parentNode = null;
    });
    this.childNodes = [];
  }

  get scrollHeight() {
    if (this._scrollHeight !== null) return this._scrollHeight;
    let total = 0;
    for (const child of this.children) {
      if (child.style?.height && String(child.style.height).endsWith("px")) {
        total += parseFloat(child.style.height) || 0;
      } else if (child.getAttribute("data-virtual-items") === "true") {
        total += child.children.reduce((acc, c) => acc + (Number(c.offsetHeight) || 140), 0);
      } else if (child.children.length > 0) {
        total += child.scrollHeight;
      } else {
        total += Number(child.offsetHeight) || 60;
      }
    }
    return total;
  }
  set scrollHeight(v) {
    this._scrollHeight = v;
  }

  setAttribute(name, value) {
    const str = String(value);
    this._attrs.set(name, str);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      this.dataset[camel] = str;
    }
  }

  getAttribute(name) {
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(name);
  }

  removeAttribute(name) {
    this._attrs.delete(name);
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
      delete this.dataset[camel];
    }
  }

  appendChild(node) {
    this._counters.appendChildCalls++;
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }

  insertBefore(node, refNode) {
    this._counters.insertBeforeCalls++;
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
    if (!refNode) {
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    const idx = this.childNodes.indexOf(refNode);
    if (idx < 0) {
      node.parentNode = this;
      this.childNodes.push(node);
      return node;
    }
    node.parentNode = this;
    this.childNodes.splice(idx, 0, node);
    return node;
  }

  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this._counters.removeChildCalls++;
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
    }
    return node;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev) {
    const set = this._listeners.get(ev.type);
    if (!set) return;
    for (const fn of Array.from(set)) fn(ev);
  }

  _matchesSimple(selector) {
    if (selector.startsWith(".")) {
      return this.classList.contains(selector.slice(1));
    }
    const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attrMatch) {
      const [, attrName, expected] = attrMatch;
      if (expected === undefined) return this.hasAttribute(attrName);
      return this.getAttribute(attrName) === expected;
    }
    return this.tagName === selector.toUpperCase();
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child._matchesSimple(selector)) return child;
      const deep = child.querySelector(selector);
      if (deep) return deep;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    for (const child of this.children) {
      if (child._matchesSimple(selector)) out.push(child);
      out.push(...child.querySelectorAll(selector));
    }
    return out;
  }
}

function createMockDocument() {
  const doc = {
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    createTextNode(text) {
      return new MockTextNode(text, doc);
    },
  };
  return doc;
}

/* ==================== 1. SSE Delta Client Tests ==================== */

test("applyChatMetaDelta mutates top-level meta minimally and never touches timeline", () => {
  const histMsg = { id: "m1", text: "history" };
  const timeline = [histMsg];
  const chat = {
    id: "chat_1",
    title: "Old Title",
    busy: false,
    busyCount: 0,
    unreadCount: 0,
    updatedAt: 1000,
    usage: { inputTokens: 100, outputTokens: 20 },
    timeline,
  };

  // Identical patch -> returns false (no-op)
  assert.equal(
    applyChatMetaDelta(chat, {
      title: "Old Title",
      busy: false,
      usage: { inputTokens: 100, outputTokens: 20 },
      timeline: [{ id: "evil" }], // must be ignored!
    }),
    false,
  );
  assert.strictEqual(chat.timeline, timeline);
  assert.strictEqual(chat.timeline[0], histMsg);
  assert.equal(chat.timeline.length, 1);

  // Changed fields -> returns true, timeline still identical reference
  assert.equal(
    applyChatMetaDelta(chat, {
      title: "New Title",
      busy: true,
      busyCount: 2,
      unreadCount: 3,
      updatedAt: 2000,
      timeline: [],
    }),
    true,
  );
  assert.equal(chat.title, "New Title");
  assert.equal(chat.busy, true);
  assert.equal(chat.busyCount, 2);
  assert.equal(chat.unreadCount, 3);
  assert.equal(chat.updatedAt, 2000);
  assert.strictEqual(chat.timeline, timeline);
  assert.strictEqual(chat.timeline[0], histMsg);
});

test("applyMessageAppended deduplicates by message.id and preserves historical message references", () => {
  const m1 = { id: "m1", text: "first", ts: 100 };
  const timeline = [m1];
  const chat = { id: "c1", updatedAt: 100, unreadCount: 0, timelineCount: 1, timeline };

  const res1 = applyMessageAppended(chat, {
    message: { id: "m2", text: "second", ts: 200 },
    updatedAt: 200,
    unreadCount: 1,
    lastMessagePreview: { id: "m2", text: "second" },
  });
  assert.deepEqual(res1, { inserted: true, replaced: false });
  assert.strictEqual(chat.timeline, timeline);
  assert.strictEqual(chat.timeline[0], m1);
  assert.equal(chat.timeline.length, 2);
  assert.equal(chat.timelineCount, 2);
  assert.equal(chat.unreadCount, 1);
  assert.deepEqual(chat.lastMessagePreview, { id: "m2", text: "second" });

  // Duplicate id -> replaces in place without growing array
  const res2 = applyMessageAppended(chat, {
    message: { id: "m2", text: "second revised", ts: 210 },
    updatedAt: 210,
  });
  assert.deepEqual(res2, { inserted: false, replaced: true });
  assert.equal(chat.timeline.length, 2);
  assert.equal(chat.timeline[1].text, "second revised");
  assert.equal(chat.updatedAt, 210);
  assert.strictEqual(chat.timeline[0], m1);
});

test("applyMessageUpdated patches only target message without cloning siblings", () => {
  const m1 = { id: "m1", text: "keep", status: "done" };
  const m2 = { id: "m2", text: "draft", status: "pending", workLog: [{ id: "w1", title: "step1", state: "running" }] };
  const chat = { id: "c1", updatedAt: 100, timeline: [m1, m2] };

  assert.equal(applyMessageUpdated(chat, { messageId: "missing", patch: { text: "x" } }), false);
  assert.equal(applyMessageUpdated(chat, { messageId: "m2", patch: { text: "draft" } }), false);

  const changed = applyMessageUpdated(chat, {
    messageId: "m2",
    patch: {
      text: "final",
      status: "done",
      workLogPatch: { op: "update", id: "w1", patch: { state: "done" } },
    },
    updatedAt: 350,
  });
  assert.equal(changed, true);
  assert.strictEqual(chat.timeline[0], m1);
  assert.strictEqual(chat.timeline[1], m2);
  assert.equal(m2.text, "final");
  assert.equal(m2.status, "done");
  assert.equal(m2.workLog[0].state, "done");
  assert.equal(chat.updatedAt, 350);
});

test("applyMemberProgress merges workLogPatch (append/update/replace) incrementally without cloning timeline", () => {
  const hist1 = { id: "h1", text: "historical message 1" };
  const hist2 = { id: "h2", text: "historical message 2" };
  const timeline = [hist1, hist2];
  const chat = {
    id: "c1",
    busy: false,
    busyCount: 0,
    updatedAt: 500,
    timeline,
    members: [
      { id: "dev1", role: "dev", label: "研发·前端", runtime: { busy: false, liveWorkLog: [] } },
      { id: "dev2", role: "dev", label: "研发·后端", runtime: { busy: false, liveWorkLog: [] } },
    ],
  };

  // 1. Append step + set busy
  assert.equal(
    applyMemberProgress(chat, {
      memberId: "dev1",
      busy: true,
      inTurn: true,
      activity: "正在读取样式令牌",
      workLogPatch: { op: "append", item: { id: "wl_1", kind: "tool", title: "读取 styles.css", state: "running" } },
      updatedAt: 600,
    }),
    true,
  );
  assert.equal(chat.busy, true);
  assert.equal(chat.busyCount, 1);
  assert.equal(chat.members[0].runtime.lastActivity, "正在读取样式令牌");
  assert.equal(chat.members[0].runtime.liveWorkLog.length, 1);

  // 2. Update existing step by id + append second step via ops array
  assert.equal(
    applyMemberProgress(chat, {
      memberId: "dev1",
      workLogPatch: [
        { op: "update", id: "wl_1", patch: { state: "done", durationMs: 42 } },
        { op: "append", item: { id: "wl_2", kind: "tool", title: "编写单测", state: "running" } },
      ],
    }),
    true,
  );
  assert.equal(chat.members[0].runtime.liveWorkLog.length, 2);
  assert.equal(chat.members[0].runtime.liveWorkLog[0].state, "done");
  assert.equal(chat.members[0].runtime.liveWorkLog[0].durationMs, 42);
  assert.equal(chat.members[0].runtime.liveWorkLog[1].id, "wl_2");

  // 3. Replace entire liveWorkLog
  assert.equal(
    applyMemberProgress(chat, {
      memberId: "dev1",
      busy: false,
      workLogPatch: { op: "replace", items: [{ id: "wl_final", kind: "summary", state: "done" }] },
    }),
    true,
  );
  assert.equal(chat.busy, false);
  assert.equal(chat.busyCount, 0);
  assert.deepEqual(chat.members[0].runtime.liveWorkLog, [{ id: "wl_final", kind: "summary", state: "done" }]);

  // Idempotent replace returns false
  assert.equal(
    applyMemberProgress(chat, {
      memberId: "dev1",
      workLogPatch: { op: "replace", items: [{ id: "wl_final", kind: "summary", state: "done" }] },
    }),
    false,
  );

  // Timeline and historical messages were NEVER touched or cloned!
  assert.strictEqual(chat.timeline, timeline);
  assert.strictEqual(chat.timeline[0], hist1);
  assert.strictEqual(chat.timeline[1], hist2);
});

test("StreamStateStore enforces monotonic seq deduplication, out-of-order rejection, clear and reset", () => {
  let clock = 1000;
  const store = new StreamStateStore({ now: () => clock });

  // seq=0 accepted as initial packet
  const r0 = store.applyDelta({ chatId: "c1", memberId: "m1", seq: 0, activity: "思考中" });
  assert.equal(r0.applied, true);
  assert.equal(r0.state.seq, 0);
  assert.equal(r0.state.active, true);
  assert.equal(r0.state.firstTokenAt, 0);

  // Duplicate seq=0 rejected
  const r0Dup = store.applyDelta({ chatId: "c1", memberId: "m1", seq: 0, textDelta: "SHOULD_IGNORE" });
  assert.equal(r0Dup.applied, false);
  assert.equal(r0Dup.reason, "duplicate_seq");
  assert.equal(store.get("c1", "m1").text, "");

  // seq=1 first token sets firstTokenAt
  clock = 1250;
  const r1 = store.applyDelta({ chatId: "c1", memberId: "m1", seq: 1, textDelta: "Hello " });
  assert.equal(r1.applied, true);
  assert.equal(r1.state.firstTokenAt, 1250);
  assert.equal(r1.state.startedAt, 1000);

  // seq=3 arrives ahead of seq=2
  clock = 1300;
  const r3 = store.applyDelta({ chatId: "c1", memberId: "m1", seq: 3, textDelta: "World", thinkingDelta: "plan" });
  assert.equal(r3.applied, true);
  assert.equal(r3.state.text, "Hello World");
  assert.equal(r3.state.thinking, "plan");

  // Out-of-order seq=2 rejected!
  const r2Stale = store.applyDelta({ chatId: "c1", memberId: "m1", seq: 2, textDelta: "LATE" });
  assert.equal(r2Stale.applied, false);
  assert.equal(r2Stale.reason, "out_of_order_seq");
  assert.equal(store.get("c1", "m1").text, "Hello World");

  // Second member in same chat & another chat
  store.applyDelta({ chatId: "c1", memberId: "m2", seq: 1, textDelta: "Peer" });
  store.applyDelta({ chatId: "c2", memberId: "m3", seq: 1, textDelta: "OtherChat" });

  assert.equal(store.getActiveStreams("c1").length, 2);
  assert.equal(store.getActiveStreams("c2").length, 1);
  assert.equal(store.getActiveStreams().length, 3);

  // Finish m1 -> active becomes false
  store.applyDelta({ chatId: "c1", memberId: "m1", seq: 4, done: true });
  assert.equal(store.get("c1", "m1").active, false);
  assert.equal(store.getActiveStreams("c1").length, 1);

  // Clear single member
  assert.equal(store.clear("c1", "m1"), true);
  assert.equal(store.get("c1", "m1"), null);
  assert.equal(store.size, 2);

  // Reset all
  store.reset();
  assert.equal(store.size, 0);
  assert.deepEqual(store.getActiveStreams(), []);

  // Convenience dispatcher routes stream_delta
  const disp = dispatchSseDeltaEvent({
    streamStore: store,
    event: "stream_delta",
    payload: { chatId: "c9", memberId: "m9", seq: 1, textDelta: "ok" },
  });
  assert.equal(disp.applied, true);
  assert.equal(store.get("c9", "m9").text, "ok");
});

test("StreamStateStore supports accumulatedText/accumulatedThinking snapshots and rejects firstSeq gaps", () => {
  let clock = 2000;
  const store = new StreamStateStore({ now: () => clock });

  // Cold-start mid-stream frame with firstSeq > 1 is rejected without creating dirty entry
  const coldGap = store.applyDelta({
    chatId: "cg",
    memberId: "mg",
    firstSeq: 15,
    seq: 15,
    textDelta: '/src/models/index.js"}]}\n```',
  });
  assert.equal(coldGap.applied, false);
  assert.equal(coldGap.reason, "seq_gap");
  assert.equal(coldGap.state, null);
  assert.equal(store.size, 0);

  // Valid snapshot with empty deltas + accumulatedText/accumulatedThinking overrides cleanly
  const snap = store.applyDelta({
    chatId: "cg",
    memberId: "mg",
    firstSeq: 1,
    seq: 15,
    textDelta: "",
    thinkingDelta: "",
    accumulatedText: "完整正文",
    accumulatedThinking: "完整思考",
    activity: "输出中",
    reset: true,
    snapshot: true,
  });
  assert.equal(snap.applied, true);
  assert.equal(snap.state.seq, 15);
  assert.equal(snap.state.text, "完整正文");
  assert.equal(snap.state.thinking, "完整思考");
  assert.equal(snap.state.firstTokenAt, 2000);

  // Coalesced contiguous range (firstSeq = prevSeq + 1, seq = prevSeq + 2) applies cleanly
  const coalesced = store.applyDelta({
    chatId: "cg",
    memberId: "mg",
    firstSeq: 16,
    seq: 17,
    textDelta: "·追加",
  });
  assert.equal(coalesced.applied, true);
  assert.equal(coalesced.state.seq, 17);
  assert.equal(coalesced.state.text, "完整正文·追加");

  // Mid-stream gap (firstSeq = 19 > 17 + 1) rejected without mutating text or seq
  const midGap = store.applyDelta({
    chatId: "cg",
    memberId: "mg",
    firstSeq: 19,
    seq: 20,
    textDelta: "丢帧尾块",
  });
  assert.equal(midGap.applied, false);
  assert.equal(midGap.reason, "seq_gap");
  assert.equal(midGap.state.seq, 17);
  assert.equal(midGap.state.text, "完整正文·追加");
});

test("createFocusReporter debounces focus updates and sends zero requests when unchanged", async () => {
  const calls = [];
  const reporter = createFocusReporter({
    debounceMs: 25,
    clientId: "client_1",
    postFocusFn: async (body) => {
      calls.push(body);
    },
  });

  // Rapid burst collapses into 1 POST
  reporter.report(["chat_a"]);
  reporter.report(["chat_b", "chat_a", "chat_a"]);
  assert.equal(calls.length, 0);

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { activeChatIds: ["chat_a", "chat_b"], clientId: "client_1" });

  // Same focus set in reversed order -> ZERO requests
  assert.equal(reporter.report(["chat_b", "chat_a"]), false);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls.length, 1);

  // Transient bounce away and back within debounce window -> ZERO requests
  reporter.report(["chat_c"]);
  reporter.report(["chat_a", "chat_b"]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(calls.length, 1);

  // Real change + immediate flush
  reporter.report(["chat_c"]);
  const flushed = await reporter.flush();
  assert.equal(flushed, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { activeChatIds: ["chat_c"], clientId: "client_1" });

  // Reset forces re-send even for same focus set
  reporter.reset();
  reporter.report(["chat_c"]);
  await reporter.flush();
  assert.equal(calls.length, 3);

  reporter.dispose();
});

/* ==================== 2. Keyed DOM Patcher Tests ==================== */

test("patchKeyedList performs minimal DOM mutations, preserves node identity, and uses LIS minimal moves", () => {
  const doc = createMockDocument();
  const listEl = doc.createElement("div");

  const createNode = (item) => {
    const el = doc.createElement("div");
    el.className = "row";
    el.textContent = item.label;
    el.dataset.status = item.status || "idle";
    return el;
  };
  const updateNode = (el, item) => {
    let dirty = false;
    if (setTextIfChanged(el, item.label)) dirty = true;
    if (setDatasetIfChanged(el, "status", item.status || "idle")) dirty = true;
    if (toggleClassIfChanged(el, "active", Boolean(item.active))) dirty = true;
    return dirty;
  };

  // Initial mount of 4 items
  const items1 = [
    { id: "a", label: "Chat A" },
    { id: "b", label: "Chat B" },
    { id: "c", label: "Chat C" },
    { id: "d", label: "Chat D" },
  ];
  const s1 = patchKeyedList(listEl, items1, { getKey: (x) => x.id, createNode, updateNode });
  assert.deepEqual(s1, { created: 4, updated: 0, moved: 0, removed: 0 });
  const [nodeA, nodeB, nodeC, nodeD] = listEl.children;

  // Reset counters to verify minimal mutation
  listEl._counters.insertBeforeCalls = 0;
  listEl._counters.removeChildCalls = 0;
  [nodeA, nodeB, nodeC, nodeD].forEach((n) => (n._counters.textWrites = 0));

  // Only Chat B changes label -> 0 creates, 1 update, 0 moves, 0 removes, 0 text writes on A/C/D!
  const items2 = [
    { id: "a", label: "Chat A" },
    { id: "b", label: "Chat B (updated)", active: true },
    { id: "c", label: "Chat C" },
    { id: "d", label: "Chat D" },
  ];
  const s2 = patchKeyedList(listEl, items2, { getKey: (x) => x.id, createNode, updateNode });
  assert.deepEqual(s2, { created: 0, updated: 1, moved: 0, removed: 0 });
  assert.equal(listEl._counters.insertBeforeCalls, 0);
  assert.equal(nodeA._counters.textWrites, 0);
  assert.equal(nodeB._counters.textWrites, 1);
  assert.equal(nodeC._counters.textWrites, 0);
  assert.equal(nodeD._counters.textWrites, 0);
  assert.equal(nodeB.classList.contains("active"), true);

  // Move Chat D to the top (most common sidebar reorder!) -> LIS keeps A, B, C stationary, moves ONLY D (1 DOM move!)
  listEl._counters.insertBeforeCalls = 0;
  const items3 = [
    { id: "d", label: "Chat D" },
    { id: "a", label: "Chat A" },
    { id: "b", label: "Chat B (updated)", active: true },
    { id: "c", label: "Chat C" },
  ];
  const s3 = patchKeyedList(listEl, items3, { getKey: (x) => x.id, createNode, updateNode });
  assert.deepEqual(s3, { created: 0, updated: 0, moved: 1, removed: 0 });
  assert.equal(listEl._counters.insertBeforeCalls, 1);
  assert.deepEqual(listEl.children, [nodeD, nodeA, nodeB, nodeC]);

  // Remove C and prepend E -> 1 created, 1 removed, 0 moved
  const removedKeys = [];
  listEl._counters.insertBeforeCalls = 0;
  const items4 = [
    { id: "e", label: "Chat E" },
    { id: "d", label: "Chat D" },
    { id: "a", label: "Chat A" },
    { id: "b", label: "Chat B (updated)", active: true },
  ];
  const s4 = patchKeyedList(listEl, items4, {
    getKey: (x) => x.id,
    createNode,
    updateNode,
    removeNode: (_node, key) => removedKeys.push(key),
  });
  assert.deepEqual(s4, { created: 1, updated: 0, moved: 0, removed: 1 });
  assert.deepEqual(removedKeys, ["c"]);
  assert.equal(listEl._counters.insertBeforeCalls, 1);
  assert.deepEqual(
    listEl.children.map((n) => n.getAttribute("data-patch-key")),
    ["e", "d", "a", "b"],
  );

  // Micro helpers return false when unchanged
  assert.equal(setClassIfChanged(nodeA, "row"), false);
  assert.equal(setAttrIfChanged(nodeA, "aria-label", "A"), true);
  assert.equal(setAttrIfChanged(nodeA, "aria-label", "A"), false);
});

/* ==================== 3. Timeline Virtualizer Tests ==================== */

test("computeVirtualWindow O(log N) algorithm maintains exact pixel invariant across variable heights and 10k items", () => {
  // Empty case
  assert.deepEqual(computeVirtualWindow({ itemCount: 0, scrollTop: 0, viewportHeight: 600 }), {
    startIndex: 0,
    endIndex: -1,
    topSpacerPx: 0,
    bottomSpacerPx: 0,
    totalHeight: 0,
  });

  // Variable heights invariant
  const heights = [80, 220, 120, 300, 95, 160, 410, 110, 140, 200, 150, 90];
  const total = heights.reduce((a, b) => a + b, 0);
  for (const scrollTop of [-50, 0, 150, 700, 1400, total + 200]) {
    const win = computeVirtualWindow({
      itemCount: heights.length,
      heights,
      scrollTop,
      viewportHeight: 350,
      overscan: 2,
    });
    assert.equal(win.totalHeight, total);
    assert.ok(win.startIndex >= 0 && win.startIndex <= win.endIndex && win.endIndex < heights.length);
    let renderedSum = 0;
    for (let i = win.startIndex; i <= win.endIndex; i++) renderedSum += heights[i];
    assert.equal(win.topSpacerPx + renderedSum + win.bottomSpacerPx, total);
  }

  // Scale test: N = 10,000 items with prefixSums binary search
  const N = 10_000;
  const bigHeights = new Float64Array(N);
  for (let i = 0; i < N; i++) bigHeights[i] = 80 + ((i * 37) % 240);
  const prefix = buildPrefixSums(N, bigHeights, 140);
  assert.equal(findIndexAtOffset(prefix, 0), 0);
  assert.equal(findIndexAtOffset(prefix, prefix[5000]), 5000);
  assert.equal(findIndexAtOffset(prefix, prefix[5000] + 1), 5000);
  assert.equal(findIndexAtOffset(prefix, prefix[5000] - 1), 4999);

  const t0 = performance.now();
  let midWin = null;
  for (let k = 0; k < 500; k++) {
    midWin = computeVirtualWindow({
      itemCount: N,
      prefixSums: prefix,
      scrollTop: prefix[4000] + k * 13,
      viewportHeight: 720,
      overscan: 6,
    });
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `500 O(log N) lookups on 10k items took too long: ${elapsedMs}ms`);
  assert.ok(midWin.endIndex - midWin.startIndex < 30);
  assert.equal(
    midWin.topSpacerPx + (prefix[midWin.endIndex + 1] - prefix[midWin.startIndex]) + midWin.bottomSpacerPx,
    prefix[N],
  );
});

test("TimelineVirtualizer uses direct incremental DOM <= 40 and switches to virtualization + ResizeObserver > 40", async () => {
  const doc = createMockDocument();
  const scroller = doc.createElement("div");
  scroller.clientHeight = 600;
  const container = doc.createElement("div");
  scroller.appendChild(container);

  // Mock ResizeObserver
  let roCallback = null;
  const observed = new Set();
  class MockResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe(node) {
      observed.add(node);
    }
    unobserve(node) {
      observed.delete(node);
    }
    disconnect() {
      observed.clear();
    }
  }

  let updateCalls = 0;
  const createdNodes = new Map();
  const tv = new TimelineVirtualizer(container, {
    scrollContainer: scroller,
    threshold: 40,
    overscan: 4,
    defaultItemHeight: 100,
    documentRef: doc,
    ResizeObserverCtor: MockResizeObserver,
    getKey: (item) => item.id,
    createNode: (item) => {
      const el = doc.createElement("article");
      el.offsetHeight = 100;
      el.textContent = item.text;
      createdNodes.set(item.id, el);
      return el;
    },
    updateNode: (el, item) => {
      updateCalls++;
      return setTextIfChanged(el, item.text);
    },
  });

  // 1. Direct mode: 20 items
  const initial = Array.from({ length: 20 }, (_, i) => ({ id: `m_${i}`, text: `Msg ${i}` }));
  const r1 = tv.setItems(initial);
  assert.equal(r1.mode, "direct");
  assert.equal(r1.renderedCount, 20);
  assert.equal(r1.topSpacerPx, 0);
  assert.equal(r1.bottomSpacerPx, 0);
  assert.equal(container._counters.innerHTMLWrites, 0);

  // Append 1 item in direct mode -> appends ONLY 1 node, 0 updates to prior 20 nodes!
  updateCalls = 0;
  const rAppend = tv.appendItem({ id: "m_20", text: "Msg 20" });
  assert.equal(rAppend.mode, "direct");
  assert.equal(rAppend.created, 1);
  assert.equal(updateCalls, 0);
  assert.equal(container._counters.innerHTMLWrites, 0);

  // Update 1 single item -> patches ONLY that node!
  updateCalls = 0;
  const rUpdate = tv.updateItem("m_5", { id: "m_5", text: "Msg 5 edited" });
  assert.deepEqual(rUpdate, { updated: true, mounted: true });
  assert.equal(updateCalls, 1);
  assert.equal(tv.getMountedNode("m_5").textContent, "Msg 5 edited");

  // 2. Virtual mode: 120 items (> 40)
  const many = Array.from({ length: 120 }, (_, i) => ({ id: `v_${i}`, text: `Virtual ${i}` }));
  scroller.scrollTop = 0;
  const rVirt = tv.setItems(many);
  assert.equal(rVirt.mode, "virtual");
  assert.equal(rVirt.totalCount, 120);
  assert.ok(rVirt.renderedCount < 25, `Expected small virtual window, got ${rVirt.renderedCount}`);
  assert.equal(rVirt.totalHeight, 12_000);
  assert.ok(observed.size === rVirt.renderedCount);

  // Scroll to middle (scrollTop = 5000 -> item 50)
  scroller.scrollTop = 5000;
  const rMid = tv.onScroll({ immediate: true });
  assert.equal(rMid.mode, "virtual");
  assert.ok(rMid.startIndex <= 50 && rMid.endIndex >= 55);
  assert.equal(tv.getState().pinnedToBottom, false);
  assert.ok(rMid.topSpacerPx > 0 && rMid.bottomSpacerPx > 0);

  // ResizeObserver write-back: item above visible top edge (e.g. v_47 in top overscan) grows from 100 -> 180 (+80px)
  const topOverscanKey = `v_${rMid.startIndex}`;
  const topOverscanNode = tv.getMountedNode(topOverscanKey);
  assert.ok(topOverscanNode, "top overscan node should be mounted");
  const prevScrollTop = scroller.scrollTop;
  roCallback([{ target: topOverscanNode, contentRect: { height: 180 } }]);
  // Deferred asynchronously to avoid WebKit ResizeObserver loop notifications
  assert.equal(tv.getState().totalHeight, 12_000);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(tv.getState().totalHeight, 12_080);
  // Scroll position compensated by +80px so visible viewport does not jump!
  assert.equal(scroller.scrollTop, prevScrollTop + 80);

  // Explicit measureItem() remains synchronous
  assert.equal(tv.measureItem(topOverscanKey, 200), true);
  assert.equal(tv.getState().totalHeight, 12_100);
  assert.equal(scroller.scrollTop, prevScrollTop + 100);

  // Verify user scrolled up is NOT pulled back to bottom on appendItem
  const scrollBeforeAppend = scroller.scrollTop;
  tv.appendItem({ id: "v_120", text: "New tail msg" });
  assert.equal(scroller.scrollTop, scrollBeforeAppend);

  // Explicit scrollToBottom anchors to bottom
  tv.scrollToBottom();
  assert.equal(tv.getState().pinnedToBottom, true);
  assert.equal(tv.getState().endIndex, 120);

  tv.destroy();
  assert.equal(observed.size, 0);
});

test("TimelineVirtualizer batches ResizeObserver height updates asynchronously to prevent loop and cancels timer on destroy", async () => {
  const doc = createMockDocument();
  const scroller = doc.createElement("div");
  scroller.clientHeight = 600;
  const container = doc.createElement("div");
  scroller.appendChild(container);

  let roCallback = null;
  class MockResizeObserver {
    constructor(cb) {
      roCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const tv = new TimelineVirtualizer(container, {
    scrollContainer: scroller,
    threshold: 40,
    overscan: 4,
    defaultItemHeight: 100,
    documentRef: doc,
    ResizeObserverCtor: MockResizeObserver,
    getKey: (item) => item.id,
    createNode: (item) => {
      const el = doc.createElement("article");
      el.offsetHeight = 100;
      el.textContent = item.text;
      return el;
    },
  });

  const items = Array.from({ length: 80 }, (_, i) => ({ id: `r_${i}`, text: `Row ${i}` }));
  scroller.scrollTop = 0;
  tv.setItems(items);
  scroller.scrollTop = 3000;
  const mid = tv.onScroll({ immediate: true });

  const k1 = `r_${mid.startIndex}`;
  const k2 = `r_${mid.startIndex + 1}`;
  const n1 = tv.getMountedNode(k1);
  const n2 = tv.getMountedNode(k2);
  assert.ok(n1 && n2);

  let applyCount = 0;
  const origApply = tv._applyMeasuredHeights.bind(tv);
  tv._applyMeasuredHeights = (updates) => {
    applyCount++;
    return origApply(updates);
  };

  const spacerBefore = tv._bottomSpacerEl.style.height;
  // Multiple synchronous RO callbacks in the same frame must not mutate layout synchronously
  roCallback([{ target: n1, contentRect: { height: 150 } }]);
  roCallback([
    { target: n1, contentRect: { height: 220 } },
    { target: n2, contentRect: { height: 140 } },
  ]);
  assert.equal(applyCount, 0, "must not synchronously apply measured heights inside ResizeObserver callback");
  assert.equal(tv._bottomSpacerEl.style.height, spacerBefore, "spacers must not mutate synchronously");
  assert.equal(tv.getState().totalHeight, 8_000);

  // Next macrotask coalesces into a single _applyMeasuredHeights call with latest values (220 + 140 -> +160px)
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(applyCount, 1, "burst RO callbacks should coalesce into 1 batched apply");
  assert.equal(tv.getState().totalHeight, 8_160);

  // Queue another resize and immediately destroy() -> scheduled timer is cancelled and never applies
  roCallback([{ target: n1, contentRect: { height: 300 } }]);
  assert.notEqual(tv._resizeFlushTimer, null);
  tv.destroy();
  assert.equal(tv._resizeFlushTimer, null);
  assert.equal(tv._pendingResizeUpdates.size, 0);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(applyCount, 1, "destroyed virtualizer must not flush queued ResizeObserver updates");
});

/* ==================== 4. Converged Single-Focus Stream Bubble & CSS Tests ==================== */

test("StreamBubbleController batches rapid deltas in rAF (flushIntervalMs: 0), renders zero cursor, never touches history DOM, respects sticky scroll, and hands off seamlessly", () => {
  const doc = createMockDocument();
  const scroller = doc.createElement("div");
  scroller.clientHeight = 400;
  scroller.scrollHeight = 1000;
  scroller.scrollTop = 600; // Currently AT bottom (1000 - (600 + 400) === 0)

  // Pre-existing historical message nodes
  const hist1 = doc.createElement("article");
  hist1.setAttribute("data-msg-id", "hist_1");
  hist1.textContent = "Historical message 1";
  const hist2 = doc.createElement("article");
  hist2.setAttribute("data-msg-id", "hist_2");
  hist2.textContent = "Historical message 2";
  scroller.appendChild(hist1);
  scroller.appendChild(hist2);

  const rafQueue = [];
  let mdRenderCount = 0;
  let nextSimulatedScrollHeight = 1120;
  const ctrl = new StreamBubbleController(scroller, {
    scrollContainer: scroller,
    documentRef: doc,
    scrollThresholdPx: 60,
    flushIntervalMs: 0,
    raf: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelRaf: () => {},
    renderMarkdownFn: (text, { isStreaming }) => {
      mdRenderCount++;
      // Simulate real browser layout growth caused by DOM update inside flush()
      scroller.scrollHeight = nextSimulatedScrollHeight;
      return `<p data-streaming="${isStreaming}">${text}</p>`;
    },
  });

  // Burst 40 chunks in a single frame
  for (let i = 0; i < 40; i++) {
    ctrl.appendDelta("mem_dev", `tok${i} `, {
      label: "研发·前端",
      role: "dev",
      activity: "Read src/ui/styles.css",
    });
  }

  // Only 1 rAF scheduled; 0 DOM mutations before rAF fires!
  assert.equal(rafQueue.length, 1);
  assert.equal(mdRenderCount, 0);
  assert.equal(ctrl.flushCount, 0);

  rafQueue.shift()();

  assert.equal(ctrl.flushCount, 1);
  assert.equal(mdRenderCount, 1);
  // Sticky auto-scroll followed bottom because user was at bottom before DOM growth!
  assert.equal(scroller.scrollTop, 1120);

  // Historical nodes completely untouched
  assert.strictEqual(scroller.children[0], hist1);
  assert.strictEqual(scroller.children[1], hist2);
  assert.equal(hist1.textContent, "Historical message 1");
  assert.equal(scroller._counters.innerHTMLWrites, 0);

  // Dedicated bottom primary flow exists with calm static status, normalized Chinese activity, and ZERO cursor
  const bubble = ctrl.getBubbleElement("mem_dev");
  assert.ok(bubble);
  assert.equal(bubble.getAttribute("data-stream-bubble"), "mem_dev");
  assert.equal(bubble.getAttribute("data-stream-focus"), "primary");
  assert.equal(bubble.getAttribute("data-streaming"), "true");
  assert.equal(bubble.querySelector(".sb-status").textContent, "生成中");
  assert.equal(bubble.querySelector(".sb-cursor"), null, "must NEVER create .sb-cursor blinking caret");
  assert.equal(bubble.querySelector(".sb-activity").textContent, "正在读取 src/ui/styles.css");
  assert.ok(bubble.querySelector(".sb-content").innerHTML.includes("tok0 "));
  assert.ok(bubble.querySelector(".sb-content").innerHTML.includes("tok39 "));

  // User scrolls UP to read history -> next delta MUST NOT pull user back down!
  scroller.scrollTop = 120;
  nextSimulatedScrollHeight = 1300;
  ctrl.appendDelta("mem_dev", "more text");
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()();
  assert.equal(scroller.scrollTop, 120, "must not yank user back to bottom when reading history");

  // Seamless handoff to canonical persisted message node
  const persistedNode = doc.createElement("article");
  persistedNode.setAttribute("data-msg-id", "msg_final_1");
  persistedNode.textContent = "Final rendered message";
  ctrl.commitToMessage("mem_dev", persistedNode);

  assert.equal(ctrl.getBubbleElement("mem_dev"), null);
  assert.strictEqual(scroller.children[0], hist1);
  assert.strictEqual(scroller.children[1], hist2);
  assert.strictEqual(scroller.children[2], persistedNode);
  assert.equal(scroller.scrollTop, 120);

  // Verify helper functions
  assert.equal(isContainerNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 550 }, 60), true);
  assert.equal(isContainerNearBottom({ scrollHeight: 1000, clientHeight: 400, scrollTop: 200 }, 60), false);
  assert.equal(normalizeStreamingActivity("Called mcp_search: query"), "正在处理 query");

  ctrl.destroy();
});

test("StreamBubbleController enforces 130ms reading cadence coalescing while flushNow() and clearMember() commit synchronously", () => {
  const doc = createMockDocument();
  const host = doc.createElement("div");

  let fakeNow = 1000;
  const timers = [];
  let timerSeq = 1;
  const rafs = [];
  let mdRenders = 0;

  const ctrl = new StreamBubbleController(host, {
    documentRef: doc,
    now: () => fakeNow,
    setTimer: (cb, ms) => {
      const entry = {
        id: timerSeq++,
        ms,
        cleared: false,
        fired: false,
        fire() {
          this.fired = true;
          cb();
        },
      };
      timers.push(entry);
      return entry.id;
    },
    clearTimer: (id) => {
      const found = timers.find((t) => t.id === id);
      if (found) found.cleared = true;
    },
    raf: (cb) => {
      rafs.push(cb);
      return rafs.length;
    },
    cancelRaf: () => {},
    renderMarkdownFn: (text) => {
      mdRenders++;
      return `<p>${text}</p>`;
    },
  });

  assert.equal(ctrl.flushIntervalMs, 130);
  assert.equal(DEFAULT_FLUSH_INTERVAL_MS, 130);

  // 1. First delta paints immediately on first rAF (fast TTFT)
  ctrl.appendDelta("mod_1", "第一段", { role: "moderator", label: "主管理" });
  assert.equal(rafs.length, 1);
  assert.equal(timers.length, 0);
  rafs.shift()();
  assert.equal(ctrl.flushCount, 1);
  assert.equal(mdRenders, 1);
  assert.equal(ctrl.getBubbleElement("mod_1").querySelector(".sb-content").innerHTML, "<p>第一段</p>");

  // 2. Rapid burst within 130ms window coalesces into a single throttle timer (zero immediate rAF spam)
  fakeNow = 1020;
  ctrl.appendDelta("mod_1", "·A");
  fakeNow = 1055;
  ctrl.appendDelta("mod_1", "·B");
  fakeNow = 1090;
  ctrl.appendDelta("mod_1", "·C");

  const activeTimers = timers.filter((t) => !t.cleared && !t.fired);
  assert.equal(activeTimers.length, 1, "burst deltas inside 130ms must coalesce into 1 throttle timer");
  assert.equal(activeTimers[0].ms, 110, "remaining delay should be 130 - 20 = 110ms");
  assert.equal(rafs.length, 0, "must not schedule rAF before 130ms cadence elapses");
  assert.equal(ctrl.flushCount, 1);

  // 3. Throttle timer fires -> schedules 1 rAF -> renders all coalesced text at once
  fakeNow = 1130;
  activeTimers[0].fire();
  assert.equal(rafs.length, 1);
  rafs.shift()();
  assert.equal(ctrl.flushCount, 2);
  assert.equal(mdRenders, 2);
  assert.equal(ctrl.getBubbleElement("mod_1").querySelector(".sb-content").innerHTML, "<p>第一段·A·B·C</p>");

  // 4. flushNow() cancels pending 130ms timer and flushes synchronously immediately
  fakeNow = 1150;
  ctrl.appendDelta("mod_1", "·即时");
  const pendingBeforeNow = timers.filter((t) => !t.cleared && !t.fired);
  assert.equal(pendingBeforeNow.length, 1);
  ctrl.flushNow();
  assert.equal(pendingBeforeNow[0].cleared, true, "flushNow() must cancel pending throttle timer");
  assert.equal(ctrl.flushCount, 3);
  assert.equal(ctrl.getBubbleElement("mod_1").querySelector(".sb-content").innerHTML, "<p>第一段·A·B·C·即时</p>");

  // 5. clearMember() removes member synchronously even during an active throttle window
  fakeNow = 1160;
  ctrl.appendDelta("mod_1", "·尾");
  ctrl.clearMember("mod_1");
  assert.equal(ctrl.getBubbleElement("mod_1"), null);
  assert.equal(ctrl.hasMember("mod_1"), false);
  assert.equal(timers.filter((t) => !t.cleared && !t.fired).length, 0);

  ctrl.destroy();
});

test("stripStreamingProtocolTail strips partial, unclosed, and completed trailing group-actions/master-actions blocks while preserving normal code & inline backticks", () => {
  // Partial opening fence lines
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```gr"), "结论已整理完成。");
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```group"), "结论已整理完成。");
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```group-"), "结论已整理完成。");
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```group-a"), "结论已整理完成。");
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```group-actions"), "结论已整理完成。");
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```master"), "结论已整理完成。");
  assert.equal(stripStreamingProtocolTail("结论已整理完成。\n\n```master-actions"), "结论已整理完成。");

  // Unclosed protocol block mid-JSON
  assert.equal(
    stripStreamingProtocolTail('改动已完成。\n\n```group-actions\n[{"type":"handoff","target":"研发'),
    "改动已完成。",
  );
  assert.equal(
    stripStreamingProtocolTail('统筹完毕。\n\n~~~master-actions\n[{"type":"suggest_next_steps"'),
    "统筹完毕。",
  );

  // Completed trailing protocol block (with case insensitivity & trailing whitespace)
  assert.equal(
    stripStreamingProtocolTail('全部通过。\n\n```GROUP-ACTIONS\n[{"type":"suggest_next_steps","items":["发布"]}]\n```\n\n'),
    "全部通过。",
  );

  // Pure protocol output -> empty visible text
  assert.equal(stripStreamingProtocolTail('```group-actions\n[{"type":"handoff"}]'), "");

  // Preserves normal code blocks (complete and unclosed)
  const normalJs = "实现如下：\n```js\nconst ok = true;\n```";
  assert.equal(stripStreamingProtocolTail(normalJs), normalJs);
  const unclosedGo = "Go 代码：\n```go\npackage main";
  assert.equal(stripStreamingProtocolTail(unclosedGo), unclosedGo);
  const normalJson = '响应格式：\n```json\n{"ok":true}\n```';
  assert.equal(stripStreamingProtocolTail(normalJson), normalJson);

  // Preserves prose mentioning `group-actions` inline
  const inlineMention = "请不要在正文里直接泄露 `group-actions` 原始块。";
  assert.equal(stripStreamingProtocolTail(inlineMention), inlineMention);

  // Preserves normal code block followed by trailing protocol tail
  assert.equal(
    stripStreamingProtocolTail('代码：\n```json\n{"a":1}\n```\n说明完成。\n```group-actions\n[{"type":"handoff"}]'),
    '代码：\n```json\n{"a":1}\n```\n说明完成。',
  );

  // Preserves nested ```group-actions inside outer 4-backtick markdown fence
  const nestedDoc = '示例：\n````markdown\n```group-actions\n[]\n```\n````\n结束。';
  assert.equal(stripStreamingProtocolTail(nestedDoc), nestedDoc);

  // Preserves complete raw text inside StreamBubbleController memory & avoids redundant markdown re-renders on protocol-only deltas
  const doc = createMockDocument();
  const host = doc.createElement("div");
  let renderCalls = 0;
  const ctrl = new StreamBubbleController(host, {
    documentRef: doc,
    flushIntervalMs: 0,
    raf: (cb) => { cb(); return 1; },
    cancelRaf: () => {},
    renderMarkdownFn: (text) => {
      renderCalls++;
      return `<p>${text}</p>`;
    },
  });
  ctrl.appendDelta("mod", "正文已完成。", { role: "moderator", label: "主管理" });
  assert.equal(renderCalls, 1);
  assert.equal(ctrl.getBubbleElement("mod").querySelector(".sb-content").innerHTML, "<p>正文已完成。</p>");

  ctrl.appendDelta("mod", "\n\n```group");
  ctrl.appendDelta("mod", '-actions\n[{"type":"handoff","target":"研发"}]');
  ctrl.appendDelta("mod", "\n```");
  assert.equal(renderCalls, 1, "trailing protocol-only deltas must NOT trigger redundant markdown renders");
  assert.equal(ctrl.getBubbleElement("mod").querySelector(".sb-content").innerHTML, "<p>正文已完成。</p>");
  assert.ok(ctrl.getRawText("mod").includes("```group-actions"), "raw text must remain intact in memory");
  ctrl.destroy();
});

test("classifyStreamFocus enforces single-focus primary rule and routes background workers to parallel collapse", () => {
  const mod = { memberId: "mod_1", role: "moderator", label: "主管理", active: true };
  const dev1 = { memberId: "dev_1", role: "dev", label: "研发·后端", active: true };
  const dev2 = { memberId: "dev_2", role: "dev", label: "研发·前端", active: true };
  const qa1 = { memberId: "qa_1", role: "qa", label: "测试·回归", active: true };

  // Moderator + workers -> strictly 1 primary (mod), rest parallel
  const r1 = classifyStreamFocus([dev1, mod, dev2, qa1], { primaryMemberIds: ["mod_1"] });
  assert.strictEqual(r1.primary, mod);
  assert.deepEqual(r1.parallel, [dev1, dev2, qa1]);

  // Parallel workers without moderator -> primary is null, ALL collapse to parallel
  const r2 = classifyStreamFocus([dev1, dev2, qa1], { primaryMemberIds: ["mod_1"] });
  assert.equal(r2.primary, null);
  assert.deepEqual(r2.parallel, [dev1, dev2, qa1]);

  // Single background worker when group primary is moderator -> still collapses to parallel
  const r3 = classifyStreamFocus([dev1], { primaryMemberIds: ["mod_1"] });
  assert.equal(r3.primary, null);
  assert.deepEqual(r3.parallel, [dev1]);

  // Owner explicitly @-mentions dev_1 and moderator is NOT outputting -> dev_1 becomes primary
  const r4 = classifyStreamFocus([dev1, dev2], { primaryMemberIds: ["mod_1", "dev_1"] });
  assert.strictEqual(r4.primary, dev1);
  assert.deepEqual(r4.parallel, [dev2]);

  // Owner explicitly @-mentions dev_1 BUT moderator IS outputting -> moderator wins primary
  const r5 = classifyStreamFocus([dev1, mod], { primaryMemberIds: ["mod_1", "dev_1"] });
  assert.strictEqual(r5.primary, mod);
  assert.deepEqual(r5.parallel, [dev1]);

  // 1-on-1 direct chat with sole non-system member
  const r6 = classifyStreamFocus([dev1], { primaryMemberIds: ["dev_1"] });
  assert.strictEqual(r6.primary, dev1);
  assert.deepEqual(r6.parallel, []);

  // Standalone multi-worker without primaryMemberIds -> all collapse to parallel
  const r7 = classifyStreamFocus([dev1, dev2]);
  assert.equal(r7.primary, null);
  assert.deepEqual(r7.parallel, [dev1, dev2]);

  // Even if two moderators stream simultaneously, at most 1 primary!
  const mod2 = { memberId: "mod_2", role: "moderator", label: "主管理2", active: true };
  const r8 = classifyStreamFocus([mod, mod2]);
  assert.strictEqual(r8.primary, mod);
  assert.deepEqual(r8.parallel, [mod2]);

  // Inactive streams ignored by default
  const r9 = classifyStreamFocus([{ ...mod, active: false }, dev1], { primaryMemberIds: ["mod_1"] });
  assert.equal(r9.primary, null);
  assert.deepEqual(r9.parallel, [dev1]);
});

test("StreamBubbleController collapses concurrent sub-roles into 1 static .sb-parallel-bar with single-select toggleable .sb-parallel-preview", () => {
  const doc = createMockDocument();
  const scroller = doc.createElement("div");
  scroller.clientHeight = 500;
  scroller.scrollHeight = 1200;
  scroller.scrollTop = 700; // Near bottom

  const ctrl = new StreamBubbleController(scroller, {
    scrollContainer: scroller,
    documentRef: doc,
    flushIntervalMs: 0,
    primaryMemberIds: ["mod_1"],
    raf: (cb) => { cb(); return 1; },
    cancelRaf: () => {},
    renderMarkdownFn: (text) => `<p>${text}</p>`,
  });

  ctrl.appendDelta("dev_be", "后端接口重构中\n```group-actions\n[{\"type\":\"handoff\"}]", {
    role: "dev",
    label: "研发·后端",
    activity: "Edit src/server.mjs",
  });
  ctrl.appendDelta("dev_fe", "前端样式检查中", {
    role: "dev",
    label: "研发·前端",
    activity: "Grep src/ui/styles.css",
  });
  ctrl.updateStream("qa_1", {
    role: "qa",
    label: "测试·回归",
    activity: "",
    active: true,
  });

  // Strictly ZERO stacked primary bubbles and ZERO blinking cursors
  assert.equal(scroller.querySelectorAll("[data-stream-bubble]").length, 0);
  assert.equal(scroller.querySelectorAll(".sb-cursor").length, 0);

  // Exactly ONE static parallel status bar summarizing all 3 sub-roles
  const bars = scroller.querySelectorAll(".sb-parallel-bar");
  assert.equal(bars.length, 1);
  assert.equal(bars[0].querySelector(".sb-parallel-prefix").textContent, "并行执行中（3）：");

  const chips = bars[0].querySelectorAll(".sb-parallel-chip");
  assert.equal(chips.length, 3);
  assert.equal(chips[0].querySelector(".sb-parallel-chip-name").textContent, "研发·后端");
  assert.equal(chips[0].querySelector(".sb-parallel-chip-state").textContent, "编辑中");
  assert.equal(chips[1].querySelector(".sb-parallel-chip-name").textContent, "研发·前端");
  assert.equal(chips[1].querySelector(".sb-parallel-chip-state").textContent, "检索中");
  assert.equal(chips[2].querySelector(".sb-parallel-chip-name").textContent, "测试·回归");
  assert.equal(chips[2].querySelector(".sb-parallel-chip-state").textContent, "就绪");

  // Preview starts collapsed
  const previews = scroller.querySelectorAll(".sb-parallel-preview");
  assert.equal(previews.length, 1);
  assert.equal(previews[0].classList.contains("hidden"), true);

  // Click chip 1 -> opens single preview for dev_be (with protocol tail stripped!)
  chips[0].dispatchEvent({ type: "click" });
  assert.equal(ctrl.getSelectedParallelMemberId(), "dev_be");
  assert.equal(previews[0].classList.contains("hidden"), false);
  assert.equal(previews[0].getAttribute("data-preview-member"), "dev_be");
  assert.equal(previews[0].querySelector(".sb-parallel-preview-sender").textContent, "研发·后端");
  assert.equal(previews[0].querySelector(".sb-parallel-preview-body").innerHTML, "<p>后端接口重构中</p>");
  assert.ok(!previews[0].querySelector(".sb-parallel-preview-body").innerHTML.includes("group-actions"));

  // Click chip 2 -> switches single preview in place to dev_fe (never 2 previews!)
  const chipsAfterFirst = bars[0].querySelectorAll(".sb-parallel-chip");
  assert.equal(chipsAfterFirst[0].classList.contains("is-selected"), true);
  assert.equal(chipsAfterFirst[0].getAttribute("aria-expanded"), "true");
  chipsAfterFirst[1].dispatchEvent({ type: "click" });

  assert.equal(scroller.querySelectorAll(".sb-parallel-preview").length, 1);
  assert.equal(ctrl.getSelectedParallelMemberId(), "dev_fe");
  assert.equal(previews[0].classList.contains("hidden"), false);
  assert.equal(previews[0].getAttribute("data-preview-member"), "dev_fe");
  assert.equal(previews[0].querySelector(".sb-parallel-preview-body").innerHTML, "<p>前端样式检查中</p>");

  // Click chip 2 again -> collapses preview
  const chipsAfterSecond = bars[0].querySelectorAll(".sb-parallel-chip");
  assert.equal(chipsAfterSecond[0].classList.contains("is-selected"), false);
  assert.equal(chipsAfterSecond[1].classList.contains("is-selected"), true);
  chipsAfterSecond[1].dispatchEvent({ type: "click" });
  assert.equal(ctrl.getSelectedParallelMemberId(), null);
  assert.equal(previews[0].classList.contains("hidden"), true);

  // Scroll user UP, open chip 1 -> must NOT yank scrollTop to bottom
  scroller.scrollTop = 100;
  bars[0].querySelectorAll(".sb-parallel-chip")[0].dispatchEvent({ type: "click" });
  assert.equal(scroller.scrollTop, 100, "opening preview must not hijack scrollTop when user scrolled up");
  assert.equal(ctrl.getSelectedParallelMemberId(), "dev_be");

  // Clear previewed member synchronously -> bar drops to 2 and preview collapses cleanly
  ctrl.clearMember("dev_be");
  assert.equal(ctrl.getSelectedParallelMemberId(), null);
  assert.equal(previews[0].classList.contains("hidden"), true);
  assert.equal(bars[0].querySelector(".sb-parallel-prefix").textContent, "并行执行中（2）：");

  // When moderator also outputs simultaneously -> strictly 1 primary bubble + 1 parallel bar
  ctrl.appendDelta("mod_1", "主管理汇总中", { role: "moderator", label: "主管理" });
  assert.equal(scroller.querySelectorAll("[data-stream-bubble]").length, 1);
  assert.equal(ctrl.getBubbleElement("mod_1").getAttribute("data-stream-bubble"), "mod_1");
  assert.equal(scroller.querySelectorAll(".sb-parallel-bar").length, 1);
  assert.equal(scroller.querySelectorAll(".sb-cursor").length, 0);

  // Clearing remaining parallel members removes the parallel bar completely
  ctrl.clearMember("dev_fe");
  ctrl.clearMember("qa_1");
  assert.equal(scroller.querySelectorAll(".sb-parallel-bar").length, 0);
  assert.equal(formatParallelMemberStatus({ activity: "Run npm test" }), "验证中");

  ctrl.destroy();
});

test("stream-bubble.css satisfies dual-theme tokens, zero cursor/animations, and AGENTS.md Calm Monochrome aesthetic redlines", () => {
  const css = fs.readFileSync(path.join(MODULES_DIR, "stream-bubble.css"), "utf8");

  // Dual-theme support: light tokens + explicit html.dark overrides for primary, parallel bar, preview & perf HUD
  assert.match(css, /var\(--text-primary,\s*var\(--text/);
  assert.match(css, /var\(--surface-subtle/);
  assert.match(css, /var\(--border/);
  assert.match(css, /html\.dark\s+\.sb-row/);
  assert.match(css, /html\.dark\s+\.sb-bubble/);
  assert.match(css, /html\.dark\s+\.sb-body/);
  assert.match(css, /html\.dark\s+\.sb-parallel-bar/);
  assert.match(css, /html\.dark\s+\.sb-parallel-chip/);
  assert.match(css, /html\.dark\s+\.sb-parallel-preview/);
  assert.match(css, /html\.dark\s+\.perf-hud-cell/);
  assert.match(css, /html\.dark\s+\.perf-hud-table/);
  assert.match(css, /html\.dark\s+\.perf-hud-error/);

  // Compact static parallel bar (~36px) and bounded preview (max-height: 200px; overflow-y: auto)
  assert.match(css, /\.sb-parallel-bar\s*\{[^}]*height:\s*36px/);
  assert.match(css, /\.sb-parallel-preview\s*\{[^}]*max-height:\s*200px[^}]*overflow-y:\s*auto/s);

  // Strict zero-cursor & Calm Monochrome aesthetic redline checks (strip CSS comments first)
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(stripped, /\.sb-cursor\b/, "Must NOT define .sb-cursor");
  assert.doesNotMatch(stripped, /sbCaretBlink/, "Must NOT define sbCaretBlink animation");
  assert.doesNotMatch(stripped, /@keyframes\b/i, "Must NOT define any keyframe blink/pulse/glow/spin animation");
  assert.doesNotMatch(stripped, /\banimation\s*:/i, "Must NOT apply CSS animations in calm streaming stylesheet");
  assert.doesNotMatch(stripped, /border-left\s*:/i, "Must NOT use colored left vertical bar");
  assert.doesNotMatch(stripped, /\bdashed\b/i, "Must NOT use dashed empty-state boxes");
  assert.doesNotMatch(stripped, /rotate\(\s*360deg\s*\)/i, "Must NOT use rotating spinners");
  assert.doesNotMatch(stripped, /box-shadow\s*:/i, "Stream bubble & perf HUD must avoid glow/heavy box-shadows");
});

/* ==================== 5. Calm Monochrome Perf HUD Tests ==================== */

test("renderPerfMetricsHtml & mountPerfHud render monochrome metrics, escape XSS, and handle refresh/error/destroy", async () => {
  const sampleSummary = {
    updatedAt: 1735000000000,
    pool: { hitRate: 0.875, hits: 21, total: 24 },
    ttft: { avgMs: 420, p50Ms: 360, p95Ms: 890 },
    tokens: { savingsRate: 0.624, savedTokens: 18600, baselineTokens: 29800 },
    sse: { compressionRatio: 8.4, savingsRate: 0.881, deltaBytes: 14336, fullBytes: 120832 },
    engines: {
      agy: { count: 18, avgDurationMs: 2450, avgTtftMs: 390, hitRate: 0.94, p95DurationMs: 4100 },
      claude: { count: 6, avgDurationMs: 3120, avgTtftMs: 510, hitRate: 0.67, p95DurationMs: 5200 },
      "<script>xss</script>": { count: 1, avgDurationMs: 900, avgTtftMs: 200, hitRate: 1, p95DurationMs: 900 },
    },
  };

  const norm = normalizePerfSummary(sampleSummary);
  assert.equal(norm.pool.hitRate, 0.875);
  assert.equal(norm.engines.length, 3);

  const html = renderPerfMetricsHtml(sampleSummary);
  assert.ok(html.includes("预热命中率"));
  assert.ok(html.includes("87.5%"));
  assert.ok(html.includes("平均 TTFT"));
  assert.ok(html.includes("420 ms"));
  assert.ok(html.includes("Prompt Token 节省率"));
  assert.ok(html.includes("62.4%"));
  assert.ok(html.includes("SSE 增量压缩比"));
  assert.ok(html.includes("8.4×"));
  assert.ok(html.includes("agy"));
  assert.ok(html.includes("claude"));
  assert.ok(html.includes("&lt;script&gt;xss&lt;/script&gt;"), "Must escape engine names");
  assert.ok(!html.includes("<script>xss</script>"));
  assert.ok(!/style="[^"]*(?:background|border-color|color)\s*:/i.test(html), "Must not inline flashy colors");

  // Verify PerfMetricsCollector.getSummary() wire format compatibility
  const collectorSummary = {
    generatedAt: 1735000001000,
    prewarmHitRatePct: 80,
    ttftAvgMs: 310,
    ttftP50Ms: 280,
    ttftP95Ms: 640,
    promptTokenSavedPct: 58.5,
    sseCompressionRatio: 6.2,
    sseBandwidthSavedPct: 83.9,
    hits: { warm: 12, standby: 4, cold: 4, total: 20, prewarmHitRatePct: 80 },
    promptTokens: { savedTotal: 14000, legacyTotal: 24000, estimatedTotal: 10000, savedPct: 58.5 },
    sseBandwidth: { deltaBytesTotal: 16384, equivalentFullBytesTotal: 102400, savedPct: 83.9, compressionRatio: 6.2 },
    byProvider: {
      agy: { count: 14, totalAvgMs: 1800, totalP95Ms: 3100, ttftAvgMs: 270, prewarmHitRatePct: 92.9 },
      codex: { count: 6, totalAvgMs: 2600, totalP95Ms: 4200, ttftAvgMs: 410, prewarmHitRatePct: 50 },
    },
  };
  const collectorHtml = renderPerfMetricsHtml(collectorSummary);
  assert.ok(collectorHtml.includes("80.0%"));
  assert.ok(collectorHtml.includes("310 ms"));
  assert.ok(collectorHtml.includes("58.5%"));
  assert.ok(collectorHtml.includes("6.2×"));
  assert.ok(collectorHtml.includes("codex"));
  assert.ok(collectorHtml.includes("1.80 s"));

  // Verify sse-delta-bus workLogPatch `{ mode: "patch", ops: [{ op: "set", ... }] }` + `turn_stream` event compatibility
  const busChat = {
    id: "c_bus",
    members: [{ id: "m_bus", runtime: { liveWorkLog: [{ id: "w1", title: "old", extra: 1 }] } }],
    timeline: [],
  };
  assert.equal(
    applyMemberProgress(busChat, {
      memberId: "m_bus",
      planSteps: [{ title: "step 1", status: "done" }],
      workLogPatch: { mode: "patch", ops: [{ op: "set", index: 0, id: "w1", item: { id: "w1", title: "replaced" } }] },
    }),
    true,
  );
  assert.deepEqual(busChat.members[0].runtime.liveWorkLog, [{ id: "w1", title: "replaced" }]);
  assert.deepEqual(busChat.members[0].runtime.planSteps, [{ title: "step 1", status: "done" }]);

  const busStore = new StreamStateStore();
  const busStreamRes = dispatchSseDeltaEvent({
    streamStore: busStore,
    event: "turn_stream",
    payload: { chatId: "c_bus", memberId: "m_bus", seq: 1, textDelta: "streamed" },
  });
  assert.equal(busStreamRes.applied, true);
  assert.equal(busStore.get("c_bus", "m_bus").text, "streamed");

  // mountPerfHud lifecycle: fetch -> refresh -> error -> destroy guard
  const doc = createMockDocument();
  const container = doc.createElement("div");
  let fetchCount = 0;
  let shouldFail = false;

  const hud = mountPerfHud(container, {
    autoFetch: false,
    fetchMetricsFn: async () => {
      fetchCount++;
      if (shouldFail) throw new Error("backend offline");
      return sampleSummary;
    },
  });

  assert.ok(container.innerHTML.includes("暂无引擎耗时采样数据"));
  await hud.refresh();
  assert.equal(fetchCount, 1);
  assert.ok(container.innerHTML.includes("87.5%"));

  shouldFail = true;
  await hud.refresh();
  assert.equal(fetchCount, 2);
  assert.ok(container.innerHTML.includes("perf-hud-error"));
  assert.ok(container.innerHTML.includes("backend offline"));

  // Destroy prevents subsequent updates from mutating container
  const htmlBeforeDestroy = container.innerHTML;
  hud.destroy();
  hud.update({ pool: { hitRate: 0.1 } });
  assert.equal(container.innerHTML, htmlBeforeDestroy);
});

/* ==================== 6. Zero-Dependency Browser Module Sanity Check ==================== */

test("All src/ui/modules/*.js files are zero-dependency browser-safe ESM and mount onto window.WorkbenchModules", async () => {
  const jsFiles = [
    "sse-delta-client.js",
    "stream-bubble.js",
    "timeline-virtualizer.js",
    "dom-patcher.js",
    "perf-hud.js",
  ];

  for (const file of jsFiles) {
    const src = fs.readFileSync(path.join(MODULES_DIR, file), "utf8");
    assert.doesNotMatch(src, /from\s+["']node:/, `${file} must not import node:* builtins`);
    assert.doesNotMatch(src, /\brequire\s*\(/, `${file} must not use CommonJS require()`);
    assert.match(src, /window\.WorkbenchModules/, `${file} must mount onto window.WorkbenchModules`);
  }

  // Runtime verification of browser global mounting
  const hadWindow = "window" in globalThis;
  const prevWindow = globalThis.window;
  try {
    globalThis.window = {};
    for (const file of jsFiles) {
      const url = new URL(`../src/ui/modules/${file}?browserMountVerify=1`, import.meta.url);
      await import(url.href);
    }
    const wm = globalThis.window.WorkbenchModules;
    assert.ok(wm, "window.WorkbenchModules should be initialized");
    assert.equal(typeof wm.applyChatMetaDelta, "function");
    assert.equal(typeof wm.applyMessageAppended, "function");
    assert.equal(typeof wm.applyMessageUpdated, "function");
    assert.equal(typeof wm.applyMemberProgress, "function");
    assert.equal(typeof wm.StreamStateStore, "function");
    assert.equal(typeof wm.createFocusReporter, "function");
    assert.equal(typeof wm.StreamBubbleController, "function");
    assert.equal(typeof wm.stripStreamingProtocolTail, "function");
    assert.equal(typeof wm.classifyStreamFocus, "function");
    assert.equal(typeof wm.formatParallelMemberStatus, "function");
    assert.equal(wm.DEFAULT_FLUSH_INTERVAL_MS, 130);
    assert.equal(typeof wm.computeVirtualWindow, "function");
    assert.equal(typeof wm.TimelineVirtualizer, "function");
    assert.equal(typeof wm.patchKeyedList, "function");
    assert.equal(typeof wm.renderPerfMetricsHtml, "function");
    assert.equal(typeof wm.mountPerfHud, "function");
  } finally {
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
  }
});
