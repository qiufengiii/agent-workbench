import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const UI_DIR = path.join(ROOT_DIR, "src", "ui");
const MACOS_DIR = path.join(ROOT_DIR, "macos");

function readFile(absPath) {
  return fs.readFileSync(absPath, "utf8");
}

function createFakeClassList() {
  const set = new Set();
  return {
    add(...names) {
      for (const n of names) set.add(n);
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
      if (force) {
        set.add(name);
        return true;
      }
      set.delete(name);
      return false;
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function createFakeElement(tagName = "div") {
  const listeners = new Map();
  const attrs = new Map();
  const children = [];
  const el = {
    tagName: tagName.toUpperCase(),
    className: "",
    innerHTML: "",
    textContent: "",
    title: "",
    value: "",
    selectionStart: 0,
    selectionEnd: 0,
    isConnected: true,
    parentNode: null,
    parentElement: null,
    offsetParent: null,
    classList: createFakeClassList(),
    children,
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    appendChild(child) {
      child.parentNode = el;
      child.parentElement = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      return child;
    },
    querySelector(sel) {
      if (sel.startsWith(".")) {
        const cls = sel.slice(1);
        return children.find((c) => c.className.split(/\s+/).includes(cls)) || null;
      }
      return null;
    },
    contains(node) {
      if (!node) return false;
      if (node === el) return true;
      for (const child of children) {
        if (child === node || (typeof child.contains === "function" && child.contains(node))) {
          return true;
        }
      }
      return false;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = [...(listeners.get(ev.type) || [])];
      for (const fn of list) fn(ev);
      return true;
    },
    focus() {
      el.focused = true;
    },
    setSelectionRange(start, end) {
      el.selectionStart = start;
      el.selectionEnd = end;
    },
    _listeners: listeners,
  };
  return el;
}

function loadVoiceInputModule(envOverrides = {}) {
  const src = readFile(path.join(UI_DIR, "voice-input.js"));
  const windowListeners = new Map();
  const storageMap = new Map();
  const fakeLocalStorage = {
    getItem(k) {
      return storageMap.has(String(k)) ? storageMap.get(String(k)) : null;
    },
    setItem(k, v) {
      storageMap.set(String(k), String(v));
    },
    removeItem(k) {
      storageMap.delete(String(k));
    },
    clear() {
      storageMap.clear();
    },
  };
  const win = {
    isSecureContext: true,
    localStorage: fakeLocalStorage,
    addEventListener(type, fn) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = windowListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const list = [...(windowListeners.get(ev.type) || [])];
      for (const fn of list) fn(ev);
      return true;
    },
    ...envOverrides,
  };
  const doc = {
    createElement(tag) {
      return createFakeElement(tag);
    },
    createEvent() {
      return {
        type: "",
        initEvent(t) {
          this.type = t;
        },
      };
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    Event: class FakeEvent {
      constructor(type, opts = {}) {
        this.type = type;
        this.bubbles = Boolean(opts.bubbles);
      }
    },
    AbortController,
    console,
    Date,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: "src/ui/voice-input.js" });
  return {
    api: win.WorkbenchVoiceInput,
    window: win,
    document: doc,
    windowListeners,
  };
}

test("app.js normalizeToastMessage and showToast never render [object Object] for error objects", () => {
  const appJs = readFile(path.join(UI_DIR, "app.js"));
  const start = appJs.indexOf("function normalizeToastMessage(");
  const end = appJs.indexOf("async function api(", start);
  assert.ok(start >= 0 && end > start, "normalizeToastMessage and showToast must exist in src/ui/app.js");

  const toastEl = createFakeElement("div");
  toastEl.classList.add("hidden");
  const scheduled = [];
  const sandbox = {
    authRedirecting: false,
    toastTimer: null,
    document: {
      getElementById(id) {
        return id === "toast" ? toastEl : null;
      },
    },
    setTimeout(fn, delay) {
      scheduled.push({ fn, delay });
      return scheduled.length;
    },
    clearTimeout() {},
  };
  vm.runInNewContext(
    `${appJs.slice(start, end)}\nthis.normalizeToastMessage = normalizeToastMessage;\nthis.showToast = showToast;`,
    sandbox,
    { filename: "src/ui/app.js#showToast" },
  );

  // Structured voice error object must extract .message, never "[object Object]"
  sandbox.showToast({ code: "service-not-allowed", message: "当前环境禁止语音识别服务" }, true);
  assert.equal(toastEl.textContent, "当前环境禁止语音识别服务");
  assert.equal(toastEl.classList.contains("error"), true);
  assert.equal(toastEl.classList.contains("hidden"), false);
  assert.equal(scheduled[scheduled.length - 1].delay, 4200);

  // Error instance & alternative object shapes
  assert.equal(sandbox.normalizeToastMessage(new Error("mic failed")), "mic failed");
  assert.equal(sandbox.normalizeToastMessage({ error: "network down" }), "network down");
  assert.equal(sandbox.normalizeToastMessage({ reason: "denied" }), "denied");
  assert.equal(sandbox.normalizeToastMessage({ error: { message: "nested msg" } }), "nested msg");

  // P2-5 regression: arbitrary plain objects without message/error/reason/detail must NEVER stringify to "[object Object]"
  assert.equal(sandbox.normalizeToastMessage({ code: "E_AUDIO_BUSY" }), "E_AUDIO_BUSY");
  assert.equal(sandbox.normalizeToastMessage({ foo: 123 }), '{"foo":123}');
  assert.equal(sandbox.normalizeToastMessage({}), "");
  const circular = {};
  circular.self = circular;
  assert.equal(sandbox.normalizeToastMessage(circular), "");
  assert.equal(sandbox.normalizeToastMessage(Object.create(null)), "");
  toastEl.classList.add("hidden");
  sandbox.showToast({}, true);
  assert.equal(toastEl.classList.contains("hidden"), true);
  assert.notEqual(toastEl.textContent, "[object Object]");

  // Empty/null message must not clear previous text or open empty toast
  toastEl.classList.add("hidden");
  sandbox.showToast("", true);
  assert.equal(toastEl.classList.contains("hidden"), true);

  // Normal info toast uses 2600ms timeout
  sandbox.showToast("已保存", false);
  assert.equal(toastEl.textContent, "已保存");
  assert.equal(toastEl.classList.contains("error"), false);
  assert.equal(scheduled[scheduled.length - 1].delay, 2600);
});

test("app.js wires WorkbenchVoiceInput with showToast (no String(errObj) bug) and stops voice on submit", () => {
  const appJs = readFile(path.join(UI_DIR, "app.js"));
  const attachIdx = appJs.indexOf("window.WorkbenchVoiceInput.attach(voiceBtn, input,");
  assert.ok(attachIdx >= 0, "app.js must attach WorkbenchVoiceInput");
  const attachSnippet = appJs.slice(attachIdx, attachIdx + 480);
  assert.ok(attachSnippet.includes("showToast,"), "app.js should pass showToast to WorkbenchVoiceInput.attach");
  assert.equal(
    attachSnippet.includes("showToast(String(msg)"),
    false,
    "app.js must not coerce structured onError payload with String(msg)",
  );
  assert.ok(appJs.includes("voiceCtrl?.stop?.();"), "app.js handleSubmit should stop active dictation before sending");
  // P1-3 regression: view transitions stop active dictation scoped to replaced/hidden pane (preserving other split pane)
  assert.ok(
    appJs.includes("window.WorkbenchVoiceInput?.stopIfInside?.(container);"),
    "renderSlot must stop voice input inside the replaced container",
  );
  assert.ok(
    appJs.includes("window.WorkbenchVoiceInput?.stopIfInside?.(primary);") &&
      appJs.includes("window.WorkbenchVoiceInput?.stopIfInside?.(secondary);"),
    "renderWorkspace must stop voice input inside hidden primary/secondary panes",
  );
  assert.ok(
    appJs.includes("window.WorkbenchVoiceInput?.stopIfDetached?.();"),
    "renderWorkspace must clean up detached voice controllers",
  );
});

test("voice-input.js Web Speech path handles transcripts, readable errors, insecure context, and outdated native host", () => {
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      instances.push(this);
    }
    start() {
      this.started = true;
      this.onstart?.();
    }
    stop() {
      this.stopped = true;
      this.onend?.();
    }
    abort() {
      this.aborted = true;
    }
  }

  const { api, window: win } = loadVoiceInputModule({
    webkitSpeechRecognition: FakeSpeechRecognition,
  });

  assert.equal(api.isSupported(), true);
  assert.equal(api.getMode(), "web-speech");

  const host = createFakeElement("div");
  const btn = createFakeElement("button");
  host.appendChild(btn);
  btn.offsetParent = host;
  const textarea = createFakeElement("textarea");
  textarea.value = "hello";
  textarea.selectionStart = 5;
  textarea.selectionEnd = 5;

  const toasts = [];
  const errors = [];
  const transcripts = [];

  const ctrl = api.attach(btn, textarea, {
    lang: "zh-CN",
    showToast: (msg, isError) => toasts.push({ msg, isError }),
    onError: (err) => errors.push(err),
    onTranscript: (t) => transcripts.push(t),
  });

  assert.equal(ctrl.start(), true);
  assert.equal(ctrl.isListening(), true);
  assert.equal(btn.classList.contains("is-listening"), true);

  // Interim + final English word inserts separating space after "hello"
  const rec = instances[0];
  rec.onresult({
    results: [{ isFinal: false, 0: { transcript: "world" } }],
  });
  assert.equal(textarea.value, "hello world");
  assert.ok(host.children.some((c) => c.className === "voice-live-pill"));

  rec.onresult({
    results: [{ isFinal: true, 0: { transcript: "world!" } }],
  });
  assert.equal(textarea.value, "hello world!");
  assert.equal(transcripts.at(-1).isFinal, true);
  assert.equal(host.children.some((c) => c.className === "voice-live-pill"), false);

  // service-not-allowed error produces readable Chinese message, never [object Object]
  rec.onerror({ error: "service-not-allowed" });
  assert.equal(ctrl.isListening(), false);
  assert.equal(rec.aborted, true);
  assert.equal(toasts.at(-1).isError, true);
  assert.ok(toasts.at(-1).msg.includes("语音识别"));
  assert.equal(toasts.at(-1).msg.includes("[object Object]"), false);
  assert.equal(errors.at(-1).code, "service-not-allowed");
  assert.equal(errors.at(-1).message, toasts.at(-1).msg);

  // Keyboard shortcut Alt+Shift+KeyV toggles dictation cleanly
  textarea.dispatchEvent({
    type: "keydown",
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    code: "KeyV",
    key: "V",
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ctrl.isListening(), true);
  ctrl.stop();
  assert.equal(ctrl.isListening(), false);

  // Synchronous start() exception surfaces readable error toast & onError
  const prevCtor = win.webkitSpeechRecognition;
  win.webkitSpeechRecognition = class ThrowingSpeech {
    start() {
      throw new Error("Audio device busy");
    }
  };
  assert.equal(ctrl.start(), false);
  assert.equal(errors.at(-1).code, "start_failed");
  assert.ok(toasts.at(-1).msg.includes("Audio device busy"));
  assert.equal(toasts.at(-1).msg.includes("[object Object]"), false);
  win.webkitSpeechRecognition = prevCtor;

  // P1-2 regression: WebKit/Safari English ev.message must NOT override localized Chinese ERROR_MESSAGES, aborted silence, or legacy native hint
  assert.equal(ctrl.start(), true);
  instances.at(-1).onerror({ error: "not-allowed", message: "Microphone permission check has failed" });
  assert.equal(toasts.at(-1).isError, true);
  assert.equal(toasts.at(-1).msg, api.ERROR_MESSAGES["not-allowed"]);
  assert.equal(toasts.at(-1).msg.includes("Microphone permission check"), false);

  // aborted with non-empty WebKit ev.message MUST remain completely silent
  const prevToastCount = toasts.length;
  assert.equal(ctrl.start(), true);
  instances.at(-1).onerror({ error: "aborted", message: "Speech recognition aborted" });
  assert.equal(toasts.length, prevToastCount);

  // Outdated native desktop app with WebKit ev.message must STILL show rebuild guidance
  win.__WORKBENCH_NATIVE_DESKTOP__ = true;
  assert.equal(ctrl.start(), true);
  instances.at(-1).onerror({ error: "service-not-allowed", message: "Microphone permission check has failed" });
  assert.ok(toasts.at(-1).msg.includes("重新构建"), `expected rebuild hint, got: ${toasts.at(-1).msg}`);
  win.__WORKBENCH_NATIVE_DESKTOP__ = false;

  // Unknown Web Speech error code falls back to ev.message
  assert.equal(ctrl.start(), true);
  instances.at(-1).onerror({ error: "vendor-custom-error", message: "Custom backend timeout" });
  assert.ok(toasts.at(-1).msg.includes("Custom backend timeout"));

  // no-speech is non-error toast (isError = false)
  assert.equal(ctrl.start(), true);
  instances.at(-1).onerror({ error: "no-speech", message: "No speech detected" });
  assert.equal(toasts.at(-1).isError, false);
  assert.equal(toasts.at(-1).msg, api.ERROR_MESSAGES["no-speech"]);

  // Insecure HTTP context fails early with clear explanation
  win.isSecureContext = false;
  assert.equal(ctrl.start(), false);
  assert.equal(errors.at(-1).code, "insecure-context");
  assert.ok(toasts.at(-1).msg.includes("HTTP"));
  win.isSecureContext = true;

  // Detached textarea auto-stops cleanly on late onresult AND stays silent on late onerror
  assert.equal(ctrl.start(), true);
  textarea.isConnected = false;
  const detachedRec = instances.at(-1);
  detachedRec.onresult({ results: [{ isFinal: false, 0: { transcript: "late" } }] });
  assert.equal(ctrl.isListening(), false);
  assert.equal(detachedRec.stopped, true);

  textarea.isConnected = true;
  assert.equal(ctrl.start(), true);
  textarea.isConnected = false;
  const toastCountBeforeDetachedErr = toasts.length;
  const detachedErrRec = instances.at(-1);
  detachedErrRec.onerror({ error: "not-allowed", message: "Microphone permission check has failed" });
  assert.equal(ctrl.isListening(), false);
  assert.equal(detachedErrRec.aborted, true);
  assert.equal(toasts.length, toastCountBeforeDetachedErr, "detached rec.onerror must not show toast on new view");

  ctrl.destroy();
});

test("voice-input.js prefers macOS Native Speech Bridge when __WORKBENCH_NATIVE_VOICE__ is enabled", () => {
  const posted = [];
  let webSpeechConstructed = 0;
  class UnusedWebSpeech {
    constructor() {
      webSpeechConstructed += 1;
    }
  }

  const { api, window: win, windowListeners } = loadVoiceInputModule({
    __WORKBENCH_NATIVE_DESKTOP__: true,
    __WORKBENCH_NATIVE_VOICE__: true,
    webkitSpeechRecognition: UnusedWebSpeech,
    webkit: {
      messageHandlers: {
        nativeDesktop: {
          postMessage(msg) {
            posted.push(msg);
          },
        },
      },
    },
  });

  assert.equal(api.getMode(), "native");
  assert.equal(api.isSupported(), true);

  const host = createFakeElement("div");
  const btn = createFakeElement("button");
  host.appendChild(btn);
  btn.offsetParent = host;
  const textarea = createFakeElement("textarea");
  textarea.value = "请帮我";
  textarea.selectionStart = 3;
  textarea.selectionEnd = 3;

  const toasts = [];
  const errors = [];
  const states = [];
  const transcripts = [];

  const ctrl = api.attach(btn, textarea, {
    lang: "zh-CN",
    showToast: (msg, isError) => toasts.push({ msg, isError }),
    onError: (err) => errors.push(err),
    onStateChange: (s) => states.push(s),
    onTranscript: (t) => transcripts.push(t),
  });

  // Start sends voiceStart to nativeDesktop and does NOT touch Web Speech API
  assert.equal(ctrl.start(), true);
  assert.equal(webSpeechConstructed, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, "voiceStart");
  assert.equal(posted[0].lang, "zh-CN");
  assert.equal(posted[0].interimResults, true);
  const sid = posted[0].sessionId;
  assert.ok(sid && typeof sid === "string");

  // Dispatch native events via window CustomEvent just like macos/main.swift dispatchNativeDesktopEvent
  // P2-6: effective recognizer locale reported by native voiceState updates state & listening tooltip
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceState", sessionId: sid, state: "listening", lang: "zh_CN", onDevice: true },
  });
  assert.equal(states.at(-1).state, "listening");
  assert.equal(states.at(-1).onDevice, true);
  assert.equal(states.at(-1).lang, "zh_CN");
  assert.ok(btn.title.includes("zh_CN"));

  // Stale sessionId must be ignored
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: "stale_session", transcript: "忽略我", isFinal: false },
  });
  assert.equal(textarea.value, "请帮我");

  // Live partial then final transcript
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, transcript: "修复语音", isFinal: false },
  });
  assert.equal(textarea.value, "请帮我修复语音");
  assert.ok(host.children.some((c) => c.className === "voice-live-pill"));

  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, transcript: "修复语音报错。", isFinal: true },
  });
  assert.equal(textarea.value, "请帮我修复语音报错。");
  assert.equal(transcripts.at(-1).isFinal, true);
  assert.equal(host.children.some((c) => c.className === "voice-live-pill"), false);

  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceEnd", sessionId: sid, reason: "final" },
  });
  assert.equal(ctrl.isListening(), false);
  assert.equal(btn.classList.contains("is-listening"), false);

  // Native permission error surfaces readable Chinese toast and structured onError
  assert.equal(ctrl.start(), true);
  const sid2 = posted[1].sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: {
      type: "voiceError",
      sessionId: sid2,
      code: "microphone-denied",
      message: "麦克风权限被拒绝，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 Agent Workbench",
    },
  });
  assert.equal(ctrl.isListening(), false);
  assert.equal(toasts.at(-1).isError, true);
  assert.ok(toasts.at(-1).msg.includes("系统设置"));
  assert.equal(errors.at(-1).code, "microphone-denied");

  // Manual stop sends voiceStop with matching sessionId
  assert.equal(ctrl.start(), true);
  const sid3 = posted[2].sessionId;
  ctrl.stop();
  assert.equal(posted.at(-1).type, "voiceStop");
  assert.equal(posted.at(-1).sessionId, sid3);

  // Re-attaching across multiple composers installs only a single module-level window listener
  const primaryPane = createFakeElement("div");
  const secondaryPane = createFakeElement("div");
  const btn2 = createFakeElement("button");
  const ta2 = createFakeElement("textarea");
  primaryPane.appendChild(btn2);
  primaryPane.appendChild(ta2);
  const ctrlPrimary = api.attach(btn2, ta2, {});

  const btn3 = createFakeElement("button");
  const ta3 = createFakeElement("textarea");
  secondaryPane.appendChild(btn3);
  secondaryPane.appendChild(ta3);
  const ctrlSecondary = api.attach(btn3, ta3, {});
  assert.equal((windowListeners.get("workbench-native-desktop-event") || []).length, 1);

  // P1-3 regression: stopIfInside only stops active dictation in the replaced pane, preserving the other split pane
  assert.equal(ctrlSecondary.start(), true);
  const secSid = posted.at(-1).sessionId;
  assert.equal(api.stopIfInside(primaryPane), false, "re-rendering primaryPane must NOT stop secondaryPane dictation");
  assert.equal(ctrlSecondary.isListening(), true);

  // Switching secondaryPane (or hiding it) immediately stops secondaryPane dictation and sends voiceStop
  assert.equal(api.stopIfInside(secondaryPane), true);
  assert.equal(ctrlSecondary.isListening(), false);
  assert.equal(posted.at(-1).type, "voiceStop");
  assert.equal(posted.at(-1).sessionId, secSid);

  // Switching from New Chat to Inbox (no composer): stopIfInside(primaryPane) sends voiceStop immediately
  assert.equal(ctrlPrimary.start(), true);
  const priSid = posted.at(-1).sessionId;
  assert.equal(api.stopIfInside(primaryPane), true);
  assert.equal(ctrlPrimary.isListening(), false);
  assert.equal(posted.at(-1).type, "voiceStop");
  assert.equal(posted.at(-1).sessionId, priSid);
});

test("voice-input.js unsupported browser notifies both showToast and onError", () => {
  const { api } = loadVoiceInputModule({});
  assert.equal(api.isSupported(), false);
  assert.equal(api.getMode(), "unsupported");

  const btn = createFakeElement("button");
  const textarea = createFakeElement("textarea");
  const toasts = [];
  const errors = [];
  const ctrl = api.attach(btn, textarea, {
    showToast: (msg, isError) => toasts.push({ msg, isError }),
    onError: (err) => errors.push(err),
  });

  assert.equal(btn.classList.contains("is-unsupported"), true);
  assert.equal(ctrl.start(), false);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].isError, true);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, "unsupported");
  assert.equal(errors[0].message, api.UNSUPPORTED_TOOLTIP);
});

test("voice-input.css adheres to Calm Monochrome guidelines (no pulse animation or colored glow borders) and beats hover specificity without !important", () => {
  const css = readFile(path.join(UI_DIR, "voice-input.css"));
  assert.equal(css.includes("voicePulseRing"), false, "voice-input.css must not include pulse animation");
  assert.equal(/@keyframes/i.test(css), false, "voice-input.css must not define pulse keyframes");
  assert.equal(/box-shadow:\s*0\s+0\s+0/i.test(css), false, "voice-input.css must not add colored glow ring box-shadow");
  assert.equal(css.includes("!important"), false, "voice-input.css must not rely on !important");
  assert.ok(
    css.includes(".voice-input-btn.is-listening:hover:not(:disabled)"),
    "must beat .t3-voice-btn:hover:not(:disabled) specificity in light mode",
  );
  assert.ok(
    css.includes("html.dark .voice-input-btn.is-listening:hover:not(:disabled)"),
    "must keep listening highlight on hover in dark mode",
  );
  assert.ok(css.includes("html.dark .voice-live-pill"), "must support dark mode live pill");
});

test("macos/build.sh and macos/main.swift implement native Speech bridge, Info.plist TCC keys, generation guards, and full lifecycle cleanup", () => {
  const buildSh = readFile(path.join(MACOS_DIR, "build.sh"));
  for (const token of [
    "-framework AVFoundation",
    "-framework Speech",
    "<key>NSMicrophoneUsageDescription</key>",
    "<key>NSSpeechRecognitionUsageDescription</key>",
  ]) {
    assert.ok(buildSh.includes(token), `macos/build.sh missing required native voice token: ${token}`);
  }

  const mainSwift = readFile(path.join(MACOS_DIR, "main.swift"));
  for (const token of [
    "import AVFoundation",
    "import Speech",
    "window.__WORKBENCH_NATIVE_VOICE__ = true;",
    'case "voiceStart":',
    'case "voiceStop":',
    "requestMediaCapturePermissionFor origin: WKSecurityOrigin",
    "private final class NativeVoiceDictationController",
    "private var pipelineGeneration: UInt64 = 0",
    "pipelineGeneration &+= 1",
    "self.pipelineGeneration == generation",
    "let effectiveLang = recognizer.locale.identifier",
    '"lang": effectiveLang',
    "NSMicrophoneUsageDescription",
    "NSSpeechRecognitionUsageDescription",
    "AVCaptureDevice.requestAccess(for: .audio)",
    "SFSpeechRecognizer.requestAuthorization",
    "inputFormat.sampleRate > 0 && inputFormat.channelCount > 0",
    "requiresOnDeviceRecognition",
    "voiceDictationController?.stopAll()",
    "voiceDictationController?.stop(sessionId: nil, emitEnd: true)",
  ]) {
    assert.ok(mainSwift.includes(token), `macos/main.swift missing required native voice contract: ${token}`);
  }

  // P1-3: verify windowShouldClose, hideMainWindow, and webViewWebContentProcessDidTerminate stop voice
  const closeIdx = mainSwift.indexOf("func windowShouldClose(");
  assert.ok(closeIdx >= 0 && mainSwift.slice(closeIdx, closeIdx + 240).includes("voiceDictationController?.stop("));
  const hideIdx = mainSwift.indexOf("private func hideMainWindow()");
  assert.ok(hideIdx >= 0 && mainSwift.slice(hideIdx, hideIdx + 180).includes("voiceDictationController?.stop("));
  const termIdx = mainSwift.indexOf("func webViewWebContentProcessDidTerminate(");
  assert.ok(
    termIdx >= 0 && mainSwift.slice(termIdx, termIdx + 240).includes("voiceDictationController?.stopAll()"),
  );

  // Hardened Swift-side deduplication, pause-reset segment handling, and post-stop callback blocking
  for (const token of [
    "private var isSessionFinalized: Bool = false",
    "private var transcriptEventSeq: UInt64 = 0",
    "private func resetTranscriptAccumulation()",
    "private func mergeOverlappingTranscript(",
    "private func handleRecognitionResult(",
    "private func commonSuffixLength(",
    "private func longestCommonSubstringLength(",
    "private func isSameUtteranceRevision(",
    '"aggregated": true',
    '"seq": transcriptEventSeq',
  ]) {
    assert.ok(mainSwift.includes(token), `macos/main.swift missing dedup/hardening token: ${token}`);
  }
  assert.equal(
    mainSwift.includes("tsReset || wallPaused || prevCore.count >= 4"),
    false,
    "macos/main.swift must not force-split continuous unpaused utterances solely by length >= 4",
  );
});

test("voice-input.js Web Speech deduplicates Safari/Chrome cumulative results, overlaps, repeat shortcuts, and post-stop late events", () => {
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      this.started = false;
      this.stopped = false;
      instances.push(this);
    }
    start() {
      this.started = true;
      this.onstart?.();
    }
    stop() {
      this.stopped = true;
    }
    abort() {
      this.aborted = true;
    }
  }

  const { api } = loadVoiceInputModule({
    webkitSpeechRecognition: FakeSpeechRecognition,
  });

  // Direct unit checks on extractWebSpeechTranscript & mergeOverlappingTranscript
  const { extractWebSpeechTranscript, mergeOverlappingTranscript } = api._internal;
  assert.equal(
    extractWebSpeechTranscript([
      { isFinal: true, 0: { transcript: "你好" } },
      { isFinal: false, 0: { transcript: "你好世界" } },
    ]).combinedText,
    "你好世界",
    "Safari cumulative final+interim must not double into 你好你好世界",
  );
  assert.equal(
    extractWebSpeechTranscript([
      { isFinal: true, 0: { transcript: "你好，" } },
      { isFinal: true, 0: { transcript: "你好世界" } },
    ]).combinedText,
    "你好世界",
    "Cumulative final with trailing punctuation variation must deduplicate",
  );
  assert.equal(
    extractWebSpeechTranscript([
      { isFinal: true, 0: { transcript: "帮我看一下语音" } },
      { isFinal: true, 0: { transcript: "一下语音重复问题" } },
    ]).combinedText,
    "帮我看一下语音重复问题",
    "Suffix-prefix overlap across adjacent results must merge cleanly",
  );
  assert.equal(
    extractWebSpeechTranscript([
      { isFinal: true, 0: { transcript: "测试一下" } },
      { isFinal: true, 0: { transcript: "测试一下" } },
      { isFinal: false, 0: { transcript: "测试一下" } },
    ]).combinedText,
    "测试一下",
    "Duplicate final and final/interim boundary slots must collapse",
  );
  assert.equal(mergeOverlappingTranscript("check", "check status"), "check status");
  assert.equal(mergeOverlappingTranscript("hello", "world"), "hello world");

  // End-to-end Web Speech continuous session with cumulative Safari/Chrome frames
  const host = createFakeElement("div");
  const btn = createFakeElement("button");
  const textarea = createFakeElement("textarea");
  host.appendChild(btn);
  btn.offsetParent = host;
  textarea.value = "前缀：";
  textarea.selectionStart = 3;
  textarea.selectionEnd = 3;

  const ctrl = api.attach(btn, textarea, { autoRefine: false });
  assert.equal(ctrl.start(), true);
  const rec = instances[0];

  rec.onresult({
    results: [{ isFinal: false, 0: { transcript: "你好" } }],
  });
  assert.equal(textarea.value, "前缀：你好");

  // Safari/Chrome emits cumulative results[0]="你好" (final) + results[1]="你好世界" (interim)
  rec.onresult({
    results: [
      { isFinal: true, 0: { transcript: "你好" } },
      { isFinal: false, 0: { transcript: "你好世界" } },
    ],
  });
  assert.equal(textarea.value, "前缀：你好世界");

  // Another cumulative final frame
  rec.onresult({
    results: [
      { isFinal: true, 0: { transcript: "你好" } },
      { isFinal: true, 0: { transcript: "你好世界" } },
      { isFinal: true, 0: { transcript: "你好世界，请帮忙排查。" } },
    ],
  });
  assert.equal(textarea.value, "前缀：你好世界，请帮忙排查。");

  // Held-down keyboard shortcut (ev.repeat = true) must NOT rapidly toggle start/stop
  textarea.dispatchEvent({
    type: "keydown",
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    code: "KeyV",
    key: "V",
    repeat: true,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ctrl.isListening(), true);

  // Capture raw handler before stop to test post-stop late event blocking
  const savedOnResult = rec.onresult;
  ctrl.stop();
  assert.equal(ctrl.isListening(), false);
  savedOnResult?.({
    results: [{ isFinal: true, 0: { transcript: "迟到幽灵文本" } }],
  });
  assert.equal(textarea.value, "前缀：你好世界，请帮忙排查。");

  // Re-attaching a second button on the SAME textarea must cleanly destroy the old controller
  // so pressing Alt+Shift+V fires only once (no dual-controller conflict)
  const btn2 = createFakeElement("button");
  host.appendChild(btn2);
  const ctrl2 = api.attach(btn2, textarea, { autoRefine: false });
  textarea.dispatchEvent({
    type: "keydown",
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    code: "KeyV",
    key: "V",
    repeat: false,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ctrl.isListening(), false);
  assert.equal(ctrl2.isListening(), true);
  ctrl2.destroy();
});

test("voice-input.js Native bridge deduplicates partial/duplicate/seq frames, handles pause resets & rollback jitter, and blocks post-stop late frames", () => {
  const posted = [];
  const { api, window: win } = loadVoiceInputModule({
    __WORKBENCH_NATIVE_DESKTOP__: true,
    __WORKBENCH_NATIVE_VOICE__: true,
    webkit: {
      messageHandlers: {
        nativeDesktop: {
          postMessage(msg) {
            posted.push(msg);
          },
        },
      },
    },
  });

  const btn = createFakeElement("button");
  const textarea = createFakeElement("textarea");
  textarea.value = "";

  const ctrl = api.attach(btn, textarea, { autoRefine: false });
  assert.equal(ctrl.start(), true);
  const sid = posted[0].sessionId;

  // 1. Progressive partial frames + duplicate identical frame
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, seq: 1, transcript: "帮我查一下", isFinal: false },
  });
  assert.equal(textarea.value, "帮我查一下");

  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, seq: 1, transcript: "帮我查一下", isFinal: false },
  });
  assert.equal(textarea.value, "帮我查一下");

  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, seq: 2, transcript: "帮我查一下登录日志", isFinal: false },
  });
  assert.equal(textarea.value, "帮我查一下登录日志");

  // 2. Transient partial shrink jitter before final must NOT wipe or duplicate
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, seq: 3, transcript: "帮我", isFinal: false },
  });
  assert.equal(textarea.value, "帮我查一下登录日志");

  // 3. On-device pause reset: new unrelated utterance arrives after pause
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, seq: 4, transcript: "顺便跑一下单元测试", isFinal: false },
  });
  assert.equal(textarea.value, "帮我查一下登录日志顺便跑一下单元测试");

  // 4. Subsequent frame re-emits full cumulative transcript covering both segments -> must NOT double!
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: {
      type: "voiceTranscript",
      sessionId: sid,
      seq: 5,
      transcript: "帮我查一下登录日志顺便跑一下单元测试。",
      isFinal: true,
    },
  });
  assert.equal(textarea.value, "帮我查一下登录日志顺便跑一下单元测试。");

  // 5. stop() immediately closes session; late frames (matching sid or empty sid) must be strictly blocked
  ctrl.stop();
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid, seq: 6, transcript: "停止后的迟到内容", isFinal: true },
  });
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: "", transcript: "空会话迟到内容", isFinal: false },
  });
  assert.equal(textarea.value, "帮我查一下登录日志顺便跑一下单元测试。");

  // 6. Short phonetic in-place correction ("平果" -> "苹果手机") must NOT double-concatenate
  textarea.value = "";
  assert.equal(ctrl.start(), true);
  const sid2 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid2, transcript: "平果", isFinal: false },
  });
  assert.equal(textarea.value, "平果");
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid2, transcript: "苹果手机", isFinal: true },
  });
  assert.equal(textarea.value, "苹果手机");

  // 7. QA P0 regression: long utterance 1-2 char head homophone revision must NOT split/double
  ctrl.stop();
  textarea.value = "";
  assert.equal(ctrl.start(), true);
  const sid3 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid3, transcript: "给我发一下语音输入", isFinal: false },
  });
  assert.equal(textarea.value, "给我发一下语音输入");
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid3, transcript: "帮我发一下语音输入的问题", isFinal: true },
  });
  assert.equal(
    textarea.value,
    "帮我发一下语音输入的问题",
    "first-char homophone correction on a long utterance must replace in-place, never double",
  );

  // 2-char head homophone correction ("鱼音输入重复" -> "语音输入重复的问题") & common-suffix revision
  ctrl.stop();
  textarea.value = "";
  assert.equal(ctrl.start(), true);
  const sid4 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid4, transcript: "鱼音输入重复", isFinal: false },
  });
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid4, transcript: "语音输入重复的问题", isFinal: true },
  });
  assert.equal(textarea.value, "语音输入重复的问题");

  assert.equal(api._internal.isSameUtteranceRevision("给我发一下", "帮我发一下"), true);
  assert.equal(api._internal.isSameUtteranceRevision("帮我查一下登录日志", "顺便跑一下单元测试"), false);

  ctrl.destroy();
});

test("voice-input.js prevents anchor-drift doubling when external draft sync or minor edits happen mid-dictation", () => {
  const instances = [];
  class FakeSpeechRecognition {
    constructor() {
      instances.push(this);
    }
    start() {
      this.onstart?.();
    }
    stop() {}
    abort() {}
  }

  const { api } = loadVoiceInputModule({
    webkitSpeechRecognition: FakeSpeechRecognition,
  });

  const btn = createFakeElement("button");
  const textarea = createFakeElement("textarea");
  textarea.value = "开场：";
  textarea.selectionStart = 3;
  textarea.selectionEnd = 3;

  const ctrl = api.attach(btn, textarea, { autoRefine: false });
  assert.equal(ctrl.start(), true);
  const rec = instances[0];

  // Dictate first chunk
  rec.onresult({
    results: [{ isFinal: false, 0: { transcript: "修复语音重复" } }],
  });
  assert.equal(textarea.value, "开场：修复语音重复");

  // Scenario A: External event appends a trailing newline/space after the dictated span
  // Old buggy code called captureCursorAnchor() -> swallowed "修复语音重复" into beforeText -> doubled!
  textarea.value = "开场：修复语音重复 ";
  textarea.selectionStart = textarea.value.length;
  textarea.selectionEnd = textarea.value.length;

  rec.onresult({
    results: [{ isFinal: false, 0: { transcript: "修复语音重复写入的问题" } }],
  });
  assert.equal(
    textarea.value,
    "开场：修复语音重复写入的问题 ",
    "external trailing whitespace tweak must not swallow dictated text into beforeText",
  );

  // Scenario B: External mention/prefix insertion shifts dictated span forward without editing it
  textarea.value = "@研发 开场：修复语音重复写入的问题 ";
  rec.onresult({
    results: [{ isFinal: true, 0: { transcript: "修复语音重复写入的问题并补单测" } }],
  });
  assert.equal(
    textarea.value,
    "@研发 开场：修复语音重复写入的问题并补单测 ",
    "external prefix shift must re-locate span instead of duplicating",
  );

  // Scenario C: User clears textarea mid-dictation; cumulative engine frame must only emit new delta
  textarea.value = "";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  rec.onresult({
    results: [{ isFinal: true, 0: { transcript: "修复语音重复写入的问题并补单测，立刻验证" } }],
  });
  assert.equal(
    textarea.value,
    "，立刻验证",
    "clearing textarea mid-dictation must strip already-emitted cumulative prefix",
  );

  // Scenario D (QA P1 regression): Clearing textarea TWICE consecutively mid-dictation must advance
  // unstripped `lastRawCombinedText` watermark and NEVER backfill previously cleared history
  ctrl.stop();
  textarea.value = "";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  assert.equal(ctrl.start(), true);
  const rec2 = instances.at(-1);

  rec2.onresult({
    results: [{ isFinal: false, 0: { transcript: "第一句" } }],
  });
  assert.equal(textarea.value, "第一句");

  // Clear #1
  textarea.value = "";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  rec2.onresult({
    results: [{ isFinal: false, 0: { transcript: "第一句第二句" } }],
  });
  assert.equal(textarea.value, "第二句");

  // Clear #2
  textarea.value = "";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  rec2.onresult({
    results: [{ isFinal: false, 0: { transcript: "第一句第二句第三句" } }],
  });
  assert.equal(textarea.value, "第三句");

  // Frame 4 cumulative transcript must ONLY contain "第三句第四句", NEVER backfilling "第一句第二句"
  rec2.onresult({
    results: [{ isFinal: true, 0: { transcript: "第一句第二句第三句第四句" } }],
  });
  assert.equal(
    textarea.value,
    "第三句第四句",
    "consecutive clears mid-dictation must never overwrite discardedPrefix and re-inject cleared history",
  );

  // Scenario E (Case 5 after clear): Manual edit inside dictated span after a prior clear must keep cumulative watermark
  textarea.value = "自定义";
  textarea.selectionStart = 3;
  textarea.selectionEnd = 3;
  rec2.onresult({
    results: [{ isFinal: true, 0: { transcript: "第一句第二句第三句第四句第五句" } }],
  });
  assert.equal(textarea.value, "自定义第五句");

  ctrl.destroy();
});

test("voice-input.js context-aware refinement replaces only dictated span, supports undo/redo, guards races, falls back gracefully, and respects off mode", async () => {
  const posted = [];
  const { api, window: win } = loadVoiceInputModule({
    __WORKBENCH_NATIVE_DESKTOP__: true,
    __WORKBENCH_NATIVE_VOICE__: true,
    webkit: {
      messageHandlers: {
        nativeDesktop: {
          postMessage(msg) {
            posted.push(msg);
          },
        },
      },
    },
  });

  const host = createFakeElement("div");
  const refineHost = createFakeElement("div");
  const refineBtn = createFakeElement("button");
  const btn = createFakeElement("button");
  const textarea = createFakeElement("textarea");
  host.appendChild(refineHost);
  host.appendChild(refineBtn);
  host.appendChild(btn);
  host.appendChild(textarea);

  // Pre-existing beforeText and afterText around cursor
  textarea.value = "背景说明：【】请尽快处理";
  textarea.selectionStart = 6;
  textarea.selectionEnd = 6;

  const refineCalls = [];
  const valueChanges = [];
  let pendingResolve = null;

  const ctrl = api.attach(btn, textarea, {
    lang: "zh-CN",
    refineHostEl: refineHost,
    manualRefineBtnEl: refineBtn,
    getRefineConfig: () => ({ refineEnabled: true, refineMode: "auto" }),
    getRefineContext: () => ({
      chatId: "chat_123",
      cwd: "/tmp/repo",
      workspaceName: "DemoRepo",
      workspaceId: "ws_1",
    }),
    refineRequest: (payload, { signal }) => {
      const record = { payload, signal, aborted: false };
      signal?.addEventListener?.("abort", () => {
        record.aborted = true;
      });
      refineCalls.push(record);
      return new Promise((resolve, reject) => {
        pendingResolve = { resolve, reject, record };
      });
    },
    onValueChange: (ev) => valueChanges.push(ev),
  });

  // 1. Dictate in middle of existing text -> raw text kept immediately on voiceEnd, refine starts
  assert.equal(ctrl.start(), true);
  const sid1 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid1, transcript: "检查鱼音输人重复bug", isFinal: true },
  });
  assert.equal(textarea.value, "背景说明：【检查鱼音输人重复bug】请尽快处理");

  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceEnd", sessionId: sid1, reason: "final" },
  });

  // Immediately keeps raw text while refining bar is shown
  assert.equal(textarea.value, "背景说明：【检查鱼音输人重复bug】请尽快处理");
  assert.equal(ctrl.isRefining(), true);
  assert.equal(refineCalls.length, 1);
  assert.deepEqual({ ...refineCalls[0].payload }, {
    rawText: "检查鱼音输人重复bug",
    chatId: "chat_123",
    beforeText: "背景说明：【",
    afterText: "】请尽快处理",
    cwd: "/tmp/repo",
    workspaceName: "DemoRepo",
    workspaceId: "ws_1",
    lang: "zh-CN",
    mode: "auto",
  });
  assert.equal(refineHost.classList.contains("hidden"), false);
  assert.equal(refineHost.children[0].getAttribute("data-voice-refine-state"), "refining");

  // Resolve refine -> replaces ONLY the dictated span, preserving beforeText & afterText
  pendingResolve.resolve({
    ok: true,
    rawText: "检查鱼音输人重复bug",
    refinedText: "检查语音输入重复 Bug",
    changed: true,
    mode: "auto",
    contextUsed: true,
    fallback: false,
    durationMs: 120,
    model: "gemini-2.5-flash",
  });
  await ctrl.getLastRefinePromise();

  assert.equal(ctrl.isRefining(), false);
  assert.equal(textarea.value, "背景说明：【检查语音输入重复 Bug】请尽快处理");
  assert.equal(valueChanges.at(-1).source, "voice-refine-applied");
  assert.equal(refineHost.children[0].getAttribute("data-voice-refine-state"), "refined");

  // 2. One-click Undo (restore raw) & Redo (re-apply refined) preserving before/after
  assert.equal(ctrl.restoreRawText(), true);
  assert.equal(textarea.value, "背景说明：【检查鱼音输人重复bug】请尽快处理");
  assert.equal(refineHost.children[0].getAttribute("data-voice-refine-state"), "restored");

  assert.equal(ctrl.toggleRefineVersion(), "refined");
  assert.equal(textarea.value, "背景说明：【检查语音输入重复 Bug】请尽快处理");

  // 3. Race guard: user edits textarea while refine is in flight -> immediately aborts & discards stale response
  textarea.value = "口语原文";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  const manualPromise = ctrl.refineCurrentDraft({ mode: "prompt" });
  assert.equal(ctrl.isRefining(), true);
  assert.equal(refineCalls.at(-1).payload.force, true);
  assert.equal(refineCalls.at(-1).payload.mode, "prompt");
  const editRaceResolver = pendingResolve;

  textarea.value = "用户手改了输入框内容";
  textarea.dispatchEvent({ type: "input" });
  assert.equal(editRaceResolver.record.aborted, true, "manual edit must immediately abort in-flight refine");
  assert.equal(ctrl.isRefining(), false);

  // Even if the stale promise resolves later, textarea MUST NOT be overwritten
  editRaceResolver.resolve({
    ok: true,
    refinedText: "过期的旧修复结果",
    changed: true,
    mode: "prompt",
    fallback: false,
  });
  await manualPromise;
  assert.equal(textarea.value, "用户手改了输入框内容");

  // 4. Race guard: user sends message (stop + clear) while refine is in flight -> aborts & never backfills emptied box
  textarea.value = "";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  assert.equal(ctrl.start(), true);
  const sid2 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid2, transcript: "立刻发送这句话", isFinal: true },
  });
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceEnd", sessionId: sid2, reason: "final" },
  });
  assert.equal(ctrl.isRefining(), true);
  const sendRaceResolver = pendingResolve;
  const sendRacePromise = ctrl.getLastRefinePromise();

  // Simulate handleSubmit calling ctrl.stop() and clearing input
  ctrl.stop();
  textarea.value = "";
  assert.equal(sendRaceResolver.record.aborted, true, "stop() on send must immediately abort in-flight refine");

  sendRaceResolver.resolve({
    ok: true,
    refinedText: "绝不能回填到已清空的输入框",
    changed: true,
    fallback: false,
  });
  await sendRacePromise;
  assert.equal(textarea.value, "", "stale refine result must NEVER backfill cleared composer after send");

  // 5. Graceful fallback on backend fallback=true and network errors
  textarea.value = "保留原文测试";
  const fbPromise = ctrl.refineCurrentDraft();
  pendingResolve.resolve({ ok: true, refinedText: "保留原文测试", rawText: "保留原文测试", changed: false, fallback: true, reason: "timeout" });
  await fbPromise;
  assert.equal(textarea.value, "保留原文测试");

  const errPromise = ctrl.refineCurrentDraft();
  pendingResolve.reject(new Error("ECONNREFUSED"));
  await errPromise;
  assert.equal(textarea.value, "保留原文测试");

  // 6. Mode "off" skips automatic refine after dictation completely
  ctrl.setRefineMode("off");
  const callsBeforeOff = refineCalls.length;
  textarea.value = "";
  assert.equal(ctrl.start(), true);
  const sid3 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid3, transcript: "关闭模式不请求接口", isFinal: true },
  });
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceEnd", sessionId: sid3, reason: "final" },
  });
  assert.equal(refineCalls.length, callsBeforeOff, "mode=off must NOT call /api/voice/refine automatically");
  assert.equal(textarea.value, "关闭模式不请求接口");

  // Config refineEnabled=false (when no local override) also skips automatic refine
  const btnOff = createFakeElement("button");
  const taOff = createFakeElement("textarea");
  win.localStorage.clear();
  const ctrlCfgOff = api.attach(btnOff, taOff, {
    getRefineConfig: () => ({ refineEnabled: false }),
    refineRequest: () => {
      throw new Error("should not be called when refineEnabled=false");
    },
  });
  assert.equal(ctrlCfgOff.getRefineMode(), "off");
  assert.equal(ctrlCfgOff.start(), true);
  const sid4 = posted.at(-1).sessionId;
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceTranscript", sessionId: sid4, transcript: "服务端关闭修复", isFinal: true },
  });
  win.dispatchEvent({
    type: "workbench-native-desktop-event",
    detail: { type: "voiceEnd", sessionId: sid4, reason: "final" },
  });
  assert.equal(taOff.value, "服务端关闭修复");

  // 7. Race guards: starting new dictation OR container replacement (stopIfInside) aborts in-flight refine;
  // clicking "跳过" aborts refine; clicking manual refine button optimizes selected range only
  ctrl.setRefineMode("auto");
  textarea.value = "前缀 【口语选中段】 后缀";
  textarea.selectionStart = 4;
  textarea.selectionEnd = 9;
  refineBtn.dispatchEvent({ type: "click", preventDefault() {} });
  assert.equal(ctrl.isRefining(), true);
  const selResolver = pendingResolve;
  const selPromise = ctrl.getLastRefinePromise();
  assert.equal(selResolver.record.payload.rawText, "口语选中段");
  assert.equal(selResolver.record.payload.beforeText, "前缀 【");
  assert.equal(selResolver.record.payload.afterText, "】 后缀");
  selResolver.resolve({
    ok: true,
    rawText: "口语选中段",
    refinedText: "书面选中段",
    changed: true,
    mode: "auto",
    fallback: false,
  });
  await selPromise;
  assert.equal(textarea.value, "前缀 【书面选中段】 后缀");

  // Starting a new dictation while refine is in-flight must abort previous refine
  textarea.value = "等待润色的草稿";
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  const startRacePromise = ctrl.refineCurrentDraft();
  const startRaceResolver = pendingResolve;
  assert.equal(ctrl.start(), true);
  assert.equal(startRaceResolver.record.aborted, true, "new dictation start() must abort in-flight refine");
  startRaceResolver.resolve({ ok: true, refinedText: "旧润色不得写回", changed: true, fallback: false });
  await startRacePromise;
  assert.equal(textarea.value, "等待润色的草稿");
  ctrl.stop();

  // stopIfInside(host) after dictation ended must abort in-flight refine on view switch
  textarea.value = "切页前润色草稿";
  const switchRacePromise = ctrl.refineCurrentDraft();
  const switchRaceResolver = pendingResolve;
  api.stopIfInside(host);
  assert.equal(switchRaceResolver.record.aborted, true, "stopIfInside must abort in-flight refine on chat switch");
  switchRaceResolver.resolve({ ok: true, refinedText: "切页后不得回填", changed: true, fallback: false });
  await switchRacePromise;
  assert.equal(textarea.value, "切页前润色草稿");

  // Clicking "跳过" button on refine bar aborts in-flight request cleanly
  textarea.value = "跳过测试草稿";
  const skipPromise = ctrl.refineCurrentDraft();
  const skipResolver = pendingResolve;
  const skipBar = refineHost.children[0];
  const actionsWrap = skipBar.children[1];
  const skipBtn = actionsWrap.children[0];
  assert.equal(skipBtn.getAttribute("data-voice-refine-skip"), "1");
  skipBtn.dispatchEvent({ type: "click", preventDefault() {} });
  assert.equal(skipResolver.record.aborted, true, "clicking 跳过 must abort in-flight refine");
  assert.equal(refineHost.classList.contains("hidden"), true);
  skipResolver.resolve({ ok: true, refinedText: "被跳过的润色", changed: true, fallback: false });
  await skipPromise;
  assert.equal(textarea.value, "跳过测试草稿");

  ctrl.destroy();
  ctrlCfgOff.destroy();
});

test("voice-input.js synchronizes refine mode across split controllers, global setRefineMode, and visible bar mode buttons (QA P1 regression)", async () => {
  const { api, window: win } = loadVoiceInputModule({});
  win.localStorage.clear();

  const hostA = createFakeElement("div");
  const refineHostA = createFakeElement("div");
  const btnA = createFakeElement("button");
  const taA = createFakeElement("textarea");
  hostA.appendChild(refineHostA);
  hostA.appendChild(btnA);
  hostA.appendChild(taA);

  const hostB = createFakeElement("div");
  const refineHostB = createFakeElement("div");
  const btnB = createFakeElement("button");
  const taB = createFakeElement("textarea");
  hostB.appendChild(refineHostB);
  hostB.appendChild(btnB);
  hostB.appendChild(taB);

  const mockRefine = async (payload) => ({
    ok: true,
    rawText: payload.rawText,
    refinedText: `${payload.rawText}（已优化）`,
    changed: true,
    mode: payload.mode,
    contextUsed: { hasChatContext: false, messageCount: 0, hasDraftContext: false, workspaceName: "" },
    fallback: false,
  });

  const ctrlA = api.attach(btnA, taA, {
    refineHostEl: refineHostA,
    refineRequest: mockRefine,
  });
  const ctrlB = api.attach(btnB, taB, {
    refineHostEl: refineHostB,
    refineMode: "fix",
    refineRequest: mockRefine,
  });

  // Render visible refine bars on both split panes
  taA.value = "左屏草稿";
  const resA = await ctrlA.refineCurrentDraft();
  assert.equal(resA.contextUsed, false, "empty backend contextUsed object must evaluate to false");
  taB.value = "右屏草稿";
  await ctrlB.refineCurrentDraft();

  const getModeBtn = (refineHost) => {
    const bar = refineHost.children[0];
    const actions = bar.children[1];
    return actions.children.find((el) => el.getAttribute("data-voice-refine-mode") === "1");
  };

  // 1. Changing mode via ctrlA must propagate to ctrlB and refresh ctrlB's visible bar button
  ctrlA.setRefineMode("prompt");
  assert.equal(ctrlA.getRefineMode(), "prompt");
  assert.equal(ctrlB.getRefineMode(), "prompt");
  assert.equal(getModeBtn(refineHostA).textContent, "自动：提示词");
  assert.equal(getModeBtn(refineHostB).textContent, "自动：提示词");

  // 2. Global window.WorkbenchVoiceInput.setRefineMode must NOT be shadowed by stale per-controller override
  api.setRefineMode("off");
  assert.equal(ctrlA.getRefineMode(), "off");
  assert.equal(ctrlB.getRefineMode(), "off");
  assert.equal(getModeBtn(refineHostA).textContent, "自动：关闭");
  assert.equal(getModeBtn(refineHostB).textContent, "自动：关闭");

  // 3. Switching back globally to "fix" immediately updates both controllers & bars
  api.setRefineMode("fix");
  assert.equal(ctrlA.getRefineMode(), "fix");
  assert.equal(ctrlB.getRefineMode(), "fix");
  assert.equal(getModeBtn(refineHostA).textContent, "自动：纠错");
  assert.equal(getModeBtn(refineHostB).textContent, "自动：纠错");

  ctrlA.destroy();
  ctrlB.destroy();
});

test("voice-input.css refine bar and app.js wiring satisfy Calm Monochrome & lifecycle contracts", () => {
  const css = readFile(path.join(UI_DIR, "voice-input.css"));
  assert.equal(/border-left:\s*[2-9]px\s+solid/i.test(css), false, "voice-input.css must not use colored left rail");
  assert.ok(css.includes(".voice-refine-bar"), "voice-input.css must style .voice-refine-bar");
  assert.ok(css.includes("html.dark .voice-refine-bar"), "voice-input.css must support dark mode refine bar");
  assert.ok(css.includes(".t3-voice-refine-btn"), "voice-input.css must style manual refine button");
  assert.ok(css.includes("html.dark .t3-voice-refine-btn"), "voice-input.css must support dark mode manual refine button");
  // QA P1 visual geometry & contrast regressions
  assert.ok(
    css.includes(".t3-voice-btn.voice-input-btn") && css.includes("border-radius: 999px;"),
    "composer voice button must stay circular (999px) when voice-input-btn class is attached",
  );
  assert.ok(
    css.includes("border-top-left-radius: 17px;") && css.includes("border-top-left-radius: 19px;"),
    "refine bar top radii must match inner radii of .composer-box (17px) and .new-chat-pane .t3-composer-box (19px)",
  );
  assert.ok(
    css.includes(".composer-box.has-reply-bar .voice-refine-bar") &&
      css.includes(".t3-attach-strip:not(.hidden):not(:empty) + .voice-refine-host .voice-refine-bar"),
    "refine bar top corners must flatten to 0 when reply/attached/target/attach strip sits above it",
  );
  assert.ok(
    css.includes("color: var(--text-secondary, #52555e);"),
    "light-mode refine bar secondary text must use --text-secondary for >=4.5:1 contrast",
  );

  const appJs = readFile(path.join(UI_DIR, "app.js"));
  for (const token of [
    "data-t3-voice-refine-host",
    "data-t3-voice-refine-btn",
    '"/api/voice/refine"',
    "voiceCtrl?.cancelRefine?.()",
    "isSameCollabChatDom",
  ]) {
    assert.ok(appJs.includes(token), `app.js missing voice refine wiring token: ${token}`);
  }
});
