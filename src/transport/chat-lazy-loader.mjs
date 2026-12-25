import { buildChatIndexEntry, compareChatsDesc } from "../chat-store.mjs";

export const DEFAULT_MAX_HOT_CHATS = 24;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeProtectedSet(protectedIds) {
  if (!protectedIds) return null;
  if (protectedIds instanceof Set) return protectedIds;
  const set = new Set();
  for (const id of protectedIds) {
    const clean = String(id ?? "").trim();
    if (clean) set.add(clean);
  }
  return set;
}

/**
 * Construct a lightweight cold chat stub carrying index.json metadata only.
 */
export function buildLazyChatStub(meta) {
  if (!isPlainObject(meta)) {
    throw new Error("buildLazyChatStub requires a metadata object");
  }
  const id = String(meta.id ?? "").trim();
  if (!id) {
    throw new Error("buildLazyChatStub requires a valid id");
  }
  const entry = buildChatIndexEntry(meta, String(meta.fileName || "").trim());
  return {
    ...entry,
    busy: Boolean(meta.busy),
    members: [],
    timeline: [],
    resources: [],
    _lazyStub: true,
  };
}

/**
 * On-demand chat hydration and LRU cold-eviction cache backed by ChatStore.
 *
 * Protected chats (busy, pinned, explicitly protected IDs, or caller predicate)
 * are never evicted and do not consume the inactive hot-cache quota.
 */
export class ChatLazyLoader {
  constructor({
    chatStore,
    maxHotChats = DEFAULT_MAX_HOT_CHATS,
    onHydrate = null,
    onEvict = null,
    isProtected = null,
  } = {}) {
    if (!chatStore) {
      throw new Error("ChatLazyLoader requires a chatStore instance");
    }
    this.chatStore = chatStore;
    const cap = Number(maxHotChats);
    this.maxHotChats = Number.isFinite(cap) && cap >= 0 ? Math.floor(cap) : DEFAULT_MAX_HOT_CHATS;
    this._onHydrate = typeof onHydrate === "function" ? onHydrate : null;
    this._onEvict = typeof onEvict === "function" ? onEvict : null;
    this._isProtected = typeof isProtected === "function" ? isProtected : null;

    this._entries = new Map(); // chatId -> full chat object or lightweight stub
    this._metaById = new Map(); // chatId -> index metadata entry
    this._lru = new Map(); // chatId -> lastAccessMs (insertion order: oldest -> newest)
    this._inFlight = new Map(); // chatId -> Promise<chat|null>
    this._seq = new Map(); // chatId -> monotonic generation preventing stale async commits

    this._stats = {
      hydrateSyncCount: 0,
      hydrateAsyncCount: 0,
      cacheHits: 0,
      evictions: 0,
      hydrateFailures: 0,
    };
  }

  _bumpSeq(chatId) {
    const next = (this._seq.get(chatId) || 0) + 1;
    this._seq.set(chatId, next);
    return next;
  }

  _touchLru(chatId) {
    if (this._lru.has(chatId)) {
      this._lru.delete(chatId);
    }
    this._lru.set(chatId, Date.now());
  }

  _isChatProtected(chatId, chat, protectedSet) {
    if (protectedSet && protectedSet.has(chatId)) return true;
    if (!chat) return false;
    if (chat.pinned) return true;
    if (chat.busy) return true;
    if (Array.isArray(chat.members)) {
      for (let i = 0; i < chat.members.length; i++) {
        const m = chat.members[i];
        if (m && (m.busy || m.inTurn || m.runtime?.busy)) return true;
      }
    }
    if (this._isProtected && this._isProtected(chatId, chat)) return true;
    return false;
  }

  /**
   * Load metadata entries from ChatStore without parsing full chat JSON files.
   * Existing hydrated entries are preserved.
   */
  loadIndex() {
    const loaded = this.chatStore.loadMetadataIndex();
    const entries = Array.isArray(loaded?.entries) ? loaded.entries : [];
    const seen = new Set();
    const result = [];
    for (const meta of entries) {
      if (!meta?.id) continue;
      const id = String(meta.id).trim();
      if (!id) continue;
      seen.add(id);
      this._metaById.set(id, meta);
      const existing = this._entries.get(id);
      if (existing && !existing._lazyStub) {
        result.push(existing);
      } else {
        const stub = buildLazyChatStub(meta);
        this._entries.set(id, stub);
        result.push(stub);
      }
    }
    result.sort(compareChatsDesc);
    return { ...loaded, entries: result, knownCount: seen.size };
  }

  registerStub(meta) {
    if (!isPlainObject(meta)) return null;
    const id = String(meta.id ?? "").trim();
    if (!id) return null;
    const entry = buildChatIndexEntry(meta, String(meta.fileName || "").trim());
    this._metaById.set(id, entry);
    const existing = this._entries.get(id);
    if (existing && !existing._lazyStub) return existing;
    const stub = buildLazyChatStub(entry);
    this._entries.set(id, stub);
    return stub;
  }

  registerChat(chat, { hydrated = true } = {}) {
    if (!isPlainObject(chat)) return null;
    const id = String(chat.id ?? "").trim();
    if (!id) return null;
    this._bumpSeq(id);
    const existingMeta = this._metaById.get(id);
    this._metaById.set(id, buildChatIndexEntry(chat, existingMeta?.fileName || ""));
    if (!hydrated || chat._lazyStub) {
      this._lru.delete(id);
      const stub = chat._lazyStub ? chat : buildLazyChatStub(chat);
      this._entries.set(id, stub);
      return stub;
    }
    if ("_lazyStub" in chat) delete chat._lazyStub;
    this._entries.set(id, chat);
    this._touchLru(id);
    return chat;
  }

  get(chatId) {
    const id = String(chatId ?? "").trim();
    if (!id) return null;
    return this._entries.get(id) || null;
  }

  isHydrated(chatId) {
    const entry = this.get(chatId);
    return Boolean(entry && !entry._lazyStub);
  }

  touch(chatId) {
    const id = String(chatId ?? "").trim();
    if (!id || !this.isHydrated(id)) return false;
    this._touchLru(id);
    return true;
  }

  remove(chatId) {
    const id = String(chatId ?? "").trim();
    if (!id) return false;
    this._bumpSeq(id);
    const existed = this._entries.delete(id);
    this._metaById.delete(id);
    this._lru.delete(id);
    return existed;
  }

  /**
   * Synchronously ensure a chat is hydrated into memory.
   */
  ensureHydrated(chatId, { protectedIds = null, autoEvict = true } = {}) {
    const id = String(chatId ?? "").trim();
    if (!id) return null;
    const existing = this._entries.get(id);
    if (existing && !existing._lazyStub) {
      this._stats.cacheHits++;
      this._touchLru(id);
      return existing;
    }

    const loaded = this.chatStore.readChatFile(id);
    if (!loaded) {
      this._stats.hydrateFailures++;
      return existing || null;
    }

    this._bumpSeq(id);
    if ("_lazyStub" in loaded) delete loaded._lazyStub;
    const existingMeta = this._metaById.get(id);
    this._metaById.set(id, buildChatIndexEntry(loaded, existingMeta?.fileName || ""));
    this._entries.set(id, loaded);
    this._touchLru(id);
    this._stats.hydrateSyncCount++;
    if (this._onHydrate) this._onHydrate(id, loaded);

    if (autoEvict) {
      this.evictColdChats({ protectedIds, _pinIds: [id] });
    }
    return loaded;
  }

  /**
   * Asynchronously ensure a chat is hydrated into memory, deduplicating concurrent reads.
   */
  async ensureHydratedAsync(chatId, { protectedIds = null, autoEvict = true } = {}) {
    const id = String(chatId ?? "").trim();
    if (!id) return null;
    const existing = this._entries.get(id);
    if (existing && !existing._lazyStub) {
      this._stats.cacheHits++;
      this._touchLru(id);
      return existing;
    }

    const inFlight = this._inFlight.get(id);
    if (inFlight) return inFlight;

    const seq = this._bumpSeq(id);
    const promise = Promise.resolve()
      .then(() => this.chatStore.readChatFileAsync(id))
      .then((loaded) => {
        // Guard against delete/remove/sync-hydrate racing with this async read
        if (this._seq.get(id) !== seq) {
          return this._entries.get(id) || null;
        }
        if (!loaded) {
          this._stats.hydrateFailures++;
          return this._entries.get(id) || null;
        }
        if ("_lazyStub" in loaded) delete loaded._lazyStub;
        const existingMeta = this._metaById.get(id);
        this._metaById.set(id, buildChatIndexEntry(loaded, existingMeta?.fileName || ""));
        this._entries.set(id, loaded);
        this._touchLru(id);
        this._stats.hydrateAsyncCount++;
        if (this._onHydrate) this._onHydrate(id, loaded);
        if (autoEvict) {
          this.evictColdChats({ protectedIds, _pinIds: [id] });
        }
        return loaded;
      })
      .catch(() => {
        if (this._seq.get(id) === seq) this._stats.hydrateFailures++;
        return this._entries.get(id) || null;
      })
      .finally(() => {
        if (this._inFlight.get(id) === promise) {
          this._inFlight.delete(id);
        }
      });

    this._inFlight.set(id, promise);
    return promise;
  }

  /**
   * Downgrade least-recently-used unprotected hydrated chats into lightweight stubs
   * until the number of inactive hydrated chats is <= maxHotChats.
   */
  evictColdChats({ protectedIds = null, maxHotChats = undefined, _pinIds = null } = {}) {
    const rawLimit = maxHotChats === undefined ? this.maxHotChats : Number(maxHotChats);
    const limit = Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.floor(rawLimit) : this.maxHotChats;
    const protectedSet = normalizeProtectedSet(protectedIds);
    const pinSet = normalizeProtectedSet(_pinIds);

    const inactiveIds = [];
    for (const chatId of this._lru.keys()) {
      const chat = this._entries.get(chatId);
      if (!chat || chat._lazyStub) {
        this._lru.delete(chatId);
        continue;
      }
      // Always-exempt chats (busy, pinned, caller isProtected) do not consume the inactive hot quota.
      if (this._isChatProtected(chatId, chat, null)) continue;
      inactiveIds.push(chatId);
    }

    const evictedIds = [];
    let excess = inactiveIds.length - limit;
    for (let i = 0; i < inactiveIds.length && excess > 0; i++) {
      const chatId = inactiveIds[i];
      if ((protectedSet && protectedSet.has(chatId)) || (pinSet && pinSet.has(chatId))) continue;
      const prevChat = this._entries.get(chatId);
      if (!prevChat || prevChat._lazyStub) continue;
      const existingMeta = this._metaById.get(chatId);
      const freshMeta = prevChat.id
        ? buildChatIndexEntry(prevChat, existingMeta?.fileName || "")
        : existingMeta;
      if (!freshMeta) continue;
      this._metaById.set(chatId, freshMeta);
      const stub = buildLazyChatStub(freshMeta);
      this._entries.set(chatId, stub);
      this._lru.delete(chatId);
      this._bumpSeq(chatId);
      this._stats.evictions++;
      evictedIds.push(chatId);
      if (this._onEvict) this._onEvict(chatId, stub, prevChat);
      excess--;
    }

    return {
      evictedIds,
      evictedCount: evictedIds.length,
      hotCount: this._lru.size,
      remainingInactiveCount: Math.max(0, inactiveIds.length - evictedIds.length),
    };
  }

  getStats() {
    const hotCount = this._lru.size;
    const totalKnown = this._entries.size;
    return {
      totalKnown,
      hotCount,
      coldCount: Math.max(0, totalKnown - hotCount),
      inFlightCount: this._inFlight.size,
      maxHotChats: this.maxHotChats,
      ...this._stats,
    };
  }
}
