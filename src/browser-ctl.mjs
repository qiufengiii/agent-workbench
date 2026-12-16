#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:18765";

const BOOLEAN_FLAGS = new Set([
  "live",
  "clear",
  "no-clear",
  "enter",
  "failed",
  "new-tab",
  "same-tab",
  "reuse-tab",
  "url-changed",
  "title-changed",
  "no-bring-to-front",
  "all",
  "help",
  "h",
]);

const USAGE_TEXT = [
  "Usage: node src/browser-ctl.mjs [--bridge <url>] [--chat <chatId>] [--target background|foreground] [--tab <tabId>] <command> [options]",
  "",
  "Global Options:",
  "  --target background|foreground  Execution slot (default: background; non-intrusive)",
  "  --tab <tabId>                   Target specific tab (e.g. bg-1, bg-2; default: active tab)",
  "",
  "Commands:",
  "  tabs",
  "  new-tab [url] [--url <url>] [--wait <ms>] [--timeout <ms>]",
  "  switch-tab <tabId>",
  "  close-tab [tabId]",
  "  state [--live] [--target background|foreground] [--tab <tabId>]",
  "  navigate <url> [--url <url>] [--new-tab|--same-tab] [--tab <tabId>] [--wait <ms>] [--timeout <ms>] [--target background|foreground]",
  "  reload | back | forward [--target background|foreground] [--tab <tabId>]",
  "  console [--level all|error|warn|log|info|debug] [--source all|foreground|background] [--q <str>] [--limit <n>] [--since <ts>] [--clear]",
  "  network [--failed] [--kind all|fetch|xhr|resource|api] [--source all|foreground|background] [--filter <str>] [--status <code|4xx|5xx|err>] [--limit <n>] [--since <ts>] [--clear]",
  "  click (--selector <css> | --text <str> | --x <n> --y <n>) [--target background|foreground] [--tab <tabId>]",
  "  type|fill --selector <css> --text <str> [--clear|--no-clear] [--enter] [--target background|foreground] [--tab <tabId>]",
  "  select --selector <css> --value <val> [--target background|foreground] [--tab <tabId>]",
  "  scroll [--selector <css>] [--x <n>] [--y <n>] [--delta-y <n>] [--target background|foreground] [--tab <tabId>]",
  "  press <key> [--selector <css>] [--target background|foreground] [--tab <tabId>]",
  "  wait (--selector <css> | --text <str>) [--timeout <ms>] [--target background|foreground] [--tab <tabId>]",
  "  dom [--selector <css>] [--mode interactive|text|html] [--max-chars <n>] [--target background|foreground] [--tab <tabId>]",
  "  eval <jsExpression> [--target background|foreground] [--tab <tabId>]",
  "  screenshot [--title <str>] [--linked-test <id>] [--target background|foreground] [--tab <tabId>]",
  "  watches",
  "  watch [--reason <str>] [--resume <str>] [--member <memberId>|--member-id <memberId>] [--selector <css>] [--selector-gone <css>] [--text <str>] [--text-gone <str>] [--url-changed] [--url-contains <str>] [--url-not-contains <str>] [--url-matches <regex>] [--title-changed] [--title-contains <str>] [--js <expr>] [--match-mode any|all] [--poll <ms>] [--timeout <ms>] [--no-bring-to-front] [--target background|foreground] [--tab <tabId>]",
  "  unwatch [watchId] [--member-id <memberId>|--member <memberId>] [--all]",
].join("\n");

function makeCliError(message, statusCode = 0) {
  const err = new Error(message);
  if (statusCode) err.statusCode = statusCode;
  return err;
}

function parseFiniteNumber(raw, flagName) {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw makeCliError(`Invalid numeric value for --${flagName}: "${raw}"`);
  }
  return n;
}

function resolveEnvValue(env, primaryKey, suffixRe) {
  if (!env || typeof env !== "object") return "";
  if (env[primaryKey]) return String(env[primaryKey]);
  for (const [key, value] of Object.entries(env)) {
    if (value && suffixRe.test(key)) return String(value);
  }
  return "";
}

function splitCommaValues(raw, { preserveBrackets = false } = {}) {
  const text = String(raw ?? "");
  if (!text.trim()) return [];
  const out = [];
  let cur = "";
  let quote = "";
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === "," && !quote && paren === 0 && bracket === 0 && brace === 0) {
        cur += ",";
        i++;
        continue;
      }
      cur += ch + next;
      i++;
      continue;
    }
    if (preserveBrackets) {
      if (quote) {
        cur += ch;
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "(") {
        paren++;
        cur += ch;
        continue;
      }
      if (ch === ")" && paren > 0) {
        paren--;
        cur += ch;
        continue;
      }
      if (ch === "[") {
        bracket++;
        cur += ch;
        continue;
      }
      if (ch === "]" && bracket > 0) {
        bracket--;
        cur += ch;
        continue;
      }
      if (ch === "{") {
        brace++;
        cur += ch;
        continue;
      }
      if (ch === "}" && brace > 0) {
        brace--;
        cur += ch;
        continue;
      }
    }
    if (ch === "," && !quote && paren === 0 && bracket === 0 && brace === 0) {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }

  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

function collectConditionValues(flagValues, keys, { splitCommas = true, preserveBrackets = false } = {}) {
  const primaryFlag = keys[0];
  const out = [];
  const seen = new Set();
  let hadFlag = false;

  for (const key of keys) {
    const rawList = flagValues[key];
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    hadFlag = true;
    for (const raw of rawList) {
      const parts = splitCommas
        ? splitCommaValues(raw, { preserveBrackets })
        : [String(raw ?? "").trim()].filter(Boolean);
      for (const item of parts) {
        if (!seen.has(item)) {
          seen.add(item);
          out.push(item);
        }
      }
    }
  }

  if (hadFlag && out.length === 0) {
    throw makeCliError(`Missing value for --${primaryFlag}`);
  }
  return out;
}

function combineJsExpressions(list, matchMode = "any") {
  if (list.length === 0) return "";
  if (list.length === 1) return list[0];
  const joiner = matchMode === "all" ? " && " : " || ";
  return list
    .map((code) => {
      try {
        new Function(`return (\n${code}\n);`);
        return `Boolean((${code}))`;
      } catch {
        return `Boolean((function(){\n${code}\n})())`;
      }
    })
    .join(joiner);
}

export function parseBrowserCtlArgs(argv = [], env = process.env) {
  const tokens = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  const flags = {};
  const flagValues = {};
  const positional = [];

  const setFlag = (key, val) => {
    flags[key] = val;
    if (!flagValues[key]) flagValues[key] = [];
    flagValues[key].push(val);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    if (tok === "-h" || tok === "--help") {
      setFlag("help", true);
      continue;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 2) {
        const key = tok.slice(2, eqIdx).trim();
        const rawVal = tok.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          const low = rawVal.trim().toLowerCase();
          setFlag(key, !(low === "false" || low === "0" || low === "no" || low === "off"));
        } else {
          setFlag(key, rawVal);
        }
      } else {
        const key = tok.slice(2).trim();
        if (BOOLEAN_FLAGS.has(key)) {
          setFlag(key, true);
        } else if (i + 1 < tokens.length) {
          setFlag(key, tokens[++i]);
        } else {
          setFlag(key, "");
        }
      }
      continue;
    }
    positional.push(tok);
  }

  const command = String(positional[0] || "").trim().toLowerCase();
  const rest = positional.slice(1);
  const bridgeUrl = String(
    flags.bridge || resolveEnvValue(env, "WORKBENCH_BRIDGE_URL", /^[A-Z0-9]+_BRIDGE_URL$/) || DEFAULT_BRIDGE_URL,
  )
    .trim()
    .replace(/\/+$/, "");
  const chatId = String(
    flags.chat || resolveEnvValue(env, "WORKBENCH_CHAT_ID", /^[A-Z0-9]+_CHAT_ID$/) || "",
  ).trim();
  const memberId = String(
    flags["member-id"] ||
      flags.memberId ||
      flags.member ||
      resolveEnvValue(env, "WORKBENCH_MEMBER_ID", /^[A-Z0-9]+(?:_[A-Z0-9]+)*_MEMBER_ID$/) ||
      "",
  ).trim();

  if (flags.help || !command || command === "help") {
    return { help: true, usage: USAGE_TEXT, bridgeUrl, chatId, command: "help" };
  }

  if (!chatId) {
    throw makeCliError("Missing chatId: set WORKBENCH_CHAT_ID env var or pass --chat <chatId>");
  }

  let target = "";
  if ("target" in flags) {
    const t = String(flags.target || "").trim().toLowerCase();
    if (t !== "background" && t !== "foreground") {
      throw makeCliError(`Invalid --target "${flags.target}": expected background or foreground`);
    }
    target = t;
  }
  const tabId = String(flags.tab || "").trim();
  const withTarget = (body) => ({
    ...body,
    ...(target ? { target } : {}),
    ...(tabId ? { tabId } : {}),
  });

  const base = `${bridgeUrl}/api/chats/${encodeURIComponent(chatId)}/browser`;

  if (command === "tabs") {
    return {
      command,
      bridgeUrl,
      chatId,
      method: "GET",
      url: `${base}/tabs`,
      body: null,
    };
  }

  if (command === "new-tab" || command === "new_tab") {
    const targetUrl = String(flags.url || rest[0] || "").trim();
    const params = {};
    if (targetUrl) params.url = targetUrl;
    let reqTimeoutMs;
    if (flags.wait !== undefined && flags.wait !== "") {
      params.waitMs = parseFiniteNumber(flags.wait, "wait");
    }
    if (flags.timeout !== undefined && flags.timeout !== "") {
      params.timeoutMs = parseFiniteNumber(flags.timeout, "timeout");
      reqTimeoutMs = params.timeoutMs + (params.waitMs || 0) + 5000;
    }
    return {
      command: "new-tab",
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({
        action: "new_tab",
        params,
        ...(reqTimeoutMs ? { timeoutMs: reqTimeoutMs } : {}),
      }),
    };
  }

  if (command === "switch-tab" || command === "switch_tab") {
    const switchId = String(flags.tab || rest[0] || "").trim();
    if (!switchId) {
      throw makeCliError("switch-tab requires a tabId: switch-tab <tabId>");
    }
    return {
      command: "switch-tab",
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: {
        action: "switch_tab",
        params: { tabId: switchId },
        tabId: switchId,
        ...(target ? { target } : {}),
      },
    };
  }

  if (command === "close-tab" || command === "close_tab") {
    const closeId = String(flags.tab || rest[0] || "").trim();
    return {
      command: "close-tab",
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: {
        action: "close_tab",
        params: closeId ? { tabId: closeId } : {},
        ...(closeId ? { tabId: closeId } : {}),
        ...(target ? { target } : {}),
      },
    };
  }

  if (command === "state") {
    const qs = new URLSearchParams();
    if (flags.live) qs.set("live", "1");
    if (target) qs.set("target", target);
    if (tabId) qs.set("tabId", tabId);
    const queryStr = qs.toString();
    return {
      command,
      bridgeUrl,
      chatId,
      method: "GET",
      url: `${base}/state${queryStr ? `?${queryStr}` : ""}`,
      body: null,
    };
  }

  if (command === "navigate") {
    const targetUrl = String(flags.url || rest[0] || "").trim();
    if (!targetUrl) {
      throw makeCliError("navigate requires a URL: navigate <url> or --url <url>");
    }
    const wantsNewTab = Boolean(flags["new-tab"]);
    const wantsSameTab = Boolean(flags["same-tab"] || flags["reuse-tab"]);
    if (wantsNewTab && wantsSameTab) {
      throw makeCliError("navigate cannot combine --new-tab with --same-tab");
    }
    const params = { url: targetUrl };
    let reqTimeoutMs;
    if (flags.wait !== undefined && flags.wait !== "") {
      params.waitMs = parseFiniteNumber(flags.wait, "wait");
    }
    if (flags.timeout !== undefined && flags.timeout !== "") {
      params.timeoutMs = parseFiniteNumber(flags.timeout, "timeout");
      reqTimeoutMs = params.timeoutMs + (params.waitMs || 0) + 5000;
    }
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({
        action: "navigate",
        params,
        ...(wantsNewTab ? { newTab: true } : {}),
        ...(wantsSameTab ? { sameTab: true } : {}),
        ...(reqTimeoutMs ? { timeoutMs: reqTimeoutMs } : {}),
      }),
    };
  }

  if (command === "reload" || command === "back" || command === "forward") {
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: command, params: {} }),
    };
  }

  if (command === "console") {
    if (flags.clear) {
      return {
        command,
        bridgeUrl,
        chatId,
        method: "DELETE",
        url: `${base}/console`,
        body: null,
      };
    }
    const qs = new URLSearchParams();
    if (flags.level) qs.set("level", String(flags.level));
    if (flags.source) qs.set("source", String(flags.source));
    if (flags.q) qs.set("q", String(flags.q));
    if (flags.limit !== undefined && flags.limit !== "") qs.set("limit", String(parseFiniteNumber(flags.limit, "limit")));
    if (flags.since !== undefined && flags.since !== "") qs.set("since", String(parseFiniteNumber(flags.since, "since")));
    const queryStr = qs.toString();
    return {
      command,
      bridgeUrl,
      chatId,
      method: "GET",
      url: `${base}/console${queryStr ? `?${queryStr}` : ""}`,
      body: null,
    };
  }

  if (command === "network") {
    if (flags.clear) {
      return {
        command,
        bridgeUrl,
        chatId,
        method: "DELETE",
        url: `${base}/network`,
        body: null,
      };
    }
    const qs = new URLSearchParams();
    if (flags.failed) qs.set("failed", "1");
    if (flags.kind) qs.set("kind", String(flags.kind));
    if (flags.source) qs.set("source", String(flags.source));
    if (flags.filter) qs.set("filter", String(flags.filter));
    if (flags.status) qs.set("status", String(flags.status));
    if (flags.limit !== undefined && flags.limit !== "") qs.set("limit", String(parseFiniteNumber(flags.limit, "limit")));
    if (flags.since !== undefined && flags.since !== "") qs.set("since", String(parseFiniteNumber(flags.since, "since")));
    const queryStr = qs.toString();
    return {
      command,
      bridgeUrl,
      chatId,
      method: "GET",
      url: `${base}/network${queryStr ? `?${queryStr}` : ""}`,
      body: null,
    };
  }

  if (command === "click") {
    const params = {};
    if (flags.selector) params.selector = String(flags.selector);
    if (flags.text) params.text = String(flags.text);
    if (flags.x !== undefined && flags.x !== "") params.x = parseFiniteNumber(flags.x, "x");
    if (flags.y !== undefined && flags.y !== "") params.y = parseFiniteNumber(flags.y, "y");
    const hasCoords = params.x !== undefined && params.y !== undefined;
    if (!params.selector && !params.text && !hasCoords) {
      throw makeCliError("click requires --selector <css>, --text <str>, or both --x <n> --y <n>");
    }
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: "click", params }),
    };
  }

  if (command === "type" || command === "fill") {
    const selector = String(flags.selector || "").trim();
    if (!selector) {
      throw makeCliError(`${command} requires --selector <css>`);
    }
    if (flags.text === undefined) {
      throw makeCliError(`${command} requires --text <str>`);
    }
    const clear = flags["no-clear"] ? false : Boolean(flags.clear || command === "fill");
    const pressEnter = Boolean(flags.enter);
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({
        action: command,
        params: {
          selector,
          text: String(flags.text),
          clear,
          pressEnter,
        },
      }),
    };
  }

  if (command === "select") {
    const selector = String(flags.selector || "").trim();
    if (!selector) throw makeCliError("select requires --selector <css>");
    if (flags.value === undefined) throw makeCliError("select requires --value <val>");
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({
        action: "select",
        params: { selector, value: String(flags.value) },
      }),
    };
  }

  if (command === "scroll") {
    const params = {};
    if (flags.selector) params.selector = String(flags.selector);
    if (flags.x !== undefined && flags.x !== "") params.x = parseFiniteNumber(flags.x, "x");
    if (flags.y !== undefined && flags.y !== "") params.y = parseFiniteNumber(flags.y, "y");
    if (flags["delta-y"] !== undefined && flags["delta-y"] !== "") {
      params.deltaY = parseFiniteNumber(flags["delta-y"], "delta-y");
    } else if (flags.deltaY !== undefined && flags.deltaY !== "") {
      params.deltaY = parseFiniteNumber(flags.deltaY, "deltaY");
    }
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: "scroll", params }),
    };
  }

  if (command === "press") {
    const key = String(flags.key || rest[0] || "").trim();
    if (!key) throw makeCliError("press requires a key name: press <key> [--selector <css>]");
    const params = { key };
    if (flags.selector) params.selector = String(flags.selector);
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: "press_key", params }),
    };
  }

  if (command === "wait") {
    const params = {};
    if (flags.selector) params.selector = String(flags.selector);
    if (flags.text) params.text = String(flags.text);
    if (!params.selector && !params.text) {
      throw makeCliError("wait requires --selector <css> or --text <str>");
    }
    let reqTimeoutMs;
    if (flags.timeout !== undefined && flags.timeout !== "") {
      params.timeoutMs = parseFiniteNumber(flags.timeout, "timeout");
      reqTimeoutMs = params.timeoutMs + 3000;
    }
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({
        action: "wait_for",
        params,
        ...(reqTimeoutMs ? { timeoutMs: reqTimeoutMs } : {}),
      }),
    };
  }

  if (command === "dom") {
    const mode = String(flags.mode || "interactive").trim().toLowerCase();
    if (!["interactive", "text", "html"].includes(mode)) {
      throw makeCliError(`Invalid dom --mode "${mode}": expected interactive, text, or html`);
    }
    const params = { mode };
    if (flags.selector) params.selector = String(flags.selector);
    if (flags["max-chars"] !== undefined && flags["max-chars"] !== "") {
      params.maxChars = parseFiniteNumber(flags["max-chars"], "max-chars");
    } else if (flags.maxChars !== undefined && flags.maxChars !== "") {
      params.maxChars = parseFiniteNumber(flags.maxChars, "maxChars");
    }
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: "dom", params }),
    };
  }

  if (command === "eval") {
    const expression = String(flags.expression || flags.expr || rest.join(" ") || "").trim();
    if (!expression) throw makeCliError("eval requires a JavaScript expression: eval <jsExpression>");
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: "eval", params: { expression } }),
    };
  }

  if (command === "screenshot") {
    const params = {};
    if (flags.title) params.title = String(flags.title);
    if (flags["linked-test"]) params.linkedTestId = String(flags["linked-test"]);
    else if (flags.linkedTestId) params.linkedTestId = String(flags.linkedTestId);
    return {
      command,
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/command`,
      body: withTarget({ action: "screenshot", params }),
    };
  }

  if (command === "watches") {
    return {
      command: "watches",
      bridgeUrl,
      chatId,
      method: "GET",
      url: `${base}/watches`,
      body: null,
    };
  }

  if (command === "watch") {
    const reason = String(flags.reason || "").trim();
    const resumePrompt = String(flags.resume || flags["resume-prompt"] || flags.resumePrompt || "").trim();

    let matchMode = "";
    if ("match-mode" in flags || "matchMode" in flags) {
      const rawMode = String(flags["match-mode"] ?? flags.matchMode ?? "").trim().toLowerCase();
      if (rawMode !== "any" && rawMode !== "all") {
        throw makeCliError(`Invalid --match-mode "${flags["match-mode"] ?? flags.matchMode}": expected any or all`);
      }
      matchMode = rawMode;
    }

    let pollIntervalMs;
    const rawPoll = flags.poll !== undefined ? flags.poll : flags.pollIntervalMs;
    if (rawPoll !== undefined) {
      if (rawPoll === "") {
        throw makeCliError('Invalid numeric value for --poll: ""');
      }
      pollIntervalMs = parseFiniteNumber(rawPoll, "poll");
      if (pollIntervalMs <= 0) {
        throw makeCliError(`Invalid --poll "${rawPoll}": expected a positive number`);
      }
    }

    let timeoutMs;
    const rawTimeout = flags.timeout !== undefined ? flags.timeout : flags.timeoutMs;
    if (rawTimeout !== undefined) {
      if (rawTimeout === "") {
        throw makeCliError('Invalid numeric value for --timeout: ""');
      }
      timeoutMs = parseFiniteNumber(rawTimeout, "timeout");
      if (timeoutMs <= 0) {
        throw makeCliError(`Invalid --timeout "${rawTimeout}": expected a positive number`);
      }
    }

    const selector = collectConditionValues(flagValues, ["selector"], { splitCommas: true, preserveBrackets: true });
    const selectorGone = collectConditionValues(flagValues, ["selector-gone", "selectorGone"], {
      splitCommas: true,
      preserveBrackets: true,
    });
    const text = collectConditionValues(flagValues, ["text"], { splitCommas: true, preserveBrackets: false });
    const textGone = collectConditionValues(flagValues, ["text-gone", "textGone"], {
      splitCommas: true,
      preserveBrackets: false,
    });
    const urlContains = collectConditionValues(flagValues, ["url-contains", "urlContains"], {
      splitCommas: true,
      preserveBrackets: false,
    });
    const urlNotContains = collectConditionValues(flagValues, ["url-not-contains", "urlNotContains"], {
      splitCommas: true,
      preserveBrackets: false,
    });
    const urlMatchesList = collectConditionValues(flagValues, ["url-matches", "urlMatches"], {
      splitCommas: true,
      preserveBrackets: true,
    });
    const titleContains = collectConditionValues(flagValues, ["title-contains", "titleContains"], {
      splitCommas: true,
      preserveBrackets: false,
    });
    const jsList = collectConditionValues(flagValues, ["js"], { splitCommas: false });

    for (const pattern of urlMatchesList) {
      try {
        new RegExp(pattern);
      } catch (err) {
        throw makeCliError(`Invalid regex for --url-matches "${pattern}": ${err.message}`);
      }
    }

    const until = {};
    if (selector.length) until.selector = selector;
    if (selectorGone.length) until.selectorGone = selectorGone;
    if (text.length) until.text = text;
    if (textGone.length) until.textGone = textGone;
    if (flags["url-changed"] === true) until.urlChanged = true;
    if (urlContains.length) until.urlContains = urlContains;
    if (urlNotContains.length) until.urlNotContains = urlNotContains;
    if (urlMatchesList.length === 1) {
      until.urlMatches = urlMatchesList[0];
    } else if (urlMatchesList.length > 1) {
      until.urlMatches = urlMatchesList.map((p) => `(?:${p})`).join("|");
    }
    if (flags["title-changed"] === true) until.titleChanged = true;
    if (titleContains.length) until.titleContains = titleContains;
    if (jsList.length === 1) {
      until.js = jsList[0];
    } else if (jsList.length > 1) {
      until.js = combineJsExpressions(jsList, matchMode || "any");
    }

    if (Object.keys(until).length === 0) {
      until.urlChanged = true;
    }

    const bringToFront = flags["no-bring-to-front"] ? false : true;

    return {
      command: "watch",
      bridgeUrl,
      chatId,
      method: "POST",
      url: `${base}/watches`,
      body: withTarget({
        ...(memberId ? { memberId } : {}),
        ...(reason ? { reason } : {}),
        ...(resumePrompt ? { resumePrompt } : {}),
        until,
        ...(matchMode ? { matchMode } : {}),
        ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        bringToFront,
      }),
    };
  }

  if (command === "unwatch") {
    const watchId = String(flags.id || flags["watch-id"] || rest[0] || "").trim();
    const wantsAll = Boolean(flags.all);
    const hasExplicitMember = Boolean(flags["member-id"] || flags.memberId || flags.member);
    if (wantsAll && watchId) {
      throw makeCliError("unwatch cannot combine watchId with --all");
    }
    if (wantsAll && hasExplicitMember) {
      throw makeCliError("unwatch cannot combine --member/--member-id with --all");
    }
    let targetUrl;
    if (watchId) {
      targetUrl = `${base}/watches/${encodeURIComponent(watchId)}`;
    } else if (wantsAll) {
      targetUrl = `${base}/watches`;
    } else if (memberId) {
      targetUrl = `${base}/watches?memberId=${encodeURIComponent(memberId)}`;
    } else {
      targetUrl = `${base}/watches`;
    }
    return {
      command: "unwatch",
      bridgeUrl,
      chatId,
      method: "DELETE",
      url: targetUrl,
      body: null,
    };
  }

  throw makeCliError(`Unknown browser-ctl command: "${command}". Run with --help for usage.`);
}

export async function runBrowserCtl(argv = [], { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const parsed = parseBrowserCtlArgs(argv, env);
  if (parsed.help) {
    return { ok: true, usage: parsed.usage };
  }

  const init = {
    method: parsed.method,
    headers: { Accept: "application/json" },
  };
  if (parsed.body !== null && parsed.body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(parsed.body);
  }

  let res;
  try {
    res = await fetchImpl(parsed.url, init);
  } catch (err) {
    throw makeCliError(`Failed to reach bridge at ${parsed.bridgeUrl}: ${err.message}`, 503);
  }

  const rawText = await res.text();
  let data = null;
  if (rawText.trim()) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = { raw: rawText };
    }
  } else {
    data = {};
  }

  if (!res.ok || data?.ok === false) {
    const msg = data?.error || `HTTP ${res.status} ${res.statusText || ""}`.trim();
    throw makeCliError(msg, res.status);
  }

  return data;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const scriptPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(process.argv[1]));
    return scriptPath === entryPath;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runBrowserCtl(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((err) => {
      const payload = {
        ok: false,
        error: err?.message || String(err),
        ...(err?.statusCode ? { statusCode: err.statusCode } : {}),
      };
      process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = 1;
    });
}
