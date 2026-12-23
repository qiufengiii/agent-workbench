/**
 * agy concurrency-isolation helpers and exclusive conversation lease guard.
 *
 * Verified findings (agy 1.6.2, src/agy-pool.mjs, src/runtime/session-pool-manager.mjs):
 *   1. AgyStreamSession._start() spawns stream-json without --no-server (shared local server default).
 *   2. AgySessionPool.runMainTurn() lacks a resumeConversationId lease; concurrent callers spawn duplicate --resume processes.
 *   3. SessionPoolManager.acquire() removes checked-out warm sessions from _warmPool, letting concurrent --resume cold-spawn duplicates.
 *   4. Top-level agy 1.6.2 has --no-server; --app-data-dir and --process-per-session live under `agy acp`.
 * Zero external dependencies.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AGY_ISOLATION_MODES = Object.freeze(["shared", "no_server", "isolated_app_data"]);
export const DEFAULT_LEASE_STALE_TTL_MS = 10 * 60 * 1000;
const MIN_NO_SERVER_VERSION = Object.freeze({ major: 1, minor: 6, patch: 0 });
const VALID_MODE_SET = new Set(AGY_ISOLATION_MODES);

const sanitizeSlotId = (raw) =>
  String(raw || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);

function stripFlag(args, flag, takesValue = false) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const tok = String(args[i] ?? "");
    if (tok === flag) { if (takesValue && i + 1 < args.length) i++; continue; }
    if (takesValue && tok.startsWith(`${flag}=`)) continue;
    out.push(tok);
  }
  return out;
}

function defaultExecFile(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 3500, maxBuffer: 256 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); return; }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

export function parseAgyVersion(rawOutput = "") {
  const raw = String(rawOutput || "").trim();
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  return m
    ? { raw, major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), parsed: true }
    : { raw, major: 0, minor: 0, patch: 0, parsed: false };
}

export function supportsNoServerFlag({ agyVersion = "", helpText = "" } = {}) {
  if (String(helpText || "").trim()) return /(?:^|\s)--no-server(?:\s|=|$)/m.test(String(helpText));
  if (String(agyVersion || "").trim()) {
    const p = parseAgyVersion(agyVersion);
    if (!p.parsed) return false;
    return p.major > MIN_NO_SERVER_VERSION.major ||
      (p.major === MIN_NO_SERVER_VERSION.major && (p.minor > MIN_NO_SERVER_VERSION.minor || (p.minor === MIN_NO_SERVER_VERSION.minor && p.patch >= MIN_NO_SERVER_VERSION.patch)));
  }
  return true;
}

export async function probeAgyIsolationSupport({ agyBin = "agy", execFileFn = defaultExecFile, timeoutMs = 3500 } = {}) {
  const run = async (args) => {
    try { const r = await execFileFn(agyBin, args, { timeout: timeoutMs }); return `${r.stdout || ""}\n${r.stderr || ""}`.trim(); }
    catch (err) { return `${err?.stdout || ""}\n${err?.stderr || ""}`.trim(); }
  };
  const [version, helpText, acpHelpText] = await Promise.all([run(["--version"]), run(["--help"]), run(["acp", "--help"])]);
  const supportsNoServer = supportsNoServerFlag({ agyVersion: version, helpText });
  const supportsAcpAppDataDir = /(?:^|\s)--app-data-dir(?:\s|=|$)/m.test(acpHelpText);
  const supportsAcpProcessPerSession = /(?:^|\s)--process-per-session(?:\s|=|$)/m.test(acpHelpText);
  return {
    agyBin, version, supportsNoServer, supportsAcpAppDataDir, supportsAcpProcessPerSession,
    recommendedStreamMode: supportsNoServer ? "no_server" : "shared",
    recommendedAcpMode: supportsAcpAppDataDir ? "isolated_app_data" : supportsNoServer ? "no_server" : "shared",
  };
}

export function buildAgyIsolationArgs({
  mode = "no_server", slotId = "", dataDir = "", baseDir = "",
  agyVersion = "", helpText = "", transport = "stream-json", existingArgs = [],
} = {}) {
  const normMode = String(mode || "shared").trim().toLowerCase();
  if (!VALID_MODE_SET.has(normMode)) {
    throw new Error(`Invalid agy isolation mode "${mode}". Expected shared | no_server | isolated_app_data.`);
  }
  const normTransport = String(transport || "stream-json").trim().toLowerCase() === "acp" ? "acp" : "stream-json";
  let cleaned = Array.isArray(existingArgs) ? existingArgs.map(String) : [];
  for (const [flag, takesVal] of [["--no-server", false], ["--server", false], ["--app-data-dir", true], ["--app_data_dir", true], ["--process-per-session", false]]) {
    cleaned = stripFlag(cleaned, flag, takesVal);
  }
  if (normMode === "shared") {
    return { mode: normMode, effectiveMode: "shared", transport: normTransport, fallbackUsed: false, fallbackReason: "", isolatedDataDir: "", args: cleaned };
  }
  const canUseNoServer = supportsNoServerFlag({ agyVersion, helpText });
  if (normMode === "no_server") {
    if (!canUseNoServer) {
      return {
        mode: normMode, effectiveMode: "shared", transport: normTransport, fallbackUsed: true,
        fallbackReason: agyVersion ? `agy ${agyVersion} does not support --no-server; fell back to shared mode` : "agy --help lacks --no-server; fell back to shared mode",
        isolatedDataDir: "", args: cleaned,
      };
    }
    return { mode: normMode, effectiveMode: "no_server", transport: normTransport, fallbackUsed: false, fallbackReason: "", isolatedDataDir: "", args: [...cleaned, "--no-server"] };
  }
  const safeSlot = sanitizeSlotId(slotId);
  const explicitDir = String(dataDir || "").trim();
  if (!explicitDir && !safeSlot) throw new Error("isolated_app_data mode requires either a non-empty dataDir or slotId.");
  const isolatedDataDir = explicitDir ? path.resolve(explicitDir) : path.resolve(String(baseDir || "").trim() || path.join(os.tmpdir(), "agy-isolated"), `slot-${safeSlot}`);
  if (normTransport === "acp") {
    const rest = cleaned[0] === "acp" ? cleaned.slice(1) : cleaned;
    return { mode: normMode, effectiveMode: "isolated_app_data", transport: "acp", fallbackUsed: false, fallbackReason: "", isolatedDataDir, args: ["acp", "--app-data-dir", isolatedDataDir, "--process-per-session", ...rest] };
  }
  if (canUseNoServer) {
    return {
      mode: normMode, effectiveMode: "no_server", transport: normTransport, fallbackUsed: true,
      fallbackReason: "top-level agy stream-json lacks --app-data-dir; using --no-server (switch transport to 'acp' for full data-dir isolation)",
      isolatedDataDir, args: [...cleaned, "--no-server"],
    };
  }
  return { mode: normMode, effectiveMode: "shared", transport: normTransport, fallbackUsed: true, fallbackReason: "neither ACP transport nor --no-server is available; fell back to shared mode", isolatedDataDir, args: cleaned };
}

export function defaultIsPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try { process.kill(num, 0); return true; } catch (err) { return err?.code === "EPERM"; }
}

export class ConversationLeaseError extends Error {
  constructor(message, { conversationId = "", holder = null, code = "CONVERSATION_LEASE_CONFLICT" } = {}) {
    super(message);
    this.name = "ConversationLeaseError"; this.code = code; this.conversationId = conversationId;
    this.holder = holder ? { ...holder } : null;
  }
}

export class ConversationLeaseGuard {
  constructor({ lockDir = "", staleTtlMs = DEFAULT_LEASE_STALE_TTL_MS, now = () => Date.now(), isPidAlive = defaultIsPidAlive } = {}) {
    this._lockDir = String(lockDir || "").trim() ? path.resolve(String(lockDir).trim()) : "";
    this._staleTtlMs = Math.max(1000, Number(staleTtlMs) || DEFAULT_LEASE_STALE_TTL_MS);
    this._now = typeof now === "function" ? now : () => Date.now();
    this._isPidAlive = typeof isPidAlive === "function" ? isPidAlive : defaultIsPidAlive;
    this._leases = new Map();
    this._stats = { acquired: 0, released: 0, conflicts: 0, recovered: 0 };
  }

  _lockFilePath(cid) {
    return this._lockDir ? path.join(this._lockDir, `${crypto.createHash("sha256").update(cid).digest("hex").slice(0, 24)}.lease.json`) : "";
  }

  _isLeaseStale(rec, now) {
    return !rec || typeof rec !== "object" || (Number(rec.expiresAt || 0) > 0 && now >= Number(rec.expiresAt)) || Boolean(rec.pid && !this._isPidAlive(rec.pid));
  }

  _readDiskLease(fp) {
    if (!fp || !fs.existsSync(fp)) return null;
    try { const p = JSON.parse(fs.readFileSync(fp, "utf8")); return p && typeof p === "object" ? p : null; } catch { return null; }
  }

  _removeDiskLease(fp) { if (fp) try { fs.unlinkSync(fp); } catch {} }

  _removeDiskLeaseIfMatches(fp, token) {
    if (!fp) return;
    const disk = this._readDiskLease(fp);
    if (!disk || disk.token === token) this._removeDiskLease(fp);
  }

  _writeDiskLeaseExclusive(fp, rec) {
    fs.mkdirSync(this._lockDir, { recursive: true });
    const fd = fs.openSync(fp, "wx", 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(rec), "utf8"); } finally { fs.closeSync(fd); }
  }

  acquire(conversationId, { ownerId = "default", role = "", pid = process.pid, metadata = null, allowReentry = false, staleTtlMs = 0 } = {}) {
    const cid = String(conversationId || "").trim();
    if (!cid) throw new Error("ConversationLeaseGuard.acquire requires a non-empty conversationId.");
    const cleanOwner = String(ownerId || "default").trim() || "default";
    const ttl = Number(staleTtlMs) > 0 ? Math.floor(Number(staleTtlMs)) : this._staleTtlMs;
    const now = this._now();
    let recovered = false;

    const existing = this._leases.get(cid);
    if (existing) {
      if (this._isLeaseStale(existing, now)) {
        this._leases.delete(cid); this._removeDiskLeaseIfMatches(this._lockFilePath(cid), existing.token);
        this._stats.recovered += 1; recovered = true;
      } else if (allowReentry && existing.ownerId === cleanOwner) {
        existing.refCount = (existing.refCount || 1) + 1; existing.updatedAt = now; existing.expiresAt = now + ttl;
        return this._makeHandle(existing, false);
      } else {
        this._stats.conflicts += 1;
        throw new ConversationLeaseError(`Conversation "${cid}" is already leased by "${existing.ownerId}".`, { conversationId: cid, holder: existing });
      }
    }

    const token = crypto.randomBytes(12).toString("hex");
    const record = {
      conversationId: cid, leaseId: `lease_${now}_${token.slice(0, 8)}`, token, ownerId: cleanOwner,
      role: String(role || "").trim(), pid: Number.isInteger(Number(pid)) && Number(pid) > 0 ? Number(pid) : process.pid,
      acquiredAt: now, updatedAt: now, expiresAt: now + ttl, refCount: 1,
      ...(metadata && typeof metadata === "object" ? { metadata: { ...metadata } } : {}),
    };

    const fp = this._lockFilePath(cid);
    if (fp) {
      let wrote = false;
      for (let attempt = 0; attempt < 2 && !wrote; attempt++) {
        try { this._writeDiskLeaseExclusive(fp, record); wrote = true; }
        catch (err) {
          if (err?.code !== "EEXIST") throw err;
          const disk = this._readDiskLease(fp);
          if (!disk || this._isLeaseStale(disk, now)) { this._removeDiskLease(fp); this._stats.recovered += 1; recovered = true; continue; }
          this._stats.conflicts += 1;
          throw new ConversationLeaseError(`Conversation "${cid}" is locked on disk by "${disk.ownerId || "unknown"}" (pid=${disk.pid || "?"}).`, { conversationId: cid, holder: disk });
        }
      }
      if (!wrote) {
        this._stats.conflicts += 1;
        throw new ConversationLeaseError(`Conversation "${cid}" could not acquire disk lease after recovery retry.`, { conversationId: cid });
      }
    }
    this._leases.set(cid, record); this._stats.acquired += 1;
    return this._makeHandle(record, recovered);
  }

  _makeHandle(record, recovered) {
    let released = false;
    return {
      conversationId: record.conversationId, leaseId: record.leaseId, token: record.token,
      ownerId: record.ownerId, role: record.role, pid: record.pid, acquiredAt: record.acquiredAt, expiresAt: record.expiresAt, recovered,
      release: () => { if (released) return false; released = true; return this.release(record.conversationId, record.token); },
    };
  }

  release(conversationId, tokenOrLeaseId) {
    const cid = String(conversationId || "").trim();
    const key = String(tokenOrLeaseId || "").trim();
    const record = this._leases.get(cid);
    if (!record || (key && record.token !== key && record.leaseId !== key)) return false;
    if ((record.refCount || 1) > 1) { record.refCount -= 1; record.updatedAt = this._now(); return true; }
    this._leases.delete(cid);
    const fp = this._lockFilePath(cid);
    if (fp) this._removeDiskLeaseIfMatches(fp, record.token);
    this._stats.released += 1; return true;
  }

  heartbeat(conversationId, tokenOrLeaseId, { extendMs = 0 } = {}) {
    const record = this._leases.get(String(conversationId || "").trim());
    const key = String(tokenOrLeaseId || "").trim();
    if (!record || (key && record.token !== key && record.leaseId !== key)) return false;
    const now = this._now();
    record.updatedAt = now;
    record.expiresAt = now + (Number(extendMs) > 0 ? Math.floor(Number(extendMs)) : this._staleTtlMs);
    const fp = this._lockFilePath(record.conversationId);
    if (fp) {
      const disk = this._readDiskLease(fp);
      if (disk && disk.token !== record.token) return false;
      try { fs.mkdirSync(this._lockDir, { recursive: true }); fs.writeFileSync(fp, JSON.stringify(record), "utf8"); } catch {}
    }
    return true;
  }

  forceRelease(conversationId) {
    const cid = String(conversationId || "").trim();
    const hadMem = this._leases.delete(cid);
    const fp = this._lockFilePath(cid);
    const hadDisk = Boolean(fp && fs.existsSync(fp));
    if (hadDisk) this._removeDiskLease(fp);
    if (hadMem || hadDisk) { this._stats.released += 1; return true; }
    return false;
  }

  cleanupStale() {
    const now = this._now(); let cleaned = 0;
    for (const [cid, rec] of this._leases) {
      if (this._isLeaseStale(rec, now)) { this._leases.delete(cid); this._removeDiskLeaseIfMatches(this._lockFilePath(cid), rec.token); cleaned += 1; }
    }
    if (this._lockDir && fs.existsSync(this._lockDir)) {
      for (const name of fs.readdirSync(this._lockDir)) {
        if (!name.endsWith(".lease.json")) continue;
        const fp = path.join(this._lockDir, name);
        const disk = this._readDiskLease(fp);
        if (!disk || this._isLeaseStale(disk, now)) { this._removeDiskLease(fp); cleaned += 1; }
      }
    }
    this._stats.recovered += cleaned; return cleaned;
  }

  async withLease(conversationId, options, fn) {
    const lease = this.acquire(conversationId, options);
    try { return await fn(lease); } finally { lease.release(); }
  }

  getLease(conversationId) {
    const cid = String(conversationId || "").trim();
    const rec = this._leases.get(cid);
    if (rec) return { ...rec };
    const disk = this._readDiskLease(this._lockFilePath(cid));
    return disk ? { ...disk } : null;
  }

  listLeases() { return Array.from(this._leases.values()).map((r) => ({ ...r })); }
  getStats() { return { ...this._stats, activeCount: this._leases.size }; }
}
