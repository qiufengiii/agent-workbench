import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JS_PATH = path.resolve(__dirname, "..", "src", "ui", "app.js");
const SNIPPETS_JS_PATH = path.resolve(__dirname, "..", "src", "ui", "composer-snippets.js");
const COMPOSER_PRO_JS_PATH = path.resolve(__dirname, "..", "src", "ui", "composer-pro.js");

const appSrc = fs.readFileSync(APP_JS_PATH, "utf8");
const snippetsSrc = fs.readFileSync(SNIPPETS_JS_PATH, "utf8");
const composerProSrc = fs.readFileSync(COMPOSER_PRO_JS_PATH, "utf8");

function makeMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    _store: store,
  };
}

function makeFakeElement(tag, attrs = {}) {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    value: "",
    disabled: false,
    isConnected: true,
    dataset: {},
    style: {},
    scrollHeight: 60,
    selectionStart: 0,
    selectionEnd: 0,
    textContent: "",
    innerHTML: "",
    title: "",
    _attrs: { ...attrs },
    _parent: null,
    _children: [],
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (x, force) => {
        const next = force === undefined ? !classes.has(x) : Boolean(force);
        if (next) classes.add(x); else classes.delete(x);
        return next;
      },
      contains: (x) => classes.has(x),
    },
    getAttribute: (k) => (k in el._attrs ? el._attrs[k] : null),
    setAttribute: (k, v) => { el._attrs[k] = String(v); },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    removeEventListener: (ev, fn) => {
      if (!listeners.has(ev)) return;
      listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
    },
    dispatchEvent: (ev) => {
      for (const fn of [...(listeners.get(ev.type) || [])]) fn(ev);
    },
    focus() {},
    setSelectionRange(s, e) { el.selectionStart = s; el.selectionEnd = e; },
    closest(sel) {
      let cur = el;
      while (cur) {
        if (sel === "[data-t3-box]" && cur._attrs["data-t3-box"] !== undefined) return cur;
        cur = cur._parent;
      }
      return null;
    },
    querySelector(sel) {
      if (sel.includes(",")) {
        for (const part of sel.split(",")) {
          const hit = el.querySelector(part.trim());
          if (hit) return hit;
        }
        return null;
      }
      const match = (node) => {
        if (sel === ".send-circle-btn") return node.classList.contains("send-circle-btn");
        const m = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(sel);
        if (m) return m[2] === undefined ? node._attrs[m[1]] !== undefined : node._attrs[m[1]] === m[2];
        return false;
      };
      for (const child of el._children) {
        if (match(child)) return child;
        const deep = child.querySelector?.(sel);
        if (deep) return deep;
      }
      return null;
    },
    querySelectorAll(sel) {
      const hits = [];
      const walk = (node) => {
        for (const child of node._children) {
          const m = /^\[([a-z0-9-]+)\]$/i.exec(sel);
          if (m && child._attrs[m[1]] !== undefined) hits.push(child);
          walk(child);
        }
      };
      walk(el);
      return hits;
    },
    appendChild(child) {
      child._parent = el;
      el._children.push(child);
      return child;
    },
  };
  return el;
}

function makeComposerDom(draftKey, sendAttr, { initialValue = "" } = {}) {
  const container = makeFakeElement("div", { "data-pane": "1" });
  const box = makeFakeElement("div", { "data-t3-box": "" });
  const input = makeFakeElement("textarea", { "data-composer-input": "", "data-draft-key": draftKey });
  input.value = initialValue;
  const sendBtn = makeFakeElement("button", { [sendAttr]: "" });
  sendBtn.classList.add("send-circle-btn");
  const expandBtn = makeFakeElement("button", { "data-t3-expand-btn": "" });
  const voiceBtn = makeFakeElement("button", { "data-t3-voice-btn": "" });
  const charMeta = makeFakeElement("span", { "data-t3-char-meta": "" });
  box.appendChild(input);
  box.appendChild(voiceBtn);
  box.appendChild(sendBtn);
  box.appendChild(expandBtn);
  box.appendChild(charMeta);
  container.appendChild(box);
  return { container, box, input, sendBtn, expandBtn, charMeta };
}

function createComposerSandbox({ apiImpl = async () => ({}), onDeliveryModal = null, onSlash = null } = {}) {
  const localStorage = makeMemoryStorage();
  const containers = [];
  const timers = new Map();
  let nextTimerId = 1;
  const voiceCalls = [];
  const toasts = [];
  const commentStore = new Map();
  let navTarget = null;
  let workspaceRenders = 0;

  const doc = {
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll(sel) {
      const hits = [];
      for (const c of containers) {
        if (!c.isConnected) continue;
        hits.push(...c.querySelectorAll(sel));
      }
      return hits;
    },
    querySelector() { return null; },
  };

  const state = {
    chats: [],
    autoReplyChats: [],
    autoReplyComposerMode: "direct",
    newChat: { submitting: false, roles: new Set(), permissionMode: "safe_auto" },
    drafts: new Map(),
    draftAttachments: new Map(),
    chatReplyTo: new Map(),
    chatSelectedMentions: new Map(),
    chatComposerCtrls: new Map(),
    composerExpanded: new Set(),
    slashMenu: { open: false, draftKey: "", items: [], activeIndex: 0 },
    hashMenu: { open: false, draftKey: "", items: [], activeIndex: 0 },
    inputHistory: new Map(),
    inputHistoryCursor: new Map(),
    openQueuePopover: null,
    workspaces: [],
  };

  const win = {
    WorkbenchSelectionComment: {
      hasDraftComments: (dk) => (commentStore.get(dk) || []).length > 0,
      getDraftComments: (dk) => [...(commentStore.get(dk) || [])],
      setDraftComments: (dk, list) => { commentStore.set(dk, [...list]); },
      consumeDraftCommentsForSend: (dk, raw) => {
        const list = commentStore.get(dk) || [];
        commentStore.delete(dk);
        return list.length ? `[批注:${list.length}] ${raw}` : raw;
      },
      syncComposerComments() {},
    },
    WorkbenchVoiceInput: {
      attach: () => ({
        stop: (opts) => voiceCalls.push(["stop", opts]),
        cancelRefine: () => voiceCalls.push(["cancelRefine"]),
        _syncUi() {},
      }),
    },
    localStorage,
  };

  const sandbox = {
    window: win,
    globalThis: null,
    document: doc,
    localStorage,
    state,
    WORKSPACE_NONE: "__none__",
    api: apiImpl,
    setTimeout: (fn, ms) => { const id = nextTimerId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    getDraftAttachments: (dk) => state.draftAttachments.get(dk) || [],
    setDraftAttachments: (dk, arr) => state.draftAttachments.set(dk, [...arr]),
    autoResizeTextarea() {},
    ensureComposerCatalog: async () => {},
    getEffectiveNewChatSettings: () => ({ workspaceId: "", cwd: "/repo", provider: "agy", model: "m", effort: "", mode: "auto" }),
    makeClientRequestId: () => "req_1",
    upsertChatInState(c) {
      const idx = state.chats.findIndex((x) => x.id === c.id);
      if (idx >= 0) state.chats[idx] = c; else state.chats.push(c);
    },
    uncollapseWorkspace() {},
    navigateTo: (t) => { navTarget = t; },
    renderWorkspace: () => { workspaceRenders += 1; },
    renderSidebar() {},
    showToast: (msg, isErr) => { toasts.push({ msg, isErr: Boolean(isErr) }); },
    pushInputHistory() {},
    isMobileTouchDevice: () => false,
    collectChatMentionsFromInput: () => [],
    resolveTargetComposerMember: (c) => c?.members?.[0] || { id: "m1", role: "moderator", mode: "auto" },
    resolveOwnerTargetMembers: (c) => c?.members || [],
    getTargetComposerSettings: () => ({ mode: "auto" }),
    openSendDeliveryModal: (opts) => { onDeliveryModal?.(opts); },
    getAutoReplyChannelMeta: () => ({ isPluginChannel: false, bindingId: "", channel: "default" }),
    closeQueuePopover() {},
    normalizeCliProviderId: (p) => String(p || "agy"),
    MODE_META: { auto: { label: "Auto" }, plan: { label: "Plan" } },
    getSlashCommandsForPane: () => [{ cmd: "/help", desc: "help" }],
    getCachedComposerCatalog: () => null,
    setTimelineScrollTopProgrammatic() {},
    esc: (s) => String(s ?? ""),
    CSS: { escape: (s) => String(s) },
    SVG: new Proxy({}, { get: () => "" }),
    Promise, Map, Set, Array, Object, String, Number, Boolean, RegExp, Math, Date, JSON,
    encodeURIComponent, decodeURIComponent, parseFloat,
  };
  sandbox.globalThis = sandbox;
  win.window = win;

  vm.runInNewContext(snippetsSrc, sandbox, { filename: "composer-snippets.js" });
  vm.runInNewContext(composerProSrc, sandbox, { filename: "composer-pro.js" });

  // Extract actual helper block + bindT3Composer + submitNewChat/dispatchNow patterns from src/ui/app.js
  const helperStart = appSrc.indexOf("const _sendingDraftKeys = new Set();");
  const bindStart = appSrc.indexOf("function bindT3Composer(");
  const bindEnd = appSrc.indexOf("// ==================== Wave 2 Governance", bindStart);
  assert.ok(helperStart >= 0 && bindStart > helperStart && bindEnd > bindStart, "composer helpers / bindT3Composer not found");

  const helperSlice = appSrc.slice(helperStart, appSrc.indexOf("function bindT3Composer(", helperStart));
  const bindSlice = appSrc.slice(bindStart, bindEnd);

  // Extract real submitNewChat block
  const newChatFnStart = appSrc.indexOf("  const submitNewChat = async () => {");
  const newChatFnEnd = appSrc.indexOf("\n\n  t3Ctrl = bindT3Composer(", newChatFnStart);
  assert.ok(newChatFnStart >= 0 && newChatFnEnd > newChatFnStart, "submitNewChat not found");
  const submitNewChatBody = appSrc.slice(newChatFnStart, newChatFnEnd);

  // Extract real sendMessage block (contains dispatchNow)
  const sendMsgStart = appSrc.indexOf("  const sendMessage = async (");
  const sendMsgEnd = appSrc.indexOf("\n\n  const handleNextStepClick = ", sendMsgStart);
  assert.ok(sendMsgStart >= 0 && sendMsgEnd > sendMsgStart, "sendMessage / dispatchNow not found");
  const sendMessageBody = appSrc.slice(sendMsgStart, sendMsgEnd);

  // Extract real sendAr block
  const sendArStart = appSrc.indexOf("  const sendAr = async () => {");
  const sendArEnd = appSrc.indexOf('\n\n  container.querySelectorAll("[data-ar-escalate-session]")', sendArStart);
  assert.ok(sendArStart >= 0 && sendArEnd > sendArStart, "sendAr not found");
  const sendArBody = appSrc.slice(sendArStart, sendArEnd);

  vm.runInNewContext(`${helperSlice}\n${bindSlice}`, sandbox, { filename: "app-composer-harness.js" });

  function makeSubmitNewChat(container, draftKey, getT3Ctrl) {
    return vm.runInNewContext(
      `(function(container, draftKey, newMentionCtrl, getT3Ctrl) {
        let t3Ctrl = getT3Ctrl();
        ${submitNewChatBody}
        return submitNewChat;
      })`,
      sandbox,
    )(container, draftKey, { close() {} }, getT3Ctrl);
  }

  function makeSendMessage(container, chat, draftKey, input, getT3Ctrl) {
    return vm.runInNewContext(
      `(function(container, chat, draftKey, input, isSecondary, closeMentionMenu, refreshRoutePreview, getT3Ctrl) {
        let t3Ctrl = getT3Ctrl();
        ${sendMessageBody}
        return sendMessage;
      })`,
      sandbox,
    )(container, chat, draftKey, input, false, () => {}, () => {}, getT3Ctrl);
  }

  function makeSendAr(container, chat, draftKey) {
    return vm.runInNewContext(
      `(function(container, chat, draftKey, syncExpandBtnVisibility, refreshCharMeta, syncArSendState) {
        ${sendArBody}
        return sendAr;
      })`,
      sandbox,
    )(container, chat, draftKey, () => {}, () => {}, () => {});
  }

  return {
    sandbox, win, state, localStorage, containers, timers, voiceCalls, toasts, commentStore,
    getNavTarget: () => navTarget,
    getWorkspaceRenders: () => workspaceRenders,
    flushTimers: () => { for (const [id, t] of [...timers.entries()]) { timers.delete(id); t.fn(); } },
    mountDom: (dom) => { containers.push(dom.container); return dom; },
    unmountDom: (dom) => { dom.container.isConnected = false; dom.input.isConnected = false; },
    makeSubmitNewChat, makeSendMessage, makeSendAr, onSlash,
  };
}

test("send <200ms after input + re-render during in-flight request keeps textarea and localStorage cleared", async () => {
  let resolveApi;
  const apiCalls = [];
  const h = createComposerSandbox({
    apiImpl: (url, opts) => new Promise((r) => { apiCalls.push({ url, opts }); resolveApi = r; }),
  });
  const chat = { id: "c1", members: [{ id: "m1", role: "moderator", runtime: { busy: false } }] };
  h.state.chats.push(chat);

  const dom1 = h.mountDom(makeComposerDom("chat:c1", "data-send-chat", { initialValue: "hello world" }));
  let t3Ctrl1;
  const sendMsg = h.makeSendMessage(dom1.container, chat, "chat:c1", dom1.input, () => t3Ctrl1);
  t3Ctrl1 = h.sandbox.bindT3Composer(dom1.container, { draftKey: "chat:c1", paneKind: "chat", chatId: "c1", onSend: sendMsg });
  h.state.chatComposerCtrls.set("c1", { container: dom1.container, input: dom1.input, t3Ctrl: t3Ctrl1, draftKey: "chat:c1" });

  // Schedule debounced saveDraft (<200ms before send)
  h.win.WorkbenchComposerSnippets.saveDraft("chat:c1", "hello world", { delayMs: 200 });
  assert.equal(h.timers.size, 1);
  const p = t3Ctrl1.handleSubmit();

  // Immediately cleared before api resolves
  assert.equal(dom1.input.value, "");
  assert.equal(h.state.drafts.get("chat:c1"), "");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:c1"), "");
  assert.equal(JSON.stringify(h.voiceCalls.at(-1)), JSON.stringify(["stop", { triggerRefine: false, cancelRefine: true }]));

  // Simulate SSE re-render while request is still in-flight (mounting fresh DOM)
  h.unmountDom(dom1);
  const dom2 = h.mountDom(makeComposerDom("chat:c1", "data-send-chat", { initialValue: "" }));
  const t3Ctrl2 = h.sandbox.bindT3Composer(dom2.container, { draftKey: "chat:c1", paneKind: "chat", chatId: "c1", onSend: sendMsg });
  h.state.chatComposerCtrls.set("c1", { container: dom2.container, input: dom2.input, t3Ctrl: t3Ctrl2, draftKey: "chat:c1" });
  h.flushTimers();

  assert.equal(dom2.input.value, "", "re-rendered textarea must remain empty");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:c1"), "", "localStorage must stay empty");

  resolveApi({ ok: true, chat });
  await p;
  assert.equal(dom2.input.value, "");
  assert.equal(apiCalls.length, 1);
});

test("busy target send dispatches directly without modal and clears re-rendered live textarea and localStorage", async () => {
  let modalOpts = null;
  const apiBodies = [];
  const h = createComposerSandbox({
    apiImpl: async (_url, opts) => {
      apiBodies.push(JSON.parse(opts.body));
      return { ok: true };
    },
    onDeliveryModal: (opts) => { modalOpts = opts; },
  });
  const chat = { id: "c2", members: [{ id: "m1", role: "moderator", runtime: { busy: true } }] };
  h.state.chats.push(chat);
  h.win.WorkbenchComposerPro.setDeliveryMode("steer");

  const dom1 = h.mountDom(makeComposerDom("chat:c2", "data-send-chat", { initialValue: "interrupt me" }));
  h.state.drafts.set("chat:c2", "interrupt me");
  h.win.WorkbenchComposerSnippets.saveDraft("chat:c2", "interrupt me", { immediate: true });
  const sendMsg = h.makeSendMessage(dom1.container, chat, "chat:c2", dom1.input, () => null);

  // Simulate re-render replacing DOM before send fires from an earlier handler reference
  h.unmountDom(dom1);
  const dom2 = h.mountDom(makeComposerDom("chat:c2", "data-send-chat", { initialValue: "interrupt me" }));
  const t3Ctrl2 = h.sandbox.bindT3Composer(dom2.container, { draftKey: "chat:c2", paneKind: "chat", chatId: "c2", onSend: sendMsg });
  h.state.chatComposerCtrls.set("c2", { container: dom2.container, input: dom2.input, t3Ctrl: t3Ctrl2, draftKey: "chat:c2" });

  await sendMsg();
  assert.equal(modalOpts, null, "busy target send must NOT open legacy delivery modal");
  assert.equal(apiBodies.length, 1);
  assert.equal(apiBodies[0].delivery, "steer");
  assert.equal(apiBodies[0].interrupt, true);
  assert.equal(dom2.input.value, "", "NEW live textarea must be cleared after direct busy send");
  assert.equal(h.state.drafts.get("chat:c2"), "");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:c2"), "");
});

test("in-flight new typing is preserved on success, and rollback only restores when empty on failure", async () => {
  let resolveReq, rejectReq;
  let shouldFail = false;
  const h = createComposerSandbox({
    apiImpl: () => new Promise((res, rej) => { resolveReq = res; rejectReq = rej; if (shouldFail) { /* controlled externally */ } }),
  });
  const chat = { id: "c3", members: [{ id: "m1", role: "moderator", runtime: { busy: false } }] };
  h.state.chats.push(chat);

  // Case A: success preserves newly typed text
  const dom = h.mountDom(makeComposerDom("chat:c3", "data-send-chat", { initialValue: "first msg" }));
  h.state.drafts.set("chat:c3", "first msg");
  h.state.draftAttachments.set("chat:c3", [{ id: "a1", name: "x.png" }]);
  h.state.chatReplyTo.set("c3", { id: "r1", author: "A", snippet: "s" });
  h.win.WorkbenchComposerPro.addDraftContext("chat:c3", { id: "ctx1", kind: "file", label: "a.js" });
  const sendMsg = h.makeSendMessage(dom.container, chat, "chat:c3", dom.input, () => null);
  const p1 = sendMsg();
  // User starts typing next message while request is in flight
  dom.input.value = "second msg";
  h.state.drafts.set("chat:c3", "second msg");
  // Concurrent duplicate send must be blocked by per-draftKey guard
  await sendMsg();
  resolveReq({ ok: true, chat });
  await p1;
  assert.equal(dom.input.value, "second msg", "success must NOT wipe user's new draft");

  // Case B: failure with new text does NOT overwrite new text
  shouldFail = true;
  const p2 = sendMsg();
  dom.input.value = "third msg";
  h.state.drafts.set("chat:c3", "third msg");
  rejectReq(new Error("network down"));
  await p2;
  assert.equal(dom.input.value, "third msg", "failure rollback must NOT overwrite user's new draft");

  // Case C: failure with empty input restores text, attachments, replyTo, comments, and contexts
  h.state.draftAttachments.set("chat:c3", [{ id: "a2", name: "y.png" }]);
  h.state.chatReplyTo.set("c3", { id: "r2", author: "B", snippet: "s2" });
  h.commentStore.set("chat:c3", [{ id: "cm1", quote: "q", comment: "c" }]);
  h.win.WorkbenchComposerPro.addDraftContext("chat:c3", { id: "ctx2", kind: "file", label: "b.js" });
  const p3 = sendMsg();
  assert.equal(dom.input.value, "");
  assert.equal(h.win.WorkbenchComposerPro.getDraftContexts("chat:c3").length, 0);
  rejectReq(new Error("server 500"));
  await p3;
  assert.equal(dom.input.value, "third msg");
  assert.equal(h.state.drafts.get("chat:c3"), "third msg");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:c3"), "third msg");
  assert.equal(h.state.draftAttachments.get("chat:c3").length, 1);
  assert.equal(h.state.chatReplyTo.get("c3")?.id, "r2");
  assert.equal(h.commentStore.get("chat:c3").length, 1);
  assert.equal(h.win.WorkbenchComposerPro.getDraftContexts("chat:c3").length, 1);
});

test("sendAr, submitNewChat, and slash command all synchronously clear live input, state.drafts, and localStorage", async () => {
  const slashCalls = [];
  const h = createComposerSandbox({
    apiImpl: async (url) => (url === "/api/chats" ? { chat: { id: "new1", workspaceId: "" } } : { chats: [] }),
  });

  // 1. sendAr clears before await and handles re-render
  const arDom = h.mountDom(makeComposerDom("autoreply:s1", "data-send-ar", { initialValue: "hi ext" }));
  h.state.drafts.set("autoreply:s1", "hi ext");
  h.win.WorkbenchComposerSnippets.saveDraft("autoreply:s1", "hi ext", { delayMs: 200 });
  const sendAr = h.makeSendAr(arDom.container, { sessionId: "s1", chatType: "dm" }, "autoreply:s1");
  await sendAr();
  assert.equal(arDom.input.value, "");
  assert.equal(h.state.drafts.get("autoreply:s1"), "");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("autoreply:s1"), "");

  // 2. submitNewChat keeps state.drafts.get("new-chat") === "" (has() === true) and clears localStorage
  const newDom = h.mountDom(makeComposerDom("new-chat", "data-send-new-chat", { initialValue: "start task" }));
  h.state.drafts.set("new-chat", "start task");
  h.win.WorkbenchComposerSnippets.saveDraft("new-chat", "start task", { delayMs: 200 });
  const submitNewChat = h.makeSubmitNewChat(newDom.container, "new-chat", () => null);
  await submitNewChat();
  assert.equal(newDom.input.value, "");
  assert.equal(h.state.drafts.has("new-chat"), true);
  assert.equal(h.state.drafts.get("new-chat"), "");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("new-chat"), "");
  assert.equal(h.getNavTarget()?.id, "new1");

  // 3. slash command clears live input, state.drafts, and localStorage
  const slDom = h.mountDom(makeComposerDom("chat:s2", "data-send-chat", { initialValue: "/help now" }));
  h.state.drafts.set("chat:s2", "/help now");
  h.win.WorkbenchComposerSnippets.saveDraft("chat:s2", "/help now", { delayMs: 200 });
  const t3Slash = h.sandbox.bindT3Composer(slDom.container, {
    draftKey: "chat:s2",
    paneKind: "chat",
    chatId: "s2",
    commands: [{ cmd: "/help", desc: "help" }],
    onSlashCommand: async (cmd, arg) => { slashCalls.push([cmd, arg]); },
  });
  await t3Slash.handleSubmit();
  assert.deepEqual(slashCalls, [["/help", "now"]]);
  assert.equal(slDom.input.value, "");
  assert.equal(h.state.drafts.get("chat:s2"), "");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:s2"), "");
});

test("bindT3Composer restores from localStorage only when !state.drafts.has(draftKey), never when set to empty string", () => {
  const h = createComposerSandbox();
  h.win.WorkbenchComposerSnippets.saveDraft("chat:cold", "persisted draft", { immediate: true });

  // Explicitly cleared (""): state.drafts.has() is true -> MUST NOT resurrect
  h.state.drafts.set("chat:cold", "");
  const domCleared = h.mountDom(makeComposerDom("chat:cold", "data-send-chat", { initialValue: "" }));
  h.sandbox.bindT3Composer(domCleared.container, { draftKey: "chat:cold", paneKind: "chat", chatId: "cold" });
  assert.equal(domCleared.input.value, "", "must NOT resurrect draft when state.drafts has empty string");
  assert.equal(h.state.drafts.get("chat:cold"), "");

  // Cold start (key absent): state.drafts.has() is false -> MUST restore from localStorage
  h.state.drafts.delete("chat:cold");
  const domCold = h.mountDom(makeComposerDom("chat:cold", "data-send-chat", { initialValue: "" }));
  h.sandbox.bindT3Composer(domCold.container, { draftKey: "chat:cold", paneKind: "chat", chatId: "cold" });
  assert.equal(domCold.input.value, "persisted draft", "cold start must restore persisted draft");
  assert.equal(h.state.drafts.get("chat:cold"), "persisted draft");
});

test("pickSlashCommand(immediate: true) cancels debounced draft and prevents /invite resurrection after reload", async () => {
  const slashCalls = [];
  const h = createComposerSandbox();
  h.sandbox.getSlashCommandsForPane = () => [{ cmd: "/invite", desc: "invite", immediate: true }];
  h.sandbox.fitFloatingMenuAbove = () => {};

  const dom = h.mountDom(makeComposerDom("chat:s3", "data-send-chat", { initialValue: "/invite" }));
  const slashPop = makeFakeElement("div", { "data-slash-popover": "" });
  dom.box.appendChild(slashPop);
  h.sandbox.bindT3Composer(dom.container, {
    draftKey: "chat:s3",
    paneKind: "chat",
    chatId: "s3",
    onSlashCommand: async (cmd, arg) => { slashCalls.push([cmd, arg]); },
  });

  // Trigger input event (schedules 200ms debounced saveDraft("/invite") and opens slash popover)
  dom.input.dispatchEvent({ type: "input" });
  assert.equal(h.timers.size >= 1, true, "debounced saveDraft timer should be scheduled");
  assert.equal(h.state.slashMenu.open, true);

  // Confirm immediate slash item via Enter (invokes pickSlashCommand)
  dom.input.dispatchEvent({ type: "keydown", key: "Enter", isComposing: false, preventDefault() {}, stopPropagation() {} });
  await Promise.resolve();
  await Promise.resolve();

  assert.deepEqual(slashCalls, [["/invite", ""]]);
  assert.equal(dom.input.value, "");
  assert.equal(h.state.drafts.get("chat:s3"), "");
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:s3"), "");

  // Flushing any remaining timers must never write "/invite" back into localStorage
  h.flushTimers();
  assert.equal(h.win.WorkbenchComposerSnippets.loadDraft("chat:s3"), "");

  // Simulated full page reload (empty state.drafts) must stay empty
  h.unmountDom(dom);
  h.state.drafts.delete("chat:s3");
  const domReload = h.mountDom(makeComposerDom("chat:s3", "data-send-chat", { initialValue: "" }));
  h.sandbox.bindT3Composer(domReload.container, { draftKey: "chat:s3", paneKind: "chat", chatId: "s3" });
  assert.equal(domReload.input.value, "", "reloaded textarea must NOT resurrect /invite");
});
