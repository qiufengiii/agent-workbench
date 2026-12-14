/* ==========================================================================
   Agent Workbench — Voice Input (Web Speech API 语音听写)
   Zero-dependency Vanilla JS module exposed on window.WorkbenchVoiceInput
   ========================================================================== */

(function () {
  "use strict";

  const ERROR_MESSAGES = {
    "not-allowed": "麦克风或语音听写权限被拒绝，请在系统设置中授权",
    "service-not-allowed": "当前环境禁止语音识别服务，请改用 macOS 系统听写 (Fn×2)",
    "audio-capture": "未检测到可用麦克风设备",
    "no-speech": "未检测到语音输入，已自动结束",
    network: "语音识别网络服务暂时不可用",
    aborted: "",
    "language-not-supported": "当前浏览器不支持所选听写语言",
  };

  const UNSUPPORTED_TOOLTIP =
    "当前浏览器/WebView 不支持 Web Speech 语音听写（可在 Chrome / Safari 中使用，或使用 macOS 系统听写 Fn×2）";

  const DEFAULT_SHORTCUT_LABEL = "⌥⇧V";

  let activeController = null;

  function getSpeechRecognitionCtor() {
    if (typeof window === "undefined") return null;
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function isSupported() {
    return Boolean(getSpeechRecognitionCtor());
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
      indicator.innerHTML = '<span class="voice-rec-ripple"></span><span class="voice-rec-dot"></span>';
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

  function attach(buttonEl, textareaEl, options = {}) {
    if (!buttonEl || !textareaEl) {
      return {
        start() {},
        stop() {},
        toggle() {},
        isListening: () => false,
        setLang() {},
        destroy() {},
      };
    }

    // Re-attaching on the same button cleanly tears down previous controller
    if (buttonEl.__workbenchVoiceController) {
      try {
        buttonEl.__workbenchVoiceController.destroy();
      } catch {}
    }

    ensureButtonVisuals(buttonEl);

    const supported = isSupported();
    let currentLang = String(options.lang || "zh-CN").trim() || "zh-CN";
    const continuous = options.continuous !== false;
    const interimResults = options.interimResults !== false;
    const shortcutSpec = parseShortcutSpec(options.shortcut !== undefined ? options.shortcut : "Alt+Shift+KeyV");
    const shortcutLabel = String(options.shortcutLabel || DEFAULT_SHORTCUT_LABEL);
    const onTranscript = typeof options.onTranscript === "function" ? options.onTranscript : null;
    const onStateChange = typeof options.onStateChange === "function" ? options.onStateChange : null;
    const onError = typeof options.onError === "function" ? options.onError : null;
    const showToast = typeof options.showToast === "function" ? options.showToast : null;

    let recognition = null;
    let listening = false;
    let destroyed = false;
    let beforeText = "";
    let afterText = "";
    let lastRenderedValue = "";
    let lastFinalText = "";
    let livePillEl = null;

    function emitState(stateName, extra = {}) {
      buttonEl.classList.toggle("is-listening", listening);
      buttonEl.setAttribute("aria-pressed", listening ? "true" : "false");
      if (supported) {
        buttonEl.title = listening
          ? `正在语音听写 (${currentLang}) · 点击或按 ${shortcutLabel} 结束`
          : `语音听写 (${shortcutLabel})`;
      }
      if (onStateChange) {
        try {
          onStateChange({ state: stateName, listening, lang: currentLang, ...extra });
        } catch {}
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

    function stop() {
      if (!listening && !recognition) return;
      const rec = recognition;
      listening = false;
      recognition = null;
      if (activeController === controller) activeController = null;
      updateLivePill("");
      if (rec) {
        try {
          rec.onresult = null;
          rec.onerror = null;
          rec.onend = null;
          rec.stop();
        } catch {}
      }
      emitState("idle");
    }

    function start() {
      if (destroyed) return false;
      if (!supported) {
        showToast?.(UNSUPPORTED_TOOLTIP, true);
        emitState("unsupported", { error: UNSUPPORTED_TOOLTIP });
        return false;
      }
      if (listening) return true;

      if (activeController && activeController !== controller) {
        try {
          activeController.stop();
        } catch {}
      }

      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) return false;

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
        if (destroyed || recognition !== rec) return;
        listening = true;
        activeController = controller;
        emitState("listening");
      };

      rec.onresult = (ev) => {
        if (destroyed || recognition !== rec) return;
        let finalStr = "";
        let interimStr = "";
        const results = ev?.results;
        if (results && typeof results.length === "number") {
          for (let i = 0; i < results.length; i++) {
            const res = results[i];
            const transcript = String(res?.[0]?.transcript || "");
            if (!transcript) continue;
            if (res.isFinal) {
              finalStr += transcript;
            } else {
              interimStr += transcript;
            }
          }
        }
        applyTranscriptToTextarea(finalStr, interimStr);
        const isFinalDelta = finalStr !== lastFinalText;
        lastFinalText = finalStr;
        if (onTranscript) {
          try {
            onTranscript({
              finalText: finalStr,
              interimText: interimStr,
              text: `${finalStr}${interimStr}`,
              isFinal: isFinalDelta && !interimStr,
            });
          } catch {}
        }
      };

      rec.onerror = (ev) => {
        if (destroyed || recognition !== rec) return;
        const code = String(ev?.error || "unknown");
        const msg = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code)
          ? ERROR_MESSAGES[code]
          : `语音听写出错：${code}`;
        listening = false;
        recognition = null;
        if (activeController === controller) activeController = null;
        updateLivePill("");
        if (msg) {
          showToast?.(msg, code !== "no-speech");
          onError?.({ code, message: msg });
        }
        emitState(code === "aborted" ? "idle" : "error", { error: msg, code });
      };

      rec.onend = () => {
        if (recognition !== rec) return;
        listening = false;
        recognition = null;
        if (activeController === controller) activeController = null;
        updateLivePill("");
        emitState("idle");
      };

      recognition = rec;
      listening = true;
      activeController = controller;
      emitState("starting");

      try {
        rec.start();
        return true;
      } catch (err) {
        listening = false;
        recognition = null;
        if (activeController === controller) activeController = null;
        const msg = `无法启动语音听写：${err?.message || err}`;
        showToast?.(msg, true);
        onError?.({ code: "start_failed", message: msg });
        emitState("error", { error: msg });
        return false;
      }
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

    if (!supported) {
      buttonEl.classList.add("is-unsupported");
      buttonEl.setAttribute("aria-disabled", "true");
      buttonEl.title = UNSUPPORTED_TOOLTIP;
    } else {
      buttonEl.classList.remove("is-unsupported");
      buttonEl.removeAttribute("aria-disabled");
      buttonEl.title = `语音听写 (${shortcutLabel})`;
    }
    buttonEl.setAttribute("aria-pressed", "false");

    buttonEl.addEventListener("click", onButtonClick);
    textareaEl.addEventListener("keydown", onKeydown);

    const controller = {
      start,
      stop,
      toggle,
      isListening: () => listening,
      isSupported: () => supported,
      setLang(nextLang) {
        const cleaned = String(nextLang || "").trim();
        if (cleaned) currentLang = cleaned;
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
    attach,
    UNSUPPORTED_TOOLTIP,
  };

  if (typeof window !== "undefined") {
    window.WorkbenchVoiceInput = publicApi;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchVoiceInput = publicApi;
  }
})();
