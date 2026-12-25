import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const CHAT_STORE_VERSION = 3;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizePinnedAt(chat) {
  if (!chat?.pinned) return 0;
  const ts = Number(chat.pinnedAt || 0);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

export function compareChatsDesc(a, b) {
  const aPinned = Boolean(a?.pinned);
  const bPinned = Boolean(b?.pinned);
  if (aPinned !== bPinned) {
    return aPinned ? -1 : 1;
  }
  if (aPinned && bPinned) {
    const aPinTs = normalizePinnedAt(a) || (Number(a?.updatedAt) || 0);
    const bPinTs = normalizePinnedAt(b) || (Number(b?.updatedAt) || 0);
    if (bPinTs !== aPinTs) {
      return bPinTs - aPinTs;
    }
  }
  return (
    (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0) ||
    (Number(b?.createdAt) || 0) - (Number(a?.createdAt) || 0) ||
    String(a?.id || "").localeCompare(String(b?.id || ""))
  );
}

function isChatJsonFileName(name) {
  if (typeof name !== "string" || !name) return false;
  const lower = name.toLowerCase();
  if (!lower.endsWith(".json")) return false;
  if (lower === "index.json") return false;
  if (lower.includes(".tmp")) return false;
  return true;
}

function indexEntryEquals(a, b) {
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.status === b.status &&
    Number(a.updatedAt || 0) === Number(b.updatedAt || 0) &&
    Number(a.createdAt || 0) === Number(b.createdAt || 0) &&
    String(a.previewDomain || "") === String(b.previewDomain || "") &&
    String(a.defaultCwd || "") === String(b.defaultCwd || "") &&
    String(a.projectId || "") === String(b.projectId || "") &&
    String(a.projectLabel || "") === String(b.projectLabel || "") &&
    String(a.workspaceId || "") === String(b.workspaceId || "") &&
    Number(a.memberCount || 0) === Number(b.memberCount || 0) &&
    Number(a.messageCount || 0) === Number(b.messageCount || 0) &&
    Number(a.unreadCount || 0) === Number(b.unreadCount || 0) &&
    Boolean(a.pinned) === Boolean(b.pinned) &&
    normalizePinnedAt(a) === normalizePinnedAt(b) &&
    Boolean(a.hasCheckpoint) === Boolean(b.hasCheckpoint) &&
    String(a.permissionMode || "") === String(b.permissionMode || "") &&
    String(a.forkedFromChatId || "") === String(b.forkedFromChatId || "") &&
    Boolean(a.isAutomation) === Boolean(b.isAutomation) &&
    String(a.fileName || "") === String(b.fileName || "")
  );
}

/**
 * Sanitize a chatId into a strictly safe, filesystem-friendly filename stem.
 * Preserves normal IDs like `chat_1796783934475_2` verbatim.
 * Unsafe IDs (containing `..`, `/`, `\`, null bytes, reserved `index`, etc.)
 * are sanitized and suffixed with a deterministic short hash so distinct IDs
 * never collide and never traverse outside `chatsDir`.
 */
export function sanitizeChatId(chatId) {
  if (typeof chatId !== "string" && typeof chatId !== "number") {
    throw new Error("Invalid chatId: must be a non-empty string");
  }
  const raw = String(chatId).trim();
  if (!raw) {
    throw new Error("Invalid chatId: must be a non-empty string");
  }

  if (SAFE_ID_RE.test(raw) && raw.toLowerCase() !== "index") {
    return raw;
  }

  const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const cleaned = raw
    .replaceAll("\0", "")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 64);

  if (!cleaned) {
    return `chat_${hash}`;
  }
  if (cleaned.toLowerCase() === "index") {
    return `chat_index_${hash}`;
  }
  if (/^chat_/i.test(cleaned)) {
    return `${cleaned}_${hash}`;
  }
  return `chat_${cleaned}_${hash}`;
}

export function getChatFileName(chatId) {
  return `${sanitizeChatId(chatId)}.json`;
}

export function buildChatIndexEntry(chat, fileName = "") {
  const id = String(chat?.id ?? "").trim();
  if (!id) {
    throw new Error("Cannot build chat index entry without a valid chat id");
  }
  const resolvedFileName = String(fileName || "").trim() || getChatFileName(id);
  const workspaceId = String(chat?.workspaceId || "").trim();
  const pinned = Boolean(chat?.pinned);
  const pinnedAt = normalizePinnedAt(chat);
  const cp = isPlainObject(chat?.checkpoint) ? chat.checkpoint : null;
  const hasCheckpoint = cp
    ? Boolean(
        (isPlainObject(cp.inFlight) && Object.keys(cp.inFlight).length > 0) ||
          (isPlainObject(cp.queues) && Object.values(cp.queues).some((q) => Array.isArray(q) && q.length > 0)),
      )
    : Boolean(chat?.hasCheckpoint);
  const rawPermMode = String(chat?.permissionMode || "").trim();
  const permissionMode = ["readonly", "safe_auto", "full_auto"].includes(rawPermMode) ? rawPermMode : "";
  const projectId = String(chat?.projectId || "").trim();
  const projectLabel = String(chat?.projectLabel || "").trim();
  const forkedFromChatId = String(chat?.forkedFrom?.chatId || chat?.forkedFromChatId || "").trim();
  const isAutomation = Boolean(chat?.isAutomation || chat?.automationMeta?.taskId);
  return {
    id,
    title: String(chat?.title || "协作对话"),
    status: chat?.status === "archived" ? "archived" : "active",
    updatedAt: Number(chat?.updatedAt || 0),
    createdAt: Number(chat?.createdAt || 0),
    previewDomain: String(chat?.previewDomain || ""),
    defaultCwd: String(chat?.defaultCwd || ""),
    ...(projectId ? { projectId } : {}),
    ...(projectLabel ? { projectLabel } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(pinned ? { pinned: true, pinnedAt } : {}),
    ...(hasCheckpoint ? { hasCheckpoint: true } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(forkedFromChatId ? { forkedFromChatId } : {}),
    ...(isAutomation ? { isAutomation: true } : {}),
    memberCount: Array.isArray(chat?.members) ? chat.members.length : Number(chat?.memberCount || 0),
    messageCount: Array.isArray(chat?.timeline) ? chat.timeline.length : Number(chat?.messageCount || 0),
    unreadCount: Number(chat?.unreadCount || 0),
    fileName: resolvedFileName,
  };
}

/**
 * Atomically write JSON data to `filePath` via a sibling temp file and rename.
 * Cleans up the temporary file if serialization, write, or rename fails.
 */
export function writeJsonAtomic(filePath, data, { compact = false, skipMkdir = false } = {}) {
  const dir = path.dirname(filePath);
  if (!skipMkdir) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${rand}`;
  const payload = compact ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`;
  try {
    try {
      fs.writeFileSync(tmpPath, payload, "utf8");
    } catch (writeErr) {
      if (skipMkdir && writeErr?.code === "ENOENT") {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(tmpPath, payload, "utf8");
      } else {
        throw writeErr;
      }
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

/**
 * Async atomic JSON write via sibling temp file and rename.
 * Optional `shouldAbort()` predicate is checked right before rename so a
 * concurrent delete or newer synchronous save can never be overwritten.
 */
export async function writeJsonAtomicAsync(
  filePath,
  data,
  { compact = false, skipMkdir = false, shouldAbort = null, shouldUnlinkAfterRename = null } = {},
) {
  const dir = path.dirname(filePath);
  if (!skipMkdir) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
  const rand = crypto.randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${rand}`;
  const payload = compact ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`;
  try {
    if (shouldAbort?.()) return false;
    try {
      await fs.promises.writeFile(tmpPath, payload, "utf8");
    } catch (writeErr) {
      if (skipMkdir && writeErr?.code === "ENOENT") {
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(tmpPath, payload, "utf8");
      } else {
        throw writeErr;
      }
    }
    if (shouldAbort?.()) {
      await fs.promises.unlink(tmpPath).catch(() => {});
      return false;
    }
    // Perform the final rename synchronously right after checking shouldAbort() so no
    // concurrent synchronous save/delete/index write can interleave before rename lands.
    fs.renameSync(tmpPath, filePath);
    if (shouldUnlinkAfterRename?.()) {
      await fs.promises.unlink(filePath).catch(() => {});
      return false;
    }
    return true;
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function moveFileSafely(srcPath, destPath) {
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err?.code !== "EXDEV") throw err;
    fs.copyFileSync(srcPath, destPath);
    if (!fs.existsSync(destPath)) {
      throw new Error(`Failed to verify backup file at ${destPath}`);
    }
    fs.unlinkSync(srcPath);
  }
}

export class ChatStore {
  constructor({ statePath, chatsDir, logger } = {}) {
    this.statePath = path.resolve(statePath || path.join(process.cwd(), "state/chats.json"));
    this.chatsDir = path.resolve(chatsDir || path.join(path.dirname(this.statePath), "chats"));
    this.indexPath = path.join(this.chatsDir, "index.json");
    this.logger = logger || console;

    this._indexMap = new Map(); // chatId -> IndexEntry
    this._indexLoaded = false;
    this._indexPersisted = false;
    this._indexDirty = false;
    this._dirEnsured = false;

    // Per-chat coalesced async write tracking
    this._pendingSaves = new Map(); // chatId -> { chat, timer, seq, compact }
    this._inFlightSaves = new Map(); // chatId -> Promise
    this._inFlightChatRecords = new Map(); // chatId -> record (so flushSync covers in-flight async saves)
    this._saveSeq = new Map(); // chatId -> monotonic counter (bumped on sync save / delete / newer schedule)
    this._deletedSeq = new Map(); // chatId -> seq at deleteChat time (prevents post-rename resurrection)
    this._indexWriteTimer = null;
    this._indexInFlight = null;
    this._indexSeq = 0; // monotonic generation (prevents stale async index writes overwriting sync _writeIndex)
  }

  _ensureChatsDirSync() {
    if (this._dirEnsured) return;
    fs.mkdirSync(this.chatsDir, { recursive: true });
    this._dirEnsured = true;
  }

  _bumpSaveSeq(chatId) {
    const next = (this._saveSeq.get(chatId) || 0) + 1;
    this._saveSeq.set(chatId, next);
    return next;
  }

  _cancelPendingSave(chatId) {
    const pending = this._pendingSaves.get(chatId);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      this._pendingSaves.delete(chatId);
    }
  }

  _warn(msg, warnings = null) {
    this.logger?.warn?.(`[chat-store] ${msg}`);
    if (Array.isArray(warnings)) {
      warnings.push(msg);
    }
  }

  _resolveSafeFileInChatsDir(fileName) {
    if (typeof fileName !== "string" || !fileName || fileName.includes("\0")) {
      throw new Error(`Invalid chat file name: ${String(fileName)}`);
    }
    if (
      fileName.includes("/") ||
      fileName.includes("\\") ||
      fileName.includes("..") ||
      path.basename(fileName) !== fileName ||
      !isChatJsonFileName(fileName)
    ) {
      throw new Error(`Unsafe chat file name: ${fileName}`);
    }
    const resolvedDir = path.resolve(this.chatsDir);
    const fullPath = path.resolve(resolvedDir, fileName);
    const rel = path.relative(resolvedDir, fullPath);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(`Chat file path escapes chatsDir: ${fullPath}`);
    }
    return fullPath;
  }

  getChatFilePath(chatId) {
    const fileName = getChatFileName(chatId);
    return this._resolveSafeFileInChatsDir(fileName);
  }

  _listChatFileNames() {
    if (!fs.existsSync(this.chatsDir)) return [];
    let entries;
    try {
      entries = fs.readdirSync(this.chatsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((entry) => entry.isFile() && isChatJsonFileName(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  }

  hasPersistedData() {
    if (fs.existsSync(this.indexPath)) return true;
    if (this._listChatFileNames().length > 0) return true;
    if (fs.existsSync(this.statePath)) return true;
    return false;
  }

  readIndex() {
    if (!fs.existsSync(this.indexPath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
      if (!isPlainObject(raw) || !Array.isArray(raw.chats)) {
        return null;
      }
      return raw;
    } catch {
      return null;
    }
  }

  getIndexEntries() {
    this._ensureIndexLoaded();
    return Array.from(this._indexMap.values()).sort(compareChatsDesc);
  }

  _buildIndexPayload() {
    const chats = Array.from(this._indexMap.values()).sort(compareChatsDesc);
    return {
      version: CHAT_STORE_VERSION,
      updatedAt: Date.now(),
      chats,
    };
  }

  _writeIndex() {
    this._indexSeq++;
    if (this._indexWriteTimer) {
      clearTimeout(this._indexWriteTimer);
      this._indexWriteTimer = null;
    }
    this._ensureChatsDirSync();
    const payload = this._buildIndexPayload();
    writeJsonAtomic(this.indexPath, payload, { skipMkdir: true });
    this._indexPersisted = true;
    this._indexDirty = false;
    return payload;
  }

  _scheduleIndexWriteAsync(debounceMs = 150) {
    this._indexDirty = true;
    if (this._indexWriteTimer) return;
    const wait = Math.max(0, Number(debounceMs) || 0);
    this._indexWriteTimer = setTimeout(() => {
      this._indexWriteTimer = null;
      if (!this._indexDirty) return;
      const run = async () => {
        if (!this._indexDirty) return;
        const seq = ++this._indexSeq;
        const payload = this._buildIndexPayload();
        this._indexDirty = false;
        try {
          const written = await writeJsonAtomicAsync(this.indexPath, payload, {
            skipMkdir: this._dirEnsured,
            shouldAbort: () => this._indexSeq !== seq,
          });
          if (written) {
            this._dirEnsured = true;
            this._indexPersisted = true;
          }
        } catch (err) {
          if (this._indexSeq === seq) {
            this._indexDirty = true;
          }
          this._warn(`async index write failed: ${err.message}`);
        }
      };
      const prev = this._indexInFlight || Promise.resolve();
      const next = prev.catch(() => {}).then(run);
      this._indexInFlight = next.finally(() => {
        if (this._indexInFlight === next) this._indexInFlight = null;
      });
    }, wait);
    this._indexWriteTimer.unref?.();
  }

  _parseChatPayload(rawText, fileName, warnings = null) {
    let parsed;
    try { parsed = JSON.parse(rawText); }
    catch (err) { this._warn(`corrupted JSON in chat file ${fileName}: ${err.message}`, warnings); return null; }
    if (!isPlainObject(parsed)) { this._warn(`invalid chat payload in ${fileName}: expected JSON object`, warnings); return null; }
    const id = String(parsed.id ?? "").trim() || path.basename(fileName, ".json");
    if (!id) { this._warn(`chat file ${fileName} has no valid id`, warnings); return null; }
    return parsed.id !== id ? { ...parsed, id } : parsed;
  }

  _readChatFileAtPath(filePath, fileName, warnings = null) {
    let rawText;
    try { rawText = fs.readFileSync(filePath, "utf8"); }
    catch (err) { this._warn(`failed to read chat file ${fileName}: ${err.message}`, warnings); return null; }
    return this._parseChatPayload(rawText, fileName, warnings);
  }

  /**
   * Load chat metadata entries from index.json without parsing individual full chat files.
   * Falls back to scanning chatsDir when index.json is missing/corrupt, or migrating legacy state.
   */
  loadMetadataIndex() {
    const warnings = [];
    this._indexMap.clear();
    const existingIndex = this.readIndex();
    if (existingIndex) {
      for (const entry of existingIndex.chats) {
        if (!isPlainObject(entry)) continue;
        const id = String(entry.id ?? "").trim();
        if (!id) continue;
        const fileName = String(entry.fileName || "").trim() || getChatFileName(id);
        try { this._resolveSafeFileInChatsDir(fileName); } catch { continue; }
        this._indexMap.set(id, buildChatIndexEntry(entry, fileName));
      }
      this._indexLoaded = true; this._indexPersisted = true;
      return { entries: Array.from(this._indexMap.values()).sort(compareChatsDesc), migratedFromMonolithic: false, fromIndex: true, warnings };
    }
    const diskFiles = this._listChatFileNames();
    if (diskFiles.length === 0 && fs.existsSync(this.statePath)) {
      const migrated = this._migrateFromMonolithic(warnings);
      return { entries: Array.from(this._indexMap.values()).sort(compareChatsDesc), migratedFromMonolithic: migrated.migratedFromMonolithic, fromIndex: false, warnings };
    }
    for (const fileName of diskFiles) {
      let filePath;
      try { filePath = this._resolveSafeFileInChatsDir(fileName); } catch { continue; }
      const chat = this._readChatFileAtPath(filePath, fileName, warnings);
      if (chat) this._indexMap.set(chat.id, buildChatIndexEntry(chat, fileName));
    }
    this._indexLoaded = true;
    return { entries: Array.from(this._indexMap.values()).sort(compareChatsDesc), migratedFromMonolithic: false, fromIndex: false, warnings };
  }

  _ensureIndexLoaded() { if (!this._indexLoaded) this.loadMetadataIndex(); }

  _backupAndRemoveMonolithicState() {
    const defaultBak = `${this.statePath}.bak`;
    if (!fs.existsSync(defaultBak)) {
      moveFileSafely(this.statePath, defaultBak);
      return defaultBak;
    }

    let candidate = `${this.statePath}.migrated.${Date.now()}.bak`;
    while (fs.existsSync(candidate)) {
      candidate = `${this.statePath}.migrated.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.bak`;
    }
    moveFileSafely(this.statePath, candidate);
    return candidate;
  }

  _migrateFromMonolithic(warnings) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
    } catch (err) {
      this._warn(`failed to parse legacy monolithic state ${this.statePath}: ${err.message}`, warnings);
      this._indexMap.clear();
      this._indexLoaded = true;
      return { chats: [], migratedFromMonolithic: false, warnings };
    }

    if (!isPlainObject(raw) || !Array.isArray(raw.chats)) {
      this._warn(`legacy monolithic state ${this.statePath} missing chats array`, warnings);
      this._indexMap.clear();
      this._indexLoaded = true;
      return { chats: [], migratedFromMonolithic: false, warnings };
    }

    const migratedChats = [];
    const nextIndexMap = new Map();
    const seenIds = new Set();
    const writtenPaths = [];

    try {
      for (let i = 0; i < raw.chats.length; i++) {
        const item = raw.chats[i];
        if (!isPlainObject(item)) {
          this._warn(`skipping invalid chat entry at index ${i} during monolithic migration`, warnings);
          continue;
        }
        let chat = item;
        let id = String(chat.id ?? "").trim();
        if (!id) {
          id = `chat_migrated_${Date.now()}_${i + 1}`;
          chat = { ...chat, id };
          this._warn(`assigned fallback id ${id} to legacy chat at index ${i}`, warnings);
        }
        if (seenIds.has(id)) {
          this._warn(`duplicate chat id ${id} in legacy monolithic state; keeping latest entry`, warnings);
          const existingIdx = migratedChats.findIndex((c) => c.id === id);
          if (existingIdx >= 0) {
            migratedChats.splice(existingIdx, 1);
          }
        }
        seenIds.add(id);

        const filePath = this.getChatFilePath(id);
        const fileName = path.basename(filePath);
        writeJsonAtomic(filePath, chat);
        writtenPaths.push(filePath);
        nextIndexMap.set(id, buildChatIndexEntry(chat, fileName));
        migratedChats.push(chat);
      }

      migratedChats.sort(compareChatsDesc);
      this._indexMap = nextIndexMap;
      this._indexLoaded = true;
      this._writeIndex();
    } catch (err) {
      // Roll back partial per-chat files so monolithic statePath remains authoritative on retry
      this._indexMap.clear();
      this._indexLoaded = false;
      for (const p of writtenPaths) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // Ignore rollback cleanup errors
        }
      }
      try {
        if (fs.existsSync(this.indexPath)) fs.unlinkSync(this.indexPath);
      } catch {
        // Ignore rollback cleanup errors
      }
      throw err;
    }

    // Only remove/backup monolithic chats.json after every chat file and index.json succeeded
    const backupPath = this._backupAndRemoveMonolithicState();
    this.logger?.log?.(
      `[chat-store] migrated ${migratedChats.length} chat(s) from monolithic store into ${this.chatsDir} (backup: ${backupPath})`,
    );

    return {
      chats: migratedChats,
      migratedFromMonolithic: true,
      warnings,
    };
  }

  loadAll() {
    const warnings = [];
    const hasIndex = fs.existsSync(this.indexPath);
    const diskFiles = this._listChatFileNames();

    // Case A: chatsDir already has index.json or at least one chat JSON file
    if (hasIndex || diskFiles.length > 0) {
      let indexValid = false;
      let parsedIndex = null;
      let needsIndexRebuild = false;

      if (hasIndex) {
        try {
          const raw = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
          if (isPlainObject(raw) && Array.isArray(raw.chats)) {
            indexValid = true;
            parsedIndex = raw;
            if (raw.version !== CHAT_STORE_VERSION) {
              needsIndexRebuild = true;
            }
          } else {
            this._warn("index.json has invalid schema; rebuilding from chat files", warnings);
            needsIndexRebuild = true;
          }
        } catch (err) {
          this._warn(`index.json is corrupted (${err.message}); rebuilding from chat files`, warnings);
          needsIndexRebuild = true;
        }
      } else {
        this._warn("index.json is missing; rebuilding from chat files", warnings);
        needsIndexRebuild = true;
      }

      const loadedById = new Map(); // chatId -> { chat, fileName }
      const processedFiles = new Set(); // lowercase fileName

      const recordLoaded = (chat, fileName) => {
        const existing = loadedById.get(chat.id);
        if (!existing) {
          loadedById.set(chat.id, { chat, fileName });
          return;
        }
        needsIndexRebuild = true;
        const existingTs = Number(existing.chat?.updatedAt || 0);
        const nextTs = Number(chat?.updatedAt || 0);
        this._warn(
          `duplicate chat id ${chat.id} found in ${fileName} and ${existing.fileName}; keeping newer version`,
          warnings,
        );
        if (nextTs >= existingTs) {
          loadedById.set(chat.id, { chat, fileName });
        }
      };

      if (indexValid) {
        for (const entry of parsedIndex.chats) {
          if (!isPlainObject(entry)) {
            this._warn("skipping invalid entry in index.json", warnings);
            needsIndexRebuild = true;
            continue;
          }
          let fileName = String(entry.fileName || "").trim();
          if (!fileName && entry.id) {
            try {
              fileName = getChatFileName(entry.id);
              needsIndexRebuild = true;
            } catch {
              this._warn(`invalid chat id in index.json: ${String(entry.id)}`, warnings);
              needsIndexRebuild = true;
              continue;
            }
          }

          let filePath;
          try {
            filePath = this._resolveSafeFileInChatsDir(fileName);
          } catch (err) {
            this._warn(`skipping unsafe index entry (${err.message})`, warnings);
            needsIndexRebuild = true;
            continue;
          }

          const fileKey = fileName.toLowerCase();
          if (processedFiles.has(fileKey)) {
            needsIndexRebuild = true;
            continue;
          }
          processedFiles.add(fileKey);

          if (!fs.existsSync(filePath)) {
            this._warn(`indexed chat file missing: ${fileName}`, warnings);
            needsIndexRebuild = true;
            continue;
          }

          const chat = this._readChatFileAtPath(filePath, fileName, warnings);
          if (!chat) {
            needsIndexRebuild = true;
            continue;
          }

          recordLoaded(chat, fileName);
          const freshEntry = buildChatIndexEntry(chat, fileName);
          if (!indexEntryEquals(freshEntry, entry)) {
            needsIndexRebuild = true;
          }
        }
      }

      // Scan chatsDir for any extra/unindexed chat JSON files (also covers missing/corrupt index.json)
      for (const fileName of diskFiles) {
        const fileKey = fileName.toLowerCase();
        if (processedFiles.has(fileKey)) continue;
        processedFiles.add(fileKey);

        if (indexValid) {
          this._warn(`discovered unindexed chat file ${fileName}; healing index.json`, warnings);
          needsIndexRebuild = true;
        }

        let filePath;
        try {
          filePath = this._resolveSafeFileInChatsDir(fileName);
        } catch (err) {
          this._warn(`skipping unsafe chat file ${fileName}: ${err.message}`, warnings);
          continue;
        }

        const chat = this._readChatFileAtPath(filePath, fileName, warnings);
        if (!chat) continue;
        recordLoaded(chat, fileName);
      }

      const sortedItems = Array.from(loadedById.values()).sort((a, b) => compareChatsDesc(a.chat, b.chat));
      const nextIndexMap = new Map();
      const chats = [];
      for (const item of sortedItems) {
        chats.push(item.chat);
        nextIndexMap.set(item.chat.id, buildChatIndexEntry(item.chat, item.fileName));
      }

      if (indexValid && !needsIndexRebuild) {
        if (parsedIndex.chats.length !== chats.length) {
          needsIndexRebuild = true;
        } else {
          for (let i = 0; i < chats.length; i++) {
            if (parsedIndex.chats[i]?.id !== chats[i].id) {
              needsIndexRebuild = true;
              break;
            }
          }
        }
      }

      this._indexMap = nextIndexMap;
      this._indexLoaded = true;

      if (!indexValid || needsIndexRebuild) {
        this._writeIndex();
      } else {
        this._indexPersisted = true;
      }

      return {
        chats,
        migratedFromMonolithic: false,
        warnings,
      };
    }

    // Case B: chatsDir has no persisted data yet, and monolithic statePath exists
    if (fs.existsSync(this.statePath)) {
      return this._migrateFromMonolithic(warnings);
    }

    // Case C: neither exists
    this._indexMap.clear();
    this._indexLoaded = true;
    return {
      chats: [],
      migratedFromMonolithic: false,
      warnings: [],
    };
  }

  saveChat(chat, { compact = true } = {}) {
    if (!isPlainObject(chat)) {
      throw new Error("saveChat requires a chat object");
    }
    const chatId = String(chat.id ?? "").trim();
    if (!chatId) {
      throw new Error("saveChat requires chat.id to be a non-empty string");
    }

    this._ensureIndexLoaded();
    this._cancelPendingSave(chatId);
    this._inFlightChatRecords.delete(chatId);
    this._bumpSaveSeq(chatId);

    const prevEntry = this._indexMap.get(chatId);
    const filePath = this.getChatFilePath(chatId);
    const fileName = path.basename(filePath);
    const nextEntry = buildChatIndexEntry(chat, fileName);

    this._ensureChatsDirSync();
    writeJsonAtomic(filePath, chat, { compact, skipMkdir: true });
    this._indexMap.set(chatId, nextEntry);

    const indexChanged = !prevEntry || !indexEntryEquals(prevEntry, nextEntry);
    if (indexChanged || !this._indexPersisted || this._indexDirty) {
      this._writeIndex();
    }

    if (prevEntry?.fileName && prevEntry.fileName !== fileName) {
      try {
        const oldPath = this._resolveSafeFileInChatsDir(prevEntry.fileName);
        if (oldPath !== filePath && fs.existsSync(oldPath)) {
          fs.unlinkSync(oldPath);
        }
      } catch {
        // Ignore cleanup of superseded legacy filename
      }
    }

    return { chatId, filePath, fileName };
  }

  /**
   * Coalesced non-blocking per-chat persistence.
   * Rapid saves for the same chatId (e.g. streaming tool checkpoints or burst updates)
   * merge into a single async atomic write, serialized per-chat and safely cancelled
   * if `saveChat`, `flushSync`, or `deleteChat` supersedes them.
   */
  scheduleSaveChat(chat, { debounceMs = 150, compact = true } = {}) {
    if (!isPlainObject(chat)) {
      throw new Error("scheduleSaveChat requires a chat object");
    }
    const chatId = String(chat.id ?? "").trim();
    if (!chatId) {
      throw new Error("scheduleSaveChat requires chat.id to be a non-empty string");
    }

    this._ensureIndexLoaded();
    const prevEntry = this._indexMap.get(chatId);
    const filePath = this.getChatFilePath(chatId);
    const fileName = path.basename(filePath);
    const nextEntry = buildChatIndexEntry(chat, fileName);

    const indexChanged = !prevEntry || !indexEntryEquals(prevEntry, nextEntry);
    this._indexMap.set(chatId, nextEntry);
    if (indexChanged || !this._indexPersisted) {
      this._indexDirty = true;
    }

    const seq = this._bumpSaveSeq(chatId);
    const existing = this._pendingSaves.get(chatId);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }

    const delay = Math.max(0, Number(debounceMs) || 0);
    const record = { chat, filePath, fileName, prevFileName: prevEntry?.fileName || "", seq, compact, timer: null };
    record.timer = setTimeout(() => {
      if (this._pendingSaves.get(chatId) !== record) return;
      this._pendingSaves.delete(chatId);
      if (this._saveSeq.get(chatId) !== record.seq) return;

      const prevChain = this._inFlightSaves.get(chatId) || Promise.resolve();
      this._inFlightChatRecords.set(chatId, record);
      const writePromise = prevChain
        .catch(() => {})
        .then(async () => {
          if (this._saveSeq.get(chatId) !== record.seq) return;
          const written = await writeJsonAtomicAsync(record.filePath, record.chat, {
            compact: record.compact,
            skipMkdir: this._dirEnsured,
            shouldAbort: () => this._saveSeq.get(chatId) !== record.seq,
            shouldUnlinkAfterRename: () => {
              const delSeq = this._deletedSeq.get(chatId) || 0;
              return delSeq > record.seq && this._saveSeq.get(chatId) === delSeq;
            },
          });
          if (!written) return;
          this._dirEnsured = true;
          if (this._indexDirty) {
            this._scheduleIndexWriteAsync(Math.min(100, delay));
          }
          if (record.prevFileName && record.prevFileName !== record.fileName) {
            try {
              const oldPath = this._resolveSafeFileInChatsDir(record.prevFileName);
              if (oldPath !== record.filePath) {
                await fs.promises.unlink(oldPath).catch(() => {});
              }
            } catch {
              // Ignore cleanup of superseded legacy filename
            }
          }
        })
        .catch((err) => {
          this._warn(`async saveChat failed for ${chatId}: ${err.message}`);
        });

      const tracked = writePromise.finally(() => {
        if (this._inFlightSaves.get(chatId) === tracked) {
          this._inFlightSaves.delete(chatId);
        }
        if (this._inFlightChatRecords.get(chatId) === record) {
          this._inFlightChatRecords.delete(chatId);
        }
      });
      this._inFlightSaves.set(chatId, tracked);
    }, delay);
    record.timer.unref?.();
    this._pendingSaves.set(chatId, record);

    return { chatId, filePath, fileName, scheduled: true };
  }

  /**
   * Synchronously flush pending or in-flight scheduled chat saves (and dirty index) to disk.
   * Ideal for graceful shutdown (`stop()`) and durable checkpoints.
   */
  flushSync(chatId = "") {
    const targetId = String(chatId || "").trim();
    if (targetId) {
      const rec = this._pendingSaves.get(targetId) || this._inFlightChatRecords.get(targetId);
      if (rec) {
        this.saveChat(rec.chat, { compact: rec.compact });
      }
      if (this._indexDirty || this._indexInFlight) {
        this._writeIndex();
      }
      return;
    }

    const toFlushMap = new Map(this._inFlightChatRecords);
    for (const [id, rec] of this._pendingSaves.entries()) {
      toFlushMap.set(id, rec);
    }
    const pendingList = [...toFlushMap.values()];
    for (const rec of pendingList) {
      if (rec.timer) clearTimeout(rec.timer);
      this._pendingSaves.delete(rec.chat.id);
      this._inFlightChatRecords.delete(rec.chat.id);
      this._bumpSaveSeq(rec.chat.id);
      this._ensureChatsDirSync();
      writeJsonAtomic(rec.filePath, rec.chat, { compact: rec.compact, skipMkdir: true });
      const prevEntry = this._indexMap.get(rec.chat.id);
      const nextEntry = buildChatIndexEntry(rec.chat, rec.fileName);
      this._indexMap.set(rec.chat.id, nextEntry);
      if (!prevEntry || !indexEntryEquals(prevEntry, nextEntry)) {
        this._indexDirty = true;
      }
    }
    if (this._indexDirty || this._indexInFlight || (pendingList.length > 0 && !this._indexPersisted)) {
      this._writeIndex();
    }
  }

  /**
   * Await completion of all scheduled & in-flight async chat saves and index writes.
   */
  async flush(chatId = "") {
    const targetId = String(chatId || "").trim();
    const enqueueFlushRecord = (rec) => {
      const id = rec.chat.id;
      const prev = this._inFlightSaves.get(id) || Promise.resolve();
      const next = prev
        .catch(() => {})
        .then(async () => {
          if (this._saveSeq.get(id) !== rec.seq) return;
          const written = await writeJsonAtomicAsync(rec.filePath, rec.chat, {
            compact: rec.compact,
            skipMkdir: this._dirEnsured,
            shouldAbort: () => this._saveSeq.get(id) !== rec.seq,
            shouldUnlinkAfterRename: () => {
              const delSeq = this._deletedSeq.get(id) || 0;
              return delSeq > rec.seq && this._saveSeq.get(id) === delSeq;
            },
          });
          if (written) this._dirEnsured = true;
        });
      const tracked = next.finally(() => {
        if (this._inFlightSaves.get(id) === tracked) {
          this._inFlightSaves.delete(id);
        }
      });
      this._inFlightSaves.set(id, tracked);
      return tracked;
    };

    if (targetId) {
      const rec = this._pendingSaves.get(targetId);
      if (rec) {
        if (rec.timer) clearTimeout(rec.timer);
        this._pendingSaves.delete(targetId);
        await enqueueFlushRecord(rec);
      } else {
        const inflight = this._inFlightSaves.get(targetId);
        if (inflight) await inflight.catch(() => {});
      }
      if (this._indexDirty) {
        this._writeIndex();
      } else if (this._indexInFlight) {
        await this._indexInFlight.catch(() => {});
      }
      return;
    }

    const pendingList = [...this._pendingSaves.values()];
    const flushPromises = [];
    for (const rec of pendingList) {
      if (rec.timer) clearTimeout(rec.timer);
      this._pendingSaves.delete(rec.chat.id);
      flushPromises.push(enqueueFlushRecord(rec));
    }
    await Promise.allSettled([...this._inFlightSaves.values(), ...flushPromises]);
    if (this._indexDirty) {
      this._writeIndex();
    } else if (this._indexInFlight) {
      await this._indexInFlight.catch(() => {});
    }
  }

  saveAll(chats, { pruneOrphans = false, dirtyIds = null, compact = true } = {}) {
    if (!Array.isArray(chats)) {
      throw new Error("saveAll requires an array of chats");
    }

    const useDirtySet = dirtyIds instanceof Set;
    const nextIndexMap = new Map();
    const keptFileNames = new Set();
    let indexChanged = !this._indexPersisted || this._indexDirty || Boolean(this._indexInFlight);
    let writtenCount = 0;

    this._ensureChatsDirSync();
    for (const chat of chats) {
      if (!isPlainObject(chat)) {
        throw new Error("saveAll received an invalid chat entry");
      }
      const chatId = String(chat.id ?? "").trim();
      if (!chatId) {
        throw new Error("saveAll received a chat without a valid id");
      }
      const filePath = this.getChatFilePath(chatId);
      const fileName = path.basename(filePath);
      keptFileNames.add(fileName.toLowerCase());
      const prevEntry = this._indexMap.get(chatId);
      const nextEntry = buildChatIndexEntry(chat, fileName);
      nextIndexMap.set(chatId, nextEntry);
      if (!prevEntry || !indexEntryEquals(prevEntry, nextEntry)) {
        indexChanged = true;
      }

      const pendingForChat = this._pendingSaves.has(chatId) || this._inFlightChatRecords.has(chatId);
      const shouldWrite = !useDirtySet || dirtyIds.has(chatId) || pendingForChat || !prevEntry;
      if (shouldWrite) {
        this._cancelPendingSave(chatId);
        this._inFlightChatRecords.delete(chatId);
        this._bumpSaveSeq(chatId);
        writeJsonAtomic(filePath, chat, { compact, skipMkdir: true });
        writtenCount++;
      }
    }

    if (nextIndexMap.size !== this._indexMap.size) {
      indexChanged = true;
    }

    let prunedCount = 0;
    if (pruneOrphans) {
      const existingFiles = this._listChatFileNames();
      for (const fileName of existingFiles) {
        if (keptFileNames.has(fileName.toLowerCase())) continue;
        try {
          const orphanPath = this._resolveSafeFileInChatsDir(fileName);
          fs.unlinkSync(orphanPath);
          prunedCount++;
          indexChanged = true;
        } catch (err) {
          this._warn(`failed to prune orphan chat file ${fileName}: ${err.message}`);
        }
      }
    }

    this._indexMap = nextIndexMap;
    this._indexLoaded = true;
    if (indexChanged || !useDirtySet) {
      this._writeIndex();
    }

    return { count: nextIndexMap.size, prunedCount };
  }

  deleteChat(chatId) {
    const id = String(chatId ?? "").trim();
    if (!id) {
      throw new Error("deleteChat requires a non-empty chatId");
    }

    this._ensureIndexLoaded();
    // Immediately invalidate any pending or in-flight async save so deleted chat can never resurrect
    this._cancelPendingSave(id);
    this._inFlightChatRecords.delete(id);
    const delSeq = this._bumpSaveSeq(id);
    this._deletedSeq.set(id, delSeq);

    const prevEntry = this._indexMap.get(id);
    const existedInIndex = Boolean(prevEntry);
    const pathsToDelete = new Set();

    const primaryPath = this.getChatFilePath(id);
    pathsToDelete.add(primaryPath);

    if (prevEntry?.fileName) {
      try {
        pathsToDelete.add(this._resolveSafeFileInChatsDir(prevEntry.fileName));
      } catch {
        // Ignore unsafe legacy filename
      }
    }

    let deletedFile = false;
    for (const targetPath of pathsToDelete) {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
        deletedFile = true;
      }
    }

    this._indexMap.delete(id);

    if (deletedFile || existedInIndex || fs.existsSync(this.indexPath)) {
      this._writeIndex();
    }

    return deletedFile || existedInIndex;
  }

  _resolveFallbackChatPath(id) {
    let entry = this._indexLoaded ? this._indexMap.get(id) : null;
    if (!entry && !this._indexLoaded) {
      const idx = this.readIndex();
      if (idx) entry = idx.chats.find((c) => isPlainObject(c) && c.id === id) || null;
    }
    if (!entry?.fileName) return null;
    try { return { filePath: this._resolveSafeFileInChatsDir(entry.fileName), fileName: entry.fileName }; } catch { return null; }
  }

  readChatFile(chatId) {
    const id = String(chatId ?? "").trim();
    if (!id) return null;
    let filePath;
    try { filePath = this.getChatFilePath(id); } catch { return null; }
    if (fs.existsSync(filePath)) return this._readChatFileAtPath(filePath, path.basename(filePath));
    const alt = this._resolveFallbackChatPath(id);
    return alt && fs.existsSync(alt.filePath) ? this._readChatFileAtPath(alt.filePath, alt.fileName) : null;
  }

  async readChatFileAsync(chatId) {
    const id = String(chatId ?? "").trim();
    if (!id) return null;
    let filePath;
    try { filePath = this.getChatFilePath(id); } catch { return null; }
    const tryRead = async (p, name) => {
      let rawText;
      try {
        rawText = await fs.promises.readFile(p, "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") return { missing: true, chat: null };
        this._warn(`failed to read chat file ${name}: ${err.message}`);
        return { missing: false, chat: null };
      }
      return { missing: false, chat: this._parseChatPayload(rawText, name) };
    };
    const primary = await tryRead(filePath, path.basename(filePath));
    if (!primary.missing) return primary.chat;
    const alt = this._resolveFallbackChatPath(id);
    if (!alt) return null;
    return (await tryRead(alt.filePath, alt.fileName)).chat;
  }
}
