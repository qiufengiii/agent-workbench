/**
 * Shared helpers for auto-reply session buckets, title synchronization,
 * tiered audit eviction, and chat-list payload assembly.
 */

export const AUDIT_NOISE_SKIP_REASONS = new Set([
  "not_in_whitelist",
  "group_not_mentioned",
  "bot_sender",
  "stale_history",
  "self_message",
]);

export const NOISE_ONLY_REASONS = new Set([
  "group_not_mentioned",
  "bot_sender",
  "bot_llm_reject",
  "not_in_whitelist",
  "stale_history",
  "self_message",
]);

export function hasBucketConversationHistory(sessions, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return false;
  const bucket = sessions?.[sid];
  return Boolean(bucket && Array.isArray(bucket.conversations) && bucket.conversations.length > 0);
}

export function getBucketSessionTitle(sessions, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return "";
  const bucket = sessions?.[sid];
  return bucket && typeof bucket.sessionTitle === "string" ? bucket.sessionTitle : "";
}

export function setBucketSessionTitle(sessions, sessionId, title) {
  const sid = String(sessionId || "").trim();
  const cleanTitle = String(title || "").trim();
  if (!sid || !cleanTitle || cleanTitle === sid) return false;
  const bucket = sessions?.[sid];
  if (!bucket || typeof bucket !== "object" || bucket.sessionTitle === cleanTitle) return false;
  bucket.sessionTitle = cleanTitle;
  return true;
}

export function buildConversationStateSnapshot(sessions) {
  const out = {};
  for (const [sid, b] of Object.entries(sessions || {})) {
    if (!b || typeof b !== "object") continue;
    out[sid] = {
      sessionId: sid,
      sessionTitle: typeof b.sessionTitle === "string" ? b.sessionTitle : "",
      latestConversationId: b.latestConversationId || null,
      lastAgentReplyAt: b.lastAgentReplyAt || 0,
      lastHumanMessageAt: b.lastHumanMessageAt || 0,
      lastHumanDelegatedAt: b.lastHumanDelegatedAt || 0,
      agentOutgoingCount: Array.isArray(b.agentOutgoingMsgIds) ? b.agentOutgoingMsgIds.length : 0,
      humanMessageCount: Array.isArray(b.humanMsgIds) ? b.humanMsgIds.length : 0,
      humanDelegatedCount: Array.isArray(b.humanDelegatedMsgIds) ? b.humanDelegatedMsgIds.length : 0,
      conversations: Array.isArray(b.conversations) ? b.conversations : [],
    };
  }
  return out;
}

export function setLruSessionTitle(titleMap, sessionId, title, maxEntries = 2000) {
  const sid = String(sessionId || "").trim();
  const cleanTitle = String(title || "").trim();
  if (!sid || !cleanTitle || cleanTitle === sid) return { changed: false, sid, title: "" };
  const changed = titleMap.get(sid) !== cleanTitle;
  if (titleMap.has(sid)) titleMap.delete(sid);
  titleMap.set(sid, cleanTitle);
  if (titleMap.size > maxEntries) {
    const oldest = titleMap.keys().next().value;
    if (oldest !== undefined) titleMap.delete(oldest);
  }
  return { changed, sid, title: cleanTitle };
}

export function collectPinnedSessionsUpdate({ list, extraPinnedGroups = [], setSessionTitle }) {
  const nextPinned = new Set();
  const changedEntries = [];
  for (const s of list) {
    if (!s?.id) continue;
    const sid = String(s.id);
    if (s.title && setSessionTitle(sid, s.title)) {
      changedEntries.push({ sessionId: sid, title: String(s.title).trim() });
    }
    const isGroup = s.type === "group" || sid.startsWith("4_") || sid.startsWith("2_");
    if (isGroup && (s.top || s.favorite)) nextPinned.add(sid);
  }
  for (const sid of Array.isArray(extraPinnedGroups) ? extraPinnedGroups : []) {
    if (sid && String(sid).trim()) nextPinned.add(String(sid).trim());
  }
  return { nextPinned, changedEntries };
}

export function hasMatchingChannelBinding(channels, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid || !channels) return false;
  for (const adapter of channels.values()) {
    if (typeof adapter?.findBindingBySessionId === "function") {
      try {
        if (adapter.findBindingBySessionId(sid)) return true;
      } catch {
        // Ignore adapter lookup error
      }
    }
  }
  return false;
}

export function shouldRecordSelfHumanMessage(bridge, sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return false;
  const inReplyableScope =
    Boolean(bridge.filter?.allowAllSessions) ||
    Boolean(bridge.filter?.allowedSessions?.has?.(sid)) ||
    Boolean(bridge.isPinnedGroup?.(sid)) ||
    hasMatchingChannelBinding(bridge._channels, sid);
  if (inReplyableScope) return true;
  return Boolean(
    bridge.agentRunner?.hasConversationHistory?.(sid) ??
      (bridge.agentRunner?.getThreadsSnapshot?.()?.[sid]?.conversations?.length > 0),
  );
}

export function getAuditEvictionPriority(entry, bridge) {
  if (!entry || entry.status !== "skipped" || !AUDIT_NOISE_SKIP_REASONS.has(entry.reason)) {
    return 2;
  }
  const sid = String(entry.sessionId || "").trim();
  const isProtectedSession = Boolean(
    entry.bindingId ||
      entry.channelMeta?.bindingId ||
      entry.botName ||
      entry.channelMeta?.botName ||
      (sid &&
        (bridge.filter?.allowedSessions?.has?.(sid) ||
          bridge.isPinnedGroup?.(sid) ||
          hasMatchingChannelBinding(bridge._channels, sid))),
  );
  return isProtectedSession ? 1 : 0;
}

export function selectAuditItemsToKeep(items, maxCount, bridge, getEntry = (x) => x) {
  if (!Array.isArray(items) || items.length <= maxCount) return items;
  let toDrop = items.length - maxCount;
  const dropped = new Uint8Array(items.length);
  for (let tier = 0; tier <= 2 && toDrop > 0; tier++) {
    for (let i = 0; i < items.length && toDrop > 0; i++) {
      if (!dropped[i] && getAuditEvictionPriority(getEntry(items[i]), bridge) === tier) {
        dropped[i] = 1;
        toDrop--;
      }
    }
  }
  const kept = [];
  for (let i = 0; i < items.length; i++) {
    if (!dropped[i]) kept.push(items[i]);
  }
  return kept;
}

export function evictAuditEntriesToCap(entries, maxCount, bridge) {
  const removed = [];
  while (entries.length > maxCount) {
    let victimIdx = -1;
    let victimTier = 3;
    for (let i = 0; i < entries.length; i++) {
      const tier = getAuditEvictionPriority(entries[i], bridge);
      if (tier < victimTier) {
        victimTier = tier;
        victimIdx = i;
        if (tier === 0) break;
      }
    }
    const [victim] = entries.splice(victimIdx < 0 ? 0 : victimIdx, 1);
    if (victim) removed.push(victim);
  }
  return removed;
}

export function resolveConversationFallbackPreview(threadInfo) {
  const convs = Array.isArray(threadInfo?.conversations) ? threadInfo.conversations : [];
  if (convs.length === 0) return { preview: "", sender: "" };
  const latestConv = convs.reduce(
    (best, c) => ((c?.lastActiveAt || 0) > (best?.lastActiveAt || 0) ? c : best),
    convs[0],
  );
  const turns = Array.isArray(latestConv?.recentTurns) ? latestConv.recentTurns : [];
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  if (lastTurn?.text) {
    return {
      preview: lastTurn.role === "assistant" ? `回复: ${lastTurn.text}` : String(lastTurn.text),
      sender: lastTurn.sender ? String(lastTurn.sender) : "",
    };
  }
  if (latestConv?.topicSummary) {
    return { preview: String(latestConv.topicSummary), sender: "" };
  }
  return { preview: "", sender: "" };
}

export function isPrimaryChannelConnected(bridge, status = null) {
  const primary = bridge.getPrimaryChannel?.() || null;
  const primaryId = String(primary?.id || "").trim();
  if (primaryId && status?.channels?.[primaryId]) {
    return Boolean(status.channels[primaryId].connected);
  }
  if (typeof primary?.isConnected === "function") return Boolean(primary.isConnected());
  return Boolean(status?.connected);
}

export function resolveEnrichedSessionTitle({
  sessionId,
  sessionTitleMap,
  bridge,
  findChannelBindingForSession,
}) {
  const sid = String(sessionId || "").trim();
  if (!sid) return "";
  const cached = sessionTitleMap.get(sid) || bridge.getSessionTitle?.(sid) || "";
  if (cached && cached !== sid) return cached;
  const matched = findChannelBindingForSession(sid);
  const title = matched?.binding?.groupName || matched?.binding?.sessionTitle || matched?.binding?.title || "";
  if (title && title !== sid) {
    sessionTitleMap.set(sid, String(title));
    return String(title);
  }
  const threadTitle =
    typeof bridge.agentRunner?.getSessionTitle === "function"
      ? bridge.agentRunner.getSessionTitle(sid)
      : bridge.agentRunner?.store?.state?.sessions?.[sid]?.sessionTitle ||
        bridge.agentRunner?.getThreadsSnapshot?.()?.[sid]?.sessionTitle ||
        "";
  if (threadTitle && threadTitle !== sid) {
    sessionTitleMap.set(sid, String(threadTitle));
    return String(threadTitle);
  }
  return "";
}

export function createPrimaryTitleSyncController({
  bridge,
  sessionTitleMap,
  onTitlesSynced,
  logger,
  retryIntervalMs = 10_000,
}) {
  let lastPrimaryConnected = false;
  let primaryTitlesSynced = false;
  let lastAttemptAt = 0;
  let inFlightPromise = null;

  const refreshChannelSessions = async (limit = 100) => {
    if (inFlightPromise) return inFlightPromise;
    const primary = bridge.getPrimaryChannel?.() || bridge.client;
    if (!primary || typeof primary.getSessions !== "function") return [];
    if (typeof primary.isConnected === "function" && !primary.isConnected()) return [];
    lastAttemptAt = Date.now();
    inFlightPromise = (async () => {
      try {
        const list = await primary.getSessions(limit);
        const items = Array.isArray(list) ? list : [];
        let changedCount = 0;
        let realTitleCount = 0;
        for (const s of items) {
          const sid = String(s?.id || "").trim();
          const title = String(s?.title || "").trim();
          if (!sid || !title || title === sid) continue;
          realTitleCount++;
          const prevAdminTitle = sessionTitleMap.get(sid);
          const syncChanged =
            typeof bridge.setSessionTitle === "function"
              ? Boolean(bridge.setSessionTitle(sid, title))
              : Boolean(bridge.agentRunner?.setSessionTitle?.(sid, title));
          if (prevAdminTitle !== title) {
            sessionTitleMap.set(sid, title);
            changedCount++;
          } else if (syncChanged) {
            changedCount++;
          }
        }
        if (realTitleCount > 0) primaryTitlesSynced = true;
        if (changedCount > 0) onTitlesSynced(changedCount);
        return items;
      } catch (err) {
        logger?.warn?.(`[admin] failed to refresh channel sessions: ${err.message}`);
        return [];
      } finally {
        inFlightPromise = null;
      }
    })();
    return inFlightPromise;
  };

  const handleStatusChange = (status) => {
    if (!isPrimaryChannelConnected(bridge, status)) {
      lastPrimaryConnected = false;
      primaryTitlesSynced = false;
      return;
    }
    const becameConnected = !lastPrimaryConnected;
    lastPrimaryConnected = true;
    if (becameConnected || (!primaryTitlesSynced && Date.now() - lastAttemptAt >= retryIntervalMs)) {
      refreshChannelSessions().catch(() => {});
    }
  };

  const syncIfConnectedAtStartup = () => {
    if (!isPrimaryChannelConnected(bridge)) return false;
    lastPrimaryConnected = true;
    refreshChannelSessions().catch(() => {});
    return true;
  };

  const maybeSyncTitlesForChats = (chats = []) => {
    if (primaryTitlesSynced || inFlightPromise) return false;
    if (!isPrimaryChannelConnected(bridge)) return false;
    if (Date.now() - lastAttemptAt < retryIntervalMs) return false;
    const hasBareTitle =
      Array.isArray(chats) &&
      chats.some((c) => c?.sessionId && (!c.sessionTitle || c.sessionTitle === c.sessionId));
    if (!hasBareTitle) return false;
    lastPrimaryConnected = true;
    refreshChannelSessions().catch(() => {});
    return true;
  };

  return { refreshChannelSessions, handleStatusChange, syncIfConnectedAtStartup, maybeSyncTitlesForChats };
}

export function buildAutoReplyChatsList({
  threads,
  auditNewestFirst,
  bridge,
  sessionTitleMap,
  findChannelBindingForSession,
  enrichSessionTitle,
}) {
  const threadMap = new Map(threads.map((t) => [t.sessionId, t]));
  const bySession = new Map();
  const lastPreviewAtBySession = new Map();
  const primaryChannelId = String(bridge.getPrimaryChannel?.()?.id || "").trim();
  const fallbackChannelId = primaryChannelId || "local";

  const ensure = (sid, fallbackChatType = "") => {
    if (!bySession.has(sid)) {
      const isGroup = fallbackChatType ? fallbackChatType === "group" : sid.startsWith("4_") || sid.startsWith("2_");
      const th = threadMap.get(sid) || null;
      const matchedBinding = findChannelBindingForSession(sid);
      const bindingTitle =
        matchedBinding?.binding?.groupName || matchedBinding?.binding?.sessionTitle || matchedBinding?.binding?.title || "";
      if (bindingTitle && bindingTitle !== sid && !sessionTitleMap.has(sid)) {
        sessionTitleMap.set(sid, bindingTitle);
      }
      bySession.set(sid, {
        sessionId: sid,
        sessionTitle: enrichSessionTitle(sid) || bindingTitle || th?.sessionTitle || "",
        chatType: isGroup ? "group" : "dm",
        channel: matchedBinding?.channelId || fallbackChannelId,
        bindingId: matchedBinding?.binding?.bindingId || "",
        botName: matchedBinding?.binding?.botName || "",
        lastActivityAt: Math.max(
          th?.lastAgentReplyAt || 0,
          th?.lastHumanMessageAt || 0,
          th?.conversations?.[0]?.lastActiveAt || 0,
        ),
        lastPreview: "",
        lastSender: "",
        repliedCount: 0,
        skippedCount: 0,
        pausedCount: 0,
        errorCount: 0,
        processingCount: 0,
        humanCooldownActive: Boolean(th?.humanCooldownActive),
        humanCooldownRemainingMs: th?.humanCooldownRemainingMs || 0,
        threadInfo: th,
        entries: [],
      });
    }
    return bySession.get(sid);
  };

  for (const th of threads) {
    if ((th.conversations?.length || 0) > 0 || th.humanCooldownActive) ensure(th.sessionId, th.chatType);
  }

  for (let i = auditNewestFirst.length - 1; i >= 0; i--) {
    const entry = auditNewestFirst[i];
    if (!entry?.sessionId) continue;
    const chat = ensure(entry.sessionId, entry.chatType);
    chat.entries.push(entry);
    if (entry.channel) chat.channel = String(entry.channel);
    const entryBindingId = entry.bindingId || entry.channelMeta?.bindingId || "";
    const entryBotName = entry.botName || entry.channelMeta?.botName || "";
    if (entryBindingId) chat.bindingId = String(entryBindingId);
    if (entryBotName) chat.botName = String(entryBotName);
    if (!chat.sessionTitle && entry.sessionTitle) chat.sessionTitle = entry.sessionTitle;
    if (!chat.sessionTitle && chat.chatType === "dm" && entry.senderName && entry.senderType !== "OWNER") {
      chat.sessionTitle = entry.senderName;
    }
    const ts = Math.max(entry.updatedAt || 0, entry.receivedAt || 0);
    if (ts >= chat.lastActivityAt) chat.lastActivityAt = ts;
    const previewText = entry.replyText ? `回复: ${entry.replyText}` : entry.cleanText || entry.text || entry.reason || "";
    const prevPreviewAt = lastPreviewAtBySession.get(chat.sessionId) || 0;
    if (previewText && (!chat.lastPreview || ts >= prevPreviewAt)) {
      chat.lastPreview = previewText;
      chat.lastSender = entry.senderName || "";
      lastPreviewAtBySession.set(chat.sessionId, ts);
    }
    if (entry.status === "replied" || entry.status === "dry_run" || entry.status === "escalated") chat.repliedCount++;
    else if (entry.status === "paused") chat.pausedCount++;
    else if (entry.status === "error") chat.errorCount++;
    else if (entry.status === "processing") chat.processingCount++;
    else chat.skippedCount++;
  }

  return [...bySession.values()]
    .map((chat) => {
      const hasThreads = Boolean(chat.threadInfo?.conversations?.length);
      if (!chat.lastPreview && hasThreads) {
        const fb = resolveConversationFallbackPreview(chat.threadInfo);
        if (fb.preview) {
          chat.lastPreview = fb.preview;
          if (!chat.lastSender && fb.sender) chat.lastSender = fb.sender;
        }
      }
      const isNoiseOnly =
        !hasThreads &&
        !chat.humanCooldownActive &&
        chat.repliedCount === 0 &&
        chat.pausedCount === 0 &&
        chat.errorCount === 0 &&
        chat.processingCount === 0 &&
        (chat.entries.length === 0 || chat.entries.every((e) => NOISE_ONLY_REASONS.has(e.reason)));
      const isPrimaryChannel = Boolean(
        chat.channel && primaryChannelId && chat.channel === primaryChannelId && !chat.bindingId && !chat.botName,
      );
      return { ...chat, isPrimaryChannel, isNoiseOnly, isPinned: Boolean(bridge.isPinnedGroup?.(chat.sessionId)) };
    })
    .sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
}
