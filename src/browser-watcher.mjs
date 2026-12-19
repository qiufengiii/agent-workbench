import crypto from "node:crypto";

export const DEFAULT_WATCH_POLL_MS = 1200;
export const MIN_WATCH_POLL_MS = 500;
export const MAX_WATCH_POLL_MS = 10000;
export const DEFAULT_WATCH_TIMEOUT_MS = 600000;
export const MIN_WATCH_TIMEOUT_MS = 10000;
export const MAX_WATCH_TIMEOUT_MS = 1800000;

const INITIAL_PROBE_DELAY_MS = 200;
const BACKOFF_AFTER_MS = 120000;
const BACKOFF_MIN_POLL_MS = 2000;
const TELEMETRY_DEBOUNCE_MS = 80;
const LOADING_STABILIZE_MAX_MS = 2500;
const LOADING_STABILIZE_POLL_MS = 350;
const PROBE_TIMEOUT_MS = 4500;
const MANUAL_RESUME_PROBE_TIMEOUT_MS = 2000;
const BUSY_RESUME_PROBE_DELAY_MS = 250;
const PENDING_RECHECK_DELAY_MS = 80;

const MAX_TEXT_PREVIEW_LEN = 500;
const MAX_URL_MATCHES_LEN = 500;
const MAX_JS_EXPR_LEN = 2000;
const MAX_CONDITION_ITEMS = 20;
const MAX_CONDITION_ITEM_LEN = 512;
const MAX_REASON_LEN = 500;
const MAX_RESUME_PROMPT_LEN = 2000;

const MUTATION_ACTIONS = new Set([
  "navigate",
  "click",
  "type",
  "fill",
  "select",
  "press_key",
  "close_tab",
]);

function makeValidationError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function cleanString(val, maxLen = 0) {
  if (val == null) return "";
  const s = String(val).trim();
  if (!s) return "";
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function parseMaybeObject(val) {
  if (!val) return null;
  if (typeof val === "object" && !Array.isArray(val)) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

function parseOptionalBool(val) {
  if (typeof val === "boolean") return val;
  if (typeof val === "number") {
    if (val === 1) return true;
    if (val === 0) return false;
  }
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "no") return false;
  }
  return undefined;
}

function normalizeStringArray(...sources) {
  const out = [];
  const seen = new Set();

  const pushOne = (raw) => {
    if (out.length >= MAX_CONDITION_ITEMS) return;
    if (raw == null) return;
    if (typeof raw !== "string" && typeof raw !== "number") return;
    const cleaned = String(raw).trim().slice(0, MAX_CONDITION_ITEM_LEN);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push(cleaned);
  };

  for (const src of sources) {
    if (src == null) continue;
    if (Array.isArray(src)) {
      for (const item of src) pushOne(item);
    } else if (typeof src === "string" || typeof src === "number") {
      pushOne(src);
    }
  }

  return out;
}

function normalizeMatchMode(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "all" || s === "and") return "all";
  return "any";
}

function normalizeTarget(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return s === "foreground" ? "foreground" : "background";
}

function clampNumber(raw, fallback, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeComparableWatchUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return raw.toLowerCase();
    }
    let pathname = u.pathname || "/";
    while (pathname.length > 1 && pathname.endsWith("/")) {
      pathname = pathname.slice(0, -1);
    }
    if (pathname === "/") pathname = "";
    const hash = u.hash && u.hash !== "#" ? u.hash : "";
    return `${u.protocol}//${u.host.toLowerCase()}${pathname}${u.search}${hash}`;
  } catch {
    return raw.replace(/#$/, "").replace(/\/+$/, "");
  }
}

function isBlankUrl(rawUrl) {
  const s = String(rawUrl || "").trim().toLowerCase();
  return !s || s === "about:blank";
}

function escapeJsonForInlineJs(val) {
  return JSON.stringify(val)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function isPureUrlOrTitleCondition(condition) {
  if (!condition || typeof condition !== "object") return true;
  if (Array.isArray(condition.selector) && condition.selector.length > 0) return false;
  if (Array.isArray(condition.selectorGone) && condition.selectorGone.length > 0) return false;
  if (Array.isArray(condition.text) && condition.text.length > 0) return false;
  if (Array.isArray(condition.textGone) && condition.textGone.length > 0) return false;
  if (typeof condition.js === "string" && condition.js.trim()) return false;
  return true;
}

function cloneCondition(cond) {
  if (!cond || typeof cond !== "object") return { urlChanged: true };
  const out = {};
  if (cond.urlChanged === true) out.urlChanged = true;
  if (Array.isArray(cond.urlContains) && cond.urlContains.length > 0) out.urlContains = [...cond.urlContains];
  if (Array.isArray(cond.urlNotContains) && cond.urlNotContains.length > 0) out.urlNotContains = [...cond.urlNotContains];
  if (typeof cond.urlMatches === "string" && cond.urlMatches) out.urlMatches = cond.urlMatches;
  if (cond.titleChanged === true) out.titleChanged = true;
  if (Array.isArray(cond.titleContains) && cond.titleContains.length > 0) out.titleContains = [...cond.titleContains];
  if (Array.isArray(cond.selector) && cond.selector.length > 0) out.selector = [...cond.selector];
  if (Array.isArray(cond.selectorGone) && cond.selectorGone.length > 0) out.selectorGone = [...cond.selectorGone];
  if (Array.isArray(cond.text) && cond.text.length > 0) out.text = [...cond.text];
  if (Array.isArray(cond.textGone) && cond.textGone.length > 0) out.textGone = [...cond.textGone];
  if (typeof cond.js === "string" && cond.js) out.js = cond.js;
  return Object.keys(out).length > 0 ? out : { urlChanged: true };
}

function hasAnyConditionField(cond) {
  if (!cond || typeof cond !== "object") return false;
  return Boolean(
    cond.urlChanged === true ||
      cond.titleChanged === true ||
      (Array.isArray(cond.urlContains) && cond.urlContains.length > 0) ||
      (Array.isArray(cond.urlNotContains) && cond.urlNotContains.length > 0) ||
      (typeof cond.urlMatches === "string" && cond.urlMatches.length > 0) ||
      (Array.isArray(cond.titleContains) && cond.titleContains.length > 0) ||
      (Array.isArray(cond.selector) && cond.selector.length > 0) ||
      (Array.isArray(cond.selectorGone) && cond.selectorGone.length > 0) ||
      (Array.isArray(cond.text) && cond.text.length > 0) ||
      (Array.isArray(cond.textGone) && cond.textGone.length > 0) ||
      (typeof cond.js === "string" && cond.js.length > 0),
  );
}

/**
 * Normalize watch conditions from nested `until` and/or top-level shorthand fields.
 * Falls back to `{ urlChanged: true }` when no valid condition is supplied.
 */
export function normalizeWatchCondition(rawInput) {
  const root = parseMaybeObject(rawInput) || {};
  const nested = parseMaybeObject(root.until) || parseMaybeObject(root.condition) || {};

  const pickBool = (camel, snake) => {
    const nestedVal = parseOptionalBool(nested[camel] ?? nested[snake]);
    if (nestedVal !== undefined) return nestedVal;
    const rootVal = parseOptionalBool(root[camel] ?? root[snake]);
    if (rootVal !== undefined) return rootVal;
    return false;
  };

  const pickStr = (camel, snake) => {
    const candidates = [nested[camel], nested[snake], root[camel], root[snake]];
    for (const c of candidates) {
      if (c instanceof RegExp) return c.source;
      if (typeof c === "string" && c.trim()) return c.trim();
    }
    return "";
  };

  const condition = {};

  if (pickBool("urlChanged", "url_changed")) {
    condition.urlChanged = true;
  }

  const urlContains = normalizeStringArray(
    nested.urlContains,
    nested.url_contains,
    root.urlContains,
    root.url_contains,
  );
  if (urlContains.length > 0) condition.urlContains = urlContains;

  const urlNotContains = normalizeStringArray(
    nested.urlNotContains,
    nested.url_not_contains,
    root.urlNotContains,
    root.url_not_contains,
  );
  if (urlNotContains.length > 0) condition.urlNotContains = urlNotContains;

  const urlMatches = pickStr("urlMatches", "url_matches");
  if (urlMatches) {
    if (urlMatches.length > MAX_URL_MATCHES_LEN) {
      throw makeValidationError(
        `urlMatches 长度不能超过 ${MAX_URL_MATCHES_LEN} 个字符`,
        400,
      );
    }
    try {
      // Validate regex syntax eagerly
      new RegExp(urlMatches);
    } catch (err) {
      throw makeValidationError(`urlMatches 正则表达式非法: ${err.message}`, 400);
    }
    condition.urlMatches = urlMatches;
  }

  if (pickBool("titleChanged", "title_changed")) {
    condition.titleChanged = true;
  }

  const titleContains = normalizeStringArray(
    nested.titleContains,
    nested.title_contains,
    root.titleContains,
    root.title_contains,
  );
  if (titleContains.length > 0) condition.titleContains = titleContains;

  const selector = normalizeStringArray(nested.selector, root.selector);
  if (selector.length > 0) condition.selector = selector;

  const selectorGone = normalizeStringArray(
    nested.selectorGone,
    nested.selector_gone,
    root.selectorGone,
    root.selector_gone,
  );
  if (selectorGone.length > 0) condition.selectorGone = selectorGone;

  const text = normalizeStringArray(nested.text, root.text);
  if (text.length > 0) condition.text = text;

  const textGone = normalizeStringArray(
    nested.textGone,
    nested.text_gone,
    root.textGone,
    root.text_gone,
  );
  if (textGone.length > 0) condition.textGone = textGone;

  const js = pickStr("js", "js_expression");
  if (js) {
    if (js.length > MAX_JS_EXPR_LEN) {
      throw makeValidationError(`js 条件表达式长度不能超过 ${MAX_JS_EXPR_LEN} 个字符`, 400);
    }
    condition.js = js;
  }

  if (!hasAnyConditionField(condition)) {
    return { urlChanged: true };
  }

  return condition;
}

function buildInlineJsSnippet(rawJs) {
  const code = String(rawJs || "").trim();
  if (!code) {
    return { mode: "none", snippet: "", syntaxError: "" };
  }
  try {
    // Syntax check only (never executed in Node)
    new Function(`return (\n${code}\n);`);
    return {
      mode: "expr",
      snippet: `(function(){ return (\n${code}\n); })()`,
      syntaxError: "",
    };
  } catch (exprErr) {
    try {
      new Function(code);
      return {
        mode: "stmt",
        snippet: `(function(){\n${code}\n})()`,
        syntaxError: "",
      };
    } catch (stmtErr) {
      return {
        mode: "invalid",
        snippet: "",
        syntaxError: String(stmtErr?.message || exprErr?.message || "Invalid JS expression"),
      };
    }
  }
}

/**
 * Build a pure read-only, side-effect-free JavaScript IIFE probe expression
 * wrapped in try/catch for WKWebView / browser eval execution.
 */
export function buildWatchProbeExpression(watch) {
  const cond = normalizeWatchCondition(watch?.until || watch?.condition || watch);
  const selectors = normalizeStringArray(cond.selector, cond.selectorGone);
  const texts = normalizeStringArray(cond.text, cond.textGone);
  const jsInfo = buildInlineJsSnippet(cond.js);

  let jsBlock = "";
  if (jsInfo.mode === "expr" || jsInfo.mode === "stmt") {
    jsBlock = `
    try {
      var __jr = ${jsInfo.snippet};
      if (typeof __jr === "boolean" || typeof __jr === "number" || typeof __jr === "string" || __jr === null) {
        out.jsResult = __jr;
      } else {
        out.jsResult = Boolean(__jr);
      }
    } catch (__je) {
      out.jsResult = false;
      out.jsError = (__je && __je.message) ? String(__je.message) : String(__je);
    }`;
  } else if (jsInfo.mode === "invalid") {
    jsBlock = `
    out.jsResult = false;
    out.jsError = ${escapeJsonForInlineJs(jsInfo.syntaxError)};`;
  }

  const selectorsJson = escapeJsonForInlineJs(selectors);
  const textsJson = escapeJsonForInlineJs(texts);

  return `(() => {
  var out = {
    url: "",
    title: "",
    readyState: "",
    selectorVisibleMap: {},
    textMatchMap: {},
    jsResult: null,
    jsError: "",
    textPreview: ""
  };
  try {
    try {
      out.url = String((typeof window !== "undefined" && window.location && window.location.href) || (typeof document !== "undefined" && document.URL) || "");
    } catch (_) {}
    try {
      out.title = String((typeof document !== "undefined" && document.title) || "");
    } catch (_) {}
    try {
      out.readyState = String((typeof document !== "undefined" && document.readyState) || "");
    } catch (_) {}

    var selectors = ${selectorsJson};
    if (selectors.length > 0 && typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      var isElemVisible = function(el) {
        if (!el) return false;
        if (el.hidden === true) return false;
        try {
          if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
            var style = window.getComputedStyle(el);
            if (style) {
              if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
              if (style.opacity !== undefined && style.opacity !== "" && parseFloat(style.opacity) === 0) return false;
            }
          }
        } catch (_) {}
        try {
          if (typeof el.getClientRects === "function") {
            var rects = el.getClientRects();
            if (rects && rects.length === 0) {
              if (!(el.offsetWidth > 0 || el.offsetHeight > 0)) return false;
            } else if (rects && rects.length > 0) {
              var anyBox = false;
              for (var ri = 0; ri < rects.length; ri++) {
                if (rects[ri] && (rects[ri].width > 0 || rects[ri].height > 0)) {
                  anyBox = true;
                  break;
                }
              }
              if (!anyBox && !(el.offsetWidth > 0 || el.offsetHeight > 0)) return false;
            }
          } else if (typeof el.getBoundingClientRect === "function") {
            var rect = el.getBoundingClientRect();
            if (rect && rect.width === 0 && rect.height === 0 && !(el.offsetWidth > 0 || el.offsetHeight > 0)) {
              return false;
            }
          }
        } catch (_) {}
        return true;
      };
      for (var si = 0; si < selectors.length; si++) {
        var sel = selectors[si];
        var vis = false;
        try {
          var list = document.querySelectorAll(sel);
          if (list && list.length > 0) {
            for (var li = 0; li < list.length; li++) {
              if (isElemVisible(list[li])) {
                vis = true;
                break;
              }
            }
          }
        } catch (_) {
          vis = false;
        }
        out.selectorVisibleMap[sel] = vis;
      }
    }

    var rawPageText = "";
    try {
      if (typeof document !== "undefined") {
        var rootEl = document.body || document.documentElement;
        if (rootEl) {
          rawPageText = String(rootEl.innerText || rootEl.textContent || "");
        }
      }
    } catch (_) {}
    var normalizedText = rawPageText.replace(/\\s+/g, " ").trim();
    out.textPreview = normalizedText.slice(0, ${MAX_TEXT_PREVIEW_LEN});

    var texts = ${textsJson};
    if (texts.length > 0) {
      var lowerText = normalizedText.toLowerCase();
      for (var ti = 0; ti < texts.length; ti++) {
        var needle = texts[ti];
        var normNeedle = String(needle).replace(/\\s+/g, " ").trim().toLowerCase();
        out.textMatchMap[needle] = Boolean(normNeedle && lowerText.indexOf(normNeedle) !== -1);
      }
    }
${jsBlock}
  } catch (err) {
    out.jsError = out.jsError || ((err && err.message) ? String(err.message) : String(err));
  }
  return out;
})()`;
}

function buildMinimalSnapshotProbeExpression() {
  return `(() => {
  var out = { url: "", title: "", readyState: "", textPreview: "" };
  try {
    try {
      out.url = String((typeof window !== "undefined" && window.location && window.location.href) || (typeof document !== "undefined" && document.URL) || "");
    } catch (_) {}
    try {
      out.title = String((typeof document !== "undefined" && document.title) || "");
    } catch (_) {}
    try {
      out.readyState = String((typeof document !== "undefined" && document.readyState) || "");
    } catch (_) {}
    try {
      if (typeof document !== "undefined") {
        var rootEl = document.body || document.documentElement;
        if (rootEl) {
          out.textPreview = String(rootEl.innerText || rootEl.textContent || "").replace(/\\s+/g, " ").trim().slice(0, ${MAX_TEXT_PREVIEW_LEN});
        }
      }
    } catch (_) {}
  } catch (_) {}
  return out;
})()`;
}

function unwrapProbeEvalResult(raw) {
  if (raw == null) return null;
  let cur = raw;
  for (let depth = 0; depth < 3; depth++) {
    if (typeof cur === "string") {
      const trimmed = cur.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          cur = JSON.parse(trimmed);
          continue;
        } catch {
          return null;
        }
      }
      return null;
    }
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
    const looksLikeProbe =
      "url" in cur ||
      "title" in cur ||
      "readyState" in cur ||
      "selectorVisibleMap" in cur ||
      "textMatchMap" in cur ||
      "textPreview" in cur;
    if (looksLikeProbe) return cur;
    if ("value" in cur && cur.value !== undefined) {
      cur = cur.value;
      continue;
    }
    if ("result" in cur && cur.result !== undefined) {
      cur = cur.result;
      continue;
    }
    return null;
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? cur : null;
}

/**
 * Evaluate a normalized watch condition against a probe result and baseline.
 */
export function evaluateWatchCondition(condition, probeResult = {}, baseline = {}, matchMode = "any") {
  const cond = hasAnyConditionField(condition) ? condition : normalizeWatchCondition(condition);
  const mode = normalizeMatchMode(matchMode);
  const probe = probeResult && typeof probeResult === "object" ? probeResult : {};
  const base = baseline && typeof baseline === "object" ? baseline : {};

  const currentUrl = String(probe.url || "").trim();
  const currentTitle = String(probe.title || "").trim();
  const readyState = String(probe.readyState || "").trim();
  const baseUrl = String(base.url ?? base.baselineUrl ?? "").trim();
  const baseTitle = String(base.title ?? base.baselineTitle ?? "").trim();
  const textPreview = cleanString(probe.textPreview, MAX_TEXT_PREVIEW_LEN);

  const selectorMap =
    probe.selectorVisibleMap && typeof probe.selectorVisibleMap === "object"
      ? probe.selectorVisibleMap
      : null;
  const textMap =
    probe.textMatchMap && typeof probe.textMatchMap === "object"
      ? probe.textMatchMap
      : null;

  // Each check represents one condition item/group evaluated to boolean
  const checks = [];

  if (cond.urlChanged === true) {
    const curNorm = normalizeComparableWatchUrl(currentUrl);
    const baseNorm = normalizeComparableWatchUrl(baseUrl);
    const passed = Boolean(
      baseNorm &&
        !isBlankUrl(baseUrl) &&
        curNorm &&
        !isBlankUrl(currentUrl) &&
        curNorm !== baseNorm,
    );
    checks.push({ key: "urlChanged", label: "页面 URL 已变化", passed });
  }

  if (Array.isArray(cond.urlContains) && cond.urlContains.length > 0) {
    const urlLower = currentUrl.toLowerCase();
    for (const needle of cond.urlContains) {
      const passed = Boolean(currentUrl && urlLower.includes(needle.toLowerCase()));
      checks.push({
        key: `urlContains:${needle}`,
        label: `URL 包含 "${needle}"`,
        passed,
      });
    }
  }

  if (Array.isArray(cond.urlNotContains) && cond.urlNotContains.length > 0) {
    const urlLower = currentUrl.toLowerCase();
    const passed = Boolean(
      currentUrl &&
        !isBlankUrl(currentUrl) &&
        cond.urlNotContains.every((needle) => !urlLower.includes(needle.toLowerCase())),
    );
    const joined = cond.urlNotContains.join(",");
    checks.push({
      key: `urlNotContains:${joined}`,
      label: `URL 已不包含 ${cond.urlNotContains.map((s) => `"${s}"`).join("、")}`,
      passed,
    });
  }

  if (typeof cond.urlMatches === "string" && cond.urlMatches) {
    let passed = false;
    if (currentUrl) {
      try {
        const re = new RegExp(cond.urlMatches);
        passed = re.test(currentUrl);
      } catch {
        passed = false;
      }
    }
    checks.push({
      key: `urlMatches:${cond.urlMatches}`,
      label: `URL 匹配正则 /${cond.urlMatches}/`,
      passed,
    });
  }

  if (cond.titleChanged === true) {
    const passed = Boolean(baseTitle && currentTitle && currentTitle !== baseTitle);
    checks.push({ key: "titleChanged", label: "页面标题已变化", passed });
  }

  if (Array.isArray(cond.titleContains) && cond.titleContains.length > 0) {
    const titleLower = currentTitle.toLowerCase();
    for (const needle of cond.titleContains) {
      const passed = Boolean(currentTitle && titleLower.includes(needle.toLowerCase()));
      checks.push({
        key: `titleContains:${needle}`,
        label: `标题包含 "${needle}"`,
        passed,
      });
    }
  }

  if (Array.isArray(cond.selector) && cond.selector.length > 0) {
    for (const sel of cond.selector) {
      const passed = Boolean(selectorMap && selectorMap[sel] === true);
      checks.push({
        key: `selector:${sel}`,
        label: `元素 ${sel} 已出现`,
        passed,
      });
    }
  }

  if (Array.isArray(cond.selectorGone) && cond.selectorGone.length > 0) {
    const passed = Boolean(
      selectorMap &&
        cond.selectorGone.every(
          (sel) => Object.prototype.hasOwnProperty.call(selectorMap, sel) && selectorMap[sel] === false,
        ),
    );
    const joined = cond.selectorGone.join(",");
    checks.push({
      key: `selectorGone:${joined}`,
      label: `元素 ${cond.selectorGone.join("、")} 已消失`,
      passed,
    });
  }

  if (Array.isArray(cond.text) && cond.text.length > 0) {
    for (const txt of cond.text) {
      const passed = Boolean(textMap && textMap[txt] === true);
      checks.push({
        key: `text:${txt}`,
        label: `页面出现文本 "${txt}"`,
        passed,
      });
    }
  }

  if (Array.isArray(cond.textGone) && cond.textGone.length > 0) {
    const passed = Boolean(
      textMap &&
        cond.textGone.every(
          (txt) => Object.prototype.hasOwnProperty.call(textMap, txt) && textMap[txt] === false,
        ),
    );
    const joined = cond.textGone.join(",");
    checks.push({
      key: `textGone:${joined}`,
      label: `文本 ${cond.textGone.map((s) => `"${s}"`).join("、")} 已消失`,
      passed,
    });
  }

  if (typeof cond.js === "string" && cond.js) {
    const hasJsError = Boolean(probe.jsError);
    const hasJsResult = Object.prototype.hasOwnProperty.call(probe, "jsResult") && probe.jsResult !== undefined;
    const passed = Boolean(hasJsResult && !hasJsError && Boolean(probe.jsResult));
    checks.push({
      key: "js",
      label: "自定义 JS 条件返回真值",
      passed,
    });
  }

  const matchedChecks = checks.filter((c) => c.passed);
  const unmatchedChecks = checks.filter((c) => !c.passed);

  const matched =
    checks.length > 0 &&
    (mode === "all" ? unmatchedChecks.length === 0 : matchedChecks.length > 0);

  const matchedConditions = matchedChecks.map((c) => c.key);
  const unmatchedConditions = unmatchedChecks.map((c) => c.key);
  const summary = matched ? matchedChecks.map((c) => c.label).join("；") : "";

  return {
    matched,
    matchMode: mode,
    matchedConditions,
    unmatchedConditions,
    summary,
    url: currentUrl,
    title: currentTitle,
    readyState,
    textPreview: matched ? textPreview : "",
  };
}

function summarizeConditionBrief(cond, matchMode = "any") {
  const c = cond && typeof cond === "object" ? cond : {};
  const parts = [];
  if (c.urlChanged) parts.push("URL 变化");
  if (c.urlContains?.length) parts.push(`URL 含 ${c.urlContains.map((s) => `"${s}"`).join("/")}`);
  if (c.urlNotContains?.length) parts.push(`URL 不含 ${c.urlNotContains.map((s) => `"${s}"`).join("&")}`);
  if (c.urlMatches) parts.push(`URL 匹配 /${c.urlMatches}/`);
  if (c.titleChanged) parts.push("标题变化");
  if (c.titleContains?.length) parts.push(`标题含 ${c.titleContains.map((s) => `"${s}"`).join("/")}`);
  if (c.selector?.length) parts.push(`元素出现 ${c.selector.join("/")}`);
  if (c.selectorGone?.length) parts.push(`元素消失 ${c.selectorGone.join("&")}`);
  if (c.text?.length) parts.push(`文本出现 ${c.text.map((s) => `"${s}"`).join("/")}`);
  if (c.textGone?.length) parts.push(`文本消失 ${c.textGone.map((s) => `"${s}"`).join("&")}`);
  if (c.js) parts.push("JS 表达式为真");
  const joiner = normalizeMatchMode(matchMode) === "all" ? " 且 " : " 或 ";
  return parts.join(joiner) || "URL 变化";
}

/**
 * Format the prompt injected to resume an Agent when a browser watch triggers.
 */
export function formatWatchTriggerPrompt(watch, matchInfo = {}) {
  const w = watch && typeof watch === "object" ? watch : {};
  const m = matchInfo && typeof matchInfo === "object" ? matchInfo : {};
  const isManual = Boolean(m.manual);
  const targetSlot = w.target === "foreground" ? "foreground" : "background";
  const slotDesc = targetSlot === "background" && w.tabId ? `background (${w.tabId})` : targetSlot;
  const currentUrl = String(m.url || w.lastUrl || w.baselineUrl || "").trim();
  const currentTitle = String(m.title || w.lastTitle || w.baselineTitle || "").trim();
  const baseUrl = String(w.baselineUrl || "").trim();
  const matchedList = Array.isArray(m.matchedConditions) ? m.matchedConditions.filter(Boolean) : [];
  const summary = String(m.summary || "").trim();
  const preview = cleanString(m.textPreview, MAX_TEXT_PREVIEW_LEN);
  const reason = String(w.reason || "").trim();
  const resumePrompt = String(w.resumePrompt || "").trim();

  const lines = [];
  if (isManual) {
    lines.push("[浏览器人工操作已完成 · 用户手动触发续跑]");
  } else {
    lines.push("[浏览器状态监测已触发 · 人工卡点已解除]");
  }

  if (w.id) lines.push(`- 监测 ID：${w.id}`);
  lines.push(`- 目标页面：${slotDesc}`);
  if (reason) lines.push(`- 原等待原因：${reason}`);
  if (isManual) {
    lines.push("- 触发方式：用户点击「我已完成」手动恢复");
  } else {
    const condText = summary || matchedList.join(", ") || summarizeConditionBrief(w.until, w.matchMode);
    lines.push(`- 命中条件：${condText}`);
    if (matchedList.length > 0) {
      lines.push(`- 命中标识：${matchedList.join(", ")}`);
    }
  }
  if (baseUrl && currentUrl && normalizeComparableWatchUrl(baseUrl) !== normalizeComparableWatchUrl(currentUrl)) {
    lines.push(`- 页面跳转：${baseUrl} -> ${currentUrl}`);
  } else if (currentUrl) {
    lines.push(`- 当前 URL：${currentUrl}`);
  }
  if (currentTitle) {
    lines.push(`- 当前标题：${currentTitle}`);
  }
  if (preview) {
    lines.push(`- 当前页面文本摘要：${preview}`);
  }
  if (resumePrompt) {
    lines.push(`- 预设续做指令：${resumePrompt}`);
  }
  lines.push(
    "请直接基于当前页面状态继续后续任务（可使用 $WORKBENCH_BROWSER_CTL 核验并继续操作当前标签页；若仍存在新的人工卡点可再次发起监测）。",
  );
  return lines.join("\n");
}

/**
 * Format active watches into a concise prompt block for Agent system context.
 */
export function formatActiveWatchesPromptBlock(watches) {
  const list = Array.isArray(watches) ? watches.filter((w) => w && typeof w === "object") : [];
  if (list.length === 0) return "";

  const lines = [`[当前活跃的浏览器监测 (${list.length})]`];
  for (const w of list) {
    const targetDesc = w.target === "background" && w.tabId ? `background/${w.tabId}` : (w.target || "background");
    const owner = w.memberLabel || w.memberId || "Agent";
    const condText = summarizeConditionBrief(w.until, w.matchMode);
    const stateTag = w.pausedForBusy ? "已暂挂(等待当前轮结束)" : "监测中";
    const parts = [
      `id=${w.id || "-"}`,
      `成员=${owner}`,
      `目标=${targetDesc}`,
      `状态=${stateTag}`,
      `条件=${condText}`,
    ];
    if (w.reason) parts.push(`原因=${w.reason}`);
    if (w.lastUrl || w.baselineUrl) parts.push(`URL=${w.lastUrl || w.baselineUrl}`);
    lines.push(`- ${parts.join(" | ")}`);
  }
  lines.push("提示：监测条件达成或用户点击「我已完成」后会自动唤醒对应成员；若成员主动操作同一标签页（导航/点击/输入/关标签），对应监测将自动取消。");
  return lines.join("\n");
}

export class BrowserWatcherManager {
  constructor({
    browserBridge = null,
    onTrigger = null,
    onTimeout = null,
    onEvent = null,
    isMemberBusy = null,
    resolveLogicalUrl = null,
    logger = console,
  } = {}) {
    this.browserBridge = browserBridge || null;
    this.onTrigger = typeof onTrigger === "function" ? onTrigger : null;
    this.onTimeout = typeof onTimeout === "function" ? onTimeout : null;
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.isMemberBusy = typeof isMemberBusy === "function" ? isMemberBusy : null;
    this.resolveLogicalUrl = typeof resolveLogicalUrl === "function" ? resolveLogicalUrl : null;
    this.logger = logger || console;

    this._watches = new Map(); // watchId -> internal record
    this._seq = 0;
    this._closed = false;
  }

  _now() {
    return Date.now();
  }

  _resolveUrl(rawUrl, chatId = "") {
    const clean = cleanString(rawUrl, 2048);
    if (!clean) return "";
    if (!this.resolveLogicalUrl) return clean;
    try {
      const mapped = this.resolveLogicalUrl(clean, chatId);
      const next = cleanString(mapped, 2048);
      return next || clean;
    } catch (err) {
      this.logger?.warn?.(`[browser-watcher] resolveLogicalUrl failed: ${err?.message || err}`);
      return clean;
    }
  }

  _backfillBaselineIfNeeded(rec, { url = "", title = "" } = {}) {
    if (!rec) return { urlFilled: false, titleFilled: false };
    let urlFilled = false;
    let titleFilled = false;
    const resolvedUrl = this._resolveUrl(url, rec.chatId);
    if ((!rec.baselineUrl || isBlankUrl(rec.baselineUrl)) && resolvedUrl && !isBlankUrl(resolvedUrl)) {
      rec.baselineUrl = resolvedUrl;
      if (!rec.lastUrl || isBlankUrl(rec.lastUrl)) {
        rec.lastUrl = resolvedUrl;
      }
      urlFilled = true;
    }
    const cleanTitle = cleanString(title, 512);
    if (!rec.baselineTitle && cleanTitle) {
      rec.baselineTitle = cleanTitle;
      if (!rec.lastTitle) {
        rec.lastTitle = cleanTitle;
      }
      titleFilled = true;
    }
    return { urlFilled, titleFilled };
  }

  _allocWatchId() {
    this._seq += 1;
    const rand = crypto.randomBytes(2).toString("hex");
    return `bwatch_${this._now()}_${this._seq}_${rand}`;
  }

  _isBusy(chatId, memberId) {
    if (!this.isMemberBusy) return false;
    try {
      return Boolean(this.isMemberBusy(chatId, memberId));
    } catch (err) {
      this.logger?.warn?.(`[browser-watcher] isMemberBusy failed: ${err.message}`);
      return false;
    }
  }

  _emitEvent(type, payload) {
    if (!this.onEvent || this._closed) return;
    try {
      this.onEvent(type, payload);
    } catch (err) {
      this.logger?.warn?.(`[browser-watcher] onEvent(${type}) failed: ${err.message}`);
    }
  }

  _invokeCallback(fn, label, ...args) {
    if (typeof fn !== "function") return;
    try {
      const ret = fn(...args);
      if (ret && typeof ret.then === "function") {
        ret.catch((err) => {
          this.logger?.warn?.(`[browser-watcher] ${label} async error: ${err?.message || err}`);
        });
      }
    } catch (err) {
      this.logger?.warn?.(`[browser-watcher] ${label} error: ${err?.message || err}`);
    }
  }

  _clearTimers(rec) {
    if (!rec) return;
    if (rec.pollTimer) {
      clearTimeout(rec.pollTimer);
      rec.pollTimer = null;
    }
    if (rec.telemetryTimer) {
      clearTimeout(rec.telemetryTimer);
      rec.telemetryTimer = null;
    }
    if (rec.stabilizeTimer) {
      clearTimeout(rec.stabilizeTimer);
      rec.stabilizeTimer = null;
    }
    if (rec.timeoutTimer) {
      clearTimeout(rec.timeoutTimer);
      rec.timeoutTimer = null;
    }
  }

  _clearActiveProbeTimers(rec) {
    if (!rec) return;
    if (rec.pollTimer) {
      clearTimeout(rec.pollTimer);
      rec.pollTimer = null;
    }
    if (rec.telemetryTimer) {
      clearTimeout(rec.telemetryTimer);
      rec.telemetryTimer = null;
    }
    if (rec.stabilizeTimer) {
      clearTimeout(rec.stabilizeTimer);
      rec.stabilizeTimer = null;
    }
  }

  _serializeWatch(rec) {
    return {
      id: rec.id,
      chatId: rec.chatId,
      memberId: rec.memberId,
      memberLabel: rec.memberLabel,
      target: rec.target,
      tabId: rec.tabId,
      bringToFront: rec.bringToFront,
      reason: rec.reason,
      until: cloneCondition(rec.until),
      matchMode: rec.matchMode,
      baselineUrl: rec.baselineUrl,
      baselineTitle: rec.baselineTitle,
      lastUrl: rec.lastUrl,
      lastTitle: rec.lastTitle,
      resumePrompt: rec.resumePrompt,
      pollIntervalMs: rec.pollIntervalMs,
      timeoutMs: rec.timeoutMs,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      lastCheckedAt: rec.lastCheckedAt,
      checkCount: rec.checkCount,
      status: rec.status,
      pausedForBusy: Boolean(rec.pausedForBusy),
    };
  }

  _getSlotNavState(chatId, target, tabId, summaryOverride = null) {
    const summary = summaryOverride || this.browserBridge?.getSummary?.(chatId) || null;
    if (!summary || typeof summary !== "object") {
      return { url: "", title: "", loading: false };
    }
    if (target === "foreground") {
      const fgTabs = Array.isArray(summary.foregroundTabs) ? summary.foregroundTabs : [];
      if (tabId) {
        const hit = fgTabs.find((t) => t && t.tabId === tabId);
        if (hit) {
          return {
            url: this._resolveUrl(hit.url || "", chatId),
            title: String(hit.title || ""),
            loading: Boolean(hit.loading),
          };
        }
      }
      const activeFgId = cleanString(summary.activeForegroundTabId);
      if (tabId && activeFgId && activeFgId !== tabId) {
        return { url: "", title: "", loading: false };
      }
      const fg = summary.foregroundNavState;
      if (fg && typeof fg === "object") {
        return {
          url: this._resolveUrl(fg.url || "", chatId),
          title: String(fg.title || ""),
          loading: Boolean(fg.loading),
        };
      }
      return {
        url: this._resolveUrl(summary.url || "", chatId),
        title: String(summary.title || ""),
        loading: Boolean(summary.loading),
      };
    }

    const bgTabs = Array.isArray(summary.backgroundTabs) ? summary.backgroundTabs : [];
    if (tabId) {
      const hit = bgTabs.find((t) => t && t.tabId === tabId);
      if (hit) {
        return {
          url: this._resolveUrl(hit.url || "", chatId),
          title: String(hit.title || ""),
          loading: Boolean(hit.loading),
        };
      }
    }
    const bgNav = summary.backgroundNavState;
    if (
      bgNav &&
      typeof bgNav === "object" &&
      (!tabId || !bgTabs.length || summary.activeBackgroundTabId === tabId)
    ) {
      return {
        url: this._resolveUrl(bgNav.url || "", chatId),
        title: String(bgNav.title || ""),
        loading: Boolean(bgNav.loading),
      };
    }
    return { url: "", title: "", loading: false };
  }

  _getEffectivePollIntervalMs(rec) {
    const elapsed = Math.max(0, this._now() - rec.createdAt);
    if (elapsed >= BACKOFF_AFTER_MS) {
      return Math.max(rec.pollIntervalMs, BACKOFF_MIN_POLL_MS);
    }
    return rec.pollIntervalMs;
  }

  _schedulePoll(rec, delayMs) {
    if (!rec || this._closed || rec.status !== "watching" || rec.pausedForBusy) return;
    if (this._watches.get(rec.id) !== rec) return;
    if (rec.pollTimer) {
      clearTimeout(rec.pollTimer);
      rec.pollTimer = null;
    }
    const waitMs = Math.max(0, Number(delayMs) || 0);
    rec.pollTimer = setTimeout(() => {
      rec.pollTimer = null;
      void this._runProbe(rec.id, { source: "poll" });
    }, waitMs);
  }

  _scheduleNextRegularPoll(rec) {
    this._schedulePoll(rec, this._getEffectivePollIntervalMs(rec));
  }

  createWatch(input = {}) {
    if (this._closed) {
      throw makeValidationError("BrowserWatcherManager is closed", 503);
    }
    const raw = input && typeof input === "object" ? input : {};
    const chatId = cleanString(raw.chatId);
    if (!chatId) {
      throw makeValidationError("Missing chatId for browser watch", 400);
    }

    const memberId = cleanString(raw.memberId);
    const memberLabel = cleanString(raw.memberLabel, 120);
    const target = normalizeTarget(raw.target);

    let tabId = "";
    const explicitTabId = cleanString(raw.tabId);
    if (target === "background") {
      if (explicitTabId) {
        tabId = explicitTabId;
      } else {
        const bgInfo = this.browserBridge?.getBackgroundTabs?.(chatId);
        tabId = cleanString(bgInfo?.activeBackgroundTabId) || "bg-1";
      }
    } else if (explicitTabId) {
      tabId = explicitTabId;
    } else {
      const summary = this.browserBridge?.getSummary?.(chatId);
      tabId = cleanString(summary?.activeForegroundTabId);
    }

    const bringToFrontParsed = parseOptionalBool(raw.bringToFront);
    const bringToFront = bringToFrontParsed === undefined ? true : bringToFrontParsed;
    const reason = cleanString(raw.reason, MAX_REASON_LEN);
    const until = normalizeWatchCondition(raw);
    const matchMode = normalizeMatchMode(raw.matchMode ?? raw.until?.matchMode);
    const resumePrompt = cleanString(raw.resumePrompt, MAX_RESUME_PROMPT_LEN);
    const pollIntervalMs = clampNumber(
      raw.pollIntervalMs,
      DEFAULT_WATCH_POLL_MS,
      MIN_WATCH_POLL_MS,
      MAX_WATCH_POLL_MS,
    );
    const timeoutMs = clampNumber(
      raw.timeoutMs,
      DEFAULT_WATCH_TIMEOUT_MS,
      MIN_WATCH_TIMEOUT_MS,
      MAX_WATCH_TIMEOUT_MS,
    );

    const slotNav = this._getSlotNavState(chatId, target, tabId);
    const rawBaselineUrl = cleanString(raw.baselineUrl, 2048) || slotNav.url || "";
    const resolvedBaselineUrl = this._resolveUrl(rawBaselineUrl, chatId);
    const baselineUrl = isBlankUrl(resolvedBaselineUrl) ? "" : resolvedBaselineUrl;
    const baselineTitle = cleanString(raw.baselineTitle, 512) || cleanString(slotNav.title, 512) || "";

    // Replace existing active watch for the same (chatId, memberId)
    let replacedWatchId = null;
    for (const existing of [...this._watches.values()]) {
      if (existing.chatId === chatId && existing.memberId === memberId && existing.status === "watching") {
        replacedWatchId = existing.id;
        existing.status = "cancelled";
        this._clearTimers(existing);
        this._watches.delete(existing.id);
      }
    }

    const now = this._now();
    const pausedForBusy = this._isBusy(chatId, memberId);

    const rec = {
      id: this._allocWatchId(),
      chatId,
      memberId,
      memberLabel,
      target,
      tabId,
      bringToFront,
      reason,
      until,
      matchMode,
      baselineUrl,
      baselineTitle,
      lastUrl: baselineUrl,
      lastTitle: baselineTitle,
      resumePrompt,
      pollIntervalMs,
      timeoutMs,
      createdAt: now,
      expiresAt: now + timeoutMs,
      lastCheckedAt: 0,
      checkCount: 0,
      status: "watching",
      pausedForBusy,
      inFlightProbe: false,
      pendingRecheck: false,
      telemetryDirty: false,
      lastObservedLoading: Boolean(slotNav.loading),
      lastTelemetryNav: null,
      stabilizingSince: 0,
      pendingMatchInfo: null,
      pollTimer: null,
      telemetryTimer: null,
      stabilizeTimer: null,
      timeoutTimer: null,
    };

    this._watches.set(rec.id, rec);

    rec.timeoutTimer = setTimeout(() => {
      rec.timeoutTimer = null;
      this._handleTimeout(rec.id);
    }, rec.timeoutMs);

    if (!rec.pausedForBusy) {
      this._schedulePoll(rec, INITIAL_PROBE_DELAY_MS);
    }

    const watchSnap = this._serializeWatch(rec);
    this._emitEvent("browser_watch_updated", {
      phase: "started",
      chatId,
      watch: watchSnap,
      activeWatches: this.listWatches(chatId),
      bringToFront: watchSnap.bringToFront,
      matchInfo: null,
      ...(replacedWatchId ? { replacedWatchId } : {}),
    });

    return { watch: watchSnap, replacedWatchId };
  }

  handleTelemetryEvent(payload) {
    if (this._closed || !payload || typeof payload !== "object") return;
    const chatId = cleanString(payload.chatId);
    if (!chatId) return;

    const evicted = Array.isArray(payload.evictedTabIds) ? payload.evictedTabIds : [];
    const evictedFg = Array.isArray(payload.evictedForegroundTabIds) ? payload.evictedForegroundTabIds : [];
    const activeForChat = [...this._watches.values()].filter(
      (w) => w.chatId === chatId && w.status === "watching",
    );
    if (activeForChat.length === 0) return;

    if (evicted.length > 0) {
      const evictedSet = new Set(evicted.map((id) => cleanString(id)).filter(Boolean));
      for (const rec of activeForChat) {
        if (rec.target === "background" && evictedSet.has(rec.tabId)) {
          this.cancelWatch(rec.id, { reason: "tab_closed" });
        }
      }
    }

    if (evictedFg.length > 0) {
      const evictedFgSet = new Set(evictedFg.map((id) => cleanString(id)).filter(Boolean));
      for (const rec of activeForChat) {
        if (rec.target === "foreground" && rec.tabId && evictedFgSet.has(rec.tabId)) {
          this.cancelWatch(rec.id, { reason: "tab_closed" });
        }
      }
    }

    for (const rec of activeForChat) {
      if (this._watches.get(rec.id) !== rec || rec.status !== "watching") continue;

      if (rec.target === "foreground" && !rec.tabId) {
        const payloadSource = String(payload.source || "").trim().toLowerCase();
        if (payloadSource !== "background") {
          const candidateFgTabId =
            cleanString(payload.activeForegroundTabId || payload.summary?.activeForegroundTabId) ||
            (payloadSource === "foreground" ? cleanString(payload.tabId) : "");
          if (candidateFgTabId) {
            rec.tabId = candidateFgTabId;
          }
        }
      }

      const slotNav = this._extractTelemetryNavState(rec, payload);
      if (!slotNav) continue;

      const prevUrl = rec.lastUrl || "";
      const prevTitle = rec.lastTitle || "";
      const wasLoading = Boolean(rec.lastObservedLoading);
      const resolvedTelUrl = this._resolveUrl(slotNav.url, rec.chatId);
      const filled = this._backfillBaselineIfNeeded(rec, {
        url: resolvedTelUrl,
        title: slotNav.title,
      });
      const urlChanged = Boolean(
        resolvedTelUrl &&
          normalizeComparableWatchUrl(resolvedTelUrl) !== normalizeComparableWatchUrl(prevUrl),
      );
      const titleChanged = Boolean(slotNav.title && slotNav.title !== prevTitle);

      if (resolvedTelUrl) rec.lastUrl = resolvedTelUrl;
      if (slotNav.title) rec.lastTitle = slotNav.title;
      rec.lastObservedLoading = Boolean(slotNav.loading);
      rec.lastTelemetryNav = {
        url: resolvedTelUrl,
        title: slotNav.title,
        loading: Boolean(slotNav.loading),
        at: this._now(),
      };

      const onlyBaselineFill =
        (filled.urlFilled && !prevUrl && !titleChanged) ||
        (filled.titleFilled && !prevTitle && !urlChanged) ||
        (filled.urlFilled && filled.titleFilled && !prevUrl && !prevTitle);
      const hasNonBaselineConditions = Boolean(
        !isPureUrlOrTitleCondition(rec.until) ||
          rec.until?.urlContains?.length ||
          rec.until?.urlNotContains?.length ||
          rec.until?.urlMatches ||
          rec.until?.titleContains?.length,
      );

      if ((urlChanged || titleChanged) && (!onlyBaselineFill || hasNonBaselineConditions)) {
        rec.telemetryDirty = true;
      }

      if (rec.pausedForBusy) continue;
      if (this._isBusy(rec.chatId, rec.memberId)) {
        this._pauseWatchForBusy(rec);
        continue;
      }

      const loadingFinished = wasLoading && !slotNav.loading;
      const justFinishedStabilizing = rec.stabilizingSince > 0 && !slotNav.loading;
      const meaningfulChange =
        (urlChanged || titleChanged) && (!onlyBaselineFill || hasNonBaselineConditions);
      const shouldFastCheck =
        !slotNav.loading &&
        (meaningfulChange || rec.telemetryDirty || loadingFinished || justFinishedStabilizing);

      if (!shouldFastCheck) continue;
      rec.telemetryDirty = false;

      // Debounce rapid redirects/telemetry bursts by 80ms
      if (rec.telemetryTimer) {
        clearTimeout(rec.telemetryTimer);
        rec.telemetryTimer = null;
      }
      rec.telemetryTimer = setTimeout(() => {
        rec.telemetryTimer = null;
        void this._handleTelemetryDebounced(rec.id);
      }, TELEMETRY_DEBOUNCE_MS);
    }
  }

  _extractTelemetryNavState(rec, payload) {
    const payloadSource = String(payload.source || "").trim().toLowerCase();
    const payloadTabId = cleanString(payload.tabId);

    if (rec.target === "foreground") {
      if (payloadSource === "background") {
        return null;
      }
      const fgList = Array.isArray(payload.foregroundTabs)
        ? payload.foregroundTabs
        : Array.isArray(payload.summary?.foregroundTabs)
          ? payload.summary.foregroundTabs
          : [];
      const activeFgId = cleanString(payload.activeForegroundTabId || payload.summary?.activeForegroundTabId);
      if (rec.tabId) {
        if (payloadSource === "foreground") {
          const eventFgTabId = payloadTabId || activeFgId;
          if (eventFgTabId && eventFgTabId !== rec.tabId) {
            return null;
          }
        }
        const hit = fgList.find((t) => t && t.tabId === rec.tabId);
        if (hit) {
          return {
            url: this._resolveUrl(hit.url || "", rec.chatId),
            title: String(hit.title || ""),
            loading: Boolean(hit.loading),
          };
        }
        if (activeFgId && activeFgId !== rec.tabId) {
          return null;
        }
      }
      const fg = payload.summary?.foregroundNavState;
      if (fg && typeof fg === "object") {
        return {
          url: this._resolveUrl(fg.url || "", rec.chatId),
          title: String(fg.title || ""),
          loading: Boolean(fg.loading),
        };
      }
      if (payloadSource === "foreground" && payload.summary) {
        return {
          url: this._resolveUrl(payload.summary.url || "", rec.chatId),
          title: String(payload.summary.title || ""),
          loading: Boolean(payload.summary.loading),
        };
      }
      return null;
    }

    // Background target
    const bgList = Array.isArray(payload.backgroundTabs)
      ? payload.backgroundTabs
      : Array.isArray(payload.summary?.backgroundTabs)
        ? payload.summary.backgroundTabs
        : [];
    const hit = bgList.find((t) => t && t.tabId === rec.tabId);
    if (hit) {
      return {
        url: this._resolveUrl(hit.url || "", rec.chatId),
        title: String(hit.title || ""),
        loading: Boolean(hit.loading),
      };
    }

    if (payloadSource === "background" && (!payloadTabId || payloadTabId === rec.tabId)) {
      const bgNav = payload.summary?.backgroundNavState;
      if (bgNav && typeof bgNav === "object") {
        return {
          url: this._resolveUrl(bgNav.url || "", rec.chatId),
          title: String(bgNav.title || ""),
          loading: Boolean(bgNav.loading),
        };
      }
    }

    return null;
  }

  async _handleTelemetryDebounced(watchId) {
    const rec = this._watches.get(watchId);
    if (!rec || this._closed || rec.status !== "watching" || rec.pausedForBusy) return;
    if (this._isBusy(rec.chatId, rec.memberId)) {
      this._pauseWatchForBusy(rec);
      return;
    }

    const slotNav = this._getSlotNavState(rec.chatId, rec.target, rec.tabId);
    const telNav = rec.lastTelemetryNav;
    const effectiveUrl = telNav?.url || slotNav.url || rec.lastUrl || "";
    const effectiveTitle = telNav?.title || slotNav.title || rec.lastTitle || "";
    const effectiveLoading = telNav ? Boolean(telNav.loading) : Boolean(slotNav.loading);

    if (isPureUrlOrTitleCondition(rec.until) && !effectiveLoading) {
      const quickEval = evaluateWatchCondition(
        rec.until,
        { url: effectiveUrl, title: effectiveTitle, readyState: "complete" },
        { url: rec.baselineUrl, title: rec.baselineTitle },
        rec.matchMode,
      );
      if (quickEval.matched) {
        // Fast convergence: run a silent probe if available to capture textPreview & confirm readyState;
        // if dispatchCommand is unavailable or transiently fails, converge immediately from telemetry.
        await this._runProbe(rec.id, {
          source: "telemetry_fast",
          telemetryFallbackMatch: quickEval,
        });
        return;
      }
    }

    await this._runProbe(rec.id, { source: "telemetry" });
  }

  _pauseWatchForBusy(rec) {
    if (!rec || rec.status !== "watching") return;
    rec.pausedForBusy = true;
    rec.stabilizingSince = 0;
    rec.pendingMatchInfo = null;
    rec.pendingRecheck = false;
    this._clearActiveProbeTimers(rec);
  }

  async _runProbe(watchId, { source = "poll", telemetryFallbackMatch = null } = {}) {
    const rec = this._watches.get(watchId);
    if (!rec || this._closed || rec.status !== "watching") return;

    if (this._isBusy(rec.chatId, rec.memberId)) {
      this._pauseWatchForBusy(rec);
      return;
    }
    if (rec.pausedForBusy) return;

    if (rec.inFlightProbe) {
      rec.pendingRecheck = true;
      return;
    }

    // Clear active probe/stabilize timers while this probe runs
    if (rec.pollTimer) {
      clearTimeout(rec.pollTimer);
      rec.pollTimer = null;
    }
    if (rec.stabilizeTimer) {
      clearTimeout(rec.stabilizeTimer);
      rec.stabilizeTimer = null;
    }

    rec.inFlightProbe = true;
    rec.pendingRecheck = false;

    let probe = null;
    let probeFailed = false;

    try {
      if (typeof this.browserBridge?.dispatchCommand !== "function") {
        probeFailed = true;
      } else {
        const expression = buildWatchProbeExpression(rec);
        const cmdOpts = {
          action: "eval",
          params: { expression },
          target: rec.target,
          timeoutMs: PROBE_TIMEOUT_MS,
          silent: true,
        };
        if (rec.target === "background" || (rec.target === "foreground" && rec.tabId)) {
          cmdOpts.tabId = rec.tabId;
        }
        const rawRes = await this.browserBridge.dispatchCommand(rec.chatId, cmdOpts);
        if (rec.target === "foreground" && !rec.tabId) {
          const probedTabId =
            cleanString(rawRes && typeof rawRes === "object" ? rawRes.tabId : "") ||
            cleanString(this.browserBridge?.getSummary?.(rec.chatId)?.activeForegroundTabId);
          if (probedTabId) {
            rec.tabId = probedTabId;
          }
        }
        probe = unwrapProbeEvalResult(rawRes);
        if (!probe) probeFailed = true;
      }
    } catch (err) {
      probeFailed = true;
      this.logger?.debug?.(
        `[browser-watcher] silent probe transient error (watch=${rec.id}, source=${source}): ${err?.message || err}`,
      );
    } finally {
      rec.inFlightProbe = false;
    }

    // Re-check liveness after async await
    if (this._closed || this._watches.get(watchId) !== rec || rec.status !== "watching") {
      return;
    }

    rec.lastCheckedAt = this._now();
    rec.checkCount += 1;

    if (this._isBusy(rec.chatId, rec.memberId)) {
      this._pauseWatchForBusy(rec);
      return;
    }

    if (probeFailed || !probe) {
      // Pure URL/title fast path fallback when telemetry already confirmed non-loading match
      if (telemetryFallbackMatch?.matched) {
        const latestSlotNav = this._getSlotNavState(rec.chatId, rec.target, rec.tabId);
        const latestTelNav = rec.lastTelemetryNav;
        const isStillLoading = latestTelNav ? Boolean(latestTelNav.loading) : Boolean(latestSlotNav.loading);
        if (!isStillLoading) {
          const recheck = evaluateWatchCondition(
            rec.until,
            {
              url: latestTelNav?.url || latestSlotNav.url || telemetryFallbackMatch.url,
              title: latestTelNav?.title || latestSlotNav.title || telemetryFallbackMatch.title,
              readyState: "complete",
            },
            { url: rec.baselineUrl, title: rec.baselineTitle },
            rec.matchMode,
          );
          if (recheck.matched) {
            this._completeTriggered(rec, recheck, { manual: false });
            return;
          }
        }
      }

      // Transient navigation error: do not cancel watch; keep retrying
      if (rec.stabilizingSince > 0) {
        const waited = this._now() - rec.stabilizingSince;
        if (waited < LOADING_STABILIZE_MAX_MS) {
          this._scheduleStabilizeProbe(rec, Math.min(LOADING_STABILIZE_POLL_MS, LOADING_STABILIZE_MAX_MS - waited));
          return;
        }
        // Stabilization window elapsed while probe transiently errored; resume normal polling
        rec.stabilizingSince = 0;
        rec.pendingMatchInfo = null;
      }

      if (rec.pendingRecheck) {
        rec.pendingRecheck = false;
        this._schedulePoll(rec, PENDING_RECHECK_DELAY_MS);
      } else {
        this._scheduleNextRegularPoll(rec);
      }
      return;
    }

    const resolvedProbeUrl = this._resolveUrl(probe.url, rec.chatId);
    const resolvedProbe = resolvedProbeUrl !== String(probe.url || "")
      ? { ...probe, url: resolvedProbeUrl }
      : probe;

    if (resolvedProbeUrl) rec.lastUrl = resolvedProbeUrl;
    if (probe.title) rec.lastTitle = String(probe.title);

    // Backfill empty baseline on first valid observation so urlChanged/titleChanged establish baseline without false trigger
    this._backfillBaselineIfNeeded(rec, {
      url: resolvedProbeUrl,
      title: probe.title,
    });

    const evalRes = evaluateWatchCondition(
      rec.until,
      resolvedProbe,
      { url: rec.baselineUrl, title: rec.baselineTitle },
      rec.matchMode,
    );

    if (!evalRes.matched) {
      rec.stabilizingSince = 0;
      rec.pendingMatchInfo = null;
      if (rec.pendingRecheck) {
        rec.pendingRecheck = false;
        this._schedulePoll(rec, PENDING_RECHECK_DELAY_MS);
      } else {
        this._scheduleNextRegularPoll(rec);
      }
      return;
    }

    // Condition matched: check if page is still loading and needs debounce stabilization
    const slotNav = this._getSlotNavState(rec.chatId, rec.target, rec.tabId);
    const isLoading = String(probe.readyState || "").toLowerCase() === "loading" || Boolean(slotNav.loading);

    if (isLoading) {
      const now = this._now();
      if (!rec.stabilizingSince) {
        rec.stabilizingSince = now;
      }
      rec.pendingMatchInfo = evalRes;
      const waited = now - rec.stabilizingSince;
      if (waited < LOADING_STABILIZE_MAX_MS) {
        const nextWait = Math.min(LOADING_STABILIZE_POLL_MS, LOADING_STABILIZE_MAX_MS - waited);
        this._scheduleStabilizeProbe(rec, Math.max(1, nextWait));
        return;
      }
    }

    this._completeTriggered(rec, evalRes, { manual: false });
  }

  _scheduleStabilizeProbe(rec, delayMs) {
    if (!rec || this._closed || rec.status !== "watching" || rec.pausedForBusy) return;
    if (this._watches.get(rec.id) !== rec) return;
    if (rec.stabilizeTimer) {
      clearTimeout(rec.stabilizeTimer);
      rec.stabilizeTimer = null;
    }
    rec.stabilizeTimer = setTimeout(() => {
      rec.stabilizeTimer = null;
      void this._runProbe(rec.id, { source: "stabilize" });
    }, Math.max(1, Number(delayMs) || LOADING_STABILIZE_POLL_MS));
  }

  _completeTriggered(rec, matchInfo, { manual = false } = {}) {
    if (!rec || this._closed) return null;
    if (!manual && (this._watches.get(rec.id) !== rec || rec.status !== "watching")) {
      return null;
    }

    this._clearTimers(rec);
    this._watches.delete(rec.id);
    rec.status = manual ? "resumed_manual" : "triggered";
    rec.pausedForBusy = false;

    const finalMatchInfo = {
      manual: Boolean(manual),
      matchedConditions: Array.isArray(matchInfo?.matchedConditions) ? [...matchInfo.matchedConditions] : [],
      summary: String(matchInfo?.summary || ""),
      url: this._resolveUrl(matchInfo?.url || rec.lastUrl || rec.baselineUrl || "", rec.chatId),
      title: String(matchInfo?.title || rec.lastTitle || rec.baselineTitle || ""),
      readyState: String(matchInfo?.readyState || ""),
      textPreview: cleanString(matchInfo?.textPreview, MAX_TEXT_PREVIEW_LEN),
      matchedAt: this._now(),
    };

    if (finalMatchInfo.url) rec.lastUrl = finalMatchInfo.url;
    if (finalMatchInfo.title) rec.lastTitle = finalMatchInfo.title;

    const watchSnap = this._serializeWatch(rec);
    this._emitEvent("browser_watch_updated", {
      phase: manual ? "resumed_manual" : "triggered",
      chatId: rec.chatId,
      watch: watchSnap,
      activeWatches: this.listWatches(rec.chatId),
      bringToFront: false,
      matchInfo: finalMatchInfo,
    });

    this._invokeCallback(this.onTrigger, "onTrigger", watchSnap, finalMatchInfo);
    return { watch: watchSnap, matchInfo: finalMatchInfo };
  }

  _handleTimeout(watchId) {
    const rec = this._watches.get(watchId);
    if (!rec || this._closed || rec.status !== "watching") return;

    this._clearTimers(rec);
    this._watches.delete(watchId);
    rec.status = "timeout";
    rec.pausedForBusy = false;

    const watchSnap = this._serializeWatch(rec);
    this._emitEvent("browser_watch_updated", {
      phase: "timeout",
      chatId: rec.chatId,
      watch: watchSnap,
      activeWatches: this.listWatches(rec.chatId),
      bringToFront: false,
      reason: "timeout",
      matchInfo: null,
    });

    this._invokeCallback(this.onTimeout, "onTimeout", watchSnap);
  }

  notifyMemberTurnFinished(chatId, memberId = "") {
    if (this._closed) return 0;
    const cid = cleanString(chatId);
    const mid = cleanString(memberId);
    if (!cid) return 0;

    let resumed = 0;
    for (const rec of this._watches.values()) {
      if (rec.chatId !== cid || rec.status !== "watching") continue;
      if (mid && rec.memberId !== mid) continue;
      if (!rec.pausedForBusy) continue;
      if (this._isBusy(rec.chatId, rec.memberId)) continue;

      rec.pausedForBusy = false;
      this._schedulePoll(rec, BUSY_RESUME_PROBE_DELAY_MS);
      resumed += 1;
    }
    return resumed;
  }

  notifyAgentBrowserMutation(chatId, { action = "", target = "", tabId = "", silent = false } = {}) {
    if (this._closed || silent) return [];
    const cid = cleanString(chatId);
    const act = String(action || "").trim().toLowerCase();
    if (!cid || !MUTATION_ACTIONS.has(act)) return [];

    const normTarget = String(target || "").trim().toLowerCase();
    const cleanTabId = cleanString(tabId);
    const cancelReason = act === "close_tab" ? "tab_closed" : "agent_resumed";
    const cancelledIds = [];

    const activeForChat = [...this._watches.values()].filter(
      (w) => w.chatId === cid && w.status === "watching",
    );
    if (activeForChat.length === 0) return [];

    const activeBgTabId =
      cleanString(this.browserBridge?.getBackgroundTabs?.(cid)?.activeBackgroundTabId) || "";
    const activeFgTabId =
      cleanString(this.browserBridge?.getSummary?.(cid)?.activeForegroundTabId) || "";

    for (const rec of activeForChat) {
      if (act === "close_tab") {
        if (normTarget === "foreground") {
          if (rec.target !== "foreground") continue;
          const targetTab = cleanTabId || activeFgTabId;
          if (targetTab && rec.tabId === targetTab) {
            this.cancelWatch(rec.id, { reason: cancelReason });
            cancelledIds.push(rec.id);
          }
          continue;
        }
        if (rec.target !== "background") continue;
        const targetTab = cleanTabId || activeBgTabId;
        if (targetTab && rec.tabId === targetTab) {
          this.cancelWatch(rec.id, { reason: cancelReason });
          cancelledIds.push(rec.id);
        }
        continue;
      }

      const effectiveTarget = normTarget === "foreground" ? "foreground" : "background";
      if (rec.target !== effectiveTarget) continue;

      if (effectiveTarget === "foreground") {
        const effectiveFgTabId = cleanTabId || activeFgTabId;
        if (!rec.tabId || !effectiveFgTabId || rec.tabId === effectiveFgTabId) {
          this.cancelWatch(rec.id, { reason: cancelReason });
          cancelledIds.push(rec.id);
        }
      } else {
        const effectiveTabId = cleanTabId || activeBgTabId || "bg-1";
        if (rec.tabId === effectiveTabId) {
          this.cancelWatch(rec.id, { reason: cancelReason });
          cancelledIds.push(rec.id);
        }
      }
    }

    return cancelledIds;
  }

  handleTabClosed(chatId, tabId, target = "background") {
    if (this._closed) return [];
    const cid = cleanString(chatId);
    const tid = cleanString(tabId);
    if (!cid || !tid) return [];
    const normTarget = normalizeTarget(target);

    const cancelledIds = [];
    for (const rec of [...this._watches.values()]) {
      if (
        rec.chatId === cid &&
        rec.status === "watching" &&
        rec.target === normTarget &&
        rec.tabId === tid
      ) {
        this.cancelWatch(rec.id, { reason: "tab_closed" });
        cancelledIds.push(rec.id);
      }
    }
    return cancelledIds;
  }

  async manualResumeWatch(watchId) {
    const id = cleanString(watchId);
    if (!id || this._closed) return null;
    const rec = this._watches.get(id);
    if (!rec || rec.status !== "watching") return null;

    // Immediately claim & stop timers so concurrent polls/clicks cannot double-fire
    rec.status = "resuming_manual";
    this._clearTimers(rec);
    this._watches.delete(id);

    let url = "";
    let title = "";
    let readyState = "";
    let textPreview = "";

    if (typeof this.browserBridge?.dispatchCommand === "function") {
      try {
        const cmdOpts = {
          action: "eval",
          params: { expression: buildMinimalSnapshotProbeExpression() },
          target: rec.target,
          timeoutMs: MANUAL_RESUME_PROBE_TIMEOUT_MS,
          silent: true,
        };
        if (rec.target === "background" || (rec.target === "foreground" && rec.tabId)) {
          cmdOpts.tabId = rec.tabId;
        }
        const rawRes = await this.browserBridge.dispatchCommand(rec.chatId, cmdOpts);
        if (rec.target === "foreground" && !rec.tabId) {
          const probedTabId =
            cleanString(rawRes && typeof rawRes === "object" ? rawRes.tabId : "") ||
            cleanString(this.browserBridge?.getSummary?.(rec.chatId)?.activeForegroundTabId);
          if (probedTabId) {
            rec.tabId = probedTabId;
          }
        }
        const probe = unwrapProbeEvalResult(rawRes);
        if (probe) {
          url = this._resolveUrl(probe.url, rec.chatId);
          title = cleanString(probe.title, 512);
          readyState = cleanString(probe.readyState, 32);
          textPreview = cleanString(probe.textPreview, MAX_TEXT_PREVIEW_LEN);
        }
      } catch (err) {
        this.logger?.debug?.(
          `[browser-watcher] manualResumeWatch probe fallback to summary (watch=${id}): ${err?.message || err}`,
        );
      }
    }

    if (this._closed) return null;

    if (!url || !title) {
      const slotNav = this._getSlotNavState(rec.chatId, rec.target, rec.tabId);
      if (!url) url = slotNav.url || rec.lastUrl || rec.baselineUrl || "";
      if (!title) title = slotNav.title || rec.lastTitle || rec.baselineTitle || "";
    }

    rec.lastCheckedAt = this._now();
    rec.checkCount += 1;

    return this._completeTriggered(
      rec,
      {
        matchedConditions: ["manual_complete"],
        summary: "用户手动确认已完成操作",
        url,
        title,
        readyState,
        textPreview,
      },
      { manual: true },
    );
  }

  cancelWatch(watchId, { reason = "cancelled" } = {}) {
    const id = cleanString(watchId);
    if (!id) return null;
    const rec = this._watches.get(id);
    if (!rec) return null;

    this._clearTimers(rec);
    this._watches.delete(id);
    rec.status = "cancelled";
    rec.pausedForBusy = false;

    const cleanReason = cleanString(reason, 120) || "cancelled";
    const watchSnap = this._serializeWatch(rec);
    this._emitEvent("browser_watch_updated", {
      phase: "cancelled",
      chatId: rec.chatId,
      watch: watchSnap,
      activeWatches: this.listWatches(rec.chatId),
      bringToFront: false,
      reason: cleanReason,
      matchInfo: null,
    });
    return watchSnap;
  }

  cancelWatchesForChat(chatId, { memberId = "", reason = "cancelled" } = {}) {
    const cid = cleanString(chatId);
    const mid = cleanString(memberId);
    if (!cid) return [];

    const cancelled = [];
    for (const rec of [...this._watches.values()]) {
      if (rec.chatId !== cid) continue;
      if (mid && rec.memberId !== mid) continue;
      const snap = this.cancelWatch(rec.id, { reason });
      if (snap) cancelled.push(snap);
    }
    return cancelled;
  }

  listWatches(chatId = "") {
    const cid = cleanString(chatId);
    const out = [];
    for (const rec of this._watches.values()) {
      if (rec.status !== "watching") continue;
      if (cid && rec.chatId !== cid) continue;
      out.push(this._serializeWatch(rec));
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  getWatch(watchId) {
    const id = cleanString(watchId);
    if (!id) return null;
    const rec = this._watches.get(id);
    if (!rec || rec.status !== "watching") return null;
    return this._serializeWatch(rec);
  }

  close() {
    this._closed = true;
    for (const rec of this._watches.values()) {
      this._clearTimers(rec);
      rec.status = "cancelled";
    }
    this._watches.clear();
  }
}
