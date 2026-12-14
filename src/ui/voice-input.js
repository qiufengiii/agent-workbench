/* ==========================================================================
   Agent Workbench — Voice Input (macOS Native Speech Bridge + Web Speech API)
   Zero-dependency Vanilla JS module exposed on window.WorkbenchVoiceInput
   ========================================================================== */

(function () {
  "use strict";

  const ERROR_MESSAGES = {
    "not-allowed": "麦克风或语音识别权限被拒绝，请在系统设置或浏览器中授权",
    "microphone-denied": "麦克风权限未开启，请在「系统设置 → 隐私与安全性 → 麦克风」中允许访问",
    "speech-denied": "语音识别权限未开启，请在「系统设置 → 隐私与安全性 → 语音识别」中允许访问",
    "service-not-allowed": "当前环境禁止语音识别服务，请在系统设置中检查语音识别权限，或改用系统听写 (Fn×2)",
    "audio-capture": "未检测到可用麦克风设备，请检查系统音频输入设置",
    "no-speech": "未检测到语音输入，已自动结束",
    network: "语音识别网络服务暂时不可用，请检查网络或改用桌面客户端 / 系统听写 (Fn×2)",
    aborted: "",
    "language-not-supported": "当前环境不支持所选听写语言",
    "insecure-context": "当前非安全连接（HTTP），浏览器不允许麦克风听写，请使用 localhost / HTTPS 或桌面客户端",
  };

  const UNSUPPORTED_TOOLTIP =
    "当前浏览器/WebView 不支持语音听写（可在桌面客户端或 Chrome / Safari 中使用，或使用 macOS 系统听写 Fn×2）";

  const OUTDATED_NATIVE_APP_MSG =
    "当前 macOS 客户端缺少语音识别权限配置，请重新构建并重启客户端以启用原生语音听写，或暂用系统听写 (Fn×2)";

  const DEFAULT_SHORTCUT_LABEL = "⌥⇧V";

  let activeController = null;
  let nativeSessionSeq = 0;
  let nativeListenerInstalled = false;

  function getSpeechRecognitionCtor() {
    if (typeof window === "undefined") return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function hasNativeVoiceBridge() {
    if (typeof window === "undefined") return false;
    return Boolean(
      window.__WORKBENCH_NATIVE_VOICE__ === true &&
        window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers.nativeDesktop &&
        typeof window.webkit.messageHandlers.nativeDesktop.postMessage === "function",
    );
  }

  function isLegacyNativeDesktopHost() {
    if (typeof window === "undefined") return false;
    return Boolean(window.__WORKBENCH_NATIVE_DESKTOP__ === true && !hasNativeVoiceBridge());
  }

  function postNativeDesktop(payload) {
    if (!hasNativeVoiceBridge()) return false;
    try {
      window.webkit.messageHandlers.nativeDesktop.postMessage(payload);
      return true;
    } catch {
      return false;
    }
  }

  function getMode() {
    if (hasNativeVoiceBridge()) return "native";
    if (getSpeechRecognitionCtor()) return "web-speech";
    return "unsupported";
  }

  function isSupported() {
    return getMode() !== "unsupported";
  }

  function nextNativeSessionId() {
    nativeSessionSeq += 1;
    return `voice_${Date.now()}_${nativeSessionSeq}`;
  }

  function handleNativeEvent(ev) {
    if (!ev || typeof ev !== "object") return false;
    const evType = String(ev.type || "");
    if (
      evType !== "voiceState" &&
      evType !== "voiceTranscript" &&
      evType !== "voiceEnd" &&
      evType !== "voiceError"
    ) {
      return false;
    }
    if (!activeController || typeof activeController._handleNativeEvent !== "function") {
      return false;
    }
    return activeController._handleNativeEvent(ev);
  }

  function ensureNativeEventListener() {
    if (nativeListenerInstalled) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    nativeListenerInstalled = true;
    window.addEventListener("workbench-native-desktop-event", (customEv) => {
      const detail = customEv && customEv.detail;
      if (detail) handleNativeEvent(detail);
    });
    window.addEventListener("pagehide", stopActive);
  }

  function stopActive() {
    if (activeController && typeof activeController.stop === "function") {
      try {
        activeController.stop();
        return true;
      } catch {}
    }
    return false;
  }

  function stopIfDetached() {
    if (
      activeController &&
      typeof activeController._isDetached === "function" &&
      activeController._isDetached()
    ) {
      return stopActive();
    }
    return false;
  }

  function stopIfInside(containerEl) {
    if (!activeController) return false;
    if (typeof activeController._isDetached === "function" && activeController._isDetached()) {
      return stopActive();
    }
    if (
      containerEl &&
      typeof activeController._isInside === "function" &&
      activeController._isInside(containerEl)
    ) {
      return stopActive();
    }
    return false;
  }

  function needsSpaceBetween(left, right) {
    if (!left || !right) return false;
    const last = left[left.length - 1];
    const first = right[0];
    return /[A-Za-z0-9]/.test(last) && /[A-Za-z0-9]/.test(first);
  }

  function dispatchInputEvent(textareaEl) {
    if (!textareaEl || typeof textareaEl.dispatchEvent !== "function") return;
    try {
      textareaEl.dispatchEvent(new Event("input", { bubbles: true }));
    } catch {
      try {
        const evt = document.createEvent("Event");
        evt.initEvent("input", true, false);
        textareaEl.dispatchEvent(evt);
      } catch {}
    }
  }

  function ensureButtonVisuals(buttonEl) {
    if (!buttonEl) return;
    buttonEl.classList.add("voice-input-btn");
    if (!buttonEl.querySelector(".voice-rec-indicator")) {
      const indicator = document.createElement("span");
      indicator.className = "voice-rec-indicator";
      indicator.setAttribute("aria-hidden", "true");
      indicator.innerHTML = '<span class="voice-rec-dot"></span>';
      buttonEl.appendChild(indicator);
    }
  }

  function parseShortcutSpec(spec) {
    if (spec === false || spec === "") return null;
    const raw = String(spec || "Alt+Shift+KeyV").trim();
    const parts = raw.split("+").map((p) => p.trim().toLowerCase());
    const keyPart = parts.pop() || "keyv";
    return {
      alt: parts.includes("alt") || parts.includes("option"),
      shift: parts.includes("shift"),
      ctrl: parts.includes("ctrl") || parts.includes("control"),
      meta: parts.includes("meta") || parts.includes("cmd") || parts.includes("command"),
      key: keyPart,
    };
  }

  function matchesShortcut(ev, parsed) {
    if (!parsed || !ev) return false;
    if (Boolean(ev.altKey) !== parsed.alt) return false;
    if (Boolean(ev.shiftKey) !== parsed.shift) return false;
    if (Boolean(ev.ctrlKey) !== parsed.ctrl) return false;
    if (Boolean(ev.metaKey) !== parsed.meta) return false;
    const code = String(ev.code || "").toLowerCase();
    const key = String(ev.key || "").toLowerCase();
    return code === parsed.key || key === parsed.key || `key${key}` === parsed.key;
  }

  function resolveNativeErrorMessage(code, explicitMessage) {
    const cleanCode = String(code || "unknown").trim() || "unknown";
    if (cleanCode === "aborted") return "";
    if (explicitMessage && typeof explicitMessage === "string" && explicitMessage.trim()) {
      return explicitMessage.trim();
    }
    if (Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, cleanCode)) {
      return ERROR_MESSAGES[cleanCode];
    }
    return `语音听写出错：${cleanCode}`;
  }

  function resolveWebSpeechErrorMessage(code, rawMessage) {
    const cleanCode = String(code || "unknown").trim() || "unknown";
    if (cleanCode === "aborted") return "";
    if (
      isLegacyNativeDesktopHost() &&
      (cleanCode === "service-not-allowed" || cleanCode === "not-allowed")
    ) {
      return OUTDATED_NATIVE_APP_MSG;
    }
    if (Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, cleanCode)) {
      return ERROR_MESSAGES[cleanCode];
    }
    if (rawMessage && typeof rawMessage === "string" && rawMessage.trim()) {
      return `语音听写出错：${rawMessage.trim()}`;
    }
    return `语音听写出错：${cleanCode}`;
  }

  function attach(buttonEl, textareaEl, options = {}) {
    if (!buttonEl || !textareaEl) {
      return {
        start() {
          return false;
        },
        stop() {},
        toggle() {
          return false;
        },
        isListening: () => false,
        isSupported: () => false,
        setLang() {},
        destroy() {},
      };
    }

    ensureNativeEventListener();

    // Stop any orphaned active dictation whose DOM was replaced (e.g. chat switched)
    if (activeController && typeof activeController._isDetached === "function" && activeController._isDetached()) {
      try {
        activeController.stop();
      } catch {}
    }

    // Re-attaching on the same button cleanly tears down previous controller
    if (buttonEl.__workbenchVoiceController) {
      try {
        buttonEl.__workbenchVoiceController.destroy();
      } catch {}
    }

    ensureButtonVisuals(buttonEl);

    let currentLang = String(options.lang || "zh-CN").trim() || "zh-CN";
    let effectiveLang = currentLang;
    const continuous = options.continuous !== false;
    const interimResults = options.interimResults !== false;
    const shortcutSpec = parseShortcutSpec(options.shortcut !== undefined ? options.shortcut : "Alt+Shift+KeyV");
    const shortcutLabel = String(options.shortcutLabel || DEFAULT_SHORTCUT_LABEL);
    const onTranscript = typeof options.onTranscript === "function" ? options.onTranscript : null;
    const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
    const onError = typeof options.onError === "function" ? options.onError : null;
    const showToast = typeof options.showToast === "function" ? options.showToast : null;

    let recognition = null;
    let nativeSessionId = null;
    let listening = false;
    let destroyed = false;
    let beforeText = "";
    let afterText = "";
    let lastRenderedValue = "";
    let lastFinalText = "";
    let livePillEl = null;

    function isDetached() {
      return destroyed || textareaEl.isConnected === false || buttonEl.isConnected === false;
    }

    function isInside(containerEl) {
      if (!containerEl) return false;
      if (containerEl === buttonEl || containerEl === textareaEl) return true;
      if (typeof containerEl.contains === "function") {
        try {
          if (containerEl.contains(buttonEl) || containerEl.contains(textareaEl)) return true;
        } catch {}
      }
      return false;
    }

    function syncButtonSupportState() {
      const supported = isSupported();
      if (!supported) {
        buttonEl.classList.add("is-unsupported");
        buttonEl.setAttribute("aria-disabled", "true");
        buttonEl.title = UNSUPPORTED_TOOLTIP;
      } else {
        buttonEl.classList.remove("is-unsupported");
        buttonEl.removeAttribute("aria-disabled");
        buttonEl.title = listening
          ? `正在语音听写 (${effectiveLang || currentLang}) · 点击或按 ${shortcutLabel} 结束`
          : `语音听写 (${shortcutLabel})`;
      }
      return supported;
    }

    function emitState(stateName, extra = {}) {
      buttonEl.classList.toggle("is-listening", listening);
      buttonEl.setAttribute("aria-pressed", listening ? "true" : "false");
      syncButtonSupportState();
      if (onStateChange) {
        try {
          onStateChange({ state: stateName, listening, lang: effectiveLang || currentLang, ...extra });
        } catch {}
      }
    }

    function reportError(code, msg, isError = true) {
      const cleanCode = String(code || "unknown");
      const text = typeof msg === "string" ? msg.trim() : "";
      if (text) {
        showToast?.(text, Boolean(isError));
        onError?.({ code: cleanCode, message: text });
      }
    }

    function updateLivePill(text) {
      if (!listening || !text) {
        if (livePillEl && livePillEl.parentNode) {
          livePillEl.parentNode.removeChild(livePillEl);
        }
        livePillEl = null;
        return;
      }
      if (!livePillEl && typeof document !== "undefined") {
        livePillEl = document.createElement("div");
        livePillEl.className = "voice-live-pill";
        livePillEl.setAttribute("role", "status");
        livePillEl.setAttribute("aria-live", "polite");
        const anchorParent = buttonEl.offsetParent || buttonEl.parentElement;
        if (anchorParent) {
          anchorParent.appendChild(livePillEl);
        }
      }
      if (livePillEl) {
        livePillEl.textContent = text;
      }
    }

    function captureCursorAnchor() {
      const val = String(textareaEl.value || "");
      const start =
        typeof textareaEl.selectionStart === "number" ? textareaEl.selectionStart : val.length;
      const end =
        typeof textareaEl.selectionEnd === "number" ? textareaEl.selectionEnd : start;
      beforeText = val.slice(0, start);
      afterText = val.slice(end);
      lastRenderedValue = val;
      lastFinalText = "";
    }

    function applyTranscriptToTextarea(finalText, interimText) {
      if (destroyed) return;
      // If user manually edited textarea outside dictation, re-anchor at current cursor
      if (textareaEl.value !== lastRenderedValue) {
        captureCursorAnchor();
      }

      const combinedRaw = `${finalText}${interimText}`;
      const prefixSpace = needsSpaceBetween(beforeText, combinedRaw) ? " " : "";
      const suffixSpace = needsSpaceBetween(combinedRaw, afterText) ? " " : "";
      const inserted = combinedRaw ? `${prefixSpace}${combinedRaw}${suffixSpace}` : "";
      const nextVal = `${beforeText}${inserted}${afterText}`;
      const nextCursor = beforeText.length + prefixSpace.length + combinedRaw.length;

      textareaEl.value = nextVal;
      lastRenderedValue = nextVal;
      try {
        textareaEl.setSelectionRange(nextCursor, nextCursor);
      } catch {}
      dispatchInputEvent(textareaEl);

      if (interimText) {
        updateLivePill(`听写中：${interimText.slice(-36)}`);
      } else {
        updateLivePill("");
      }
    }

    function notifyTranscriptCallbacks(finalStr, interimStr, explicitFinal = null) {
      const isFinalDelta = finalStr !== lastFinalText;
      lastFinalText = finalStr;
      if (onTranscript) {
        try {
          onTranscript({
            finalText: finalStr,
            interimText: interimStr,
            text: `${finalStr}${interimStr}`,
            isFinal: explicitFinal !== null ? Boolean(explicitFinal) : isFinalDelta && !interimStr,
          });
        } catch {}
      }
    }

    function stop() {
      if (!listening && !recognition && !nativeSessionId) return;
      const rec = recognition;
      const sid = nativeSessionId;
      listening = false;
      recognition = null;
      nativeSessionId = null;
      effectiveLang = currentLang;
      if (activeController === controller) activeController = null;
      updateLivePill("");

      if (sid) {
        postNativeDesktop({ type: "voiceStop", sessionId: sid });
      }
      if (rec) {
        try {
          rec.onstart = null;
          rec.onresult = null;
          rec.onerror = null;
          rec.onend = null;
          rec.stop();
        } catch {}
      }
      emitState("idle");
    }

    function handleNativeVoiceEvent(ev) {
      if (!ev || typeof ev !== "object") return false;
      const sid = String(ev.sessionId || "");
      if (!nativeSessionId || (sid && sid !== nativeSessionId)) {
        return false;
      }
      if (isDetached()) {
        stop();
        return true;
      }

      const evType = String(ev.type || "");
      if (evType === "voiceState") {
        const nextState = String(ev.state || "");
        const reportedLang = typeof ev.lang === "string" && ev.lang.trim() ? ev.lang.trim() : "";
        if (nextState === "listening") {
          listening = true;
          if (reportedLang) effectiveLang = reportedLang;
          activeController = controller;
          emitState("listening", { onDevice: Boolean(ev.onDevice), lang: effectiveLang, transport: "native" });
        } else if (nextState === "idle") {
          listening = false;
          nativeSessionId = null;
          effectiveLang = currentLang;
          if (activeController === controller) activeController = null;
          updateLivePill("");
          emitState("idle", { transport: "native" });
        }
        return true;
      }

      if (evType === "voiceTranscript") {
        const transcript = String(ev.transcript || "");
        const isFinal = Boolean(ev.isFinal);
        const finalStr = isFinal ? transcript : "";
        const interimStr = isFinal ? "" : transcript;
        applyTranscriptToTextarea(finalStr, interimStr);
        notifyTranscriptCallbacks(finalStr, interimStr, isFinal);
        return true;
      }

      if (evType === "voiceEnd") {
        listening = false;
        nativeSessionId = null;
        effectiveLang = currentLang;
        if (activeController === controller) activeController = null;
        updateLivePill("");
        emitState("idle", { reason: String(ev.reason || "ended"), transport: "native" });
        return true;
      }

      if (evType === "voiceError") {
        const code = String(ev.code || "unknown");
        const msg = resolveNativeErrorMessage(code, ev.message);
        listening = false;
        nativeSessionId = null;
        effectiveLang = currentLang;
        if (activeController === controller) activeController = null;
        updateLivePill("");
        if (msg) {
          reportError(code, msg, code !== "no-speech");
        }
        emitState(code === "aborted" ? "idle" : "error", { error: msg, code, transport: "native" });
        return true;
      }

      return false;
    }

    function startNative() {
      const sid = nextNativeSessionId();
      captureCursorAnchor();
      try {
        textareaEl.focus();
      } catch {}

      nativeSessionId = sid;
      listening = true;
      activeController = controller;
      emitState("starting", { transport: "native" });

      const posted = postNativeDesktop({
        type: "voiceStart",
        sessionId: sid,
        lang: currentLang,
        interimResults,
      });
      if (!posted) {
        listening = false;
        nativeSessionId = null;
        if (activeController === controller) activeController = null;
        const msg = "无法连接 macOS 原生语音识别服务，请重试";
        reportError("start_failed", msg, true);
        emitState("error", { error: msg, code: "start_failed", transport: "native" });
        return false;
      }
      return true;
    }

    function startWebSpeech() {
      if (typeof window !== "undefined" && window.isSecureContext === false) {
        const msg = ERROR_MESSAGES["insecure-context"];
        reportError("insecure-context", msg, true);
        emitState("error", { error: msg, code: "insecure-context", transport: "web-speech" });
        return false;
      }

      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        reportError("unsupported", UNSUPPORTED_TOOLTIP, true);
        emitState("unsupported", { error: UNSUPPORTED_TOOLTIP });
        return false;
      }

      captureCursorAnchor();
      try {
        textareaEl.focus();
      } catch {}

      const rec = new Ctor();
      rec.lang = currentLang;
      rec.continuous = continuous;
      rec.interimResults = interimResults;
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        if (recognition !== rec) return;
        if (isDetached()) {
          stop();
          return;
        }
        listening = true;
        activeController = controller;
        emitState("listening", { transport: "web-speech" });
      };

      rec.onresult = (ev) => {
        if (recognition !== rec) return;
        if (isDetached()) {
          stop();
          return;
        }
        let finalStr = "";
        let interimStr = "";
        const results = ev && ev.results;
        if (results && typeof results.length === "number") {
          for (let i = 0; i < results.length; i++) {
            const res = results[i];
            const transcript = String((res && res[0] && res[0].transcript) || "");
            if (!transcript) continue;
            if (res.isFinal) {
              finalStr += transcript;
            } else {
              interimStr += transcript;
            }
          }
        }
        applyTranscriptToTextarea(finalStr, interimStr);
        notifyTranscriptCallbacks(finalStr, interimStr);
      };

      rec.onerror = (ev) => {
        if (recognition !== rec) return;
        const detached = isDetached();
        const code = String((ev && ev.error) || "unknown");
        const msg = resolveWebSpeechErrorMessage(code, ev && ev.message);
        listening = false;
        recognition = null;
        effectiveLang = currentLang;
        if (activeController === controller) activeController = null;
        updateLivePill("");
        try {
          rec.onstart = null;
          rec.onresult = null;
          rec.onerror = null;
          rec.onend = null;
          if (typeof rec.abort === "function") rec.abort();
        } catch {}
        if (detached) {
          emitState("idle", { transport: "web-speech" });
          return;
        }
        if (msg) {
          reportError(code, msg, code !== "no-speech");
        }
        emitState(code === "aborted" ? "idle" : "error", { error: msg, code, transport: "web-speech" });
      };

      rec.onend = () => {
        if (recognition !== rec) return;
        listening = false;
        recognition = null;
        effectiveLang = currentLang;
        if (activeController === controller) activeController = null;
        updateLivePill("");
        emitState("idle", { transport: "web-speech" });
      };

      recognition = rec;
      listening = true;
      activeController = controller;
      emitState("starting", { transport: "web-speech" });

      try {
        rec.start();
        return true;
      } catch (err) {
        listening = false;
        recognition = null;
        if (activeController === controller) activeController = null;
        const detail = (err && err.message) || String(err || "unknown");
        const msg = `无法启动语音听写：${detail}`;
        reportError("start_failed", msg, true);
        emitState("error", { error: msg, code: "start_failed", transport: "web-speech" });
        return false;
      }
    }

    function start() {
      if (destroyed) return false;
      const mode = getMode();
      if (mode === "unsupported") {
        reportError("unsupported", UNSUPPORTED_TOOLTIP, true);
        emitState("unsupported", { error: UNSUPPORTED_TOOLTIP });
        return false;
      }
      if (listening) return true;

      if (activeController && activeController !== controller) {
        try {
          activeController.stop();
        } catch {}
      }

      if (mode === "native") {
        return startNative();
      }
      return startWebSpeech();
    }

    function toggle() {
      if (listening) {
        stop();
        return false;
      }
      return start();
    }

    function onButtonClick(ev) {
      ev.preventDefault();
      toggle();
    }

    function onKeydown(ev) {
      if (matchesShortcut(ev, shortcutSpec)) {
        ev.preventDefault();
        ev.stopPropagation();
        toggle();
      }
    }

    syncButtonSupportState();
    buttonEl.setAttribute("aria-pressed", "false");

    buttonEl.addEventListener("click", onButtonClick);
    textareaEl.addEventListener("keydown", onKeydown);

    const controller = {
      start,
      stop,
      toggle,
      isListening: () => listening,
      isSupported: () => isSupported(),
      getMode,
      _isDetached: isDetached,
      _isInside: isInside,
      _handleNativeEvent: handleNativeVoiceEvent,
      setLang(nextLang) {
        const cleaned = String(nextLang || "").trim();
        if (cleaned) {
          currentLang = cleaned;
          effectiveLang = cleaned;
        }
        if (listening) {
          stop();
          start();
        }
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        stop();
        buttonEl.removeEventListener("click", onButtonClick);
        textareaEl.removeEventListener("keydown", onKeydown);
        buttonEl.classList.remove("is-listening", "is-unsupported");
        if (buttonEl.__workbenchVoiceController === controller) {
          delete buttonEl.__workbenchVoiceController;
        }
      },
    };

    buttonEl.__workbenchVoiceController = controller;
    return controller;
  }

  const publicApi = {
    isSupported,
    getMode,
    hasNativeVoiceBridge,
    attach,
    stopActive,
    stopIfDetached,
    stopIfInside,
    handleNativeEvent,
    UNSUPPORTED_TOOLTIP,
    ERROR_MESSAGES,
  };

  if (typeof window !== "undefined") {
    window.WorkbenchVoiceInput = publicApi;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchVoiceInput = publicApi;
  }
})();
