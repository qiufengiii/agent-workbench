/* ==========================================================================
   Agent Workbench — Voice Input (macOS Native Speech Bridge + Web Speech API)
   Deterministic Dictation Session Range State Machine & Context-Aware Refiner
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

  const REFINE_MODES = ["auto", "fix", "prompt", "off"];
  const REFINE_MODE_LABELS = {
    auto: "智能修复",
    fix: "仅纠错",
    prompt: "提示词增强",
    off: "关闭自动修复",
  };
  const REFINE_MODE_SHORT_LABELS = {
    auto: "智能",
    fix: "纠错",
    prompt: "提示词",
    off: "关闭",
  };
  const REFINE_RESULT_LABELS = {
    auto: "已结合上下文修复",
    fix: "已智能纠错",
    prompt: "已优化提示词",
  };
  const REFINE_STORAGE_KEY = "workbench_voice_refine_mode";
  const DEFAULT_REFINE_TIMEOUT_MS = 22000;
  const MAX_CLOSED_SESSIONS = 32;

  const TRAILING_PUNCT_RE = /[\s,，。\.!！?？;；:：、…~～]+$/g;
  const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/;
  const HAS_CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

  let activeController = null;
  let nativeSessionSeq = 0;
  let sessionTokenSeq = 0;
  let refineJobSeq = 0;
  let nativeListenerInstalled = false;
  const attachedControllers = new Set();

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

  function didUseRefineContext(raw) {
    if (typeof raw === "boolean") return raw;
    if (raw && typeof raw === "object") {
      return Boolean(
        raw.hasChatContext ||
          raw.hasDraftContext ||
          (typeof raw.workspaceName === "string" && raw.workspaceName.trim()) ||
          Number(raw.messageCount) > 0,
      );
    }
    return false;
  }

  function normalizeRefineMode(raw, fallback = "") {
    const val = String(raw || "").trim().toLowerCase();
    if (REFINE_MODES.includes(val)) return val;
    return fallback;
  }

  function getLocalStorageSafe() {
    try {
      if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
      if (typeof localStorage !== "undefined" && localStorage) return localStorage;
    } catch {}
    return null;
  }

  let fallbackStoredRefineMode = "";

  function readStoredRefineMode() {
    try {
      const ls = getLocalStorageSafe();
      if (ls && typeof ls.getItem === "function") {
        return normalizeRefineMode(ls.getItem(REFINE_STORAGE_KEY), "");
      }
    } catch {}
    return fallbackStoredRefineMode;
  }

  function writeStoredRefineMode(mode) {
    const clean = normalizeRefineMode(mode, "");
    try {
      const ls = getLocalStorageSafe();
      if (ls) {
        if (clean && typeof ls.setItem === "function") {
          ls.setItem(REFINE_STORAGE_KEY, clean);
        } else if (!clean && typeof ls.removeItem === "function") {
          ls.removeItem(REFINE_STORAGE_KEY);
        }
        return clean;
      }
    } catch {}
    fallbackStoredRefineMode = clean;
    return clean;
  }

  function syncUi() {
    for (const ctrl of [...attachedControllers]) {
      try {
        ctrl._syncUi?.();
      } catch {}
    }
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
    window.addEventListener("pagehide", () => {
      stopActive();
      for (const ctrl of [...attachedControllers]) {
        try {
          ctrl.cancelRefine?.("pagehide");
        } catch {}
      }
    });
  }

  function stopActive() {
    if (activeController && typeof activeController.stop === "function") {
      try {
        activeController.stop({ triggerRefine: false, cancelRefine: true });
        return true;
      } catch {}
    }
    return false;
  }

  function abortRefineIfDetached() {
    let abortedAny = false;
    for (const ctrl of [...attachedControllers]) {
      if (typeof ctrl._isDetached === "function" && ctrl._isDetached()) {
        try {
          if (ctrl.cancelRefine?.("detached")) abortedAny = true;
        } catch {}
        try {
          ctrl.destroy?.();
        } catch {}
        attachedControllers.delete(ctrl);
      }
    }
    return abortedAny;
  }

  function abortRefineInside(containerEl) {
    let abortedAny = false;
    for (const ctrl of [...attachedControllers]) {
      const detached = typeof ctrl._isDetached === "function" && ctrl._isDetached();
      const inside = Boolean(containerEl && typeof ctrl._isInside === "function" && ctrl._isInside(containerEl));
      if (detached || inside) {
        try {
          if (ctrl.cancelRefine?.(detached ? "detached" : "container-replaced")) {
            abortedAny = true;
          }
        } catch {}
        if (detached) {
          try {
            ctrl.destroy?.();
          } catch {}
          attachedControllers.delete(ctrl);
        }
      }
    }
    return abortedAny;
  }

  function stopIfDetached() {
    let stopped = false;
    if (
      activeController &&
      typeof activeController._isDetached === "function" &&
      activeController._isDetached()
    ) {
      stopped = stopActive();
    }
    abortRefineIfDetached();
    return stopped;
  }

  function stopIfInside(containerEl) {
    let stopped = false;
    if (activeController) {
      if (typeof activeController._isDetached === "function" && activeController._isDetached()) {
        stopped = stopActive();
      } else if (
        containerEl &&
        typeof activeController._isInside === "function" &&
        activeController._isInside(containerEl)
      ) {
        stopped = stopActive();
      }
    }
    abortRefineInside(containerEl);
    return stopped;
  }

  function needsSpaceBetween(left, right) {
    if (!left || !right) return false;
    const last = left[left.length - 1];
    const first = right[0];
    return ASCII_WORD_CHAR_RE.test(last) && ASCII_WORD_CHAR_RE.test(first);
  }

  function stripTrailingPunct(text) {
    return String(text || "").replace(TRAILING_PUNCT_RE, "");
  }

  function normalizeLineEndings(text) {
    return String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  }

  function isValidSuffixPrefixOverlap(a, b, k) {
    if (k < 2 || k > a.length || k > b.length) return false;
    const overlap = a.slice(-k);
    if (!overlap.trim() || overlap.trim().length < 2) return false;
    if (HAS_CJK_RE.test(overlap)) return true;
    const charBefore = a.length > k ? a[a.length - k - 1] : "";
    const charAfter = b.length > k ? b[k] : "";
    if (ASCII_WORD_CHAR_RE.test(charBefore) || ASCII_WORD_CHAR_RE.test(charAfter)) {
      return false;
    }
    return true;
  }

  /**
   * Deterministically merges two ordered speech transcript segments while preventing
   * Safari/WebKit/Chrome cumulative duplication, stale prefix regressions, and boundary overlaps.
   */
  function mergeOverlappingTranscript(base, next, options = {}) {
    const aTrim = String(base || "").trim();
    const bTrim = String(next || "").trim();
    if (!aTrim) return bTrim;
    if (!bTrim) return aTrim;

    const aCore = stripTrailingPunct(aTrim);
    const bCore = stripTrailingPunct(bTrim);

    // 1. Exact duplicate or punctuation-only variant of the same utterance
    if (aTrim === bTrim) return aTrim;
    if (aCore && bCore && aCore === bCore) {
      return bTrim.length >= aTrim.length ? bTrim : aTrim;
    }

    // 2. Cumulative continuation: next starts with base (e.g. "你好" -> "你好世界", "你好，" -> "你好世界")
    if (bTrim.startsWith(aTrim)) {
      return bTrim;
    }
    if (aCore.length >= 2 && bTrim.startsWith(aCore)) {
      return bTrim;
    }

    // 3. Stale prefix regression or already-contained trailing duplicate
    if (options.allowPrefixShrinkGuard !== false) {
      if (aTrim.startsWith(bTrim)) {
        return aTrim;
      }
      if (bCore.length >= 2 && aCore.startsWith(bCore) && aTrim.length >= bTrim.length) {
        return aTrim;
      }
    }
    if (bTrim.length >= 2 && aTrim.endsWith(bTrim)) {
      return aTrim;
    }
    if (bCore.length >= 2 && aCore.endsWith(bCore)) {
      if (aTrim === aCore && bTrim.length > bCore.length) {
        return aTrim + bTrim.slice(bCore.length);
      }
      return aTrim;
    }

    // 4. Suffix-prefix overlap (e.g. "帮我看一下语音" + "一下语音重复问题" -> "帮我看一下语音重复问题")
    const maxK = Math.min(aTrim.length, bTrim.length);
    for (let k = maxK; k >= 2; k--) {
      if (aTrim.slice(-k) === bTrim.slice(0, k) && isValidSuffixPrefixOverlap(aTrim, bTrim, k)) {
        return aTrim + bTrim.slice(k);
      }
    }
    if (aCore && aCore !== aTrim) {
      const maxCoreK = Math.min(aCore.length, bTrim.length);
      for (let k = maxCoreK; k >= 2; k--) {
        if (aCore.slice(-k) === bTrim.slice(0, k) && isValidSuffixPrefixOverlap(aCore, bTrim, k)) {
          return aCore + bTrim.slice(k);
        }
      }
    }

    // 5. Distinct continuation
    const sep = needsSpaceBetween(aTrim, bTrim) ? " " : "";
    return `${aTrim}${sep}${bTrim}`;
  }

  /**
   * Extracts deduplicated final, interim, and authoritative combined transcript
   * from a Web Speech API SpeechRecognitionResultList.
   */
  function extractWebSpeechTranscript(results) {
    let finalText = "";
    let interimText = "";
    let lastRawFinal = "";
    let lastRawInterim = "";

    if (results && typeof results.length === "number") {
      for (let i = 0; i < results.length; i++) {
        const res = results[i];
        const raw = String((res && res[0] && res[0].transcript) || "");
        const trimmed = raw.trim();
        if (!trimmed) continue;
        if (res.isFinal) {
          if (trimmed === lastRawFinal) continue;
          lastRawFinal = trimmed;
          finalText = mergeOverlappingTranscript(finalText, trimmed);
        } else {
          if (trimmed === lastRawInterim) continue;
          lastRawInterim = trimmed;
          interimText = mergeOverlappingTranscript(interimText, trimmed);
        }
      }
    }

    if (!interimText) {
      return { finalText, interimText: "", combinedText: finalText };
    }
    if (!finalText) {
      return { finalText: "", interimText, combinedText: interimText };
    }

    const combinedText = mergeOverlappingTranscript(finalText, interimText);
    let interimDelta = "";
    if (combinedText === finalText) {
      interimDelta = "";
    } else if (combinedText.startsWith(finalText)) {
      interimDelta = combinedText.slice(finalText.length);
    } else {
      interimDelta = interimText;
    }
    return { finalText, interimText: interimDelta, combinedText };
  }

  function commonPrefixLength(a, b) {
    const len = Math.min(a.length, b.length);
    let i = 0;
    while (i < len && a[i] === b[i]) i += 1;
    return i;
  }

  function commonSuffixLength(a, b) {
    const len = Math.min(a.length, b.length);
    let i = 0;
    while (i < len && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
    return i;
  }

  function longestCommonSubstringLength(a, b) {
    if (!a || !b) return 0;
    const s1 = a.length > 96 ? a.slice(-96) : a;
    const s2 = b.length > 96 ? b.slice(0, 96) : b;
    let prev = new Array(s2.length + 1).fill(0);
    let best = 0;
    for (let i = 1; i <= s1.length; i += 1) {
      const curr = new Array(s2.length + 1).fill(0);
      for (let j = 1; j <= s2.length; j += 1) {
        if (s1[i - 1] === s2[j - 1]) {
          curr[j] = prev[j - 1] + 1;
          if (curr[j] > best) best = curr[j];
        }
      }
      prev = curr;
    }
    return best;
  }

  function positionalOverlapRatio(a, b) {
    const len = Math.min(a.length, b.length);
    if (len === 0) return 0;
    let same = 0;
    for (let i = 0; i < len; i += 1) {
      if (a[i] === b[i]) same += 1;
    }
    return same / len;
  }

  /**
   * Detects whether `nextRaw` is an in-place continuation or homophone revision of the same
   * utterance `prevRaw` (including 1-2 char head corrections like "给我发一下语音输入" -> "帮我发一下语音输入的问题"),
   * rather than a brand-new post-pause utterance.
   */
  function isSameUtteranceRevision(prevRaw, nextRaw) {
    const prev = String(prevRaw || "").trim();
    const next = String(nextRaw || "").trim();
    if (!prev || !next) return false;
    const a = stripTrailingPunct(prev) || prev;
    const b = stripTrailingPunct(next) || next;

    if (next.startsWith(prev) || prev.startsWith(next)) return true;
    if (a.length >= 2 && (next.startsWith(a) || b.startsWith(a) || b.includes(a))) return true;
    if (b.length >= 2 && a.includes(b)) return true;
    if (commonPrefixLength(a, b) >= 2) return true;

    // 1-2 char head homophone revision (e.g. "给我发一下语音输入" -> "帮我发一下语音输入的问题")
    if (a.length >= 3) {
      const tail1 = a.slice(1);
      if (tail1.length >= 3 && b.includes(tail1)) return true;
    }
    if (a.length >= 5) {
      const tail2 = a.slice(2);
      if (tail2.length >= 3 && b.includes(tail2)) return true;
    }

    const suffixLen = commonSuffixLength(a, b);
    const minLen = Math.min(a.length, b.length);
    if (suffixLen >= 3 || (minLen <= 4 && suffixLen >= 2)) return true;

    if (minLen >= 3) {
      const lcsLen = longestCommonSubstringLength(a, b);
      if (lcsLen >= 3 && lcsLen / a.length >= 0.5) return true;
    }

    if (b.length >= a.length && positionalOverlapRatio(a, b) >= 0.5) {
      return true;
    }
    return false;
  }

  function stripDiscardedEnginePrefix(fullRaw, discardedPrefix) {
    const full = String(fullRaw || "");
    const discarded = String(discardedPrefix || "");
    if (!discarded || !full) return full;
    if (full.startsWith(discarded)) {
      return full.slice(discarded.length).replace(/^\s+/, "");
    }
    const core = stripTrailingPunct(discarded);
    if (core.length >= 2 && full.startsWith(core)) {
      return full.slice(core.length).replace(/^[\s,，。\.!！?？;；:：、]+/, "");
    }
    return full;
  }

  function composeAnchoredValue(before, segment, after) {
    const cleanBefore = String(before || "");
    const cleanSegment = String(segment || "");
    const cleanAfter = String(after || "");
    if (!cleanSegment) {
      return {
        fullValue: `${cleanBefore}${cleanAfter}`,
        inserted: "",
        prefixSpace: "",
        suffixSpace: "",
        writtenStart: cleanBefore.length,
        writtenEnd: cleanBefore.length,
        coreStart: cleanBefore.length,
        coreEnd: cleanBefore.length,
        cursor: cleanBefore.length,
      };
    }
    const prefixSpace = needsSpaceBetween(cleanBefore, cleanSegment) ? " " : "";
    const suffixSpace = needsSpaceBetween(cleanSegment, cleanAfter) ? " " : "";
    const inserted = `${prefixSpace}${cleanSegment}${suffixSpace}`;
    const fullValue = `${cleanBefore}${inserted}${cleanAfter}`;
    const writtenStart = cleanBefore.length;
    const writtenEnd = writtenStart + inserted.length;
    const coreStart = writtenStart + prefixSpace.length;
    const coreEnd = coreStart + cleanSegment.length;
    return {
      fullValue,
      inserted,
      prefixSpace,
      suffixSpace,
      writtenStart,
      writtenEnd,
      coreStart,
      coreEnd,
      cursor: coreEnd,
    };
  }

  function findNearestOccurrence(haystack, needle, targetIndex, maxRadius = 80) {
    if (!haystack || !needle) return -1;
    const windowStart = Math.max(0, targetIndex - maxRadius);
    const windowEnd = Math.min(haystack.length, targetIndex + needle.length + maxRadius);
    let bestIdx = -1;
    let bestDist = Infinity;
    let from = windowStart;
    while (from <= windowEnd) {
      const idx = haystack.indexOf(needle, from);
      if (idx < 0 || idx > windowEnd) break;
      const dist = Math.abs(idx - targetIndex);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
      from = idx + 1;
    }
    return bestIdx;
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
        isRefining: () => false,
        getRefineMode: () => "off",
        setRefineMode() {
          return "off";
        },
        refineCurrentDraft: async () => ({ ok: false, skipped: true }),
        cancelRefine: () => false,
        restoreRawText: () => false,
        applyRefinedText: () => false,
        toggleRefineVersion: () => null,
        getLastRefinePromise: () => null,
        setLang() {},
        destroy() {},
      };
    }

    ensureNativeEventListener();

    // Stop any orphaned active dictation whose DOM was replaced (e.g. chat switched)
    stopIfDetached();

    // Re-attaching on the same button or textarea cleanly tears down previous controller(s)
    if (buttonEl.__workbenchVoiceController) {
      try {
        buttonEl.__workbenchVoiceController.destroy();
      } catch {}
    }
    if (
      textareaEl.__workbenchVoiceController &&
      textareaEl.__workbenchVoiceController !== buttonEl.__workbenchVoiceController
    ) {
      try {
        textareaEl.__workbenchVoiceController.destroy();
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
    const onValueChange =
      typeof options.onValueChange === "function"
        ? options.onValueChange
        : typeof options.onRefineApplied === "function"
          ? options.onRefineApplied
          : null;
    const onRefineStateChange = typeof options.onRefineStateChange === "function" ? options.onRefineStateChange : null;
    const showToast = typeof options.showToast === "function" ? options.showToast : null;
    const getRefineConfig = typeof options.getRefineConfig === "function" ? options.getRefineConfig : null;
    const getRefineContext = typeof options.getRefineContext === "function" ? options.getRefineContext : null;
    const customRefineRequest = typeof options.refineRequest === "function" ? options.refineRequest : null;
    const customFetch = typeof options.fetch === "function" ? options.fetch : null;
    const refineEndpoint = String(options.refineEndpoint || "/api/voice/refine").trim() || "/api/voice/refine";
    const refineTimeoutMs =
      Number.isFinite(Number(options.refineTimeoutMs)) && Number(options.refineTimeoutMs) > 0
        ? Number(options.refineTimeoutMs)
        : DEFAULT_REFINE_TIMEOUT_MS;
    const refineHostEl = options.refineHostEl || options.refineBarEl || null;
    const manualRefineBtnEl = options.manualRefineBtnEl || options.refineButtonEl || null;
    const explicitAutoRefine = options.autoRefine;

    let recognition = null;
    let nativeSessionId = null;
    let listening = false;
    let destroyed = false;
    let isApplyingInternalValue = false;
    let dictationSession = null;
    let livePillEl = null;
    const closedNativeSessions = new Set();

    // Refine state
    const initialOptionMode = normalizeRefineMode(options.refineMode, "");
    let unlockedFromExplicitAutoFalse = false;
    let activeRefineJob = null;
    let lastRefinePromise = null;
    let lastRefineUndoState = null;
    let refineBarEl = null;
    let refineModeBtnEl = null;
    let refineBarHideTimer = null;

    function rememberClosedSession(sid) {
      const clean = String(sid || "").trim();
      if (!clean) return;
      closedNativeSessions.add(clean);
      if (closedNativeSessions.size > MAX_CLOSED_SESSIONS) {
        const first = closedNativeSessions.values().next().value;
        if (first) closedNativeSessions.delete(first);
      }
    }

    function isDetached() {
      return destroyed || textareaEl.isConnected === false || buttonEl.isConnected === false;
    }

    function isInside(containerEl) {
      if (!containerEl) return false;
      if (containerEl === buttonEl || containerEl === textareaEl) return true;
      if (refineHostEl && containerEl === refineHostEl) return true;
      if (typeof containerEl.contains === "function") {
        try {
          if (containerEl.contains(buttonEl) || containerEl.contains(textareaEl)) return true;
          if (refineHostEl && containerEl.contains(refineHostEl)) return true;
        } catch {}
      }
      return false;
    }

    function resolveEffectiveRefineMode() {
      if (explicitAutoRefine === false && !unlockedFromExplicitAutoFalse) {
        return "off";
      }
      const stored = readStoredRefineMode();
      if (stored) return stored;
      if (initialOptionMode) return initialOptionMode;
      const cfg = getRefineConfig ? getRefineConfig() : null;
      if (cfg && typeof cfg === "object") {
        if (cfg.refineEnabled === false || cfg.enabled === false) return "off";
        const cfgMode = normalizeRefineMode(cfg.refineMode || cfg.mode || cfg.defaultMode, "");
        if (cfgMode) return cfgMode;
      }
      return "auto";
    }

    function syncRefineBarModeButton() {
      if (!refineModeBtnEl || !refineBarEl) return;
      const curMode = resolveEffectiveRefineMode();
      refineModeBtnEl.textContent = `自动：${REFINE_MODE_SHORT_LABELS[curMode] || "智能"}`;
      refineModeBtnEl.title = `当前自动修复模式：${REFINE_MODE_LABELS[curMode] || "智能修复"}（点击切换）`;
    }

    function setRefineMode(nextMode) {
      const clean = normalizeRefineMode(nextMode, "");
      if (!clean) return resolveEffectiveRefineMode();
      if (explicitAutoRefine === false) {
        unlockedFromExplicitAutoFalse = true;
      }
      writeStoredRefineMode(clean);
      syncUi();
      return clean;
    }

    function syncManualRefineButtonState() {
      if (!manualRefineBtnEl) return;
      const hasText = Boolean(String(textareaEl.value || "").trim());
      const busy = Boolean(activeRefineJob);
      const shouldHide = !hasText || listening;
      manualRefineBtnEl.classList.toggle("hidden", shouldHide);
      manualRefineBtnEl.classList.toggle("is-refining", busy);
      manualRefineBtnEl.disabled = busy || listening;
      const mode = resolveEffectiveRefineMode();
      const effectiveManualMode = mode === "off" ? "auto" : mode;
      manualRefineBtnEl.title = busy
        ? "正在结合上下文优化…"
        : `结合上下文优化当前草稿（${REFINE_MODE_LABELS[effectiveManualMode] || "智能修复"}）`;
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
        const mode = resolveEffectiveRefineMode();
        const modeHint = mode === "off" ? "" : ` · 结束后${REFINE_MODE_LABELS[mode] || "智能修复"}`;
        buttonEl.title = listening
          ? `正在语音听写 (${effectiveLang || currentLang}) · 点击或按 ${shortcutLabel} 结束`
          : `语音听写 (${shortcutLabel})${modeHint}`;
      }
      return supported;
    }

    function emitState(stateName, extra = {}) {
      buttonEl.classList.toggle("is-listening", listening);
      buttonEl.setAttribute("aria-pressed", listening ? "true" : "false");
      syncButtonSupportState();
      syncManualRefineButtonState();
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

    function clearRefineBarTimer() {
      if (refineBarHideTimer) {
        clearTimeout(refineBarHideTimer);
        refineBarHideTimer = null;
      }
    }

    function hideRefineBar() {
      clearRefineBarTimer();
      if (refineBarEl && refineBarEl.parentNode) {
        refineBarEl.parentNode.removeChild(refineBarEl);
      }
      refineBarEl = null;
      refineModeBtnEl = null;
      if (refineHostEl) {
        refineHostEl.classList.add("hidden");
      }
    }

    function cycleRefineModeFromBar() {
      const cur = resolveEffectiveRefineMode();
      const idx = REFINE_MODES.indexOf(cur);
      const next = REFINE_MODES[(idx + 1) % REFINE_MODES.length];
      setRefineMode(next);
      return next;
    }

    function renderRefineBar(kind, info = {}) {
      clearRefineBarTimer();
      if (destroyed || isDetached() || typeof document === "undefined") {
        hideRefineBar();
        return;
      }
      const mountParent = refineHostEl || buttonEl.offsetParent || buttonEl.parentElement;
      if (!mountParent) return;

      if (refineBarEl && refineBarEl.parentNode) {
        refineBarEl.parentNode.removeChild(refineBarEl);
      }
      refineModeBtnEl = null;

      const bar = document.createElement("div");
      bar.className = `voice-refine-bar is-${kind}`;
      bar.setAttribute("role", "status");
      bar.setAttribute("aria-live", "polite");
      bar.setAttribute("data-voice-refine-state", kind);

      const left = document.createElement("div");
      left.className = "voice-refine-left";

      const dot = document.createElement("span");
      dot.className = kind === "refining" ? "voice-refine-dot is-busy" : "voice-refine-dot";
      dot.setAttribute("aria-hidden", "true");
      left.appendChild(dot);

      const labelEl = document.createElement("span");
      labelEl.className = "voice-refine-text";
      labelEl.textContent = String(info.text || "");
      left.appendChild(labelEl);

      bar.appendChild(left);

      const actions = document.createElement("div");
      actions.className = "voice-refine-actions";

      if (kind === "refining") {
        const skipBtn = document.createElement("button");
        skipBtn.type = "button";
        skipBtn.className = "voice-refine-action";
        skipBtn.setAttribute("data-voice-refine-skip", "1");
        skipBtn.textContent = "跳过";
        skipBtn.addEventListener("click", (ev) => {
          ev?.preventDefault?.();
          cancelRefine("user-skipped");
        });
        actions.appendChild(skipBtn);
      } else {
        if (kind === "refined" || kind === "restored") {
          const toggleBtn = document.createElement("button");
          toggleBtn.type = "button";
          toggleBtn.className = "voice-refine-action is-primary";
          toggleBtn.setAttribute("data-voice-refine-toggle", "1");
          toggleBtn.textContent = kind === "refined" ? "恢复原文" : "切换优化版";
          toggleBtn.addEventListener("click", (ev) => {
            ev?.preventDefault?.();
            toggleRefineVersion();
          });
          actions.appendChild(toggleBtn);
        }

        const modeBtn = document.createElement("button");
        modeBtn.type = "button";
        modeBtn.className = "voice-refine-action is-mode";
        modeBtn.setAttribute("data-voice-refine-mode", "1");
        const curMode = resolveEffectiveRefineMode();
        modeBtn.textContent = `自动：${REFINE_MODE_SHORT_LABELS[curMode] || "智能"}`;
        modeBtn.title = `当前自动修复模式：${REFINE_MODE_LABELS[curMode] || "智能修复"}（点击切换）`;
        modeBtn.addEventListener("click", (ev) => {
          ev?.preventDefault?.();
          const nextMode = cycleRefineModeFromBar();
          labelEl.textContent =
            nextMode === "off"
              ? "已关闭录音后自动修复（仍可手动点击优化）"
              : `录音后自动修复模式：${REFINE_MODE_LABELS[nextMode]}`;
        });
        refineModeBtnEl = modeBtn;
        actions.appendChild(modeBtn);

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "voice-refine-dismiss";
        closeBtn.setAttribute("data-voice-refine-close", "1");
        closeBtn.setAttribute("aria-label", "关闭提示");
        closeBtn.title = "关闭";
        closeBtn.textContent = "×";
        closeBtn.addEventListener("click", (ev) => {
          ev?.preventDefault?.();
          lastRefineUndoState = null;
          hideRefineBar();
        });
        actions.appendChild(closeBtn);
      }

      bar.appendChild(actions);
      mountParent.appendChild(bar);
      refineBarEl = bar;
      if (refineHostEl) {
        refineHostEl.classList.remove("hidden");
      }

      if (info.autoHideMs && Number(info.autoHideMs) > 0) {
        refineBarHideTimer = setTimeout(() => {
          refineBarHideTimer = null;
          if (refineBarEl === bar && !activeRefineJob) {
            hideRefineBar();
          }
        }, Number(info.autoHideMs));
      }
    }

    function notifyValueSynchronized(meta = {}) {
      syncManualRefineButtonState();
      if (onValueChange) {
        try {
          onValueChange({ value: String(textareaEl.value || ""), ...meta });
        } catch {}
      }
    }

    function writeTextareaValueInternal(nextVal, cursorPos, { emitInput = true } = {}) {
      isApplyingInternalValue = true;
      try {
        textareaEl.value = nextVal;
        if (typeof cursorPos === "number") {
          try {
            textareaEl.setSelectionRange(cursorPos, cursorPos);
          } catch {}
        }
        if (emitInput) {
          dispatchInputEvent(textareaEl);
        }
      } finally {
        isApplyingInternalValue = false;
      }
    }

    function cancelRefine(reason = "cancelled") {
      const hadJob = Boolean(activeRefineJob);
      if (activeRefineJob) {
        const job = activeRefineJob;
        activeRefineJob = null;
        job.aborted = true;
        if (job.timeoutId) {
          clearTimeout(job.timeoutId);
          job.timeoutId = null;
        }
        try {
          job.abortController?.abort?.();
        } catch {}
      }
      if (hadJob || reason !== "user-skipped") {
        lastRefineUndoState = null;
      }
      hideRefineBar();
      syncManualRefineButtonState();
      if (hadJob && onRefineStateChange) {
        try {
          onRefineStateChange({ state: "cancelled", reason });
        } catch {}
      }
      return hadJob;
    }

    function createDictationSession(transport, sid = null) {
      const val = String(textareaEl.value || "");
      const rawStart =
        typeof textareaEl.selectionStart === "number" ? textareaEl.selectionStart : val.length;
      const rawEnd =
        typeof textareaEl.selectionEnd === "number" ? textareaEl.selectionEnd : rawStart;
      const start = Math.max(0, Math.min(val.length, rawStart));
      const end = Math.max(start, Math.min(val.length, rawEnd));
      const beforeText = val.slice(0, start);
      const afterText = val.slice(end);
      sessionTokenSeq += 1;
      return {
        token: sessionTokenSeq,
        transport,
        nativeSessionId: sid,
        active: true,
        stopped: false,
        beforeText,
        afterText,
        writtenStart: beforeText.length,
        writtenEnd: beforeText.length,
        coreStart: beforeText.length,
        coreEnd: beforeText.length,
        lastRenderedValue: val,
        lastInserted: "",
        committedText: "",
        activeUtteranceText: "",
        lastRawCombinedText: "",
        lastCombinedText: "",
        discardedPrefix: "",
        lastFinalText: "",
        lastSeq: 0,
      };
    }

    function reconcileSessionAnchor(session, incomingCombined, fullRawCombined) {
      const curVal = String(textareaEl.value || "");
      if (curVal === session.lastRenderedValue) {
        return incomingCombined;
      }

      // Case 1: Line-ending normalization only (\r\n -> \n)
      if (normalizeLineEndings(curVal) === normalizeLineEndings(session.lastRenderedValue)) {
        session.beforeText = normalizeLineEndings(session.beforeText);
        session.afterText = normalizeLineEndings(session.afterText);
        session.lastInserted = normalizeLineEndings(session.lastInserted);
        session.lastRenderedValue = curVal;
        return incomingCombined;
      }

      // Case 2: Suffix after our dictated span changed (e.g. trailing space or external append)
      if (session.lastInserted) {
        const expectedPrefix = session.beforeText + session.lastInserted;
        if (curVal.startsWith(expectedPrefix)) {
          session.afterText = curVal.slice(expectedPrefix.length);
          session.lastRenderedValue = curVal;
          return incomingCombined;
        }
      }

      // Case 3: Our previously written span is still intact near the original anchor
      // (e.g. prefix changed by draft sync/template/whitespace tweak without editing dictated text)
      const needle = session.lastInserted || session.lastCombinedText;
      if (needle) {
        const foundIdx = findNearestOccurrence(curVal, needle, session.writtenStart, 96);
        if (foundIdx >= 0) {
          session.beforeText = curVal.slice(0, foundIdx);
          session.afterText = curVal.slice(foundIdx + needle.length);
          session.writtenStart = foundIdx;
          session.writtenEnd = foundIdx + needle.length;
          session.lastRenderedValue = curVal;
          return incomingCombined;
        }
      }

      // Case 4: User cleared the textarea mid-dictation
      // Always advance discardedPrefix using unstripped cumulative `lastRawCombinedText` so
      // consecutive clears never overwrite earlier discarded history and backfill old text.
      if (!curVal) {
        session.beforeText = "";
        session.afterText = "";
        session.lastInserted = "";
        session.writtenStart = 0;
        session.writtenEnd = 0;
        session.lastRenderedValue = "";
        if (session.lastRawCombinedText) {
          session.discardedPrefix = session.lastRawCombinedText;
        } else if (session.lastCombinedText) {
          session.discardedPrefix = session.lastCombinedText;
        }
        return stripDiscardedEnginePrefix(fullRawCombined, session.discardedPrefix);
      }

      // Case 5: User manually edited inside the dictated span — re-anchor safely and advance
      // discardedPrefix with unstripped `lastRawCombinedText` so earlier words never re-appear.
      const rawStart =
        typeof textareaEl.selectionStart === "number" ? textareaEl.selectionStart : curVal.length;
      const rawEnd =
        typeof textareaEl.selectionEnd === "number" ? textareaEl.selectionEnd : rawStart;
      const start = Math.max(0, Math.min(curVal.length, rawStart));
      const end = Math.max(start, Math.min(curVal.length, rawEnd));
      session.beforeText = curVal.slice(0, start);
      session.afterText = curVal.slice(end);
      session.lastInserted = "";
      session.writtenStart = start;
      session.writtenEnd = start;
      session.lastRenderedValue = curVal;

      let delta = incomingCombined;
      const unstrippedWatermark = session.lastRawCombinedText || session.lastCombinedText;
      if (unstrippedWatermark) {
        const strippedFromRaw = stripDiscardedEnginePrefix(fullRawCombined, unstrippedWatermark);
        if (strippedFromRaw !== fullRawCombined) {
          session.discardedPrefix = unstrippedWatermark;
          delta = strippedFromRaw;
        }
      }
      if (delta && delta.length >= 2 && session.beforeText.endsWith(delta)) {
        delta = "";
      }
      return delta;
    }

    function applySessionTranscript(session, rawCombinedText, interimForPill = "") {
      if (destroyed || !session || !session.active || session.stopped) return false;

      const fullRawCombined = String(rawCombinedText || "");
      let combined = stripDiscardedEnginePrefix(fullRawCombined, session.discardedPrefix);

      combined = reconcileSessionAnchor(session, combined, fullRawCombined);
      session.lastRawCombinedText = fullRawCombined;

      const composed = composeAnchoredValue(session.beforeText, combined, session.afterText);
      const curVal = String(textareaEl.value || "");
      const didChange = composed.fullValue !== curVal || combined !== session.lastCombinedText;

      if (didChange) {
        session.lastRenderedValue = composed.fullValue;
        session.lastInserted = composed.inserted;
        session.lastCombinedText = combined;
        session.writtenStart = composed.writtenStart;
        session.writtenEnd = composed.writtenEnd;
        session.coreStart = composed.coreStart;
        session.coreEnd = composed.coreEnd;
        writeTextareaValueInternal(composed.fullValue, composed.cursor, { emitInput: true });
      } else {
        session.lastRenderedValue = curVal;
      }

      if (interimForPill) {
        updateLivePill(`听写中：${interimForPill.slice(-36)}`);
      } else {
        updateLivePill("");
      }

      syncManualRefineButtonState();
      return didChange;
    }

    function notifyTranscriptCallbacks(session, finalStr, interimStr, combinedStr, explicitFinal = null) {
      if (!session) return;
      const isFinalDelta = finalStr !== session.lastFinalText;
      session.lastFinalText = finalStr;
      if (onTranscript) {
        try {
          onTranscript({
            finalText: finalStr,
            interimText: interimStr,
            text: combinedStr,
            isFinal: explicitFinal !== null ? Boolean(explicitFinal) : isFinalDelta && !interimStr,
          });
        } catch {}
      }
    }

    async function performRefineRequest(payload, signal) {
      if (customRefineRequest) {
        return await customRefineRequest(payload, { signal });
      }
      const fetchFn =
        customFetch ||
        (typeof window !== "undefined" && typeof window.fetch === "function"
          ? window.fetch.bind(window)
          : typeof fetch === "function"
            ? fetch
            : null);
      if (!fetchFn) {
        return { ok: false, fallback: true, reason: "no_fetch" };
      }
      const resp = await fetchFn(refineEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "fetch",
        },
        body: JSON.stringify(payload),
        signal,
      });
      const data = resp && typeof resp.json === "function" ? await resp.json().catch(() => ({})) : {};
      if (!resp || resp.ok === false) {
        return {
          ok: false,
          fallback: true,
          reason: (data && (data.reason || data.error)) || `http_${resp ? resp.status : 0}`,
          ...(data && typeof data === "object" ? data : {}),
        };
      }
      return data;
    }

    function applyUndoableState(targetVersion) {
      const st = lastRefineUndoState;
      if (!st || destroyed || isDetached() || listening) return false;
      const curVal = String(textareaEl.value || "");
      const expectedCur = st.showing === "refined" ? st.refinedFullValue : st.rawFullValue;
      if (curVal !== expectedCur) {
        // User already edited after refine; never overwrite their edits
        lastRefineUndoState = null;
        hideRefineBar();
        return false;
      }

      const nextVal = targetVersion === "raw" ? st.rawFullValue : st.refinedFullValue;
      const nextCursor = targetVersion === "raw" ? st.rawCursor : st.refinedCursor;
      st.showing = targetVersion === "raw" ? "raw" : "refined";

      writeTextareaValueInternal(nextVal, nextCursor, { emitInput: true });
      notifyValueSynchronized({
        source: targetVersion === "raw" ? "voice-refine-restore" : "voice-refine-reapply",
      });

      if (st.showing === "raw") {
        renderRefineBar("restored", { text: "已恢复原始识别" });
      } else {
        const okLabel = REFINE_RESULT_LABELS[st.mode] || REFINE_RESULT_LABELS.auto;
        renderRefineBar("refined", { text: okLabel });
      }
      return true;
    }

    function restoreRawText() {
      return applyUndoableState("raw");
    }

    function applyRefinedText() {
      return applyUndoableState("refined");
    }

    function toggleRefineVersion() {
      if (!lastRefineUndoState) return null;
      const next = lastRefineUndoState.showing === "refined" ? "raw" : "refined";
      return applyUndoableState(next) ? next : null;
    }

    function runRefineJob({
      beforeText,
      rawSegment,
      afterText,
      expectedFullValue,
      rawCursor,
      mode,
      source = "dictation",
    }) {
      const cleanRaw = String(rawSegment || "").trim();
      if (!cleanRaw || destroyed || isDetached() || listening) {
        return null;
      }
      if (String(textareaEl.value || "") !== expectedFullValue) {
        return null;
      }

      cancelRefine("superseded");

      const abortController = typeof AbortController === "function" ? new AbortController() : null;
      refineJobSeq += 1;
      const job = {
        id: refineJobSeq,
        abortController,
        aborted: false,
        timeoutId: null,
        beforeText: String(beforeText || ""),
        rawSegment: cleanRaw,
        afterText: String(afterText || ""),
        expectedFullValue: String(expectedFullValue || ""),
        rawCursor: typeof rawCursor === "number" ? rawCursor : String(beforeText || "").length + cleanRaw.length,
        mode: normalizeRefineMode(mode, "auto"),
        source,
      };
      activeRefineJob = job;

      const cfg = getRefineConfig ? getRefineConfig() : null;
      const cfgTimeoutMs =
        cfg && Number.isFinite(Number(cfg.processTimeoutMs)) && Number(cfg.processTimeoutMs) > 0
          ? Number(cfg.processTimeoutMs) + 2000
          : 0;
      const effectiveTimeoutMs =
        Number.isFinite(Number(options.refineTimeoutMs)) && Number(options.refineTimeoutMs) > 0
          ? refineTimeoutMs
          : cfgTimeoutMs || refineTimeoutMs;
      if (abortController && effectiveTimeoutMs > 0) {
        job.timeoutId = setTimeout(() => {
          if (activeRefineJob === job && !job.aborted) {
            job.timedOut = true;
            try {
              abortController.abort();
            } catch {}
          }
        }, effectiveTimeoutMs);
      }

      syncManualRefineButtonState();
      renderRefineBar("refining", {
        text: source === "manual" ? "正在结合上下文优化草稿…" : "正在结合上下文修复语音…",
      });
      if (onRefineStateChange) {
        try {
          onRefineStateChange({ state: "refining", mode: job.mode, source });
        } catch {}
      }

      const ctx = (getRefineContext ? getRefineContext() : null) || {};
      const payload = {
        rawText: job.rawSegment,
        chatId: String(ctx.chatId || ""),
        beforeText: job.beforeText,
        afterText: job.afterText,
        cwd: String(ctx.cwd || ""),
        workspaceName: String(ctx.workspaceName || ""),
        lang: effectiveLang || currentLang || "zh-CN",
        mode: job.mode,
      };
      if (ctx.workspaceId) {
        payload.workspaceId = String(ctx.workspaceId);
      }
      if (source === "manual") {
        payload.force = true;
      }

      const p = (async () => {
        let res = null;
        try {
          res = await performRefineRequest(payload, abortController ? abortController.signal : undefined);
        } catch (err) {
          const isAbortErr = Boolean(
            job.aborted ||
              (err && (err.name === "AbortError" || err.code === "ABORT_ERR")),
          );
          if (isAbortErr && !job.timedOut) {
            return { ok: false, aborted: true };
          }
          res = {
            ok: false,
            fallback: true,
            reason: job.timedOut ? "timeout" : (err && err.message) || "network_error",
          };
        } finally {
          if (job.timeoutId) {
            clearTimeout(job.timeoutId);
            job.timeoutId = null;
          }
        }

        // Strict race guard: discard stale result if aborted, superseded, detached, listening, or user edited/cleared textarea
        if (
          job.aborted ||
          activeRefineJob !== job ||
          destroyed ||
          isDetached() ||
          listening ||
          String(textareaEl.value || "") !== job.expectedFullValue
        ) {
          if (activeRefineJob === job) {
            activeRefineJob = null;
            syncManualRefineButtonState();
          }
          return { ok: false, discarded: true };
        }

        activeRefineJob = null;
        syncManualRefineButtonState();

        const ok = Boolean(res && res.ok !== false);
        const fallback = Boolean(!ok || res.fallback);
        const refinedText = typeof res?.refinedText === "string" ? res.refinedText.trim() : "";
        const changed = Boolean(ok && !fallback && res.changed === true && refinedText && refinedText !== job.rawSegment);

        if (!changed) {
          if (fallback) {
            renderRefineBar("fallback", {
              text: source === "manual" ? "暂无法优化，已保留原文" : "已保留原始识别",
              autoHideMs: 2600,
            });
          } else if (source === "manual") {
            renderRefineBar("fallback", {
              text: "当前草稿已很清晰，无需改动",
              autoHideMs: 2200,
            });
          } else {
            hideRefineBar();
          }
          if (onRefineStateChange) {
            try {
              onRefineStateChange({
                state: fallback ? "fallback" : "unchanged",
                fallback,
                reason: String(res?.reason || ""),
                mode: job.mode,
              });
            } catch {}
          }
          return { ok, changed: false, fallback, reason: String(res?.reason || "") };
        }

        // Precisely replace ONLY the recorded/selected segment, preserving beforeText and afterText intact
        const composedRefined = composeAnchoredValue(job.beforeText, refinedText, job.afterText);

        lastRefineUndoState = {
          beforeText: job.beforeText,
          afterText: job.afterText,
          rawSegment: job.rawSegment,
          refinedSegment: refinedText,
          rawFullValue: job.expectedFullValue,
          refinedFullValue: composedRefined.fullValue,
          rawCursor: job.rawCursor,
          refinedCursor: composedRefined.cursor,
          showing: "refined",
          mode: normalizeRefineMode(res?.mode, job.mode),
          contextUsed: didUseRefineContext(res?.contextUsed),
          contextUsedDetail: res?.contextUsed && typeof res.contextUsed === "object" ? res.contextUsed : null,
          model: String(res?.model || ""),
          durationMs: Number(res?.durationMs || 0),
        };

        writeTextareaValueInternal(composedRefined.fullValue, composedRefined.cursor, { emitInput: true });
        notifyValueSynchronized({
          source: "voice-refine-applied",
          rawText: job.rawSegment,
          refinedText,
          mode: lastRefineUndoState.mode,
          contextUsed: lastRefineUndoState.contextUsed,
        });

        const okLabel = REFINE_RESULT_LABELS[lastRefineUndoState.mode] || REFINE_RESULT_LABELS.auto;
        renderRefineBar("refined", { text: okLabel });
        if (onRefineStateChange) {
          try {
            onRefineStateChange({
              state: "refined",
              changed: true,
              rawText: job.rawSegment,
              refinedText,
              mode: lastRefineUndoState.mode,
              contextUsed: lastRefineUndoState.contextUsed,
            });
          } catch {}
        }
        return {
          ok: true,
          changed: true,
          rawText: job.rawSegment,
          refinedText,
          mode: lastRefineUndoState.mode,
          contextUsed: lastRefineUndoState.contextUsed,
        };
      })();

      lastRefinePromise = p;
      return p;
    }

    function maybeTriggerAutoRefine(finishedSession) {
      if (!finishedSession || destroyed || isDetached()) return null;
      const rawSegment = String(finishedSession.lastCombinedText || "").trim();
      if (!rawSegment) return null;
      const effectiveMode = resolveEffectiveRefineMode();
      if (effectiveMode === "off") return null;

      // Verify current textarea still matches the end of this dictation session
      const expectedFullValue = String(finishedSession.lastRenderedValue || "");
      if (String(textareaEl.value || "") !== expectedFullValue) return null;

      return runRefineJob({
        beforeText: finishedSession.beforeText,
        rawSegment,
        afterText: finishedSession.afterText,
        expectedFullValue,
        rawCursor: finishedSession.coreEnd,
        mode: effectiveMode,
        source: "dictation",
      });
    }

    function refineCurrentDraft(opts = {}) {
      if (destroyed || isDetached() || listening) {
        return Promise.resolve({ ok: false, skipped: true });
      }
      const val = String(textareaEl.value || "");
      if (!val.trim()) {
        return Promise.resolve({ ok: false, skipped: true });
      }
      const rawStart = typeof textareaEl.selectionStart === "number" ? textareaEl.selectionStart : 0;
      const rawEnd = typeof textareaEl.selectionEnd === "number" ? textareaEl.selectionEnd : 0;
      const hasSelection = rawEnd > rawStart && val.slice(rawStart, rawEnd).trim().length > 0;
      const beforeText = hasSelection ? val.slice(0, rawStart) : "";
      const rawSegment = hasSelection ? val.slice(rawStart, rawEnd) : val;
      const afterText = hasSelection ? val.slice(rawEnd) : "";
      const rawCursor = hasSelection ? rawEnd : val.length;
      const curMode = resolveEffectiveRefineMode();
      const targetMode = normalizeRefineMode(opts.mode, curMode === "off" ? "auto" : curMode);

      const p = runRefineJob({
        beforeText,
        rawSegment,
        afterText,
        expectedFullValue: val,
        rawCursor,
        mode: targetMode,
        source: "manual",
      });
      return p || Promise.resolve({ ok: false, skipped: true });
    }

    function finalizeDictationSession({ reason = "idle", stateName = "idle", extra = {}, triggerRefine = false, cancelActiveRefine = false } = {}) {
      const prevSession = dictationSession;
      if (prevSession) {
        prevSession.active = false;
        prevSession.stopped = true;
        if (prevSession.nativeSessionId) {
          rememberClosedSession(prevSession.nativeSessionId);
        }
      }
      dictationSession = null;
      listening = false;
      recognition = null;
      nativeSessionId = null;
      effectiveLang = currentLang;
      if (activeController === controller) activeController = null;
      updateLivePill("");
      if (cancelActiveRefine) {
        cancelRefine(reason);
      }
      emitState(stateName, extra);
      if (triggerRefine && prevSession && stateName === "idle") {
        maybeTriggerAutoRefine(prevSession);
      }
    }

    function stop(stopOpts = {}) {
      const opts = stopOpts && typeof stopOpts === "object" ? stopOpts : {};
      const shouldTriggerRefine = Boolean(opts.triggerRefine);
      const shouldCancelRefine = opts.cancelRefine !== undefined ? Boolean(opts.cancelRefine) : !shouldTriggerRefine;

      if (!listening && !recognition && !nativeSessionId && !dictationSession) {
        if (shouldCancelRefine) {
          cancelRefine("stopped");
        }
        return;
      }

      const rec = recognition;
      const sid = nativeSessionId;
      const prevSession = dictationSession;

      if (prevSession) {
        prevSession.active = false;
        prevSession.stopped = true;
      }
      if (sid) {
        rememberClosedSession(sid);
      }

      listening = false;
      recognition = null;
      nativeSessionId = null;
      dictationSession = null;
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

      if (shouldCancelRefine) {
        cancelRefine("stopped");
      }

      emitState("idle");

      if (shouldTriggerRefine && prevSession) {
        maybeTriggerAutoRefine(prevSession);
      }
    }

    function processNativeTranscriptText(session, rawText, isFinal, aggregated = false, explicitSegmentReset = false) {
      const text = String(rawText || "").trim();
      if (!text) return null;

      // When native Swift side already aggregated & deduplicated segments cleanly
      if (aggregated) {
        if (!isFinal && text === session.lastCombinedText) {
          return { skip: true, combined: text };
        }
        // Protect against momentary partial shrink rollback
        if (
          !isFinal &&
          session.lastCombinedText.length >= 4 &&
          session.lastCombinedText.startsWith(text) &&
          text.length * 2 < session.lastCombinedText.length
        ) {
          return { skip: true, combined: session.lastCombinedText };
        }
        session.activeUtteranceText = text;
        const combined = mergeOverlappingTranscript(session.committedText, text, {
          allowPrefixShrinkGuard: !isFinal,
        });
        return { skip: false, combined };
      }

      // Defensive JS-side segment accumulator for raw SFSpeechRecognizer frames
      // (handles duplicate frames, pause resets, and transient shrinkage)
      if (!isFinal && text === session.activeUtteranceText && !explicitSegmentReset) {
        return { skip: true, combined: session.lastCombinedText || text };
      }

      if (session.activeUtteranceText) {
        const prev = session.activeUtteranceText;

        // Full cumulative frame that already includes committedText
        if (session.committedText && text.startsWith(session.committedText)) {
          session.committedText = "";
          session.activeUtteranceText = text;
          return { skip: false, combined: text };
        }

        // Transient shrink rollback before final (e.g. "帮我查一下日志" -> "帮我")
        if (!explicitSegmentReset && !isFinal && prev.length >= 4 && prev.startsWith(text) && text.length * 2 < prev.length) {
          return { skip: true, combined: session.lastCombinedText || prev };
        }

        // Pause-reset detection: treat prefix continuation, 1-2 char head homophone correction,
        // common suffix, or high core substring overlap as an in-place revision of the same utterance.
        const isContinuation = !explicitSegmentReset && isSameUtteranceRevision(prev, text);

        if (!isContinuation && prev.length >= 2) {
          session.committedText = mergeOverlappingTranscript(session.committedText, prev);
          session.activeUtteranceText = text;
        } else {
          session.activeUtteranceText = text;
        }
      } else {
        session.activeUtteranceText = text;
      }

      const combined = mergeOverlappingTranscript(session.committedText, session.activeUtteranceText, {
        allowPrefixShrinkGuard: false,
      });
      return { skip: false, combined };
    }

    function handleNativeVoiceEvent(ev) {
      if (!ev || typeof ev !== "object") return false;
      const sid = String(ev.sessionId || "").trim();
      const session = dictationSession;

      // Strict session match: reject empty/mismatched/closed/post-stop events
      if (
        !nativeSessionId ||
        !sid ||
        sid !== nativeSessionId ||
        closedNativeSessions.has(sid) ||
        !session ||
        !session.active ||
        session.stopped ||
        session.nativeSessionId !== sid
      ) {
        return false;
      }
      if (isDetached()) {
        stop({ triggerRefine: false, cancelRefine: true });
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
          finalizeDictationSession({
            reason: "idle",
            stateName: "idle",
            extra: { transport: "native" },
            triggerRefine: false,
          });
        }
        return true;
      }

      if (evType === "voiceTranscript") {
        const seq = Number(ev.seq);
        if (Number.isFinite(seq) && seq > 0) {
          if (seq <= session.lastSeq) return true;
          session.lastSeq = seq;
        }

        const isFinal = Boolean(ev.isFinal);
        const aggregated = Boolean(ev.aggregated);
        const explicitReset = Boolean(ev.segmentReset);
        const processed = processNativeTranscriptText(session, ev.transcript, isFinal, aggregated, explicitReset);
        if (!processed) return true;

        const combined = processed.combined;
        if (!processed.skip) {
          applySessionTranscript(session, combined, isFinal ? "" : combined);
        } else if (isFinal) {
          updateLivePill("");
        }

        if (!processed.skip || isFinal) {
          const finalStr = isFinal ? combined : "";
          const interimStr = isFinal ? "" : combined;
          notifyTranscriptCallbacks(session, finalStr, interimStr, combined, isFinal);
        }
        return true;
      }

      if (evType === "voiceEnd") {
        const reason = String(ev.reason || "ended");
        const shouldRefine = reason !== "cancelled" && reason !== "aborted";
        finalizeDictationSession({
          reason,
          stateName: "idle",
          extra: { reason, transport: "native" },
          triggerRefine: shouldRefine,
        });
        return true;
      }

      if (evType === "voiceError") {
        const code = String(ev.code || "unknown");
        const msg = resolveNativeErrorMessage(code, ev.message);
        finalizeDictationSession({
          reason: code,
          stateName: code === "aborted" ? "idle" : "error",
          extra: { error: msg, code, transport: "native" },
          triggerRefine: false,
        });
        if (msg) {
          reportError(code, msg, code !== "no-speech");
        }
        return true;
      }

      return false;
    }

    function startNative() {
      const sid = nextNativeSessionId();
      cancelRefine("new-dictation");
      const session = createDictationSession("native", sid);
      dictationSession = session;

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
        rememberClosedSession(sid);
        dictationSession = null;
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

      cancelRefine("new-dictation");
      const session = createDictationSession("web-speech", null);
      dictationSession = session;

      try {
        textareaEl.focus();
      } catch {}

      const rec = new Ctor();
      rec.lang = currentLang;
      rec.continuous = continuous;
      rec.interimResults = interimResults;
      rec.maxAlternatives = 1;

      rec.onstart = () => {
        if (recognition !== rec || dictationSession !== session || !session.active || session.stopped) return;
        if (isDetached()) {
          stop({ triggerRefine: false, cancelRefine: true });
          return;
        }
        listening = true;
        activeController = controller;
        emitState("listening", { transport: "web-speech" });
      };

      rec.onresult = (ev) => {
        if (recognition !== rec || dictationSession !== session || !session.active || session.stopped) return;
        if (isDetached()) {
          stop({ triggerRefine: false, cancelRefine: true });
          return;
        }
        const { finalText, interimText, combinedText } = extractWebSpeechTranscript(ev && ev.results);
        applySessionTranscript(session, combinedText, interimText);
        notifyTranscriptCallbacks(session, finalText, interimText, combinedText);
      };

      rec.onerror = (ev) => {
        if (recognition !== rec || dictationSession !== session) return;
        const detached = isDetached();
        const code = String((ev && ev.error) || "unknown");
        const msg = resolveWebSpeechErrorMessage(code, ev && ev.message);
        try {
          rec.onstart = null;
          rec.onresult = null;
          rec.onerror = null;
          rec.onend = null;
          if (typeof rec.abort === "function") rec.abort();
        } catch {}
        finalizeDictationSession({
          reason: code,
          stateName: detached || code === "aborted" ? "idle" : "error",
          extra: detached ? { transport: "web-speech" } : { error: msg, code, transport: "web-speech" },
          triggerRefine: false,
        });
        if (!detached && msg) {
          reportError(code, msg, code !== "no-speech");
        }
      };

      rec.onend = () => {
        if (recognition !== rec || dictationSession !== session) return;
        finalizeDictationSession({
          reason: "ended",
          stateName: "idle",
          extra: { transport: "web-speech" },
          triggerRefine: true,
        });
      };

      recognition = rec;
      listening = true;
      activeController = controller;
      emitState("starting", { transport: "web-speech" });

      try {
        rec.start();
        return true;
      } catch (err) {
        session.active = false;
        session.stopped = true;
        dictationSession = null;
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
          activeController.stop({ triggerRefine: false, cancelRefine: true });
        } catch {}
      }

      if (mode === "native") {
        return startNative();
      }
      return startWebSpeech();
    }

    function toggle() {
      if (listening) {
        stop({ triggerRefine: true, cancelRefine: false });
        return false;
      }
      return start();
    }

    function onButtonClick(ev) {
      ev?.preventDefault?.();
      toggle();
    }

    function onManualRefineClick(ev) {
      ev?.preventDefault?.();
      void refineCurrentDraft();
    }

    function onManualRefineContextMenu(ev) {
      ev?.preventDefault?.();
      const nextMode = cycleRefineModeFromBar();
      renderRefineBar("fallback", {
        text:
          nextMode === "off"
            ? "已关闭录音后自动修复（仍可手动点击优化）"
            : `录音后自动修复模式：${REFINE_MODE_LABELS[nextMode]}`,
        autoHideMs: 3200,
      });
    }

    function onKeydown(ev) {
      if (matchesShortcut(ev, shortcutSpec)) {
        ev?.preventDefault?.();
        ev?.stopPropagation?.();
        if (ev.repeat) return;
        toggle();
      }
    }

    function onTextareaExternalInput() {
      if (isApplyingInternalValue) return;
      // User manually edited or cleared textarea: abort in-flight refine immediately and invalidate stale undo state
      if (activeRefineJob) {
        cancelRefine("user-edited");
      } else if (lastRefineUndoState) {
        const expected =
          lastRefineUndoState.showing === "refined"
            ? lastRefineUndoState.refinedFullValue
            : lastRefineUndoState.rawFullValue;
        if (String(textareaEl.value || "") !== expected) {
          lastRefineUndoState = null;
          hideRefineBar();
        }
      }
      syncManualRefineButtonState();
    }

    syncButtonSupportState();
    syncManualRefineButtonState();
    buttonEl.setAttribute("aria-pressed", "false");

    buttonEl.addEventListener("click", onButtonClick);
    textareaEl.addEventListener("keydown", onKeydown);
    textareaEl.addEventListener("input", onTextareaExternalInput);
    if (manualRefineBtnEl) {
      manualRefineBtnEl.addEventListener("click", onManualRefineClick);
      manualRefineBtnEl.addEventListener("contextmenu", onManualRefineContextMenu);
    }

    const controller = {
      start,
      stop,
      toggle,
      isListening: () => listening,
      isSupported: () => isSupported(),
      isRefining: () => Boolean(activeRefineJob),
      getMode,
      getRefineMode: resolveEffectiveRefineMode,
      setRefineMode,
      refineCurrentDraft,
      cancelRefine,
      restoreRawText,
      applyRefinedText,
      toggleRefineVersion,
      getLastRefinePromise: () => lastRefinePromise,
      _syncUi: () => {
        syncButtonSupportState();
        syncManualRefineButtonState();
        syncRefineBarModeButton();
      },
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
          stop({ triggerRefine: false, cancelRefine: true });
          start();
        }
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        stop({ triggerRefine: false, cancelRefine: true });
        hideRefineBar();
        buttonEl.removeEventListener("click", onButtonClick);
        textareaEl.removeEventListener("keydown", onKeydown);
        textareaEl.removeEventListener("input", onTextareaExternalInput);
        if (manualRefineBtnEl) {
          manualRefineBtnEl.removeEventListener("click", onManualRefineClick);
          manualRefineBtnEl.removeEventListener("contextmenu", onManualRefineContextMenu);
        }
        buttonEl.classList.remove("is-listening", "is-unsupported");
        if (buttonEl.__workbenchVoiceController === controller) {
          delete buttonEl.__workbenchVoiceController;
        }
        if (textareaEl.__workbenchVoiceController === controller) {
          delete textareaEl.__workbenchVoiceController;
        }
        attachedControllers.delete(controller);
      },
    };

    buttonEl.__workbenchVoiceController = controller;
    textareaEl.__workbenchVoiceController = controller;
    attachedControllers.add(controller);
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
    abortRefineIfDetached,
    abortRefineInside,
    handleNativeEvent,
    getRefineMode: () => readStoredRefineMode() || "auto",
    setRefineMode: (mode) => {
      const next = writeStoredRefineMode(mode);
      syncUi();
      return next;
    },
    syncUi,
    REFINE_MODES,
    REFINE_MODE_LABELS,
    UNSUPPORTED_TOOLTIP,
    ERROR_MESSAGES,
    _internal: {
      mergeOverlappingTranscript,
      extractWebSpeechTranscript,
      isSameUtteranceRevision,
      needsSpaceBetween,
      composeAnchoredValue,
    },
  };

  if (typeof window !== "undefined") {
    window.WorkbenchVoiceInput = publicApi;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.WorkbenchVoiceInput = publicApi;
  }
})();
