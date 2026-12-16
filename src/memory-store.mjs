import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic, writeJsonAtomicAsync } from "./chat-store.mjs";

export const MEMORY_STORE_VERSION = 1;

export const MEMORY_KINDS = Object.freeze(["workflow", "pitfall", "preference", "repo_knowledge"]);
export const MEMORY_SCOPES = Object.freeze(["global", "repo"]);
export const MEMORY_STATUSES = Object.freeze(["active", "pending", "archived", "superseded"]);
export const MEMORY_ROLES = Object.freeze(["all", "moderator", "dev", "qa", "mr_review", "custom"]);
export const MEMORY_ACTIVATION_MODES = Object.freeze(["auto_high_confidence", "review_all", "auto_all"]);

const SAFE_MEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_DISTILL_LOG_LINES = 500;

export const DEFAULT_MEMORY_CONFIG = Object.freeze({
  enabled: true,
  storageDir: "state/memories",
  activationMode: "auto_high_confidence",
  autoApproveConfidence: 0.85,
  minCandidateConfidence: 0.65,
  distillModel: "gemini-2.5-flash",
  distillTimeout: "60s",
  distillProcessTimeoutMs: 75000,
  autoDistillOnArchive: true,
  autoDistillOnMrMerged: true,
  autoDistillOnBatchDone: false,
  autoDistillOnIdleMinutes: 0,
  minDeltaMessages: 8,
  maxInjectedMemories: 4,
  maxInjectedWorkflowIndex: 3,
  maxInjectedChars: 1800,
  minRelevanceScore: 0.55,
  injectIntoAutoReply: false,
  autoReplyMaxChars: 1000,
});

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function clampInt(value, fallback, min, max) {
  return Math.floor(clampNumber(value, fallback, min, max));
}

function normalizeSingleLine(text, maxLen = 300) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function normalizeMultiline(text, maxLen = 8000) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxLen);
}

export function normalizeMemoryConfig(raw = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const activationMode = MEMORY_ACTIVATION_MODES.includes(String(src.activationMode || "").trim())
    ? String(src.activationMode).trim()
    : DEFAULT_MEMORY_CONFIG.activationMode;

  const autoApproveConfidence = clampNumber(
    src.autoApproveConfidence,
    DEFAULT_MEMORY_CONFIG.autoApproveConfidence,
    0.5,
    1.0,
  );
  const minCandidateConfidence = clampNumber(
    src.minCandidateConfidence,
    DEFAULT_MEMORY_CONFIG.minCandidateConfidence,
    0.3,
    autoApproveConfidence,
  );

  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_MEMORY_CONFIG.enabled,
    storageDir: String(src.storageDir || DEFAULT_MEMORY_CONFIG.storageDir).trim() || DEFAULT_MEMORY_CONFIG.storageDir,
    activationMode,
    autoApproveConfidence,
    minCandidateConfidence,
    distillModel: String(src.distillModel ?? DEFAULT_MEMORY_CONFIG.distillModel).trim(),
    distillTimeout: String(src.distillTimeout || DEFAULT_MEMORY_CONFIG.distillTimeout).trim() || "60s",
    distillProcessTimeoutMs: clampInt(
      src.distillProcessTimeoutMs,
      DEFAULT_MEMORY_CONFIG.distillProcessTimeoutMs,
      15000,
      300000,
    ),
    autoDistillOnArchive:
      src.autoDistillOnArchive !== undefined
        ? Boolean(src.autoDistillOnArchive)
        : DEFAULT_MEMORY_CONFIG.autoDistillOnArchive,
    autoDistillOnMrMerged:
      src.autoDistillOnMrMerged !== undefined
        ? Boolean(src.autoDistillOnMrMerged)
        : DEFAULT_MEMORY_CONFIG.autoDistillOnMrMerged,
    autoDistillOnBatchDone:
      src.autoDistillOnBatchDone !== undefined
        ? Boolean(src.autoDistillOnBatchDone)
        : DEFAULT_MEMORY_CONFIG.autoDistillOnBatchDone,
    autoDistillOnIdleMinutes: clampInt(
      src.autoDistillOnIdleMinutes,
      DEFAULT_MEMORY_CONFIG.autoDistillOnIdleMinutes,
      0,
      1440,
    ),
    minDeltaMessages: clampInt(src.minDeltaMessages, DEFAULT_MEMORY_CONFIG.minDeltaMessages, 2, 50),
    maxInjectedMemories: clampInt(src.maxInjectedMemories, DEFAULT_MEMORY_CONFIG.maxInjectedMemories, 1, 15),
    maxInjectedWorkflowIndex: clampInt(
      src.maxInjectedWorkflowIndex,
      DEFAULT_MEMORY_CONFIG.maxInjectedWorkflowIndex,
      0,
      20,
    ),
    maxInjectedChars: clampInt(src.maxInjectedChars, DEFAULT_MEMORY_CONFIG.maxInjectedChars, 400, 12000),
    minRelevanceScore: clampNumber(src.minRelevanceScore, DEFAULT_MEMORY_CONFIG.minRelevanceScore, 0, 3.0),
    injectIntoAutoReply:
      src.injectIntoAutoReply !== undefined
        ? Boolean(src.injectIntoAutoReply)
        : DEFAULT_MEMORY_CONFIG.injectIntoAutoReply,
    autoReplyMaxChars: clampInt(src.autoReplyMaxChars, DEFAULT_MEMORY_CONFIG.autoReplyMaxChars, 300, 4000),
  };
}

// Secret / credential sanitization patterns
const SECRET_PATTERNS = [
  {
    name: "private_key_block",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    name: "bearer_token",
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}\b/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  {
    name: "jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  {
    name: "provider_secret_key",
    regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    name: "kv_secret_assignment",
    regex: /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|cookie|set-cookie|authorization)\b\s*[:=]\s*["']?)([^\s"',;\n]{10,})(["']?)/gi,
    replacement: "$1[REDACTED]$3",
  },
];

export function sanitizeMemoryText(input) {
  let text = String(input ?? "");
  let redactedCount = 0;
  const matchedPatterns = [];

  for (const rule of SECRET_PATTERNS) {
    rule.regex.lastIndex = 0;
    let hit = false;
    text = text.replace(rule.regex, (...args) => {
      hit = true;
      redactedCount++;
      if (typeof rule.replacement === "function") {
        return rule.replacement(...args);
      }
      // Manual capture substitution for $1, $3
      return rule.replacement.replace(/\$(\d+)/g, (_, idx) => args[Number(idx)] ?? "");
    });
    if (hit) matchedPatterns.push(rule.name);
  }

  return { text, redactedCount, matchedPatterns };
}

/**
 * Normalize a local path, worktree path, or repository identifier into a stable `repoKey`.
 * Handles git linked worktrees (reads `.git` gitdir pointer when present), `repoMap` entries,
 * and `state/worktrees/<repo>-<suffix>` naming conventions.
 */
export function normalizeRepoKey(rawPathOrName, repoMap = {}) {
  const raw = String(rawPathOrName || "").trim();
  if (!raw) return "";

  const cleanRepoMap = repoMap && typeof repoMap === "object" ? repoMap : {};
  const mapEntries = Object.entries(cleanRepoMap)
    .filter(([k, v]) => String(k || "").trim() && String(v || "").trim())
    .map(([k, v]) => [String(k).trim(), path.resolve(String(v).trim())]);

  const lowerRaw = raw.toLowerCase();

  // 1. Exact repoMap key match
  for (const [k] of mapEntries) {
    if (k.toLowerCase() === lowerRaw) return k;
  }

  // 1b. Git SSH / HTTP URL format (must check BEFORE filesystem path heuristic since URLs contain `/`)
  const isGitUrl = /^(?:git@|ssh:\/\/|https?:\/\/)/i.test(raw) || /\.git$/i.test(raw);
  if (isGitUrl) {
    const withoutGit = raw.replace(/\.git$/i, "");
    const lastSeg = withoutGit.split(/[/:]/).filter(Boolean).pop() || withoutGit;
    for (const [k] of mapEntries) {
      if (k.toLowerCase() === lastSeg.toLowerCase()) return k;
    }
    return lastSeg.trim();
  }

  // 2. Looks like a filesystem path
  const isPathLike = raw.includes("/") || raw.includes("\\") || raw.startsWith(".");
  if (isPathLike) {
    const resolved = path.resolve(raw);

    // 2a. Match repoMap path exact or descendant (longest path first)
    const sortedByPathLen = [...mapEntries].sort((a, b) => b[1].length - a[1].length);
    for (const [k, repoPath] of sortedByPathLen) {
      if (resolved === repoPath || resolved.startsWith(repoPath + path.sep)) {
        return k;
      }
    }

    // 2b. Linked git worktree detection: `<worktree>/.git` file contains `gitdir: /path/to/<repo>/.git/worktrees/<name>`
    try {
      const dotGitPath = path.join(resolved, ".git");
      if (fs.existsSync(dotGitPath) && fs.statSync(dotGitPath).isFile()) {
        const gitFile = fs.readFileSync(dotGitPath, "utf8");
        const m = gitFile.match(/^gitdir:\s*(.+)$/m);
        if (m && m[1]) {
          const gitDir = path.resolve(resolved, m[1].trim());
          const wtMatch = gitDir.match(/^(.+?)[/\\]\.git[/\\]worktrees[/\\]/);
          if (wtMatch && wtMatch[1]) {
            const mainRepoPath = path.resolve(wtMatch[1]);
            for (const [k, repoPath] of sortedByPathLen) {
              if (mainRepoPath === repoPath) return k;
            }
            const mainBase = path.basename(mainRepoPath);
            if (mainBase && mainBase !== "." && mainBase !== "/") return mainBase;
          }
        }
      }
    } catch {
      // Ignore fs inspection errors
    }

    // 2c. Heuristic for `state/worktrees/<repo>-...` or `<repo>_mr123_...`
    const base = path.basename(resolved);
    if (base) {
      const sortedByKeyLen = [...mapEntries].sort((a, b) => b[0].length - a[0].length);
      for (const [k] of sortedByKeyLen) {
        const lk = k.toLowerCase();
        const lb = base.toLowerCase();
        if (lb === lk || lb.startsWith(`${lk}-`) || lb.startsWith(`${lk}_`)) {
          return k;
        }
      }

      // If inside a `worktrees` parent dir, strip typical worktree suffix
      const parentBase = path.basename(path.dirname(resolved)).toLowerCase();
      if (parentBase === "worktrees") {
        const stripped = base
          .replace(/(?:[-_](?:mr\d+|peer|wt|chat_\d+|[0-9a-f]{6,}|[0-9]{10,})).*$/i, "")
          .trim();
        if (stripped) return stripped;
      }
      return base;
    }
    return "";
  }

  // 3. Git URL or `group/repo` format
  const withoutGit = raw.replace(/\.git$/i, "");
  const lastSeg = withoutGit.split("/").filter(Boolean).pop() || withoutGit;
  for (const [k] of mapEntries) {
    if (k.toLowerCase() === lastSeg.toLowerCase()) return k;
  }
  return lastSeg.trim();
}

export function sanitizeMemoryId(memoryId) {
  const raw = String(memoryId ?? "").trim();
  if (!raw) throw new Error("Invalid memoryId: must be a non-empty string");
  if (SAFE_MEM_ID_RE.test(raw) && raw.toLowerCase() !== "index") {
    return raw;
  }
  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const cleaned = raw
    .replaceAll("\0", "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 48);
  return cleaned ? `mem_${cleaned}_${hash}` : `mem_${hash}`;
}

function normalizeRoles(rawRoles) {
  const list = Array.isArray(rawRoles)
    ? rawRoles
    : typeof rawRoles === "string" && rawRoles.trim()
      ? rawRoles.split(/[,，\s]+/)
      : ["all"];
  const valid = [];
  for (const r of list) {
    const clean = String(r || "").trim().toLowerCase();
    if (!clean) continue;
    if (MEMORY_ROLES.includes(clean) && !valid.includes(clean)) {
      valid.push(clean);
    }
  }
  if (valid.length === 0 || valid.includes("all")) return ["all"];
  return valid;
}

function normalizeTags(rawTags) {
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === "string"
      ? rawTags.split(/[,，#]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const t of list) {
    const clean = normalizeSingleLine(t, 48);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out;
}

function normalizeAntiPatterns(rawList) {
  const list = Array.isArray(rawList) ? rawList : typeof rawList === "string" && rawList.trim() ? [rawList] : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = normalizeSingleLine(item, 240);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 10) break;
  }
  return out;
}

function normalizeEvidenceItem(ev) {
  if (!ev || typeof ev !== "object") return null;
  return {
    chatId: String(ev.chatId || "").trim(),
    chatTitle: normalizeSingleLine(ev.chatTitle || "", 120),
    messageIds: Array.isArray(ev.messageIds)
      ? ev.messageIds.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 20)
      : [],
    capturedAt: Number(ev.capturedAt || Date.now()),
    reason: normalizeSingleLine(ev.reason || "", 200),
  };
}

export function buildMemoryIndexEntry(item) {
  return {
    id: item.id,
    kind: item.kind,
    scope: item.scope,
    repoKey: item.repoKey || "",
    roles: Array.isArray(item.roles) ? [...item.roles] : ["all"],
    title: item.title,
    summary: item.summary,
    trigger: item.trigger || "",
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    status: item.status,
    pinned: Boolean(item.pinned),
    confidence: Number(item.confidence ?? 0.8),
    sourceType: String(item.sourceType || "manual"),
    version: Number(item.version || 1),
    supersededBy: String(item.supersededBy || ""),
    hitCount: Number(item.hitCount || 0),
    lastHitAt: Number(item.lastHitAt || 0),
    flagCount: Number(item.flagCount || 0),
    lastFlagReason: String(item.lastFlagReason || ""),
    createdAt: Number(item.createdAt || 0),
    updatedAt: Number(item.updatedAt || 0),
  };
}

export class MemoryStore {
  constructor({ storageDir, rootDir, repoMap = {}, logger = console } = {}) {
    this.rootDir = path.resolve(rootDir || process.cwd());
    const dir = String(storageDir || DEFAULT_MEMORY_CONFIG.storageDir).trim();
    this.storageDir = path.isAbsolute(dir) ? dir : path.resolve(this.rootDir, dir);
    this.itemsDir = path.join(this.storageDir, "items");
    this.indexPath = path.join(this.storageDir, "index.json");
    this.distillLogPath = path.join(this.storageDir, "distill-log.jsonl");
    this.repoMap = repoMap && typeof repoMap === "object" ? { ...repoMap } : {};
    this.logger = logger || console;

    this._indexMap = new Map(); // id -> indexEntry
    this._itemCache = new Map(); // id -> full item (write-through LRU, bounded)
    this._itemCacheMax = 512;
    this._dirtyHitIds = new Set(); // ids whose hitCount/lastHitAt need async flush
    this._inFlightHitIds = new Set(); // ids currently being flushed asynchronously
    this._itemWriteSeq = new Map(); // id -> monotonic write sequence (prevents async hit flush overriding newer writes/deletes)
    this._indexWriteSeq = 0; // monotonic index write generation (prevents stale async index write overriding flush/watermark)
    this._indexDirty = false;
    this._hitFlushTimer = null;
    this._hitFlushInFlight = null;
    this._hitFlushDebounceMs = 2000;
    this._statsCache = null;
    this._revision = 0;
    this._distillLogLineCount = null;
    this._storageDirEnsured = false;
    this._itemsDirEnsured = false;
    this._watermarks = {}; // chatId -> { lastDistilledMsgId, lastDistilledAt, lastMeaningfulCount }
    this._loaded = false;
    this._listeners = new Set();
  }

  _bumpRevision() {
    this._revision++;
    this._statsCache = null;
  }

  _cacheItem(item) {
    if (!item?.id) return;
    const id = String(item.id);
    if (this._itemCache.has(id)) {
      this._itemCache.delete(id);
    } else if (this._itemCache.size >= this._itemCacheMax) {
      const oldest = this._itemCache.keys().next().value;
      if (oldest !== undefined) this._itemCache.delete(oldest);
    }
    this._itemCache.set(id, item);
  }

  _getCachedItem(id) {
    const cached = this._itemCache.get(id);
    if (!cached) return null;
    // Refresh LRU order
    this._itemCache.delete(id);
    this._itemCache.set(id, cached);
    return cached;
  }

  setRepoMap(repoMap = {}) {
    this.repoMap = repoMap && typeof repoMap === "object" ? { ...repoMap } : {};
  }

  onEvent(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(type, payload = {}) {
    for (const fn of this._listeners) {
      try {
        fn({ type, ...payload });
      } catch (err) {
        this.logger?.warn?.(`[memory-store] listener error: ${err.message}`);
      }
    }
  }

  _nextId() {
    return `mem_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  }

  _getItemPath(memoryId) {
    const safeId = sanitizeMemoryId(memoryId);
    const full = path.resolve(this.itemsDir, `${safeId}.json`);
    const rel = path.relative(path.resolve(this.itemsDir), full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(`Memory path escapes itemsDir: ${full}`);
    }
    return full;
  }

  _ensureLoaded() {
    if (this._loaded) return;
    this.load();
  }

  load() {
    if (this._hitFlushTimer) {
      clearTimeout(this._hitFlushTimer);
      this._hitFlushTimer = null;
    }
    this._dirtyHitIds.clear();
    this._indexMap.clear();
    this._itemCache.clear();
    this._watermarks = {};
    this._bumpRevision();

    let loadedFromIndex = false;
    if (fs.existsSync(this.indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
        if (parsed && typeof parsed === "object") {
          const items = Array.isArray(parsed.items) ? parsed.items : [];
          for (const entry of items) {
            if (entry && entry.id) {
              this._indexMap.set(String(entry.id), entry);
            }
          }
          if (parsed.watermarks && typeof parsed.watermarks === "object" && !Array.isArray(parsed.watermarks)) {
            this._watermarks = { ...parsed.watermarks };
          }
          loadedFromIndex = true;
        }
      } catch (err) {
        this.logger?.warn?.(`[memory-store] Failed to parse index.json, rebuilding from items: ${err.message}`);
      }
    }

    // Rebuild index if index.json was missing or corrupt but items exist
    if (!loadedFromIndex && fs.existsSync(this.itemsDir)) {
      try {
        const entries = fs.readdirSync(this.itemsDir, { withFileTypes: true });
        for (const ent of entries) {
          if (!ent.isFile() || !ent.name.endsWith(".json") || ent.name.includes(".tmp")) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(this.itemsDir, ent.name), "utf8"));
            if (raw && raw.id) {
              this._indexMap.set(String(raw.id), buildMemoryIndexEntry(raw));
            }
          } catch {
            // Skip corrupted item
          }
        }
        if (this._indexMap.size > 0) {
          this._persistIndex();
        }
      } catch {
        // Ignore directory read error
      }
    }

    this._loaded = true;
  }

  _buildIndexPayload() {
    const items = [...this._indexMap.values()].sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
    return {
      version: MEMORY_STORE_VERSION,
      updatedAt: Date.now(),
      items,
      watermarks: this._watermarks,
    };
  }

  _persistIndex() {
    this._indexWriteSeq++;
    if (!this._storageDirEnsured) {
      fs.mkdirSync(this.storageDir, { recursive: true });
      this._storageDirEnsured = true;
    }
    writeJsonAtomic(this.indexPath, this._buildIndexPayload(), { skipMkdir: true });
    this._indexDirty = false;
  }

  _readItemFile(memoryId) {
    try {
      const safeId = sanitizeMemoryId(memoryId);
      const cached = this._getCachedItem(safeId);
      if (cached) return cached;
      const p = this._getItemPath(safeId);
      if (!fs.existsSync(p)) return null;
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (this._dirtyHitIds.has(safeId) || this._inFlightHitIds.has(safeId)) {
          const idx = this._indexMap.get(safeId);
          if (idx) {
            parsed.hitCount = idx.hitCount;
            parsed.lastHitAt = idx.lastHitAt;
          }
        }
        this._cacheItem(parsed);
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  _bumpItemWriteSeq(id) {
    const next = (this._itemWriteSeq.get(id) || 0) + 1;
    this._itemWriteSeq.set(id, next);
    return next;
  }

  _writeItemFile(item) {
    if (!this._itemsDirEnsured) {
      fs.mkdirSync(this.itemsDir, { recursive: true });
      this._itemsDirEnsured = true;
    }
    this._bumpItemWriteSeq(item.id);
    const p = this._getItemPath(item.id);
    writeJsonAtomic(p, item, { skipMkdir: true });
    this._cacheItem(item);
    this._dirtyHitIds.delete(item.id);
  }

  _normalizeAndSanitizeInput(
    input = {},
    { existing = null, skipSecretCheck = false, preserveTagsIfEmpty = false } = {},
  ) {
    const kindRaw = String(input.kind ?? existing?.kind ?? "pitfall").trim().toLowerCase();
    const kind = MEMORY_KINDS.includes(kindRaw) ? kindRaw : "pitfall";

    let scopeRaw = String(input.scope ?? existing?.scope ?? "").trim().toLowerCase();
    let repoKey =
      input.repoKey !== undefined
        ? normalizeRepoKey(input.repoKey, this.repoMap)
        : existing?.repoKey || "";

    if (!MEMORY_SCOPES.includes(scopeRaw)) {
      scopeRaw = repoKey ? "repo" : "global";
    }
    if (scopeRaw === "global") {
      repoKey = "";
    } else if (!repoKey) {
      scopeRaw = "global";
    }

    const roles = input.roles !== undefined ? normalizeRoles(input.roles) : existing?.roles || ["all"];

    const titleRaw = input.title !== undefined ? input.title : existing?.title || "";
    const summaryRaw = input.summary !== undefined ? input.summary : existing?.summary || "";
    const triggerRaw = input.trigger !== undefined ? input.trigger : existing?.trigger || "";
    const contentRaw = input.content !== undefined ? input.content : existing?.content || "";

    const sanitize = (str) => (skipSecretCheck ? { text: String(str ?? ""), redactedCount: 0 } : sanitizeMemoryText(str));
    const sTitle = sanitize(titleRaw);
    const sSummary = sanitize(summaryRaw);
    const sTrigger = sanitize(triggerRaw);
    const sContent = sanitize(contentRaw);

    let totalRedactions =
      sTitle.redactedCount + sSummary.redactedCount + sTrigger.redactedCount + sContent.redactedCount;

    const rawAnti = input.antiPatterns !== undefined ? input.antiPatterns : existing?.antiPatterns || [];
    const sanitizedAnti = (Array.isArray(rawAnti) ? rawAnti : [rawAnti]).map((a) => {
      const r = sanitize(a);
      totalRedactions += r.redactedCount;
      return r.text;
    });

    const title = normalizeSingleLine(sTitle.text, 160);
    const content = normalizeMultiline(sContent.text, 8000);
    const summary =
      normalizeSingleLine(sSummary.text, 360) ||
      normalizeSingleLine(content.split("\n")[0] || title, 280);
    const trigger = normalizeSingleLine(sTrigger.text, 240);
    const antiPatterns = normalizeAntiPatterns(sanitizedAnti);
    const normalizedInputTags = input.tags !== undefined ? normalizeTags(input.tags) : null;
    const tags =
      normalizedInputTags !== null
        ? preserveTagsIfEmpty &&
          normalizedInputTags.length === 0 &&
          Array.isArray(existing?.tags) &&
          existing.tags.length > 0
          ? [...existing.tags]
          : normalizedInputTags
        : existing?.tags || [];

    if (!title) {
      throw new Error("Memory title is required");
    }
    if (!summary && !content) {
      throw new Error("Memory summary or content is required");
    }

    const statusRaw = String(input.status ?? existing?.status ?? "active").trim().toLowerCase();
    const status = MEMORY_STATUSES.includes(statusRaw) ? statusRaw : "active";

    const confidence = clampNumber(
      input.confidence !== undefined ? input.confidence : existing?.confidence,
      0.85,
      0,
      1,
    );

    const pinned = input.pinned !== undefined ? Boolean(input.pinned) : Boolean(existing?.pinned);

    return {
      fields: {
        kind,
        scope: scopeRaw,
        repoKey,
        roles,
        title,
        summary,
        trigger,
        content: content || summary,
        antiPatterns,
        tags,
        status,
        pinned,
        confidence,
      },
      redactedCount: totalRedactions,
    };
  }

  createMemory(input = {}, { sourceType = "manual", evidence = null, skipSecretCheck = false } = {}) {
    this._ensureLoaded();
    const { fields, redactedCount } = this._normalizeAndSanitizeInput(input, { skipSecretCheck });
    const now = Date.now();
    const id = input.id ? sanitizeMemoryId(input.id) : this._nextId();

    const evidenceList = [];
    if (Array.isArray(input.evidence)) {
      for (const e of input.evidence) {
        const norm = normalizeEvidenceItem(e);
        if (norm) evidenceList.push(norm);
      }
    }
    if (evidence) {
      const norm = normalizeEvidenceItem(evidence);
      if (norm) evidenceList.push(norm);
    }

    const item = {
      id,
      ...fields,
      sourceType: String(input.sourceType || sourceType || "manual").trim(),
      version: 1,
      supersededBy: "",
      hitCount: 0,
      lastHitAt: 0,
      flagCount: 0,
      lastFlagReason: "",
      createdAt: now,
      updatedAt: now,
      evidence: evidenceList.slice(-20),
    };

    this._writeItemFile(item);
    this._indexMap.set(item.id, buildMemoryIndexEntry(item));
    this._bumpRevision();
    this._persistIndex();
    this._emit("memory_updated", { action: "created", memory: item, redactedCount });
    return { memory: item, redactedCount };
  }

  getMemory(memoryId) {
    this._ensureLoaded();
    if (!memoryId) return null;
    const safeId = sanitizeMemoryId(memoryId);
    const full = this._readItemFile(safeId);
    if (full) return full;
    const idx = this._indexMap.get(safeId);
    return idx ? { ...idx, content: idx.summary || "", antiPatterns: [], evidence: [] } : null;
  }

  getIndexEntries() {
    this._ensureLoaded();
    return [...this._indexMap.values()];
  }

  listMemories({
    status = "",
    kind = "",
    scope = "",
    repoKey = "",
    role = "",
    q = "",
    includeContent = false,
    limit = 100,
    offset = 0,
  } = {}) {
    this._ensureLoaded();
    const statusFilter = String(status || "").trim().toLowerCase();
    const kindFilter = String(kind || "").trim().toLowerCase();
    const scopeFilter = String(scope || "").trim().toLowerCase();
    const repoFilter = repoKey ? normalizeRepoKey(repoKey, this.repoMap).toLowerCase() : "";
    const roleFilter = String(role || "").trim().toLowerCase();
    const queryLower = String(q || "").trim().toLowerCase();
    const terms = queryLower ? queryLower.split(/\s+/).filter(Boolean) : [];

    let list = [...this._indexMap.values()];

    if (statusFilter && statusFilter !== "all") {
      if (statusFilter === "inactive") {
        list = list.filter((it) => it.status === "archived" || it.status === "superseded");
      } else {
        list = list.filter((it) => it.status === statusFilter);
      }
    }
    if (kindFilter && kindFilter !== "all") {
      list = list.filter((it) => it.kind === kindFilter);
    }
    if (scopeFilter && scopeFilter !== "all") {
      list = list.filter((it) => it.scope === scopeFilter);
    }
    if (repoFilter) {
      list = list.filter((it) => String(it.repoKey || "").toLowerCase() === repoFilter);
    }
    if (roleFilter && roleFilter !== "all") {
      list = list.filter((it) => !it.roles?.length || it.roles.includes("all") || it.roles.includes(roleFilter));
    }
    if (terms.length > 0) {
      list = list.filter((it) => {
        const hay = `${it.title || ""} ${it.summary || ""} ${it.trigger || ""} ${(it.tags || []).join(" ")} ${it.repoKey || ""}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
    }

    list.sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );

    const total = list.length;
    const normOffset = clampInt(offset, 0, 0, Math.max(0, total));
    const normLimit = clampInt(limit, 100, 1, 500);
    const sliced = list.slice(normOffset, normOffset + normLimit);
    const items = includeContent ? sliced.map((idx) => this.getMemory(idx.id) || idx) : sliced;

    return { items, total, offset: normOffset, limit: normLimit };
  }

  updateMemory(
    memoryId,
    patch = {},
    { appendEvidence = null, bumpVersion = true, skipSecretCheck = false, preserveTagsIfEmpty = false } = {},
  ) {
    this._ensureLoaded();
    const existing = this.getMemory(memoryId);
    if (!existing) return null;

    const { fields, redactedCount } = this._normalizeAndSanitizeInput(patch, {
      existing,
      skipSecretCheck,
      preserveTagsIfEmpty,
    });

    const nextEvidence = Array.isArray(existing.evidence) ? [...existing.evidence] : [];
    if (appendEvidence) {
      const norm = normalizeEvidenceItem(appendEvidence);
      if (norm) nextEvidence.push(norm);
    }

    const shouldResetFlags =
      patch.status === "active" && (existing.status === "pending" || Number(existing.flagCount || 0) > 0);
    const updated = {
      ...existing,
      ...fields,
      supersededBy:
        patch.supersededBy !== undefined ? String(patch.supersededBy || "").trim() : existing.supersededBy || "",
      flagCount: shouldResetFlags ? 0 : Number(existing.flagCount || 0),
      lastFlagReason: shouldResetFlags ? "" : String(existing.lastFlagReason || ""),
      version: bumpVersion ? Number(existing.version || 1) + 1 : Number(existing.version || 1),
      updatedAt: Date.now(),
      evidence: nextEvidence.slice(-20),
    };

    this._writeItemFile(updated);
    this._indexMap.set(updated.id, buildMemoryIndexEntry(updated));
    this._bumpRevision();
    this._persistIndex();
    this._emit("memory_updated", { action: "updated", memory: updated, redactedCount });
    return { memory: updated, redactedCount };
  }

  batchUpdateMemories({ ids = [], action = "" } = {}) {
    this._ensureLoaded();
    const cleanAction = String(action || "").trim().toLowerCase();
    if (!["approve", "archive", "delete"].includes(cleanAction)) {
      throw new Error(`Unsupported batch memory action: ${action}`);
    }

    const rawList = Array.isArray(ids) ? ids : [];
    const uniqueRawIds = [];
    const seen = new Set();
    for (const rawId of rawList) {
      const s = String(rawId || "").trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      uniqueRawIds.push(s);
    }

    const updatedIds = [];
    const deletedIds = [];
    const failed = [];
    const now = Date.now();
    let mutated = false;

    for (const rawId of uniqueRawIds) {
      let safeId;
      try {
        safeId = sanitizeMemoryId(rawId);
      } catch (err) {
        failed.push({ id: rawId, error: err.message });
        continue;
      }

      if (cleanAction === "delete") {
        if (!this._indexMap.has(safeId)) {
          failed.push({ id: safeId, error: "not_found" });
          continue;
        }
        this._bumpItemWriteSeq(safeId);
        this._indexMap.delete(safeId);
        this._itemCache.delete(safeId);
        this._dirtyHitIds.delete(safeId);
        this._inFlightHitIds.delete(safeId);
        try {
          const p = this._getItemPath(safeId);
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // Ignore unlink error
        }
        deletedIds.push(safeId);
        mutated = true;
        continue;
      }

      const existing = this.getMemory(safeId);
      if (!existing) {
        failed.push({ id: safeId, error: "not_found" });
        continue;
      }

      const updated =
        cleanAction === "approve"
          ? {
              ...existing,
              status: "active",
              flagCount: 0,
              lastFlagReason: "",
              updatedAt: now,
            }
          : {
              ...existing,
              status: "archived",
              pinned: false,
              updatedAt: now,
            };

      this._writeItemFile(updated);
      this._indexMap.set(updated.id, buildMemoryIndexEntry(updated));
      updatedIds.push(updated.id);
      mutated = true;
    }

    if (mutated) {
      this._bumpRevision();
      this._persistIndex();
      this._emit("memory_updated", {
        action: `batch_${cleanAction}`,
        updatedIds,
        deletedIds,
      });
    }

    return {
      ok: true,
      updatedIds,
      deletedIds,
      failed,
      stats: this.getStats(),
    };
  }

  getAllMemories() {
    this._ensureLoaded();
    const list = [];
    for (const entry of this._indexMap.values()) {
      const full = this.getMemory(entry.id);
      if (full) list.push(full);
    }
    return list;
  }

  replaceAllMemories(items = [], { preserveWatermarks = true, watermarks = null } = {}) {
    this._ensureLoaded();
    if (!Array.isArray(items)) {
      throw new Error("replaceAllMemories requires an items array");
    }

    const prepared = [];
    const seenIds = new Set();
    const now = Date.now();
    for (const raw of items) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("Invalid memory item in snapshot: expected object");
      }
      const id = sanitizeMemoryId(raw.id);
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      // Lossless structural clone: preserve original content, summary, whitespace, and untruncated evidence
      const cloned = structuredClone(raw);
      const kindRaw = String(cloned.kind ?? "pitfall").trim().toLowerCase();
      const kind = MEMORY_KINDS.includes(kindRaw) ? kindRaw : "pitfall";
      const scopeRaw = String(cloned.scope ?? "").trim().toLowerCase();
      const repoKey = typeof cloned.repoKey === "string" ? cloned.repoKey : "";
      const scope = MEMORY_SCOPES.includes(scopeRaw) ? scopeRaw : repoKey ? "repo" : "global";
      const statusRaw = String(cloned.status ?? "active").trim().toLowerCase();
      const status = MEMORY_STATUSES.includes(statusRaw) ? statusRaw : "active";
      const title = typeof cloned.title === "string" ? cloned.title : String(cloned.title ?? "");
      if (!title.trim()) {
        throw new Error(`Invalid memory item in snapshot (${id}): title is required`);
      }
      const content = typeof cloned.content === "string" ? cloned.content : String(cloned.content ?? "");
      const summary = typeof cloned.summary === "string" ? cloned.summary : String(cloned.summary ?? "");
      const trigger = typeof cloned.trigger === "string" ? cloned.trigger : String(cloned.trigger ?? "");
      const roles = Array.isArray(cloned.roles) && cloned.roles.length > 0 ? cloned.roles.map(String) : ["all"];
      const tags = Array.isArray(cloned.tags) ? cloned.tags.map(String) : [];
      const antiPatterns = Array.isArray(cloned.antiPatterns) ? cloned.antiPatterns.map(String) : [];
      const evidenceList = Array.isArray(cloned.evidence)
        ? cloned.evidence.filter((e) => e && typeof e === "object" && !Array.isArray(e))
        : [];
      const createdAt = Number.isFinite(Number(cloned.createdAt)) && Number(cloned.createdAt) > 0 ? Number(cloned.createdAt) : now;
      const updatedAt = Number.isFinite(Number(cloned.updatedAt)) && Number(cloned.updatedAt) > 0 ? Number(cloned.updatedAt) : createdAt;

      prepared.push({
        ...cloned,
        id,
        kind,
        scope,
        repoKey: scope === "global" ? "" : repoKey,
        roles,
        title,
        summary,
        trigger,
        content,
        antiPatterns,
        tags,
        status,
        pinned: Boolean(cloned.pinned),
        confidence: clampNumber(cloned.confidence, 0.85, 0, 1),
        sourceType: typeof cloned.sourceType === "string" && cloned.sourceType.trim() ? cloned.sourceType : "manual",
        version: Math.max(1, Math.floor(Number(cloned.version) || 1)),
        supersededBy: typeof cloned.supersededBy === "string" ? cloned.supersededBy : "",
        hitCount: Math.max(0, Math.floor(Number(cloned.hitCount) || 0)),
        lastHitAt: Math.max(0, Number(cloned.lastHitAt) || 0),
        flagCount: Math.max(0, Math.floor(Number(cloned.flagCount) || 0)),
        lastFlagReason: typeof cloned.lastFlagReason === "string" ? cloned.lastFlagReason : "",
        createdAt,
        updatedAt,
        evidence: evidenceList,
      });
    }

    if (this._hitFlushTimer) {
      clearTimeout(this._hitFlushTimer);
      this._hitFlushTimer = null;
    }
    this._dirtyHitIds.clear();
    this._inFlightHitIds.clear();

    const existingIds = new Set(this._indexMap.keys());
    if (fs.existsSync(this.itemsDir)) {
      try {
        for (const ent of fs.readdirSync(this.itemsDir, { withFileTypes: true })) {
          if (ent.isFile() && ent.name.endsWith(".json") && !ent.name.includes(".tmp")) {
            existingIds.add(ent.name.slice(0, -5));
          }
        }
      } catch {
        // Ignore directory listing error
      }
    }

    if (!this._itemsDirEnsured) {
      fs.mkdirSync(this.itemsDir, { recursive: true });
      this._itemsDirEnsured = true;
    }

    this._indexMap.clear();
    this._itemCache.clear();

    for (const item of prepared) {
      this._writeItemFile(item);
      this._indexMap.set(item.id, buildMemoryIndexEntry(item));
    }

    for (const oldId of existingIds) {
      if (seenIds.has(oldId)) continue;
      this._bumpItemWriteSeq(oldId);
      try {
        const p = this._getItemPath(oldId);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // Ignore unlink errors
      }
    }

    if (!preserveWatermarks) {
      this._watermarks =
        watermarks && typeof watermarks === "object" && !Array.isArray(watermarks)
          ? { ...watermarks }
          : {};
    }

    this._bumpRevision();
    this._persistIndex();
    this._emit("memory_updated", { action: "replaced_all", restoredCount: prepared.length });
    return {
      ok: true,
      restoredCount: prepared.length,
      stats: this.getStats(),
    };
  }

  supersedeMemory(targetId, replacementInput = {}, { sourceType = "auto_distill", evidence = null } = {}) {
    this._ensureLoaded();
    const existing = this.getMemory(targetId);
    const createdRes = this.createMemory(
      {
        kind: replacementInput.kind || existing?.kind || "pitfall",
        scope: replacementInput.scope || existing?.scope || "global",
        repoKey: replacementInput.repoKey !== undefined ? replacementInput.repoKey : existing?.repoKey || "",
        roles: replacementInput.roles || existing?.roles || ["all"],
        ...replacementInput,
        pinned: replacementInput.pinned !== undefined ? replacementInput.pinned : Boolean(existing?.pinned),
      },
      { sourceType, evidence },
    );

    let superseded = null;
    if (existing) {
      const updatedOld = this.updateMemory(
        existing.id,
        {
          status: "superseded",
          pinned: false,
          supersededBy: createdRes.memory.id,
        },
        {
          bumpVersion: true,
          appendEvidence: evidence
            ? { ...evidence, reason: `被 ${createdRes.memory.id} 替代：${evidence.reason || ""}` }
            : null,
        },
      );
      superseded = updatedOld?.memory || null;
    }

    return {
      memory: createdRes.memory,
      superseded,
      redactedCount: createdRes.redactedCount,
    };
  }

  flagMemory(memoryId, { reason = "", chatId = "", chatTitle = "", memberLabel = "" } = {}) {
    this._ensureLoaded();
    const existing = this.getMemory(memoryId);
    if (!existing) return null;

    const cleanReason = normalizeSingleLine(reason || "执行中反馈可能已过时或有偏差", 240);
    const nextEvidence = Array.isArray(existing.evidence) ? [...existing.evidence] : [];
    nextEvidence.push({
      chatId: String(chatId || "").trim(),
      chatTitle: normalizeSingleLine(chatTitle || "", 120),
      messageIds: [],
      capturedAt: Date.now(),
      reason: `[纠偏标记${memberLabel ? ` · ${memberLabel}` : ""}] ${cleanReason}`,
    });

    const updated = {
      ...existing,
      status: existing.status === "active" ? "pending" : existing.status,
      flagCount: Number(existing.flagCount || 0) + 1,
      lastFlagReason: cleanReason,
      updatedAt: Date.now(),
      evidence: nextEvidence.slice(-20),
    };

    this._writeItemFile(updated);
    this._indexMap.set(updated.id, buildMemoryIndexEntry(updated));
    this._bumpRevision();
    this._persistIndex();
    this._emit("memory_updated", { action: "flagged", memory: updated });
    return updated;
  }

  deleteMemory(memoryId) {
    this._ensureLoaded();
    if (!memoryId) return false;
    const safeId = sanitizeMemoryId(memoryId);
    const existed = this._indexMap.has(safeId);
    this._bumpItemWriteSeq(safeId);
    this._indexMap.delete(safeId);
    this._itemCache.delete(safeId);
    this._dirtyHitIds.delete(safeId);
    this._inFlightHitIds.delete(safeId);
    try {
      const p = this._getItemPath(safeId);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {
      // Ignore unlink error
    }
    if (existed) {
      this._bumpRevision();
      this._persistIndex();
      this._emit("memory_updated", { action: "deleted", memoryId: safeId });
    }
    return existed;
  }

  _scheduleHitFlush() {
    if (this._hitFlushTimer) return;
    this._hitFlushTimer = setTimeout(() => {
      this._hitFlushTimer = null;
      const run = async () => {
        if (this._dirtyHitIds.size === 0 && !this._indexDirty) return;
        const ids = [...this._dirtyHitIds];
        this._dirtyHitIds.clear();
        for (const id of ids) this._inFlightHitIds.add(id);
        const startRev = this._revision;
        const indexSeq = ++this._indexWriteSeq;
        for (const id of ids) {
          try {
            if (!this._inFlightHitIds.has(id)) continue;
            const idx = this._indexMap.get(id);
            if (!idx) continue;
            const seqAtStart = this._itemWriteSeq.get(id) || 0;
            let full = this._getCachedItem(id);
            if (!full) {
              const p = this._getItemPath(id);
              const rawText = await fs.promises.readFile(p, "utf8").catch(() => "");
              if (!rawText) continue;
              if ((this._itemWriteSeq.get(id) || 0) !== seqAtStart || !this._indexMap.has(id)) continue;
              full = JSON.parse(rawText);
              if (full && typeof full === "object") this._cacheItem(full);
            }
            if (full) {
              full.hitCount = idx.hitCount;
              full.lastHitAt = idx.lastHitAt;
              await writeJsonAtomicAsync(this._getItemPath(id), full, {
                skipMkdir: this._itemsDirEnsured,
                shouldAbort: () => (this._itemWriteSeq.get(id) || 0) !== seqAtStart || !this._indexMap.has(id),
                shouldUnlinkAfterRename: () => !this._indexMap.has(id),
              });
              this._itemsDirEnsured = true;
            }
          } catch {
            // Non-fatal
          } finally {
            this._inFlightHitIds.delete(id);
          }
        }
        try {
          if (this._revision === startRev && this._indexWriteSeq === indexSeq) {
            const written = await writeJsonAtomicAsync(this.indexPath, this._buildIndexPayload(), {
              skipMkdir: this._storageDirEnsured,
              shouldAbort: () => this._indexWriteSeq !== indexSeq || this._revision !== startRev,
            });
            if (written) {
              this._storageDirEnsured = true;
              if (this._indexWriteSeq === indexSeq && this._dirtyHitIds.size === 0) {
                this._indexDirty = false;
              }
            }
          }
        } catch (err) {
          this.logger?.warn?.(`[memory-store] async hit flush index write failed: ${err.message}`);
        }
      };
      const prev = this._hitFlushInFlight || Promise.resolve();
      const next = prev.catch(() => {}).then(run);
      this._hitFlushInFlight = next.finally(() => {
        if (this._hitFlushInFlight === next) this._hitFlushInFlight = null;
      });
    }, this._hitFlushDebounceMs);
    this._hitFlushTimer.unref?.();
  }

  /**
   * Synchronously flush any pending or in-flight coalesced hit-count / index updates to disk.
   * Safe to call on shutdown (`stop()`) or when immediate disk durability is needed.
   */
  flush() {
    if (this._hitFlushTimer) {
      clearTimeout(this._hitFlushTimer);
      this._hitFlushTimer = null;
    }
    if (this._dirtyHitIds.size === 0 && this._inFlightHitIds.size === 0 && !this._indexDirty) return 0;
    const ids = [...new Set([...this._dirtyHitIds, ...this._inFlightHitIds])];
    this._dirtyHitIds.clear();
    let flushed = 0;
    for (const id of ids) {
      const idx = this._indexMap.get(id);
      if (!idx) {
        this._inFlightHitIds.delete(id);
        continue;
      }
      const full = this._readItemFile(id);
      this._inFlightHitIds.delete(id);
      if (full) {
        full.hitCount = idx.hitCount;
        full.lastHitAt = idx.lastHitAt;
        try {
          this._writeItemFile(full);
          flushed++;
        } catch {
          // Non-fatal
        }
      }
    }
    this._persistIndex();
    return flushed;
  }

  recordHits(memoryIds = []) {
    this._ensureLoaded();
    const uniqueIds = [...new Set((Array.isArray(memoryIds) ? memoryIds : []).map((id) => String(id || "").trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    const now = Date.now();
    let changed = false;
    for (const id of uniqueIds) {
      const idx = this._indexMap.get(id);
      if (!idx) continue;
      idx.hitCount = Number(idx.hitCount || 0) + 1;
      idx.lastHitAt = now;
      changed = true;

      const cached = this._itemCache.get(id);
      if (cached) {
        cached.hitCount = idx.hitCount;
        cached.lastHitAt = now;
      }
      this._dirtyHitIds.add(id);
    }
    if (changed) {
      this._indexDirty = true;
      this._scheduleHitFlush();
    }
  }

  getWatermark(chatId) {
    this._ensureLoaded();
    const cid = String(chatId || "").trim();
    if (!cid) return null;
    const wm = this._watermarks[cid];
    return wm && typeof wm === "object" ? { ...wm } : null;
  }

  setWatermark(chatId, watermark = {}) {
    this._ensureLoaded();
    const cid = String(chatId || "").trim();
    if (!cid) return;
    this._watermarks[cid] = {
      lastDistilledMsgId: String(watermark.lastDistilledMsgId || "").trim(),
      lastDistilledAt: Number(watermark.lastDistilledAt || Date.now()),
      lastMeaningfulCount: Number(watermark.lastMeaningfulCount || 0),
    };
    this._persistIndex();
  }

  appendDistillLog(entry = {}) {
    try {
      if (!this._storageDirEnsured) {
        fs.mkdirSync(this.storageDir, { recursive: true });
        this._storageDirEnsured = true;
      }
      const record = {
        ts: Date.now(),
        ...entry,
      };
      fs.appendFileSync(this.distillLogPath, `${JSON.stringify(record)}\n`, "utf8");

      if (this._distillLogLineCount === null) {
        // Seed line count lazily only when file size suggests it might be near trim limit
        try {
          const stat = fs.statSync(this.distillLogPath);
          if (stat.size < MAX_DISTILL_LOG_LINES * 40) {
            this._distillLogLineCount = 1;
          } else {
            const raw = fs.readFileSync(this.distillLogPath, "utf8");
            this._distillLogLineCount = raw.split("\n").filter(Boolean).length;
          }
        } catch {
          this._distillLogLineCount = 1;
        }
      } else {
        this._distillLogLineCount++;
      }

      // Periodically trim only when count crosses threshold
      if (this._distillLogLineCount > MAX_DISTILL_LOG_LINES + 50) {
        const raw = fs.readFileSync(this.distillLogPath, "utf8");
        const lines = raw.split("\n").filter(Boolean);
        if (lines.length > MAX_DISTILL_LOG_LINES + 50) {
          const trimmed = `${lines.slice(-MAX_DISTILL_LOG_LINES).join("\n")}\n`;
          const tmpPath = `${this.distillLogPath}.tmp.${process.pid}`;
          fs.writeFileSync(tmpPath, trimmed, "utf8");
          fs.renameSync(tmpPath, this.distillLogPath);
          this._distillLogLineCount = MAX_DISTILL_LOG_LINES;
        } else {
          this._distillLogLineCount = lines.length;
        }
      }
    } catch (err) {
      this.logger?.warn?.(`[memory-store] Failed to append distill log: ${err.message}`);
    }
  }

  getDistillLogs(limit = 50) {
    if (!fs.existsSync(this.distillLogPath)) return [];
    try {
      const raw = fs.readFileSync(this.distillLogPath, "utf8");
      const lines = raw.split("\n").filter(Boolean);
      const normLimit = clampInt(limit, 50, 1, MAX_DISTILL_LOG_LINES);
      const out = [];
      for (let i = lines.length - 1; i >= 0 && out.length < normLimit; i--) {
        try {
          out.push(JSON.parse(lines[i]));
        } catch {
          // Skip malformed log line
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  getStats() {
    this._ensureLoaded();
    if (this._statsCache) {
      return {
        ...this._statsCache,
        byKind: { ...this._statsCache.byKind },
        byScope: { ...this._statsCache.byScope },
        repos: [...this._statsCache.repos],
      };
    }
    const stats = {
      total: 0,
      active: 0,
      pending: 0,
      archived: 0,
      superseded: 0,
      pinned: 0,
      byKind: { workflow: 0, pitfall: 0, preference: 0, repo_knowledge: 0 },
      byScope: { global: 0, repo: 0 },
      repos: [],
    };
    const repoSet = new Set();
    for (const item of this._indexMap.values()) {
      stats.total++;
      if (stats[item.status] !== undefined) stats[item.status]++;
      if (item.pinned) stats.pinned++;
      if (stats.byKind[item.kind] !== undefined) stats.byKind[item.kind]++;
      if (stats.byScope[item.scope] !== undefined) stats.byScope[item.scope]++;
      if (item.repoKey) repoSet.add(item.repoKey);
    }
    stats.repos = [...repoSet].sort((a, b) => a.localeCompare(b));
    this._statsCache = stats;
    return {
      ...stats,
      byKind: { ...stats.byKind },
      byScope: { ...stats.byScope },
      repos: [...stats.repos],
    };
  }
}
