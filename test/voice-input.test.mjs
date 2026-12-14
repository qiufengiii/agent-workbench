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
  const win = {
    isSecureContext: true,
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
});
