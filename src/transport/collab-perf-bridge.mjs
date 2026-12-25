/**
 * Collaboration performance bridge integrating ChatLazyLoader (LRU hydration),
 * tail-window pagination, on-demand workLog loading, fast byte estimation,
 * lightweight inbox/search projections, and resource dir cleanup.
 *
 * Keeps CollabChatManager strictly under its file-size ratchet limit.
 * Pure Node 22 ESM — zero external dependencies.
 */

import { compareChatsDesc } from "../chat-store.mjs";
import { normalizePreviewDomain } from "../resource-manager.mjs";
import { ChatLazyLoader, DEFAULT_MAX_HOT_CHATS } from "./chat-lazy-loader.mjs";
import {
  estimateChatBytesFast,
  getMessageWorkLog as projectMessageWorkLog,
  projectChatTailWindow,
} from "./chat-payload-projector.mjs";

const PAGINATION_KEYS = ["tailLimit", "beforeId", "beforeIndex", "includeWorkLog"];

export function hasChatPaginationOptions(opts) {
  if (!opts || typeof opts !== "object") return false;
  for (const k of PAGINATION_KEYS) {
    if (opts[k] !== undefined && opts[k] !== null && opts[k] !== "") return true;
  }
  return false;
}

export function createCollabPerfBridge(manager, options = {}) {
  const lazyLoadEnabled = options.lazyLoad !== false;
  const maxHotChats = Number.isFinite(Number(options.maxHotChats))
    ? Math.max(0, Math.floor(Number(options.maxHotChats)))
    : DEFAULT_MAX_HOT_CHATS;

  let loader = null;
  let activeDomainsSet = null;
  const coldSearchCache = new Map(); // chatId -> { sig, slim, sourceRef }

  const isChatProtected = (chatId, chat) => {
    if (!chat) return false;
    if (chat.pinned) return true;
    if (chat.activeDispatch?.status === "running") return true;
    if (chat.checkpoint && chat.status !== "archived") return true;
    for (const m of chat.members || []) {
      const key = manager._runtimeKey(chatId, m.id);
      if (manager._runtimes.get(key)?.busy) return true;
      const q = manager._queues.get(key);
      if (Array.isArray(q) && q.length > 0) return true;
    }
    return false;
  };

  const syncIntoManagerState = (chatId, nextChat) => {
    if (!nextChat || !chatId) return nextChat;
    manager._chatById.set(chatId, nextChat);
    const list = manager.state.chats;
    if (Array.isArray(list)) {
      const idx = list.findIndex((c) => c && c.id === chatId);
      if (idx >= 0) list[idx] = nextChat;
    }
    return nextChat;
  };

  const ensureLoader = () => {
    if (loader) return loader;
    loader = new ChatLazyLoader({
      chatStore: manager.chatStore,
      maxHotChats,
      isProtected: isChatProtected,
      onEvict: (chatId, stub) => {
        if (!stub) return;
        syncIntoManagerState(chatId, stub);
      },
    });
    return loader;
  };

  const collectKnownDomains = () => {
    const domains = new Set();
    const suffix = manager._config?.previewDomainSuffix;
    for (const c of manager.state.chats || []) {
      if (c && c.status !== "archived" && c.previewDomain) {
        try {
          domains.add(normalizePreviewDomain(c.previewDomain, suffix).toLowerCase());
        } catch {
          // Ignore invalid persisted domain
        }
      }
    }
    return domains;
  };

  const hydrateChat = (chatId) => {
    if (!chatId || !loader) return null;
    const current = manager._chatById.get(chatId);
    if (current && !current._lazyStub) {
      loader.touch(chatId);
      return current;
    }
    const rawLoaded = loader.ensureHydrated(chatId, { autoEvict: true });
    if (!rawLoaded || rawLoaded._lazyStub) return rawLoaded || current || null;
    if (!activeDomainsSet) activeDomainsSet = collectKnownDomains();
    const norm = manager._normalizeLoadedChat(rawLoaded, activeDomainsSet);
    if (norm.status !== "archived" && norm.previewDomain) {
      activeDomainsSet.add(norm.previewDomain.toLowerCase());
    }
    loader.registerChat(norm, { hydrated: true });
    coldSearchCache.delete(chatId);
    syncIntoManagerState(chatId, norm);
    return norm;
  };

  const loadPersistedChats = () => {
    if (!lazyLoadEnabled) {
      const loaded = manager.chatStore.loadAll();
      const rawChats = Array.isArray(loaded?.chats) ? loaded.chats : [];
      const seenDomains = new Set();
      for (const c of rawChats) {
        if (c && c.status !== "archived" && c.previewDomain) {
          try {
            seenDomains.add(normalizePreviewDomain(c.previewDomain, manager._config.previewDomainSuffix).toLowerCase());
          } catch { /* ignore */ }
        }
      }
      manager.state.chats = rawChats.map((c) => {
        const norm = manager._normalizeLoadedChat(c, seenDomains);
        if (norm.status !== "archived" && norm.previewDomain) seenDomains.add(norm.previewDomain.toLowerCase());
        return norm;
      });
      manager.state.chats.sort(compareChatsDesc);
      manager._rebuildChatIndex();
      manager._rehydrateActiveBatchesFromLoadedChats();
      if (loaded?.migratedFromMonolithic) manager._persistState({ forceAll: true });
      return;
    }

    const lazy = ensureLoader();
    const idxRes = lazy.loadIndex();
    const stubs = Array.isArray(idxRes?.entries) ? idxRes.entries : [];
    const seenDomains = new Set();
    for (const st of stubs) {
      if (st && st.status !== "archived" && st.previewDomain) {
        try {
          seenDomains.add(normalizePreviewDomain(st.previewDomain, manager._config.previewDomainSuffix).toLowerCase());
        } catch { /* ignore */ }
      }
    }
    activeDomainsSet = seenDomains;
    manager.state.chats = stubs;
    manager._rebuildChatIndex();

    // Eagerly hydrate only pinned chats and non-archived chats with checkpoints so recovery/batches resume immediately.
    let hydratedCount = 0;
    for (let i = 0; i < stubs.length; i++) {
      const st = stubs[i];
      if (!st || !st.id || st.status === "archived") continue;
      if (st.pinned || st.hasCheckpoint) {
        const hydrated = hydrateChat(st.id);
        if (hydrated && !hydrated._lazyStub) hydratedCount++;
      }
    }
    manager.state.chats.sort(compareChatsDesc);
    manager._rebuildChatIndex();
    manager._rehydrateActiveBatchesFromLoadedChats();
    if (idxRes?.migratedFromMonolithic) {
      manager.logger?.log?.(`[collab] migrated ${stubs.length} conversation(s) from monolithic chats.json into state/chats/`);
    } else if (stubs.length > 0) {
      manager.logger?.log?.(`[collab] lazy-loaded ${stubs.length} chat index entries (${hydratedCount} hydrated eagerly)`);
    }
  };

  const getRawChat = (chatId) => {
    if (!chatId) return null;
    let hit = manager._chatById.get(chatId);
    if (!hit) {
      hit = manager.state.chats.find((x) => x && x.id === chatId) || null;
      if (hit) manager._chatById.set(hit.id, hit);
    }
    if (hit && hit._lazyStub) {
      return hydrateChat(hit.id) || hit;
    }
    if (hit && loader) loader.touch(hit.id);
    return hit;
  };

  const registerChat = (chat) => {
    if (!chat?.id || !loader) return;
    coldSearchCache.delete(chat.id);
    loader.registerChat(chat, { hydrated: !chat._lazyStub });
  };

  const unregisterChat = (chatId) => {
    coldSearchCache.delete(chatId);
    if (loader && chatId) loader.remove(chatId);
  };

  const getFormattedChat = (chatId, opts = undefined) => {
    const raw = getRawChat(chatId);
    if (!raw) return null;
    const formatted = manager._formatChatForApi(raw);
    if (!hasChatPaginationOptions(opts)) return formatted;
    return projectChatTailWindow(formatted, opts);
  };

  const getMessageWorkLog = (chatId, messageId) => {
    const raw = getRawChat(chatId);
    if (!raw) return null;
    return projectMessageWorkLog(raw, messageId);
  };

  const emitChatUpdated = (
    chat,
    { persist = true, legacyOnly = false, deltaCovered = false, metaOnly = true, timelineChanged = false, metaPatch = null } = {},
  ) => {
    if (!manager._isChatLive(chat) || chat?._lazyStub) return;
    const useMetaOnly = Boolean(!deltaCovered && !legacyOnly && !timelineChanged && metaOnly);
    const shouldAsyncPersist = persist === "async" || (deltaCovered && !timelineChanged && !legacyOnly && persist !== "sync" && persist !== true);
    if (shouldAsyncPersist) {
      manager._persistChat(chat, { urgent: false });
    } else if (persist !== false) {
      manager._persistChat(chat, { urgent: true });
    }
    if (useMetaOnly) {
      const patch = metaPatch && typeof metaPatch === "object" ? metaPatch : manager._buildChatMetaPatch(chat);
      if (patch) manager._emitChatMetaDelta(chat, patch, patch.updatedAt ?? chat.updatedAt);
    }
    const skipEagerFormat = Boolean(deltaCovered || useMetaOnly);
    if (!skipEagerFormat) {
      manager._emit("chat_updated", {
        chat: manager._formatChatForApi(chat),
        ...(legacyOnly ? { legacyOnly: true } : {}),
        ...(timelineChanged ? { timelineChanged: true } : {}),
      });
      return;
    }
    // Lazy getter prevents 4.9MB _formatChatForApi() when only delta clients are connected.
    let cachedFormatted = null;
    const estimatedBytes = estimateChatBytesFast(chat);
    const ev = {
      chatId: chat.id,
      estimatedBytes,
      ...(legacyOnly || useMetaOnly ? { legacyOnly: true } : {}),
      ...(deltaCovered ? { deltaCovered: true } : {}),
      ...(timelineChanged ? { timelineChanged: true } : {}),
      get chat() {
        if (!cachedFormatted) cachedFormatted = manager._formatChatForApi(chat);
        return cachedFormatted;
      },
    };
    manager._emit("chat_updated", ev);
  };

  const getRawActiveChatsForInbox = () => {
    const out = [];
    const permGuard = manager.permissionGuard;
    for (const c of manager.state.chats || []) {
      if (!c || !c.id || c.status === "archived") continue;
      const members = [];
      const runtimeByMember = {};
      for (const m of c.members || []) {
        if (!m || typeof m !== "object") continue;
        const rt = manager._runtimes.get(manager._runtimeKey(c.id, m.id));
        const rtSnap = rt
          ? {
              busy: Boolean(rt.busy),
              inTurn: Boolean(rt.inTurn),
              startedAt: Number(rt.startedAt || 0),
              lastActivity: rt.lastActivity || "",
              lastError: rt.lastError || "",
            }
          : null;
        if (rtSnap) runtimeByMember[m.id] = rtSnap;
        members.push({
          id: m.id,
          role: m.role,
          label: m.label,
          roleTag: m.roleTag,
          status: m.status,
          lastError: m.lastError,
          error: m.error,
          lastErrorAt: m.lastErrorAt,
          updatedAt: m.updatedAt,
          createdAt: m.createdAt,
          mrReviewMode: m.mrReviewMode,
          mr: m.mr,
          peerMr: m.peerMr,
          ...(rtSnap ? { runtime: rtSnap } : {}),
        });
      }
      const pendingApprovals = permGuard && typeof permGuard.listPending === "function" ? permGuard.listPending(c.id) : [];
      out.push({
        id: c.id,
        title: c.title,
        status: c.status,
        updatedAt: c.updatedAt,
        createdAt: c.createdAt,
        isAutomation: Boolean(c.isAutomation),
        automationMeta: c.automationMeta || null,
        lastOwnerMessageAt: c.lastOwnerMessageAt || 0,
        lastMessagePreview: c.lastMessagePreview || null,
        recovery: c.checkpoint ? { status: c.checkpoint.status || "" } : null,
        pendingQuestions: Array.isArray(c.pendingQuestions) ? c.pendingQuestions : [],
        pendingApprovals: Array.isArray(pendingApprovals) ? pendingApprovals : [],
        activeDispatch: c.activeDispatch || null,
        recentBatches: Array.isArray(c.recentBatches) ? c.recentBatches : [],
        members,
        runtimeByMember,
        timeline: Array.isArray(c.timeline) && c.timeline.length > 0 ? c.timeline.slice(-30) : [],
      });
    }
    return out;
  };

  const buildColdSearchEntry = (stub) => {
    const sig = `${stub.updatedAt || 0}:${stub.messageCount || 0}:${stub.memberCount || 0}:${stub.status || ""}:${stub.title || ""}:${stub.pinned ? 1 : 0}:${stub.defaultCwd || ""}`;
    const hit = coldSearchCache.get(stub.id);
    if (hit && hit.sig === sig) return hit.slim;
    let raw = null;
    try { raw = manager.chatStore.readChatFile(stub.id); } catch { raw = null; }
    if (!raw || typeof raw !== "object") {
      return {
        id: stub.id, title: stub.title, status: stub.status, pinned: Boolean(stub.pinned),
        pinnedAt: stub.pinned ? Number(stub.pinnedAt || 0) : 0, updatedAt: stub.updatedAt, createdAt: stub.createdAt,
        defaultCwd: stub.defaultCwd, projectId: stub.projectId || "", projectLabel: stub.projectLabel || "",
        linkedSession: stub.linkedSession || null, lastMessagePreview: stub.lastMessagePreview || null,
        members: [], timeline: [], busy: false, _sourceRef: stub,
      };
    }
    const members = Array.isArray(raw.members)
      ? raw.members.filter(Boolean).map((m) => ({
          id: m.id, label: m.label, role: m.role, roleTag: m.roleTag, status: m.status,
          ...(m.mr ? { mr: { repoName: m.mr.repoName, mrId: m.mr.mrId } } : {}),
          ...(m.peerMr ? { peerMr: { repoName: m.peerMr.repoName, mrId: m.peerMr.mrId } } : {}),
        }))
      : [];
    const timeline = Array.isArray(raw.timeline)
      ? raw.timeline.filter(Boolean).map((msg) => ({
          id: msg.id, ts: msg.ts, text: msg.text,
          ...(msg.sender ? { sender: { label: msg.sender.label, role: msg.sender.role, memberId: msg.sender.memberId } } : {}),
          ...(Array.isArray(msg.attachments) && msg.attachments.length ? { attachments: msg.attachments.map((a) => ({ name: a?.name || "" })) } : {}),
          ...(msg.replyTo ? { replyTo: { text: msg.replyTo.text, snippet: msg.replyTo.snippet } } : {}),
        }))
      : [];
    const lastMsg = timeline.length > 0 ? timeline[timeline.length - 1] : null;
    const sourceRef = {};
    const slim = {
      id: raw.id || stub.id, title: raw.title ?? stub.title, status: raw.status ?? stub.status,
      pinned: Boolean(raw.pinned ?? stub.pinned), pinnedAt: (raw.pinned ?? stub.pinned) ? Number(raw.pinnedAt || stub.pinnedAt || 0) : 0,
      updatedAt: raw.updatedAt ?? stub.updatedAt, createdAt: raw.createdAt ?? stub.createdAt,
      defaultCwd: raw.defaultCwd ?? stub.defaultCwd, projectId: raw.projectId || stub.projectId || "", projectLabel: raw.projectLabel || stub.projectLabel || "",
      linkedSession: raw.linkedSession || stub.linkedSession || null,
      lastMessagePreview: raw.lastMessagePreview || stub.lastMessagePreview || (lastMsg ? { author: lastMsg.sender?.label || "", text: String(lastMsg.text || "").slice(0, 120), ts: lastMsg.ts } : null),
      members, timeline, busy: false, _sourceRef: sourceRef,
    };
    coldSearchCache.set(stub.id, { sig, slim, sourceRef });
    return slim;
  };

  const getRawChatsForSearch = ({ includeArchived = true } = {}) => {
    const out = [];
    for (const c of manager.state.chats || []) {
      if (!c || !c.id) continue;
      if (!includeArchived && c.status === "archived") continue;
      if (c._lazyStub) {
        out.push(buildColdSearchEntry(c));
        continue;
      }
      let busy = false;
      for (const m of c.members || []) {
        if (manager._runtimes.get(manager._runtimeKey(c.id, m.id))?.busy) {
          busy = true;
          break;
        }
      }
      out.push({
        id: c.id,
        title: c.title,
        status: c.status,
        pinned: Boolean(c.pinned),
        pinnedAt: c.pinned ? Number(c.pinnedAt || 0) : 0,
        updatedAt: c.updatedAt,
        createdAt: c.createdAt,
        defaultCwd: c.defaultCwd,
        projectId: c.projectId || "",
        projectLabel: c.projectLabel || "",
        linkedSession: c.linkedSession || null,
        lastMessagePreview: c.lastMessagePreview || null,
        members: c.members,
        timeline: c.timeline,
        busy,
        _sourceRef: c,
      });
    }
    return out;
  };

  const persistState = ({ forceAll = false } = {}) => {
    try {
      const hydrated = (manager.state.chats || []).filter((c) => c && !c._lazyStub);
      if (forceAll || manager._dirtyChatIds.size === 0) {
        manager.chatStore.saveAll(hydrated);
      } else {
        manager.chatStore.saveAll(hydrated, { dirtyIds: manager._dirtyChatIds });
      }
      manager._dirtyChatIds.clear();
    } catch (err) {
      manager.logger.warn?.(`[collab] failed to persist state: ${err.message}`);
    }
  };

  const cleanupDeletedChatResources = async (chatId) => {
    const fn = manager.deps?.resourceManager?.cleanupChatResourcesDir;
    if (typeof fn !== "function") return;
    try {
      await fn.call(manager.deps.resourceManager, chatId);
    } catch (err) {
      manager.logger?.warn?.(`[collab] failed to cleanup resources dir for ${chatId}: ${err?.message || err}`);
    }
  };

  return {
    get lazyLoader() {
      return loader;
    },
    loadPersistedChats,
    hydrateChat,
    getRawChat,
    registerChat,
    unregisterChat,
    getFormattedChat,
    getMessageWorkLog,
    emitChatUpdated,
    getRawActiveChatsForInbox,
    getRawChatsForSearch,
    persistState,
    cleanupDeletedChatResources,
    estimateChatBytesFast,
    evictColdChats: (opts) => (loader ? loader.evictColdChats(opts) : { evictedIds: [], evictedCount: 0, hotCount: manager.state.chats.length, remainingInactiveCount: 0 }),
    getLazyLoaderStats: () => (loader ? loader.getStats() : null),
  };
}
