/**
 * Read-Only Standard Hooks Event Subscription Bus.
 *
 * Supports two read-only subscription sources:
 * 1. Directory discovery under `<dataDir>/state/hooks/<name>/hook.json`
 * 2. Dynamic webhook subscriptions persisted in `<dataDir>/state/enabled-hooks.json`
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";

import { runCommandHandler, runHttpHandler, writeJsonAtomic } from "./hook-dispatch.mjs";
import {
  DEFAULT_HOOK_TIMEOUT_MS,
  HookError,
  STANDARD_HOOK_EVENTS,
  STANDARD_HOOK_EVENT_SET,
  clampHookTimeoutMs,
  isBlockedNonLoopbackIp,
  matchesHookEvent,
  normalizeHookEventPattern,
  resolvePluginCommandPath,
  stripContentFields,
  validateWebhookUrl,
} from "./hook-security.mjs";

export { STANDARD_HOOK_EVENTS, HookError };
export const MAX_HOOK_QUEUE_SIZE = 256;
const STATE_VERSION = 1;

function normalizeEventsList(rawEvents) {
  const list = Array.isArray(rawEvents) ? rawEvents : [rawEvents];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const pattern = normalizeHookEventPattern(raw);
    if (!pattern) throw new HookError("INVALID_HOOK_EVENT", `Invalid hook event pattern: "${raw}"`, { statusCode: 400 });
    if (!seen.has(pattern)) { seen.add(pattern); out.push(pattern); }
  }
  if (out.length === 0) throw new HookError("INVALID_HOOK_EVENT", "At least one valid event pattern is required", { statusCode: 400 });
  return out;
}

function normalizeHandlerEntry(rawHandler, { pluginDir, defaultTimeoutMs }) {
  let obj = rawHandler;
  if (typeof rawHandler === "string") {
    const trimmed = rawHandler.trim();
    obj = /^https?:\/\//i.test(trimmed) ? { type: "http", url: trimmed } : { type: "command", command: trimmed };
  }
  if (!obj || typeof obj !== "object") {
    throw new HookError("INVALID_HOOK_HANDLER", "Hook handler must be a string or object", { statusCode: 400 });
  }
  const type = String(obj.type || (obj.url ? "http" : "command")).trim().toLowerCase();
  const timeoutRaw = obj.timeoutMs ?? (obj.timeoutSec ? Number(obj.timeoutSec) * 1000 : defaultTimeoutMs);
  const timeoutMs = clampHookTimeoutMs(timeoutRaw, defaultTimeoutMs);
  if (type === "http") return { type: "http", url: validateWebhookUrl(obj.url).url.toString(), timeoutMs };
  if (type === "command") {
    const { realPluginDir, realCommand } = resolvePluginCommandPath(pluginDir, obj.command);
    const args = Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : [];
    return { type: "command", command: String(obj.command), realPluginDir, realCommand, args, timeoutMs };
  }
  throw new HookError("INVALID_HOOK_HANDLER", `Unsupported hook handler type: "${type}"`, { statusCode: 400 });
}

function defaultDnsLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

export class StandardHooksManager {
  constructor({ dataDir, maxQueueSize = MAX_HOOK_QUEUE_SIZE, dnsLookupFn = null, nowFn = () => Date.now(), logger = null } = {}) {
    if (!dataDir || typeof dataDir !== "string" || !dataDir.trim()) {
      throw new HookError("INVALID_DATA_DIR", "dataDir must be a non-empty string", { statusCode: 400 });
    }
    this.dataDir = path.resolve(dataDir);
    this.hooksDir = path.join(this.dataDir, "state", "hooks");
    this.stateFile = path.join(this.dataDir, "state", "enabled-hooks.json");
    const cap = Number(maxQueueSize);
    this.maxQueueSize = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : MAX_HOOK_QUEUE_SIZE;
    this._dnsLookup = typeof dnsLookupFn === "function" ? dnsLookupFn : defaultDnsLookup;
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this._logger = logger;
    this._closed = false;
    this._dirOverrides = new Map();
    this._webhooks = new Map();
    this._hooks = new Map();
    this._runtimes = new Map();
    this._activeCleanups = new Set();
    this.refresh();
  }

  _getRuntime(id) {
    let rt = this._runtimes.get(id);
    if (!rt) {
      rt = {
        queue: [], draining: false, drainPromise: null,
        stats: { enqueued: 0, delivered: 0, failed: 0, dropped: 0 },
        lastError: null, lastErrorAt: null, lastDeliveredAt: null,
      };
      this._runtimes.set(id, rt);
    }
    return rt;
  }

  _dropPendingQueue(id) {
    const rt = this._runtimes.get(id);
    if (!rt || rt.queue.length === 0) return 0;
    const count = rt.queue.length;
    rt.queue.length = 0;
    rt.stats.dropped += count;
    return count;
  }

  _loadStateFile() {
    this._dirOverrides.clear();
    this._webhooks.clear();
    if (!fs.existsSync(this.stateFile)) return;
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
    } catch (err) {
      this._logger?.warn?.(`[standard-hooks] failed to parse ${this.stateFile}: ${err?.message || err}`);
      return;
    }
    if (raw?.hooks && typeof raw.hooks === "object") {
      for (const [id, ov] of Object.entries(raw.hooks)) {
        if (!ov || typeof ov !== "object") continue;
        this._dirOverrides.set(id, {
          enabled: typeof ov.enabled === "boolean" ? ov.enabled : undefined,
          contentGranted: ov.contentGranted === true,
          timeoutMs: ov.timeoutMs !== undefined ? clampHookTimeoutMs(ov.timeoutMs) : undefined,
        });
      }
    }
    for (const wh of Array.isArray(raw?.webhooks) ? raw.webhooks : []) {
      try {
        const id = typeof wh?.id === "string" && wh.id.trim() ? wh.id.trim() : "";
        if (!id) continue;
        const contentGranted = wh.contentGranted === true;
        this._webhooks.set(id, {
          id, source: "webhook", name: String(wh.name || id).trim() || id,
          description: String(wh.description || "").trim(),
          url: validateWebhookUrl(wh.url).url.toString(),
          events: normalizeEventsList(wh.events),
          enabled: wh.enabled !== false,
          permissions: contentGranted ? ["content"] : [],
          contentGranted,
          secret: typeof wh.secret === "string" ? wh.secret.trim() : "",
          timeoutMs: clampHookTimeoutMs(wh.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS),
          createdAt: Number(wh.createdAt || this._now()),
          updatedAt: Number(wh.updatedAt || this._now()),
        });
      } catch (err) {
        this._logger?.warn?.(`[standard-hooks] skipped invalid stored webhook: ${err?.message || err}`);
      }
    }
  }

  _persistStateFile() {
    const hooksObj = {};
    for (const [id, ov] of this._dirOverrides.entries()) hooksObj[id] = { ...ov };
    writeJsonAtomic(this.stateFile, {
      version: STATE_VERSION, updatedAt: this._now(), hooks: hooksObj, webhooks: Array.from(this._webhooks.values()),
    });
  }

  _discoverDirectoryHooks() {
    const discovered = new Map();
    if (!fs.existsSync(this.hooksDir)) return discovered;
    let realRoot;
    let dirents;
    try {
      realRoot = fs.realpathSync(this.hooksDir);
      dirents = fs.readdirSync(this.hooksDir, { withFileTypes: true });
    } catch {
      return discovered;
    }
    for (const dirent of dirents) {
      const dirName = dirent.name;
      if (!dirName || dirName.includes("..") || dirName.includes("/") || dirName.includes("\\")) continue;
      const pluginDir = path.join(this.hooksDir, dirName);
      let realPluginDir;
      try {
        realPluginDir = fs.realpathSync(pluginDir);
        const rel = path.relative(realRoot, realPluginDir);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !fs.statSync(realPluginDir).isDirectory()) continue;
      } catch { continue; }
      const manifestPath = path.join(realPluginDir, "hook.json");
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const realManifest = fs.realpathSync(manifestPath);
        const mRel = path.relative(realPluginDir, realManifest);
        if (!mRel || mRel.startsWith("..") || path.isAbsolute(mRel)) continue;
        const manifest = JSON.parse(fs.readFileSync(realManifest, "utf8"));
        if (!manifest || typeof manifest !== "object" || !manifest.hooks || typeof manifest.hooks !== "object") continue;
        const id = `dir:${dirName}`;
        const defaultTimeoutMs = clampHookTimeoutMs(manifest.timeoutMs ?? (manifest.timeoutSec ? Number(manifest.timeoutSec) * 1000 : DEFAULT_HOOK_TIMEOUT_MS));
        const permissions = Array.isArray(manifest.permissions) ? Array.from(new Set(manifest.permissions.map((p) => String(p).trim()).filter(Boolean))) : [];
        const bindings = [];
        for (const [rawPattern, rawHandlers] of Object.entries(manifest.hooks)) {
          const pattern = normalizeHookEventPattern(rawPattern);
          if (!pattern) continue;
          const list = Array.isArray(rawHandlers) ? rawHandlers : [rawHandlers];
          const handlers = list.map((h) => normalizeHandlerEntry(h, { pluginDir: realPluginDir, defaultTimeoutMs }));
          if (handlers.length > 0) bindings.push({ pattern, handlers });
        }
        const override = this._dirOverrides.get(id) || {};
        discovered.set(id, {
          id, source: "directory", dirName,
          name: String(manifest.name || dirName).trim() || dirName,
          description: String(manifest.description || "").trim(),
          permissions, events: Array.from(new Set(bindings.map((b) => b.pattern))), bindings,
          enabled: typeof override.enabled === "boolean" ? override.enabled : manifest.enabled !== false,
          contentGranted: permissions.includes("content") && override.contentGranted === true,
          timeoutMs: override.timeoutMs ?? defaultTimeoutMs,
        });
      } catch (err) {
        this._logger?.warn?.(`[standard-hooks] failed to load hook "${dirName}": ${err?.message || err}`);
      }
    }
    return discovered;
  }

  _canAccessContent(hook) {
    return hook.source === "directory" ? hook.permissions.includes("content") && hook.contentGranted : hook.contentGranted;
  }

  _serializeHook(hook) {
    const rt = this._runtimes.get(hook.id);
    return {
      id: hook.id, source: hook.source, name: hook.name, description: hook.description, enabled: hook.enabled,
      permissions: [...hook.permissions], contentGranted: hook.contentGranted,
      effectiveContentAccess: this._canAccessContent(hook), events: [...hook.events],
      ...(hook.source === "webhook" ? { url: hook.url, hasSecret: Boolean(hook.secret) } : { handlerCount: hook.bindings.reduce((n, b) => n + b.handlers.length, 0) }),
      timeoutMs: hook.timeoutMs,
      stats: {
        enqueued: rt?.stats.enqueued ?? 0, delivered: rt?.stats.delivered ?? 0,
        failed: rt?.stats.failed ?? 0, dropped: rt?.stats.dropped ?? 0, queued: rt?.queue.length ?? 0,
      },
      lastError: rt?.lastError ?? null, lastErrorAt: rt?.lastErrorAt ?? null, lastDeliveredAt: rt?.lastDeliveredAt ?? null,
    };
  }

  refresh() {
    const prevHooks = this._hooks;
    this._loadStateFile();
    const nextHooks = this._discoverDirectoryHooks();
    for (const [id, wh] of this._webhooks.entries()) nextHooks.set(id, wh);
    for (const [id, prev] of prevHooks.entries()) {
      const next = nextHooks.get(id);
      if (!next || !next.enabled || (prev.contentGranted && !next.contentGranted)) this._dropPendingQueue(id);
    }
    for (const id of Array.from(this._runtimes.keys())) {
      if (!nextHooks.has(id)) { this._dropPendingQueue(id); this._runtimes.delete(id); }
    }
    this._hooks = nextHooks;
    return this.listHooks();
  }

  listHooks() {
    return Array.from(this._hooks.values()).map((h) => this._serializeHook(h));
  }

  addWebhook({ name, url, events, description = "", contentGranted = false, secret = "", timeoutMs = DEFAULT_HOOK_TIMEOUT_MS, enabled = true } = {}) {
    const { url: parsed } = validateWebhookUrl(url);
    const normEvents = normalizeEventsList(events);
    const now = this._now();
    const id = `wh_${now}_${crypto.randomBytes(4).toString("hex")}`;
    const grantContent = contentGranted === true;
    const hook = {
      id, source: "webhook", name: String(name || parsed.hostname || id).trim() || id,
      description: String(description || "").trim(), url: parsed.toString(), events: normEvents,
      enabled: enabled !== false, permissions: grantContent ? ["content"] : [], contentGranted: grantContent,
      secret: typeof secret === "string" ? secret.trim() : "",
      timeoutMs: clampHookTimeoutMs(timeoutMs, DEFAULT_HOOK_TIMEOUT_MS), createdAt: now, updatedAt: now,
    };
    this._webhooks.set(id, hook);
    this._hooks.set(id, hook);
    this._getRuntime(id);
    this._persistStateFile();
    return this._serializeHook(hook);
  }

  updateHook(id, patch = {}) {
    const hook = this._hooks.get(String(id || "").trim());
    if (!hook) throw new HookError("HOOK_NOT_FOUND", `Unknown hook id: "${id}"`, { statusCode: 404 });
    const wasContentGranted = hook.contentGranted;
    const wasEnabled = hook.enabled;
    if (patch.timeoutMs !== undefined) hook.timeoutMs = clampHookTimeoutMs(patch.timeoutMs, hook.timeoutMs);
    if (typeof patch.enabled === "boolean") hook.enabled = patch.enabled;
    if (typeof patch.contentGranted === "boolean") {
      if (hook.source === "directory" && patch.contentGranted && !hook.permissions.includes("content")) {
        throw new HookError("CONTENT_PERMISSION_NOT_DECLARED", `Hook "${hook.id}" does not declare "content" permission in hook.json`, { statusCode: 403 });
      }
      hook.contentGranted = patch.contentGranted;
      if (hook.source === "webhook") hook.permissions = patch.contentGranted ? ["content"] : [];
    }
    if (hook.source === "webhook") {
      if (patch.name !== undefined) hook.name = String(patch.name || hook.name).trim() || hook.name;
      if (patch.description !== undefined) hook.description = String(patch.description || "").trim();
      if (patch.url !== undefined) hook.url = validateWebhookUrl(patch.url).url.toString();
      if (patch.events !== undefined) hook.events = normalizeEventsList(patch.events);
      if (patch.secret !== undefined) hook.secret = typeof patch.secret === "string" ? patch.secret.trim() : "";
      hook.updatedAt = this._now();
      this._webhooks.set(hook.id, hook);
    } else {
      this._dirOverrides.set(hook.id, { enabled: hook.enabled, contentGranted: hook.contentGranted, timeoutMs: hook.timeoutMs });
    }
    if ((wasContentGranted && !hook.contentGranted) || (wasEnabled && !hook.enabled)) this._dropPendingQueue(hook.id);
    this._persistStateFile();
    return this._serializeHook(hook);
  }

  removeHook(id) {
    const cleanId = String(id || "").trim();
    const hook = this._hooks.get(cleanId);
    if (!hook) throw new HookError("HOOK_NOT_FOUND", `Unknown hook id: "${cleanId}"`, { statusCode: 404 });
    if (hook.source !== "webhook") {
      throw new HookError("CANNOT_REMOVE_DIRECTORY_HOOK", `Directory hook "${cleanId}" cannot be removed via API; disable it instead`, { statusCode: 400 });
    }
    this._dropPendingQueue(cleanId);
    this._webhooks.delete(cleanId);
    this._hooks.delete(cleanId);
    this._runtimes.delete(cleanId);
    this._persistStateFile();
    return { removed: true, id: cleanId };
  }

  _buildEnvelope(hook, eventType, rawPayload) {
    const allowContent = this._canAccessContent(hook);
    const basePayload = rawPayload && typeof rawPayload === "object" ? rawPayload : { value: rawPayload };
    return {
      schemaVersion: 1, event: eventType, timestamp: new Date(this._now()).toISOString(),
      hookId: hook.id, contentIncluded: allowContent,
      payload: allowContent ? structuredClone(basePayload) : stripContentFields(basePayload),
    };
  }

  _resolveHandlersForEvent(hook, eventType, { ignorePattern = false } = {}) {
    if (hook.source === "webhook") {
      return ignorePattern || hook.events.some((p) => matchesHookEvent(p, eventType))
        ? [{ type: "http", url: hook.url, timeoutMs: hook.timeoutMs, ...(hook.secret ? { secret: hook.secret } : {}) }] : [];
    }
    const out = [];
    for (const binding of hook.bindings) {
      if (ignorePattern || matchesHookEvent(binding.pattern, eventType)) {
        for (const h of binding.handlers) out.push({ ...h, timeoutMs: hook.timeoutMs ?? h.timeoutMs });
      }
    }
    return out;
  }

  emitEvent(eventType, payload = {}) {
    if (this._closed || !STANDARD_HOOK_EVENT_SET.has(eventType)) {
      return { event: eventType, matched: 0, enqueued: 0, dropped: 0, unknownEvent: !STANDARD_HOOK_EVENT_SET.has(eventType) };
    }
    let matched = 0, enqueued = 0, dropped = 0;
    for (const hook of this._hooks.values()) {
      if (!hook.enabled) continue;
      const handlers = this._resolveHandlersForEvent(hook, eventType);
      if (handlers.length === 0) continue;
      matched += 1;
      const rt = this._getRuntime(hook.id);
      if (rt.queue.length >= this.maxQueueSize) { rt.stats.dropped += 1; dropped += 1; continue; }
      rt.queue.push({ envelope: this._buildEnvelope(hook, eventType, payload), handlers });
      rt.stats.enqueued += 1;
      enqueued += 1;
      this._scheduleDrain(hook.id);
    }
    return { event: eventType, matched, enqueued, dropped };
  }

  _recordOutcome(rt, res) {
    if (res.ok) { rt.stats.delivered += 1; rt.lastDeliveredAt = this._now(); }
    else { rt.stats.failed += 1; rt.lastError = res.error; rt.lastErrorAt = this._now(); }
  }

  async _runSignedHttpHandler(handler, envelope) {
    const timeoutMs = clampHookTimeoutMs(handler.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS);
    let v;
    try { v = validateWebhookUrl(handler.url); } catch (err) { return { ok: false, error: err?.code || err?.message || "INVALID_WEBHOOK_URL" }; }
    const { url, hostname, loopback } = v;
    let pinned = null, family = 4;
    if (!loopback) {
      if (net.isIP(hostname) !== 0) {
        if (isBlockedNonLoopbackIp(hostname)) return { ok: false, error: "BLOCKED_PRIVATE_IP" };
        pinned = hostname; family = net.isIP(hostname);
      } else {
        let recs;
        try { recs = await this._dnsLookup(hostname); } catch (err) { return { ok: false, error: `DNS_LOOKUP_FAILED: ${err?.code || err?.message}` }; }
        if (!Array.isArray(recs) || recs.length === 0) return { ok: false, error: "DNS_EMPTY" };
        for (const r of recs) if (isBlockedNonLoopbackIp(r.address)) return { ok: false, error: `BLOCKED_PRIVATE_IP: ${r.address}` };
        pinned = recs[0].address; family = recs[0].family || net.isIP(pinned) || 4;
      }
    }
    const body = JSON.stringify(envelope);
    const sig = crypto.createHmac("sha256", handler.secret).update(body, "utf8").digest("hex");
    const transport = url.protocol === "https:" ? https : http;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => { if (settled) return; settled = true; this._activeCleanups.delete(abort); resolve(res); };
      const req = transport.request({
        method: "POST", protocol: url.protocol, hostname, port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`, timeout: timeoutMs,
        headers: {
          "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body, "utf8"),
          "x-workbench-event": envelope.event, "x-workbench-signature-256": `sha256=${sig}`,
        },
        ...(pinned ? { servername: hostname, lookup: (_h, _o, cb) => cb(null, pinned, family) } : {}),
      }, (res) => {
        res.resume();
        const status = Number(res.statusCode || 0);
        if (status >= 300 && status < 400) finish({ ok: false, status, error: `REDIRECT_DISALLOWED_${status}` });
        else if (status >= 200 && status < 300) finish({ ok: true, status });
        else finish({ ok: false, status, error: `HTTP_${status}` });
      });
      const abort = (reason = "HOOK_CLOSED") => { req.destroy(); finish({ ok: false, error: reason }); };
      this._activeCleanups.add(abort);
      req.on("timeout", () => abort(`HTTP_TIMEOUT_${timeoutMs}MS`));
      req.on("error", (err) => finish({ ok: false, error: err?.code || err?.message || "HTTP_ERROR" }));
      req.end(body, "utf8");
    });
  }

  _dispatchHandler(hook, handler, envelope) {
    if (handler.type === "command") return runCommandHandler(hook, handler, envelope, this._activeCleanups);
    if (handler.type === "http") {
      if (handler.secret) return this._runSignedHttpHandler(handler, envelope);
      return runHttpHandler(handler, envelope, { dnsLookup: this._dnsLookup, activeCleanups: this._activeCleanups });
    }
    return Promise.resolve({ ok: false, error: `Unsupported handler type: ${handler.type}` });
  }

  _scheduleDrain(id) {
    const rt = this._getRuntime(id);
    if (rt.draining || this._closed) return;
    rt.draining = true;
    rt.drainPromise = (async () => {
      try {
        while (!this._closed && rt.queue.length > 0) {
          const item = rt.queue.shift();
          const hook = this._hooks.get(id);
          if (!hook || !hook.enabled) { rt.stats.dropped += 1; continue; }
          const envelope = this._canAccessContent(hook) || !item.envelope.contentIncluded
            ? item.envelope
            : { ...item.envelope, contentIncluded: false, payload: stripContentFields(item.envelope.payload) };
          for (const handler of item.handlers) {
            if (this._closed) break;
            this._recordOutcome(rt, await this._dispatchHandler(hook, handler, envelope));
          }
        }
      } finally { rt.draining = false; rt.drainPromise = null; }
    })();
  }

  async testHook(id, payload = {}) {
    const hook = this._hooks.get(String(id || "").trim());
    if (!hook) throw new HookError("HOOK_NOT_FOUND", `Unknown hook id: "${id}"`, { statusCode: 404 });
    if (!hook.enabled) return { ok: false, hookId: hook.id, error: "HOOK_DISABLED", results: [] };
    const start = performance.now();
    const handlers = this._resolveHandlersForEvent(hook, "hook.test", { ignorePattern: true });
    if (handlers.length === 0) return { ok: false, hookId: hook.id, error: "NO_HANDLERS", results: [] };
    const envelope = this._buildEnvelope(hook, "hook.test", { test: true, hookName: hook.name, ...payload });
    const rt = this._getRuntime(hook.id);
    const results = [];
    for (const handler of handlers) {
      const res = await this._dispatchHandler(hook, handler, envelope);
      results.push(res);
      this._recordOutcome(rt, res);
    }
    return { ok: results.every((r) => r.ok), hookId: hook.id, latencyMs: Math.round(performance.now() - start), results };
  }

  async flush() {
    while (true) {
      const pending = Array.from(this._runtimes.values()).map((rt) => rt.drainPromise).filter(Boolean);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  async close() {
    this._closed = true;
    for (const id of this._runtimes.keys()) this._dropPendingQueue(id);
    for (const abort of Array.from(this._activeCleanups)) abort("HOOK_CLOSED");
    await this.flush();
  }
}

export default StandardHooksManager;
