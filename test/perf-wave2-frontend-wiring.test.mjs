import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  WORKBENCH_MODULES,
  installWorkbenchModules,
} from "../src/ui/modules/bootstrap.js";
import {
  DEFAULT_IDLE_PREFETCH_GROUPS,
  computeSidebarStatusSig,
  createAppPerfBridge,
  createSmartReconnectSync,
  createStreamMarkdownBridge,
  hasMermaidBlocks,
  mergeOlderTimelineWindow,
  preserveScrollAnchor,
  scheduleDeferredTask,
} from "../src/ui/modules/app-perf-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeMockElement(tagName = "div") {
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: tagName.toUpperCase(),
    className: "",
    innerHTML: "",
    textContent: "",
    parentNode: null,
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 400,
    get firstChild() { return children[0] || null; },
    get children() { return children; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      child.parentNode = el;
      const idx = children.indexOf(ref);
      if (idx >= 0) children.splice(idx, 0, child);
      else children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (el.parentNode) el.parentNode.removeChild(el);
    },
    querySelector() { return null; },
    classList: {
      add(c) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.add(c); el.className = [...s].join(" "); },
      remove(c) { const s = new Set(el.className.split(/\s+/).filter(Boolean)); s.delete(c); el.className = [...s].join(" "); },
      contains(c) { return el.className.split(/\s+/).filter(Boolean).includes(c); },
    },
  };
  el.ownerDocument = { createElement: (t) => makeMockElement(t) };
  return el;
}

test("bootstrap.js exports and mounts streamMarkdownEngine, timelineWindowController, and appPerfBridge", () => {
  assert.equal(WORKBENCH_MODULES.ready, true);
  assert.ok(WORKBENCH_MODULES.streamMarkdownEngine?.IncrementalStreamMarkdownRenderer);
  assert.ok(WORKBENCH_MODULES.timelineWindowController?.HydratedChatLru);
  assert.ok(WORKBENCH_MODULES.timelineWindowController?.BatchedScrollCoordinator);
  assert.ok(WORKBENCH_MODULES.timelineWindowController?.WorkLogLazyLoader);
  assert.ok(WORKBENCH_MODULES.timelineWindowController?.createLoadOlderSentinel);
  assert.ok(WORKBENCH_MODULES.appPerfBridge?.ensureLazyGroup);
  assert.ok(WORKBENCH_MODULES.appPerfBridge?.renderStreamingMarkdown);

  const dispatched = [];
  const fakeWindow = {
    dispatchEvent(ev) { dispatched.push(ev.type); },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  const ns = installWorkbenchModules(fakeWindow);
  assert.ok(ns.appPerfBridge);
  assert.ok(ns.IncrementalStreamMarkdownRenderer);
  assert.ok(ns.HydratedChatLru);
  assert.deepEqual(dispatched, ["workbench:modules-ready"]);
});

test("appPerfBridge ensureLazyGroup deduplicates loads, runs init once, handles unbundled mode, and prefetches idly", async () => {
  const ensureCalls = [];
  const prefetchCalls = [];
  let initCount = 0;

  const mockWin = {
    navigator: { connection: { saveData: false } },
    WorkbenchLazyLoader: {
      ensure: async (group) => {
        ensureCalls.push(group);
        await new Promise((r) => setTimeout(r, 10));
        mockWin.WorkbenchInboxPanel = { init() {} };
        return { group, loaded: true, cached: false };
      },
      prefetchIdle: (groups, opts) => {
        prefetchCalls.push({ groups, opts });
        return { scheduled: true, groups };
      },
    },
  };

  const bridge = createAppPerfBridge({ windowRef: mockWin });
  bridge.registerGroupInit("inbox", () => { initCount++; });
  assert.equal(initCount, 0);

  const [r1, r2] = await Promise.all([
    bridge.ensureLazyGroup("inbox"),
    bridge.ensureLazyGroup("inbox"),
  ]);
  assert.equal(r1.loaded, true);
  assert.equal(r2.loaded, true);
  assert.deepEqual(ensureCalls, ["inbox"]);
  assert.equal(initCount, 1);

  // Subsequent call resolves immediately from global check without calling loader again
  const r3 = await bridge.ensureLazyGroup("inbox");
  assert.equal(r3.cached, true);
  assert.deepEqual(ensureCalls, ["inbox"]);
  assert.equal(initCount, 1);

  // Missing loader + missing global resolves cleanly without ReferenceError
  const bareBridge = createAppPerfBridge({ windowRef: {} });
  const rBare = await bareBridge.ensureLazyGroup("usage");
  assert.equal(rBare.loaded, false);
  assert.equal(rBare.unavailable, true);

  // Idle prefetch delegates to WorkbenchLazyLoader and honors saveData
  const pf = bridge.scheduleIdlePrefetch();
  assert.equal(pf.scheduled, true);
  assert.deepEqual(prefetchCalls[0].groups, DEFAULT_IDLE_PREFETCH_GROUPS);

  const saveDataBridge = createAppPerfBridge({
    windowRef: { navigator: { connection: { saveData: true } }, WorkbenchLazyLoader: mockWin.WorkbenchLazyLoader },
  });
  assert.equal(saveDataBridge.scheduleIdlePrefetch().scheduled, false);
});

test("streamMarkdownBridge keeps active streaming prefixes out of _mdLru and renders incrementally", () => {
  const cacheWrites = [];
  const calls = [];
  const fakeMd = (text, opts = {}) => {
    calls.push({ text, bypassCache: Boolean(opts.bypassCache) });
    if (!opts.bypassCache) cacheWrites.push(text);
    return `<p>${text}</p>`;
  };

  const bridge = createStreamMarkdownBridge();
  const container = makeMockElement("div");

  bridge.renderInto("c1", "m1", container, "Para 1\n\nPara 2 hel", { renderMarkdownFn: fakeMd, isFinal: false });
  const afterFirst = calls.length;
  bridge.renderInto("c1", "m1", container, "Para 1\n\nPara 2 hello world", { renderMarkdownFn: fakeMd, isFinal: false });
  const deltaCalls = calls.slice(afterFirst);

  assert.equal(deltaCalls.length, 1, "only tail block should reparse on streaming delta");
  assert.equal(deltaCalls[0].text, "Para 2 hello world");
  assert.equal(cacheWrites.length, 0, "streaming updates must bypass _mdLru completely");

  // finalize() on the same session must read live rec.bypassCacheActive=false and cache finalized blocks
  bridge.renderInto("c1", "m1", container, "Para 1\n\nPara 2 hello world", { renderMarkdownFn: fakeMd, isFinal: true });
  assert.ok(cacheWrites.length > 0, "finalize() must allow caching finalized blocks instead of capturing initial !isFinal");

  assert.equal(bridge.clearMember("c1", "m1"), true);
  assert.equal(bridge.size(), 0);
});

test("tail-window mergeOlderTimelineWindow deduplicates IDs, preserveScrollAnchor holds viewport, and HydratedChatLru evicts old chats", () => {
  const existingMsg = { id: "m3", text: "existing" };
  const chat = {
    id: "c1",
    timeline: [existingMsg, { id: "m4", text: "latest" }],
    timelineMeta: { totalCount: 4, returnedCount: 2, startIndex: 2, endIndex: 4, hasMoreBefore: true, nextBeforeId: "m3" },
  };
  const merged = mergeOlderTimelineWindow(chat, {
    chat: {
      timeline: [{ id: "m1", text: "oldest" }, { id: "m2", text: "old" }, { id: "m3", text: "dup" }],
      timelineMeta: { totalCount: 4, returnedCount: 3, startIndex: 0, endIndex: 3, hasMoreBefore: false, nextBeforeId: "" },
    },
  });
  assert.equal(merged.addedCount, 2);
  assert.equal(merged.hasMoreBefore, false);
  assert.deepEqual(chat.timeline.map((m) => m.id), ["m1", "m2", "m3", "m4"]);
  assert.strictEqual(chat.timeline[2], existingMsg, "existing message reference must stay intact");

  const scroller = { scrollHeight: 500, scrollTop: 120 };
  preserveScrollAnchor(scroller, () => { scroller.scrollHeight = 1100; });
  assert.equal(scroller.scrollTop, 720, "scrollTop must shift by exact height delta");

  const bridge = createAppPerfBridge({ maxHydrated: 2 });
  const c1 = { id: "c1", timeline: [{ id: "a" }], resources: [] };
  const c2 = { id: "c2", busy: true, timeline: [{ id: "b" }], resources: [] };
  const c3 = { id: "c3", timeline: [{ id: "c" }], resources: [] };
  const c4 = { id: "c4", timeline: [{ id: "d" }], resources: [] };
  bridge.hydratedLru.touch("c1", c1);
  bridge.hydratedLru.touch("c2", c2);
  bridge.hydratedLru.touch("c3", c3);
  bridge.hydratedLru.touch("c4", c4);
  assert.equal(c1._summary, true, "oldest unprotected c1 should be evicted");
  assert.deepEqual(c1.timeline, []);
  assert.equal(Boolean(c2._summary), false, "busy c2 must not be evicted");
});

test("WorkLogLazyLoader fetches once, deduplicates concurrent expands, and fills chat message workLog", async () => {
  let fetches = 0;
  const bridge = createAppPerfBridge({
    apiFn: async (url) => {
      fetches++;
      assert.equal(url, "/api/chats/c1/messages/m1/worklog");
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, workLog: [{ id: "w1", kind: "tool", verb: "Read", target: "a.js" }] };
    },
  });

  const chat = {
    id: "c1",
    timeline: [{ id: "m1", hasWorkLog: true, workLogCount: 1, workLogPreview: "Read a.js" }],
  };
  const placeholder = bridge.renderStrippedWorkLogHtml(chat.timeline[0], "chat:c1:m1", { flat: true });
  assert.match(placeholder, /data-wl-stripped="1"/);
  assert.match(placeholder, /Read a\.js/);
  assert.equal(
    bridge.renderStrippedWorkLogHtml({ id: "m0", hasWorkLog: true, workLogCount: 0, workLogPreview: "" }, "chat:c1:m0", { flat: true }),
    "",
  );

  const [w1, w2] = await Promise.all([
    bridge.loadWorkLogIntoChat(chat, "m1"),
    bridge.loadWorkLogIntoChat(chat, "m1"),
  ]);
  assert.equal(fetches, 1, "concurrent workLog expands must be deduplicated");
  assert.equal(w1.length, 1);
  assert.equal(w2.length, 1);
  assert.deepEqual(chat.timeline[0].workLog, w1);

  // Subsequent load returns cached result
  await bridge.loadWorkLogIntoChat(chat, "m1");
  assert.equal(fetches, 1);
});

test("smartReconnectSync returns noop on unchanged cursor, delta on changes, and full fallback on reset/error", async () => {
  const responses = [
    { ok: true, baseVersion: "bv_1", changeSequence: 10, changes: [] },
    { ok: true, baseVersion: "bv_1", changeSequence: 10, changes: [] },
    { ok: true, baseVersion: "bv_1", changeSequence: 12, changes: [{ type: "chat_updated", chatId: "c1" }] },
    { ok: true, baseVersion: "bv_2", changeSequence: 1, reset: true, changes: [] },
  ];
  let idx = 0;
  const sync = createSmartReconnectSync({
    apiFn: async () => responses[idx++],
  });

  assert.equal((await sync.check()).mode, "full"); // initial cursor baseline
  assert.equal((await sync.check()).mode, "noop"); // unchanged cursor avoids full chat reload
  const delta = await sync.check();
  assert.equal(delta.mode, "delta");
  assert.equal(delta.changes.length, 1);
  assert.equal((await sync.check()).mode, "full"); // reset triggers full fallback

  const errSync = createSmartReconnectSync({ apiFn: async () => { throw new Error("offline"); } });
  assert.equal((await errSync.check()).mode, "full");
});

test("hasMermaidBlocks, computeSidebarStatusSig, and scheduleDeferredTask work deterministically", async () => {
  assert.equal(hasMermaidBlocks({ querySelector: () => null, textContent: "hello world" }), false);
  assert.equal(hasMermaidBlocks({ querySelector: () => ({}), textContent: "" }), true);
  assert.equal(hasMermaidBlocks({ querySelector: () => null, textContent: "flowchart LR\nA-->B" }), true);

  const s1 = computeSidebarStatusSig({ running: true, connected: true, paused: false, agent: { pool: { warmCount: 1 } } });
  const s2 = computeSidebarStatusSig({ running: true, connected: true, paused: false, agent: { pool: { warmCount: 9 } } });
  const s3 = computeSidebarStatusSig({ running: true, connected: false, paused: false, agent: { pool: { warmCount: 9 } } });
  assert.equal(s1, s2, "pool-only status change must keep sidebar signature stable");
  assert.notEqual(s1, s3, "connection change must invalidate sidebar signature");

  let ran = false;
  let idleCb = null;
  scheduleDeferredTask(() => { ran = true; }, {
    windowRef: { requestIdleCallback: (cb) => { idleCb = cb; return 1; } },
  });
  assert.equal(ran, false);
  idleCb?.();
  assert.equal(ran, true);
});

test("app.js passes node --check, obeys <=26615 line limit, and contains all Wave 2 frontend wiring", () => {
  execFileSync("node", ["--check", path.join(ROOT, "src/ui/app.js")]);
  execFileSync("node", ["--check", path.join(ROOT, "src/ui/modules/app-perf-bridge.js")]);
  execFileSync("node", ["--check", path.join(ROOT, "src/ui/modules/bootstrap.js")]);

  const appSrc = fs.readFileSync(path.join(ROOT, "src/ui/app.js"), "utf8");
  const appLines = appSrc.endsWith("\n") ? appSrc.split(/\r?\n/).length - 1 : appSrc.split(/\r?\n/).length;
  assert.ok(appLines <= 26615, `src/ui/app.js exceeds 26615 limit: ${appLines}`);

  assert.match(appSrc, /tail=50&includeWorkLog=0/);
  assert.match(appSrc, /tail=50&beforeId=/);
  assert.match(appSrc, /opts\.bypassCache/);
  assert.match(appSrc, /settingsTab !== "monitor"/);
  assert.doesNotMatch(appSrc, /settingsTab\s*[!=]==\s*"logs"/);
  assert.match(appSrc, /renderStreamingMarkdown/);
  assert.match(appSrc, /ensureLazyGroup\("search"\)/);
  assert.match(appSrc, /ensureLazyGroup\("memory"\)/);
  assert.match(appSrc, /ensureLazyGroup\("extensions"\)/);
  assert.match(appSrc, /ensureLazyGroup\("hooks"\)/);
  assert.match(appSrc, /ensureLazyGroup\("mermaid"\)/);
  assert.match(appSrc, /ensureLazyGroup\("voice"\)/);
  assert.match(appSrc, /ensureLazyGroup\("browser"\)/);
  assert.match(appSrc, /openLazyStandalonePage\("inbox"/);
  assert.match(appSrc, /openLazyStandalonePage\("automations"/);
  assert.match(appSrc, /openLazyStandalonePage\("usage"/);
  assert.match(appSrc, /fetchChatWindowForJump/);
  assert.match(appSrc, /_openedStandalone\?\.has\("automations"\)/);
  assert.match(appSrc, /_openedStandalone\?\.has\("inbox"\)/);
  assert.match(appSrc, /const wasReady = Boolean\(getPerfBridge\(\)\?\.isGroupReady\?\.\(group\)\)/);
  assert.match(appSrc, /patchKeyedList\(arListEl/);
  assert.match(appSrc, /smartSync/);
  assert.match(appSrc, /scheduleDeferredTask/);
  assert.match(appSrc, /scheduleIdlePrefetch/);
});

test("fetchChatWindowForJump paginates search navigation with includeWorkLog=0 and merges older windows safely", async () => {
  const calls = [];
  const bridge = createAppPerfBridge();
  const makeMsg = (i, extra = {}) => ({ id: `m_${i}`, text: `msg ${i}`, ...extra });

  // 1) Title-only match on summary chat fetches a single tail=50&includeWorkLog=0 request
  const r1 = await bridge.fetchChatWindowForJump({
    chat: { id: "c1", _summary: true },
    targetId: "c1",
    targetMsgId: "",
    apiFn: async (url) => {
      calls.push(url);
      return { chat: { id: "c1", timeline: [makeMsg(120)] }, timelineMeta: { totalCount: 120, hasMoreBefore: true, nextBeforeId: "m_71" } };
    },
  });
  assert.deepEqual(calls, ["/api/chats/c1?tail=50&includeWorkLog=0"]);
  assert.equal(r1.changed, true);
  assert.equal(r1.chat.timelineMeta.totalCount, 120);

  // 2) Message older than tail window loads older slice via beforeId&includeWorkLog=0 and preserves existing tail workLog
  calls.length = 0;
  const existingTail = {
    id: "c2",
    _summary: false,
    timeline: [makeMsg(71, { workLog: [{ id: "w_keep" }] }), makeMsg(120)],
    timelineMeta: { totalCount: 120, hasMoreBefore: true, nextBeforeId: "m_71" },
  };
  const r2 = await bridge.fetchChatWindowForJump({
    chat: existingTail,
    targetId: "c2",
    targetMsgId: "m_10",
    apiFn: async (url) => {
      calls.push(url);
      return { chat: { id: "c2", timeline: [makeMsg(10), makeMsg(70)], timelineMeta: { totalCount: 120, hasMoreBefore: false, nextBeforeId: "" } } };
    },
  });
  assert.deepEqual(calls, ["/api/chats/c2?tail=218&beforeId=m_71&includeWorkLog=0"]);
  assert.equal(r2.changed, true);
  assert.deepEqual(r2.chat.timeline.map((m) => m.id), ["m_10", "m_70", "m_71", "m_120"]);
  assert.deepEqual(r2.chat.timeline[2].workLog, [{ id: "w_keep" }]);

  // 3) Invalidated beforeId returning empty falls back once to fullTail&includeWorkLog=0
  calls.length = 0;
  const r3 = await bridge.fetchChatWindowForJump({
    chat: { id: "c3", _summary: false, timeline: [makeMsg(99)], timelineMeta: { totalCount: 120, hasMoreBefore: true, nextBeforeId: "gone" } },
    targetId: "c3",
    targetMsgId: "m_5",
    apiFn: async (url) => {
      calls.push(url);
      if (url.includes("beforeId=gone")) return { chat: { id: "c3", timeline: [], timelineMeta: { totalCount: 120, hasMoreBefore: false } } };
      return { chat: { id: "c3", timeline: [makeMsg(5), makeMsg(99)], timelineMeta: { totalCount: 120, hasMoreBefore: false } } };
    },
  });
  assert.deepEqual(calls, [
    "/api/chats/c3?tail=219&beforeId=gone&includeWorkLog=0",
    "/api/chats/c3?tail=220&includeWorkLog=0",
  ]);
  assert.equal(r3.changed, true);
  assert.ok(r3.chat.timeline.some((m) => m.id === "m_5"));
  assert.ok(calls.every((u) => u.includes("includeWorkLog=0")));
});
