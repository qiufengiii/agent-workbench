#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:18765";

const BOOLEAN_FLAGS = new Set(["live", "clear", "no-clear", "enter", "failed", "help", "h"]);

const USAGE_TEXT = [
  "Usage: node src/browser-ctl.mjs [--bridge <url>] [--chat <chatId>] [--target background|foreground] <command> [options]",
  "",
  "Global Options:",
  "  --target background|foreground  Execution slot (default: background; non-intrusive)",
  "",
  "Commands:",
  "  state [--live] [--target background|foreground]",
  "  navigate <url> [--url <url>] [--wait <ms>] [--timeout <ms>] [--target background|foreground]",
  "  reload | back | forward [--target background|foreground]",
  "  console [--level all|error|warn|log|info|debug] [--source all|foreground|background] [--q <str>] [--limit <n>] [--since <ts>] [--clear]",
  "  network [--failed] [--kind all|fetch|xhr|resource|api] [--source all|foreground|background] [--filter <str>] [--status <code|4xx|5xx|err>] [--limit <n>] [--since <ts>] [--clear]",
  "  click (--selector <css> | --text <str> | --x <n> --y <n>) [--target background|foreground]",
  "  type|fill --selector <css> --text <str> [--clear|--no-clear] [--enter] [--target background|foreground]",
  "  select --selector <css> --value <val> [--target background|foreground]",
  "  scroll [--selector <css>] [--x <n>] [--y <n>] [--delta-y <n>] [--target background|foreground]",
  "  press <key> [--selector <css>] [--target background|foreground]",
  "  wait (--selector <css> | --text <str>) [--timeout <ms>] [--target background|foreground]",
  "  dom [--selector <css>] [--mode interactive|text|html] [--max-chars <n>] [--target background|foreground]",
  "  eval <jsExpression> [--target background|foreground]",
  "  screenshot [--title <str>] [--linked-test <id>] [--target background|foreground]",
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

export function parseBrowserCtlArgs(argv = [], env = process.env) {
  const tokens = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  const flags = {};
  const positional = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    if (tok === "-h" || tok === "--help") {
      flags.help = true;
      continue;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 2) {
        const key = tok.slice(2, eqIdx).trim();
        const val = tok.slice(eqIdx + 1);
        flags[key] = val;
      } else {
        const key = tok.slice(2).trim();
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < tokens.length) {
          flags[key] = tokens[++i];
        } else {
          flags[key] = "";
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
  const withTarget = (body) => (target ? { ...body, target } : body);

  const base = `${bridgeUrl}/api/chats/${encodeURIComponent(chatId)}/browser`;

  if (command === "state") {
    const qs = new URLSearchParams();
    if (flags.live) qs.set("live", "1");
    if (target) qs.set("target", target);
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
