/**
 * Cross-chat, cross-role token usage ledger backed by atomic JSONL persistence.
 *
 * Persists normalized turn entries to `<dataDir>/state/usage-ledger.jsonl` with
 * an in-memory index, idempotent eventKey deduplication, and 31-day retention.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createPricingCatalog, inferProviderFromModel, normalizeModelId } from "./pricing-catalog.mjs";
import { VALID_BUCKETS, VALID_RANGES, buildChatDetail, buildUsageSummary } from "./usage-aggregator.mjs";

export { VALID_BUCKETS, VALID_RANGES };

const DAY_MS = 86_400_000;
export const DEFAULT_RETENTION_DAYS = 31;
export const VALID_ROLES = Object.freeze(["moderator", "dev", "qa", "mr_review", "custom"]);
const ROLE_SET = new Set(VALID_ROLES);

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toTimestampMs(val, fallback) {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.floor(val);
  if (typeof val === "string" && val.trim()) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return Math.floor(num);
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Math.floor(fallback);
}

function normalizeEntry(raw = {}, nowMs) {
  const ts = toTimestampMs(raw.ts, nowMs);
  const model = normalizeModelId(String(raw.model || "").trim());
  const provider = String(raw.provider || "").trim().toLowerCase() || inferProviderFromModel(model);
  const rawRole = String(raw.role || "").trim().toLowerCase();
  const role = ROLE_SET.has(rawRole) ? rawRole : "custom";
  const chatId = String(raw.chatId || "").trim();
  const memberId = String(raw.memberId || "").trim();
  const turnId = String(raw.turnId || "").trim();
  const inputTokens = toNonNegInt(raw.inputTokens);
  const outputTokens = toNonNegInt(raw.outputTokens);
  const reasoningTokens = toNonNegInt(raw.reasoningTokens);
  const cacheWriteTokens = toNonNegInt(raw.cacheWriteTokens);
  const cacheReadTokens = toNonNegInt(raw.cacheReadTokens);
  const explicitKey = String(raw.eventKey || "").trim();
  const eventKey =
    explicitKey ||
    crypto
      .createHash("sha256")
      .update(`${chatId}|${memberId}|${turnId}|${ts}|${model}|${inputTokens}|${outputTokens}|${cacheReadTokens}`)
      .digest("hex")
      .slice(0, 24);

  return {
    eventKey,
    ts,
    chatId,
    chatTitle: String(raw.chatTitle || "").trim(),
    projectId: String(raw.projectId || "").trim(),
    memberId,
    memberLabel: String(raw.memberLabel || memberId || role).trim(),
    role,
    provider,
    model,
    turnId,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheWriteTokens,
    cacheReadTokens,
    contextTokens: toNonNegInt(raw.contextTokens),
    contextWindowMax: toNonNegInt(raw.contextWindowMax),
    compacted: Boolean(raw.compacted),
    recached: Boolean(raw.recached),
    durationMs: toNonNegInt(raw.durationMs),
  };
}

function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
}

async function writeFileAtomicAsync(filePath, content) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    await fs.promises.writeFile(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Create a UsageLedger instance rooted at `<dataDir>/state/usage-ledger.jsonl`.
 */
export function createUsageLedger({
  dataDir,
  ledgerFile = "",
  nowFn = () => Date.now(),
  retentionDays = DEFAULT_RETENTION_DAYS,
  pricingCatalog = null,
  overrides = null,
  usdToCny = undefined,
  asyncAppend = false,
} = {}) {
  const filePath = ledgerFile || path.join(String(dataDir || "."), "state", "usage-ledger.jsonl");
  const pricing = pricingCatalog || createPricingCatalog({ overrides, usdToCny });
  const retentionMs = Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS) * DAY_MS;

  let entries = [];
  let byEventKey = new Map();
  let dirEnsured = false;
  let pendingLines = [];
  let appendInFlight = false;
  let needsRewriteAfterDrain = false;
  let appendChain = Promise.resolve();

  function buildFullContent() {
    return entries.length > 0 ? `${entries.map((e) => JSON.stringify(e)).join("\n")}\n` : "";
  }

  function ensureDirSync() {
    if (dirEnsured) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    dirEnsured = true;
  }

  function persist() {
    pendingLines.length = 0;
    writeFileAtomic(filePath, buildFullContent());
    dirEnsured = true;
    // If an async append is currently in flight, rewrite cleanly after it lands so no stale line lingers
    if (appendInFlight) needsRewriteAfterDrain = true;
  }

  function appendBatchSync(batch) {
    if (!batch) return;
    try {
      ensureDirSync();
      fs.appendFileSync(filePath, batch, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        dirEnsured = false;
        ensureDirSync();
        fs.appendFileSync(filePath, batch, "utf8");
      } else {
        throw err;
      }
    }
  }

  function drainAsync() {
    if (appendInFlight) return appendChain;
    appendInFlight = true;
    const run = async () => {
      try {
        while (pendingLines.length > 0 || needsRewriteAfterDrain) {
          if (needsRewriteAfterDrain) {
            needsRewriteAfterDrain = false;
            pendingLines.length = 0;
            await writeFileAtomicAsync(filePath, buildFullContent());
            dirEnsured = true;
            continue;
          }
          const batch = pendingLines.splice(0).join("");
          if (!batch) continue;
          try {
            if (!dirEnsured) {
              await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
              dirEnsured = true;
            }
            await fs.promises.appendFile(filePath, batch, "utf8");
          } catch (err) {
            if (err?.code === "ENOENT") {
              dirEnsured = false;
              await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
              dirEnsured = true;
              await fs.promises.appendFile(filePath, batch, "utf8");
            } else {
              throw err;
            }
          }
        }
      } finally {
        appendInFlight = false;
      }
    };
    appendChain = appendChain.catch(() => {}).then(run);
    return appendChain;
  }

  function flushSync() {
    if (pendingLines.length === 0 && !needsRewriteAfterDrain && !appendInFlight) return;
    if (appendInFlight || needsRewriteAfterDrain) {
      persist();
      return;
    }
    const batch = pendingLines.splice(0).join("");
    appendBatchSync(batch);
  }

  async function flush() {
    while (pendingLines.length > 0 || needsRewriteAfterDrain || appendInFlight) {
      await drainAsync();
    }
  }

  function pruneInternal(nowMs) {
    const cutoff = nowMs - retentionMs;
    const before = entries.length;
    // entries is sorted ascending by ts, so head check is O(1) when nothing has expired
    if (before === 0 || entries[0].ts >= cutoff) return 0;
    const kept = [];
    const nextMap = new Map();
    for (const e of entries) {
      if (e.ts >= cutoff) {
        kept.push(e);
        nextMap.set(e.eventKey, e);
      }
    }
    const dropped = before - kept.length;
    if (dropped > 0) {
      entries = kept;
      byEventKey = nextMap;
    }
    return dropped;
  }

  function load() {
    entries = [];
    byEventKey = new Map();
    if (!fs.existsSync(filePath)) return;
    const nowMs = nowFn();
    const cutoff = nowMs - retentionMs;
    let dirty = false;
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        dirty = true;
        continue;
      }
      if (!parsed || typeof parsed !== "object") {
        dirty = true;
        continue;
      }
      const norm = normalizeEntry(parsed, nowMs);
      if (norm.ts < cutoff || byEventKey.has(norm.eventKey)) {
        dirty = true;
        continue;
      }
      byEventKey.set(norm.eventKey, norm);
      entries.push(norm);
    }
    entries.sort((a, b) => a.ts - b.ts);
    if (dirty) persist();
  }

  load();

  function recordTurnUsage(rawEntry, { flush: shouldFlush = true, async: useAsync = undefined, sync: forceSync = false } = {}) {
    const nowMs = nowFn();
    const norm = normalizeEntry(rawEntry, nowMs);
    const existing = byEventKey.get(norm.eventKey);
    if (existing) {
      const cost = pricing.estimateCost(existing, existing.model, { recached: existing.recached });
      return {
        ok: true,
        recorded: false,
        duplicate: true,
        entry: { ...existing, costUsd: cost.totalUsd, recacheCostUsd: cost.recacheCostUsd },
      };
    }

    const prunedCount = pruneInternal(nowMs);
    if (norm.ts < nowMs - retentionMs) {
      if (prunedCount > 0 && shouldFlush) persist();
      return { ok: true, recorded: false, expired: true, entry: norm };
    }

    byEventKey.set(norm.eventKey, norm);
    if (entries.length === 0 || entries[entries.length - 1].ts <= norm.ts) {
      entries.push(norm);
    } else {
      let idx = entries.length;
      while (idx > 0 && entries[idx - 1].ts > norm.ts) idx -= 1;
      entries.splice(idx, 0, norm);
    }

    const line = `${JSON.stringify(norm)}\n`;
    const runAsync = !forceSync && (useAsync !== undefined ? Boolean(useAsync) : Boolean(asyncAppend));
    if (prunedCount > 0) {
      // Retention expiry requires atomic rewrite (rare path)
      if (shouldFlush) {
        if (runAsync) {
          needsRewriteAfterDrain = true;
          pendingLines.length = 0;
          drainAsync().catch(() => {});
        } else {
          persist();
        }
      } else {
        needsRewriteAfterDrain = true;
        pendingLines.length = 0;
      }
    } else if (!shouldFlush) {
      pendingLines.push(line);
    } else if (runAsync) {
      pendingLines.push(line);
      drainAsync().catch(() => {});
    } else if (appendInFlight || needsRewriteAfterDrain) {
      persist();
    } else {
      const batch = pendingLines.length > 0 ? `${pendingLines.splice(0).join("")}${line}` : line;
      appendBatchSync(batch);
    }

    const cost = pricing.estimateCost(norm, norm.model, { recached: norm.recached });
    return {
      ok: true,
      recorded: true,
      duplicate: false,
      entry: { ...norm, costUsd: cost.totalUsd, recacheCostUsd: cost.recacheCostUsd },
    };
  }

  function querySummary({ range = "24h", bucket = "", kinds = "non_cache_read", provider = "", model = "", project = "", nowMs = undefined } = {}) {
    const endMs = nowMs !== undefined ? toTimestampMs(nowMs, nowFn()) : nowFn();
    return buildUsageSummary(entries, pricing, { range, bucket, kinds, provider, model, project, endMs });
  }

  return {
    recordTurnUsage,
    querySummary,
    queryChatDetail: (chatId) => buildChatDetail(entries, pricing, chatId),
    flush,
    flushSync,
    prune(nowMs = nowFn()) {
      const dropped = pruneInternal(nowMs);
      if (dropped > 0) persist();
      return dropped;
    },
    count: () => entries.length,
    getFilePath: () => filePath,
    getPricingCatalog: () => pricing,
  };
}
