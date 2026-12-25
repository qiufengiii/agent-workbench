/**
 * Idempotent Delivery Journal (No Blind Retries protocol).
 *
 * Persists lightweight delivery receipts atomically to
 * `<dataDir>/state/delivery-journal.json` using canonical payload SHA-256
 * fingerprints so sensitive message bodies are never written to disk.
 *
 * Pure Node.js 22+ ESM — zero external dependencies.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const JOURNAL_VERSION = 1;
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_ENTRIES = 10_000;
export const DELIVERY_MODES = Object.freeze(["queue", "steer"]);
export const DELIVERY_STATES = Object.freeze(["uncertain", "delivered", "failed"]);

const MAX_REQUEST_ID_LENGTH = 256;
const MAX_REASON_LENGTH = 500;
const UNCERTAIN_FAILURE_CODES = new Set([
  "TIMEOUT", "ETIMEDOUT", "REQUEST_TIMEOUT", "GATEWAY_TIMEOUT", "DEADLINE_EXCEEDED",
  "DISCONNECT", "DISCONNECTED", "ECONNRESET", "ECONNABORTED", "EPIPE", "SOCKET_CLOSED",
  "SOCKET_HANG_UP", "STREAM_ABORTED", "NETWORK_ERROR", "ABORT_ERR", "ABORTED",
  "UNCERTAIN", "UNKNOWN_OUTCOME", "EOF", "BROKEN_PIPE", "HOST_UNREACHABLE",
  "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT",
]);
const UNCERTAIN_CODE_RE = /(?:TIMEOUT|TIMED_OUT|DISCONNECT|CONNRESET|CONNABORTED|BROKEN_PIPE|SOCKET_CLOSED|UNCERTAIN)/i;
const UNCERTAIN_REASON_RE =
  /\b(?:time(?:d)?\s*out|timeout|disconnect(?:ed)?|socket\s+hang\s+up|socket\s+closed|connection\s+(?:reset|closed|dropped|lost|aborted)|broken\s+pipe|econnreset|etimedout|epipe|uncertain\s+outcome)\b/i;

export class DeliveryJournalError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "DeliveryJournalError";
    this.code = code;
    Object.assign(this, extra);
  }
}

function normalizeCanonicalValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return !Number.isFinite(value) ? String(value) : Object.is(value, -0) ? 0 : value;
  if (t === "bigint") return value.toString();
  if (t !== "object") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { __type: "Buffer", base64: value.toString("base64") };
  if (seen.has(value)) {
    throw new DeliveryJournalError("INVALID_PAYLOAD", "Circular reference in delivery payload", { statusCode: 400 });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => normalizeCanonicalValue(item, seen));
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = normalizeCanonicalValue(value[key], seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function canonicalizePayload(value) {
  return JSON.stringify(normalizeCanonicalValue(value));
}

function sanitizeSenderMeta(sender) {
  if (sender === null || sender === undefined) return null;
  if (typeof sender === "string") return sender.trim().slice(0, 128) || null;
  if (typeof sender === "object") {
    const meta = {};
    for (const key of ["id", "memberId", "role", "label", "name", "type"]) {
      const raw = sender[key];
      if (raw !== undefined && raw !== null && String(raw).trim()) meta[key] = String(raw).trim().slice(0, 128);
    }
    return Object.keys(meta).length > 0 ? meta : null;
  }
  return String(sender).slice(0, 128);
}

export function computeDeliveryFingerprint({
  chatId = "",
  targetMemberId = "",
  delivery = "queue",
  sender = null,
  payload = null,
} = {}) {
  const canonical = canonicalizePayload({
    chatId: String(chatId || "").trim(),
    targetMemberId: String(targetMemberId || "").trim(),
    delivery: String(delivery || "queue").trim().toLowerCase(),
    sender: sanitizeSenderMeta(sender),
    payload: payload === undefined ? null : payload,
  });
  return {
    sha256: crypto.createHash("sha256").update(canonical, "utf8").digest("hex"),
    bytes: Buffer.byteLength(canonical, "utf8"),
  };
}

export function isUncertainFailure({ code = "", reason = "" } = {}) {
  const normCode = String(code || "").trim().toUpperCase();
  if (normCode && (UNCERTAIN_FAILURE_CODES.has(normCode) || UNCERTAIN_CODE_RE.test(normCode))) return true;
  const normReason = String(reason || "").trim();
  return Boolean(normReason && UNCERTAIN_REASON_RE.test(normReason));
}

function writeJsonAtomic(filePath, data, { skipMkdir = false } = {}) {
  if (!skipMkdir) fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const payload = `${JSON.stringify(data)}\n`;
  try {
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    } catch (writeErr) {
      if (skipMkdir && writeErr?.code === "ENOENT") {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      } else {
        throw writeErr;
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

async function writeJsonAtomicAsync(filePath, data, { skipMkdir = false, shouldAbort = null } = {}) {
  if (!skipMkdir) await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const payload = `${JSON.stringify(data)}\n`;
  try {
    if (shouldAbort?.()) return false;
    try {
      await fs.promises.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    } catch (writeErr) {
      if (skipMkdir && writeErr?.code === "ENOENT") {
        await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
        await fs.promises.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      } else {
        throw writeErr;
      }
    }
    if (shouldAbort?.()) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      return false;
    }
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function cloneReceipt(entry) {
  if (!entry) return null;
  return { ...entry, sender: entry.sender && typeof entry.sender === "object" ? { ...entry.sender } : entry.sender };
}

function normalizeReceipt(raw) {
  if (!raw || typeof raw !== "object") return null;
  const requestId = typeof raw.requestId === "string" ? raw.requestId.trim() : "";
  const payloadSha256 = typeof raw.payloadSha256 === "string" ? raw.payloadSha256.trim() : "";
  if (!requestId || !payloadSha256) return null;
  const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0;
  return {
    requestId,
    chatId: String(raw.chatId || ""),
    targetMemberId: String(raw.targetMemberId || ""),
    delivery: DELIVERY_MODES.includes(raw.delivery) ? raw.delivery : "queue",
    sender: sanitizeSenderMeta(raw.sender),
    payloadSha256,
    payloadBytes: Number.isFinite(Number(raw.payloadBytes)) ? Math.max(0, Number(raw.payloadBytes)) : 0,
    state: DELIVERY_STATES.includes(raw.state) ? raw.state : "uncertain",
    attempts: Number.isFinite(Number(raw.attempts)) ? Math.max(1, Math.floor(Number(raw.attempts))) : 1,
    createdAt,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt,
    deliveredAt: Number.isFinite(Number(raw.deliveredAt)) ? Number(raw.deliveredAt) : null,
    failedAt: Number.isFinite(Number(raw.failedAt)) ? Number(raw.failedAt) : null,
    turnId: raw.turnId == null ? null : String(raw.turnId),
    channel: raw.channel == null ? null : String(raw.channel),
    errorCode: raw.errorCode == null ? null : String(raw.errorCode),
    errorReason: raw.errorReason == null ? null : String(raw.errorReason).slice(0, MAX_REASON_LENGTH),
  };
}

export class DeliveryJournal {
  constructor({
    dataDir,
    retentionMs = DEFAULT_RETENTION_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    nowFn = () => Date.now(),
    logger = null,
    asyncPersist = false,
    debounceMs = undefined,
  } = {}) {
    if (!dataDir || typeof dataDir !== "string" || !dataDir.trim()) {
      throw new DeliveryJournalError("INVALID_DATA_DIR", "dataDir must be a non-empty string", { statusCode: 400 });
    }
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, "state", "delivery-journal.json");
    const ret = Number(retentionMs);
    this.retentionMs = Number.isFinite(ret) && ret > 0 ? ret : DEFAULT_RETENTION_MS;
    const cap = Number(maxEntries);
    this.maxEntries = Number.isFinite(cap) && cap >= 1 ? Math.floor(cap) : DEFAULT_MAX_ENTRIES;
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();
    this._logger = logger;
    this._entries = new Map();

    const debRaw = debounceMs === undefined || debounceMs === null ? NaN : Number(debounceMs);
    this._asyncPersist = Boolean(asyncPersist || (Number.isFinite(debRaw) && debRaw > 0));
    this._debounceMs = Number.isFinite(debRaw) && debRaw >= 0 ? Math.floor(debRaw) : (this._asyncPersist ? 80 : 0);
    this._dirEnsured = false;
    this._persistSeq = 0;
    this._persistTimer = null;
    this._persistInFlight = null;
    this._dirty = false;

    this._loadFromDisk();
    if (this._pruneInMemory(this._now()) > 0) this._persist();
  }

  _loadFromDisk() {
    if (!fs.existsSync(this.filePath)) return;
    let text = "";
    try {
      text = fs.readFileSync(this.filePath, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
    if (!text.trim()) return;
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed?.entries) ? parsed.entries : Array.isArray(parsed) ? parsed : [];
      for (const raw of list) {
        const entry = normalizeReceipt(raw);
        if (entry) this._entries.set(entry.requestId, entry);
      }
    } catch (err) {
      const backupPath = `${this.filePath}.corrupt.${this._now()}`;
      try { fs.renameSync(this.filePath, backupPath); } catch {}
      this._logger?.warn?.(`[delivery-journal] corrupt journal moved aside (${backupPath}): ${err?.message || err}`);
      this._entries.clear();
    }
  }

  _buildPayload() {
    return {
      version: JOURNAL_VERSION,
      retentionMs: this.retentionMs,
      updatedAt: this._now(),
      entries: Array.from(this._entries.values()),
    };
  }

  _persist() {
    this._persistSeq++;
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    writeJsonAtomic(this.filePath, this._buildPayload(), { skipMkdir: this._dirEnsured });
    this._dirEnsured = true;
    this._dirty = false;
  }

  _startAsyncPersist() {
    if (!this._dirty) return this._persistInFlight || Promise.resolve();
    const run = async () => {
      if (!this._dirty) return;
      const seq = ++this._persistSeq;
      const payload = this._buildPayload();
      this._dirty = false;
      try {
        const written = await writeJsonAtomicAsync(this.filePath, payload, {
          skipMkdir: this._dirEnsured,
          shouldAbort: () => this._persistSeq !== seq,
        });
        if (written) this._dirEnsured = true;
      } catch (err) {
        if (this._persistSeq === seq) this._dirty = true;
        this._logger?.warn?.(`[delivery-journal] async persist failed: ${err?.message || err}`);
      }
    };
    const prev = this._persistInFlight || Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    const tracked = next.finally(() => {
      if (this._persistInFlight === tracked) this._persistInFlight = null;
    });
    this._persistInFlight = tracked;
    return tracked;
  }

  _schedulePersist() {
    this._dirty = true;
    if (this._persistTimer) return;
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      this._startAsyncPersist();
    }, this._debounceMs);
    this._persistTimer.unref?.();
  }

  _commit({ sync = false } = {}) {
    if (this._asyncPersist && !sync) this._schedulePersist();
    else this._persist();
  }

  flushSync() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (!this._dirty && !this._persistInFlight) return;
    this._persist();
  }

  async flush() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    while (this._dirty || this._persistInFlight) {
      if (this._dirty) await this._startAsyncPersist();
      else if (this._persistInFlight) await this._persistInFlight.catch(() => {});
    }
  }

  _pruneInMemory(now) {
    let removed = 0;
    for (const [id, entry] of this._entries.entries()) {
      const refTs = Number.isFinite(entry.updatedAt) ? entry.updatedAt : entry.createdAt;
      if (now - refTs >= this.retentionMs) {
        this._entries.delete(id);
        removed += 1;
      }
    }
    if (this._entries.size > this.maxEntries) {
      const ordered = Array.from(this._entries.values()).sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt);
      const excess = this._entries.size - this.maxEntries;
      for (let i = 0; i < excess; i += 1) {
        this._entries.delete(ordered[i].requestId);
        removed += 1;
      }
    }
    return removed;
  }

  prune(now = this._now()) {
    const removed = this._pruneInMemory(now);
    if (removed > 0) this._commit();
    return { removed, remaining: this._entries.size };
  }

  beginAttempt({ requestId, chatId = "", targetMemberId = "", delivery = "queue", payload = null, sender = null, sync = false } = {}) {
    const cleanId = typeof requestId === "string" ? requestId.trim() : "";
    if (!cleanId || cleanId.length > MAX_REQUEST_ID_LENGTH) {
      throw new DeliveryJournalError("INVALID_REQUEST_ID", `requestId must be a non-empty string (<= ${MAX_REQUEST_ID_LENGTH} chars)`, { statusCode: 400 });
    }
    const cleanDelivery = String(delivery || "queue").trim().toLowerCase();
    if (!DELIVERY_MODES.includes(cleanDelivery)) {
      throw new DeliveryJournalError("INVALID_DELIVERY_MODE", `delivery must be one of: ${DELIVERY_MODES.join(", ")}`, { statusCode: 400 });
    }
    const cleanChatId = String(chatId || "").trim();
    const cleanTargetMemberId = String(targetMemberId || "").trim();
    const cleanSender = sanitizeSenderMeta(sender);
    const { sha256, bytes } = computeDeliveryFingerprint({ chatId: cleanChatId, targetMemberId: cleanTargetMemberId, delivery: cleanDelivery, sender: cleanSender, payload });

    const now = this._now();
    const pruned = this._pruneInMemory(now);
    const existing = this._entries.get(cleanId);
    if (existing) {
      if (pruned > 0) this._commit({ sync });
      if (existing.payloadSha256 !== sha256) {
        throw new DeliveryJournalError("REQUEST_ID_CONFLICT", `requestId "${cleanId}" is already bound to a different payload fingerprint`, {
          statusCode: 409,
          requestId: cleanId,
          existingState: existing.state,
          existingSha256: existing.payloadSha256,
          incomingSha256: sha256,
        });
      }
      return { duplicate: true, receipt: cloneReceipt(existing) };
    }

    const entry = {
      requestId: cleanId,
      chatId: cleanChatId,
      targetMemberId: cleanTargetMemberId,
      delivery: cleanDelivery,
      sender: cleanSender,
      payloadSha256: sha256,
      payloadBytes: bytes,
      state: "uncertain",
      attempts: 1,
      createdAt: now,
      updatedAt: now,
      deliveredAt: null,
      failedAt: null,
      turnId: null,
      channel: null,
      errorCode: null,
      errorReason: null,
    };
    this._entries.set(cleanId, entry);
    this._pruneInMemory(now);
    this._commit({ sync });
    return { duplicate: false, receipt: cloneReceipt(entry) };
  }

  _requireEntry(requestId) {
    const cleanId = typeof requestId === "string" ? requestId.trim() : "";
    const entry = this._entries.get(cleanId);
    if (!entry) {
      throw new DeliveryJournalError("REQUEST_ID_NOT_FOUND", `Unknown delivery requestId "${cleanId}"`, { statusCode: 404, requestId: cleanId });
    }
    return entry;
  }

  markDelivered(requestId, { turnId = null, channel = null, sync = false } = {}) {
    const entry = this._requireEntry(requestId);
    const now = this._now();
    if (entry.state === "delivered") {
      let changed = false;
      if (entry.turnId === null && turnId != null) { entry.turnId = String(turnId); changed = true; }
      if (entry.channel === null && channel != null) { entry.channel = String(channel); changed = true; }
      if (changed) { entry.updatedAt = now; this._commit({ sync }); }
      return cloneReceipt(entry);
    }
    entry.state = "delivered";
    entry.deliveredAt = now;
    entry.updatedAt = now;
    if (turnId != null) entry.turnId = String(turnId);
    if (channel != null) entry.channel = String(channel);
    entry.errorCode = null;
    entry.errorReason = null;
    this._commit({ sync });
    return cloneReceipt(entry);
  }

  markFailed(requestId, { code = "DELIVERY_FAILED", reason = "", uncertain = undefined, sync = false } = {}) {
    const entry = this._requireEntry(requestId);
    if (entry.state === "delivered") return cloneReceipt(entry);
    const now = this._now();
    const cleanCode = String(code || "DELIVERY_FAILED").trim().slice(0, 96) || "DELIVERY_FAILED";
    const cleanReason = String(reason || "").trim().slice(0, MAX_REASON_LENGTH);
    const keepUncertain = typeof uncertain === "boolean" ? uncertain : isUncertainFailure({ code: cleanCode, reason: cleanReason });
    entry.errorCode = cleanCode;
    entry.errorReason = cleanReason || null;
    entry.updatedAt = now;
    if (keepUncertain) {
      entry.state = "uncertain";
    } else {
      entry.state = "failed";
      entry.failedAt = now;
    }
    this._commit({ sync });
    return cloneReceipt(entry);
  }

  getReceipt(requestId) {
    const cleanId = typeof requestId === "string" ? requestId.trim() : "";
    if (!cleanId) return null;
    if (this._pruneInMemory(this._now()) > 0) this._commit();
    return cloneReceipt(this._entries.get(cleanId) || null);
  }

  listReceipts({ chatId = "", state = "", limit = 100 } = {}) {
    if (this._pruneInMemory(this._now()) > 0) this._commit();
    const cleanChatId = String(chatId || "").trim();
    const cleanState = String(state || "").trim().toLowerCase();
    const rawLimit = Number(limit);
    const safeLimit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, Math.floor(rawLimit)), 1000) : 100;
    return Array.from(this._entries.values())
      .filter((entry) => (!cleanChatId || entry.chatId === cleanChatId) && (!cleanState || entry.state === cleanState))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.requestId.localeCompare(b.requestId))
      .slice(0, safeLimit)
      .map(cloneReceipt);
  }
}

export default DeliveryJournal;
