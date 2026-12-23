/**
 * Low-level command & HTTP/HTTPS dispatchers for StandardHooksManager.
 *
 * - Command handlers run directly via `spawn(..., { shell: false })` inside the
 *   verified plugin directory, receive one UTF-8 JSON line on stdin, and are
 *   killed deterministically on timeout (SIGTERM -> SIGKILL).
 * - HTTP/HTTPS handlers allow plaintext HTTP only on loopback hosts, force
 *   HTTPS elsewhere, reject redirects, and pin DNS resolution to validated IPs.
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";

import {
  DEFAULT_HOOK_TIMEOUT_MS,
  buildSafeHookEnv,
  clampHookTimeoutMs,
  isBlockedNonLoopbackIp,
  validateWebhookUrl,
} from "./hook-security.mjs";

const MAX_STDERR_BYTES = 8 * 1024;
const NODE_SCRIPT_EXTS = new Set([".mjs", ".js", ".cjs"]);

export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

export function runCommandHandler(hook, handler, envelope, activeCleanups) {
  const timeoutMs = clampHookTimeoutMs(handler.timeoutMs, hook.timeoutMs);
  return new Promise((resolve) => {
    let settled = false;
    let killTimer = null;
    let stderr = "";
    let bin = handler.realCommand;
    let args = handler.args || [];
    if (NODE_SCRIPT_EXTS.has(path.extname(handler.realCommand).toLowerCase())) {
      try {
        fs.accessSync(handler.realCommand, fs.constants.X_OK);
      } catch {
        bin = process.execPath;
        args = [handler.realCommand, ...args];
      }
    }
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      clearTimeout(timer);
      activeCleanups.delete(abort);
      resolve(result);
    };
    const abort = (reason = "HOOK_CLOSED") => {
      if (settled) return;
      try {
        child?.kill("SIGTERM");
        killTimer = setTimeout(() => {
          try { child?.kill("SIGKILL"); } catch {}
        }, 150);
        killTimer.unref?.();
      } catch {}
      finish({ ok: false, error: reason });
    };
    const timer = setTimeout(() => abort(`COMMAND_TIMEOUT_${timeoutMs}MS`), timeoutMs);
    timer.unref?.();
    activeCleanups.add(abort);
    try {
      child = spawn(bin, args, {
        cwd: handler.realPluginDir,
        shell: false,
        stdio: ["pipe", "ignore", "pipe"],
        env: buildSafeHookEnv({ WORKBENCH_HOOK_ID: hook.id, WORKBENCH_HOOK_EVENT: envelope.event }),
      });
    } catch (err) {
      finish({ ok: false, error: err?.message || "SPAWN_FAILED" });
      return;
    }
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", () => {});
    child.on("error", (err) => finish({ ok: false, error: err?.message || "CHILD_ERROR" }));
    child.on("close", (code, signal) => {
      if (code === 0) finish({ ok: true, status: 0 });
      else finish({ ok: false, status: code, error: (stderr.trim() || `EXIT_${code ?? signal}`).slice(0, 300) });
    });
    child.stdin.end(`${JSON.stringify(envelope)}\n`, "utf8");
  });
}

export async function runHttpHandler(handler, envelope, { dnsLookup, activeCleanups }) {
  const timeoutMs = clampHookTimeoutMs(handler.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS);
  let validated;
  try {
    validated = validateWebhookUrl(handler.url);
  } catch (err) {
    return { ok: false, error: err?.code || err?.message || "INVALID_WEBHOOK_URL" };
  }
  const { url, hostname, loopback } = validated;
  let pinnedAddress = null;
  let pinnedFamily = 4;
  if (!loopback) {
    if (net.isIP(hostname) !== 0) {
      if (isBlockedNonLoopbackIp(hostname)) return { ok: false, error: "BLOCKED_PRIVATE_IP" };
      pinnedAddress = hostname;
      pinnedFamily = net.isIP(hostname);
    } else {
      let records;
      try {
        records = await dnsLookup(hostname);
      } catch (err) {
        return { ok: false, error: `DNS_LOOKUP_FAILED: ${err?.code || err?.message}` };
      }
      if (!Array.isArray(records) || records.length === 0) return { ok: false, error: "DNS_EMPTY" };
      for (const rec of records) {
        if (isBlockedNonLoopbackIp(rec.address)) return { ok: false, error: `BLOCKED_PRIVATE_IP: ${rec.address}` };
      }
      pinnedAddress = records[0].address;
      pinnedFamily = records[0].family || net.isIP(pinnedAddress) || 4;
    }
  }
  const body = JSON.stringify(envelope);
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      activeCleanups.delete(abort);
      resolve(result);
    };
    const reqOpts = {
      method: "POST",
      protocol: url.protocol,
      hostname,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      timeout: timeoutMs,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body, "utf8"),
        "x-workbench-event": envelope.event,
      },
      ...(pinnedAddress
        ? { servername: hostname, lookup: (_h, _o, cb) => cb(null, pinnedAddress, pinnedFamily) }
        : {}),
    };
    const req = transport.request(reqOpts, (res) => {
      res.resume();
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) finish({ ok: false, status, error: `REDIRECT_DISALLOWED_${status}` });
      else if (status >= 200 && status < 300) finish({ ok: true, status });
      else finish({ ok: false, status, error: `HTTP_${status}` });
    });
    const abort = (reason = "HOOK_CLOSED") => {
      req.destroy();
      finish({ ok: false, error: reason });
    };
    activeCleanups.add(abort);
    req.on("timeout", () => abort(`HTTP_TIMEOUT_${timeoutMs}MS`));
    req.on("error", (err) => finish({ ok: false, error: err?.code || err?.message || "HTTP_ERROR" }));
    req.end(body, "utf8");
  });
}
