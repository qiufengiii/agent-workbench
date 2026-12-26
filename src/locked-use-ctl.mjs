#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:18765";
const BOOLEAN_FLAGS = new Set(["help", "h"]);

const USAGE_TEXT = [
  "Usage: node src/locked-use-ctl.mjs [--bridge <url>] [--chat <chatId>] [--member <memberId>] <command> [options]",
  "",
  "Global Options:",
  "  --bridge <url>      Workbench bridge base URL (env: WORKBENCH_BRIDGE_URL)",
  "  --chat <chatId>     Current collaborative chat ID (env: WORKBENCH_CHAT_ID)",
  "  --member <memberId> Current member ID (env: WORKBENCH_MEMBER_ID)",
  "",
  "Commands:",
  "  status",
  "  acquire [--reason <str>] [--ttl <min>]",
  "  release [--reason <str>]",
  "  help | --help | -h",
].join("\n");

function makeCliError(message, { statusCode = 0, code = "", payload = null } = {}) {
  const err = new Error(message);
  if (statusCode) err.statusCode = statusCode;
  if (code) err.code = code;
  if (payload && typeof payload === "object") {
    if (payload.cooldown !== undefined) err.cooldown = payload.cooldown;
    if (payload.cooldownUntil !== undefined) err.cooldownUntil = payload.cooldownUntil;
    if (payload.cooldownRemainingMs !== undefined) {
      err.cooldownRemainingMs = payload.cooldownRemainingMs;
    }
    if (payload.cooldownReason !== undefined) err.cooldownReason = payload.cooldownReason;
  }
  return err;
}

function parsePositiveNumber(raw, flagName) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw makeCliError(`Invalid positive numeric value for --${flagName}: "${raw}"`);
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

function projectCompactStatus(data) {
  const src = data && typeof data === "object" ? data.status || data : {};
  return {
    ok: true,
    enabled: Boolean(src.enabled),
    autoUnlockForAgentGui: Boolean(
      src.autoUnlockForAgentGui ?? src.config?.autoUnlockForAgentGui,
    ),
    ready: Boolean(src.ready),
    nativeConnected: Boolean(src.nativeConnected),
    screenLocked: Boolean(src.screenLocked),
    lockedUseActive: Boolean(src.lockedUseActive),
    curtainActive: Boolean(src.curtainActive),
    keychainLocked:
      src.keychainLocked === true || src.keychainLocked === false ? src.keychainLocked : null,
    inHumanTakeoverCooldown: Boolean(src.inHumanTakeoverCooldown),
    cooldownRemainingMs: Number(src.cooldownRemainingMs) || 0,
    cooldownReason: String(src.cooldownReason || ""),
    activeLeaseCount: Number(src.activeLeaseCount) || 0,
    lastError: String(src.lastError || ""),
  };
}

export function parseLockedUseCtlArgs(argv = [], env = process.env) {
  const tokens = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  const flags = {};
  const positional = [];

  for (let i = 0; i < tokens.length; i += 1) {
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
        const rawVal = tok.slice(eqIdx + 1);
        if (BOOLEAN_FLAGS.has(key)) {
          const low = rawVal.trim().toLowerCase();
          flags[key] = !(low === "false" || low === "0" || low === "no" || low === "off");
        } else {
          flags[key] = rawVal;
        }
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
  const bridgeUrl = String(
    flags.bridge ||
      resolveEnvValue(env, "WORKBENCH_BRIDGE_URL", /^[A-Z0-9]+_BRIDGE_URL$/) ||
      DEFAULT_BRIDGE_URL,
  )
    .trim()
    .replace(/\/+$/, "");
  const chatId = String(
    flags.chat || resolveEnvValue(env, "WORKBENCH_CHAT_ID", /^[A-Z0-9]+_CHAT_ID$/) || "",
  ).trim();
  const memberId = String(
    flags.member ||
      flags["member-id"] ||
      flags.memberId ||
      resolveEnvValue(env, "WORKBENCH_MEMBER_ID", /^[A-Z0-9]+(?:_[A-Z0-9]+)*_MEMBER_ID$/) ||
      "",
  ).trim();

  if (flags.help || !command || command === "help") {
    return { help: true, usage: USAGE_TEXT, bridgeUrl, chatId, memberId, command: "help" };
  }

  if (command === "status") {
    return {
      command: "status",
      bridgeUrl,
      chatId,
      memberId,
      method: "GET",
      url: `${bridgeUrl}/api/locked-use/status`,
      body: null,
    };
  }

  if (command === "acquire") {
    if (!chatId) {
      throw makeCliError("Missing chatId: set WORKBENCH_CHAT_ID env var or pass --chat <chatId>");
    }
    if (!memberId) {
      throw makeCliError(
        "Missing memberId: set WORKBENCH_MEMBER_ID env var or pass --member <memberId>",
      );
    }
    const body = { chatId, memberId };
    if (flags.reason !== undefined && String(flags.reason).trim()) {
      body.reason = String(flags.reason).trim();
    }
    if (flags.ttl !== undefined && String(flags.ttl).trim() !== "") {
      body.ttlMinutes = parsePositiveNumber(flags.ttl, "ttl");
    } else if (flags.ttlMinutes !== undefined && String(flags.ttlMinutes).trim() !== "") {
      body.ttlMinutes = parsePositiveNumber(flags.ttlMinutes, "ttlMinutes");
    }
    return {
      command: "acquire",
      bridgeUrl,
      chatId,
      memberId,
      method: "POST",
      url: `${bridgeUrl}/api/locked-use/agent/acquire`,
      body,
    };
  }

  if (command === "release") {
    if (!chatId) {
      throw makeCliError("Missing chatId: set WORKBENCH_CHAT_ID env var or pass --chat <chatId>");
    }
    if (!memberId) {
      throw makeCliError(
        "Missing memberId: set WORKBENCH_MEMBER_ID env var or pass --member <memberId>",
      );
    }
    const body = { chatId, memberId };
    if (flags.reason !== undefined && String(flags.reason).trim()) {
      body.reason = String(flags.reason).trim();
    }
    return {
      command: "release",
      bridgeUrl,
      chatId,
      memberId,
      method: "POST",
      url: `${bridgeUrl}/api/locked-use/agent/release`,
      body,
    };
  }

  throw makeCliError(`Unknown locked-use-ctl command: "${command}". Run with --help for usage.`);
}

export async function runLockedUseCtl(
  argv = [],
  { env = process.env, fetchImpl = globalThis.fetch } = {},
) {
  const parsed = parseLockedUseCtlArgs(argv, env);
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
    throw makeCliError(`Failed to reach bridge at ${parsed.bridgeUrl}: ${err.message}`, {
      statusCode: 503,
    });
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
    throw makeCliError(msg, {
      statusCode: res.status,
      code: typeof data?.code === "string" ? data.code : "",
      payload: data,
    });
  }

  if (parsed.command === "status") {
    return projectCompactStatus(data);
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
  runLockedUseCtl(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((err) => {
      const payload = {
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || String(err),
        ...(err?.statusCode ? { statusCode: err.statusCode } : {}),
        ...(err?.cooldownRemainingMs !== undefined
          ? { cooldownRemainingMs: err.cooldownRemainingMs }
          : {}),
        ...(err?.cooldownReason !== undefined ? { cooldownReason: err.cooldownReason } : {}),
      };
      process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = 1;
    });
}
