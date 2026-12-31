/* ==========================================================================
   Agent Workbench — Auto-Reply Channel & Sync Helpers
   Pure browser/Node-VM helper exposed on window.WorkbenchAutoReplyHelpers
   ========================================================================== */
(function () {
  "use strict";

  const AUTO_REPLY_NOISE_REASONS = new Set([
    "group_not_mentioned",
    "bot_sender",
    "bot_llm_reject",
    "not_in_whitelist",
    "stale_history",
    "self_message",
  ]);

  function defaultExtractBindingId(obj) {
    if (!obj || typeof obj !== "object") return "";
    if (typeof obj.bindingId === "string" && obj.bindingId.trim()) return obj.bindingId.trim();
    for (const [k, v] of Object.entries(obj)) {
      if (/BindingId$/.test(k) && typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  }

  function defaultExtractBotName(obj) {
    if (!obj || typeof obj !== "object") return "";
    if (typeof obj.botName === "string" && obj.botName.trim()) return obj.botName.trim();
    for (const [k, v] of Object.entries(obj)) {
      if (/BotName$/.test(k) && typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  }

  function resolveAutoReplyThreadPreview(threadInfo) {
    const convs = Array.isArray(threadInfo?.conversations) ? threadInfo.conversations : [];
    if (!convs.length) return null;
    let latest = convs[0];
    let latestAt = Number(latest?.lastActiveAt || 0);
    for (let i = 1; i < convs.length; i++) {
      const at = Number(convs[i]?.lastActiveAt || 0);
      if (at > latestAt) {
        latest = convs[i];
        latestAt = at;
      }
    }
    if (!latest || typeof latest !== "object") return null;
    const turns = Array.isArray(latest.recentTurns) ? latest.recentTurns : [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i];
      const text = typeof t?.text === "string" ? t.text.trim() : "";
      if (!text) continue;
      const isAssistant = t.role === "assistant";
      return {
        preview: isAssistant ? `回复: ${text}` : text,
        sender: isAssistant ? "" : String(t.sender || "").trim(),
        at: Number(t.at || latestAt || 0),
        fromTurn: true,
      };
    }
    const topic = typeof latest.topicSummary === "string" ? latest.topicSummary.trim() : "";
    return topic ? { preview: topic, sender: "", at: latestAt, fromTurn: false } : null;
  }

  function summarizeAutoReplyEntries(entries, baseChat, humanCooldownActive = Boolean(baseChat?.humanCooldownActive)) {
    let lastActivityAt = baseChat?.lastActivityAt || 0;
    let entryPreview = "";
    let entryPreviewAt = 0;
    let entrySender = "";
    let repliedCount = 0;
    let skippedCount = 0;
    let pausedCount = 0;
    let errorCount = 0;
    let processingCount = 0;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e) continue;
      const ts = Math.max(e.updatedAt || 0, e.receivedAt || 0);
      if (ts >= lastActivityAt) lastActivityAt = ts;
      const preview = e.replyText ? `回复: ${e.replyText}` : e.cleanText || e.text || e.reason || "";
      if (preview && ts >= entryPreviewAt) {
        entryPreview = preview;
        entryPreviewAt = ts;
        entrySender = e.senderName || "";
      }
      if (e.status === "replied" || e.status === "dry_run" || e.status === "escalated") repliedCount++;
      else if (e.status === "paused") pausedCount++;
      else if (e.status === "error") errorCount++;
      else if (e.status === "processing") processingCount++;
      else skippedCount++;
    }

    const hasThreads = Boolean(baseChat?.threadInfo?.conversations?.length);
    const threadPreview = hasThreads ? resolveAutoReplyThreadPreview(baseChat?.threadInfo) : null;
    let lastPreview = entryPreview;
    let lastSender = entryPreview ? entrySender : "";
    if (lastPreview) {
      if (threadPreview?.fromTurn && threadPreview.preview && threadPreview.at > entryPreviewAt) {
        lastPreview = threadPreview.preview;
        lastSender = threadPreview.sender || "";
        if (threadPreview.at > lastActivityAt) lastActivityAt = threadPreview.at;
      }
    } else {
      lastPreview = baseChat?.lastPreview || "";
      lastSender = baseChat?.lastSender || "";
      if (!lastPreview && threadPreview?.preview) {
        lastPreview = threadPreview.preview;
        if (!lastSender && threadPreview.sender) lastSender = threadPreview.sender;
        if (threadPreview.at > lastActivityAt) lastActivityAt = threadPreview.at;
      }
    }

    const isNoiseOnly =
      !hasThreads &&
      !humanCooldownActive &&
      repliedCount === 0 &&
      pausedCount === 0 &&
      errorCount === 0 &&
      processingCount === 0 &&
      (entries.length === 0 || entries.every((e) => AUTO_REPLY_NOISE_REASONS.has(e?.reason)));

    return {
      lastActivityAt,
      lastPreview,
      lastSender,
      repliedCount,
      skippedCount,
      pausedCount,
      errorCount,
      processingCount,
      isNoiseOnly,
    };
  }

  function mergeAutoReplyChatWithHistoryImpl(baseChat, sessionId, extraEntries, opts = {}) {
    const getBindingId = opts.extractChannelBindingId || defaultExtractBindingId;
    const getBotName = opts.extractChannelBotName || defaultExtractBotName;
    const byEntryId = new Map();
    let seq = 0;
    const addEntry = (e) => {
      if (!e) return;
      const key = e.id ? `id:${e.id}` : `idx:${seq++}`;
      const prev = byEntryId.get(key);
      byEntryId.set(key, { entry: e, order: prev ? prev.order : seq++ });
    };
    for (const e of extraEntries || []) addEntry(e);
    for (const e of baseChat?.entries || []) addEntry(e);

    const entries = [...byEntryId.values()]
      .sort((a, b) => {
        const ta = a.entry.receivedAt || a.entry.updatedAt || 0;
        const tb = b.entry.receivedAt || b.entry.updatedAt || 0;
        return ta !== tb ? ta - tb : a.order - b.order;
      })
      .map((x) => x.entry);

    const chatType =
      baseChat?.chatType ||
      entries.find((e) => e.chatType)?.chatType ||
      (sessionId.startsWith("4_") || sessionId.startsWith("2_") ? "group" : "dm");

    let sessionTitle = baseChat?.sessionTitle || "";
    if (!sessionTitle) {
      for (const e of entries) {
        if (e.sessionTitle) {
          sessionTitle = e.sessionTitle;
          break;
        }
        if (chatType === "dm" && e.senderName && e.senderType !== "OWNER") {
          sessionTitle = e.senderName;
        }
      }
    }

    const humanCooldownActive = Boolean(baseChat?.humanCooldownActive);
    const summary = summarizeAutoReplyEntries(entries, baseChat, humanCooldownActive);

    let channel = baseChat?.channel || "";
    let bindingId = getBindingId(baseChat);
    let botName = getBotName(baseChat);
    if (!channel || !bindingId || !botName) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const ent = entries[i];
        if (!channel && ent?.channel) channel = ent.channel;
        if (!bindingId) bindingId = getBindingId(ent);
        if (!botName) botName = getBotName(ent);
        if (channel && bindingId && botName) break;
      }
    }
    const channelChanged = Boolean(
      baseChat?.channel && channel && channel.toLowerCase() !== String(baseChat.channel).trim().toLowerCase(),
    );
    const isPrimaryChannel =
      typeof baseChat?.isPrimaryChannel === "boolean"
        ? Boolean(baseChat.isPrimaryChannel && !bindingId && !botName && !channelChanged)
        : undefined;

    return {
      ...(baseChat || {}),
      sessionId,
      sessionTitle: sessionTitle || sessionId,
      chatType,
      ...(channel ? { channel } : {}),
      ...(bindingId ? { bindingId } : {}),
      ...(botName ? { botName } : {}),
      ...(typeof isPrimaryChannel === "boolean" ? { isPrimaryChannel } : {}),
      ...summary,
      humanCooldownActive,
      humanCooldownRemainingMs: baseChat?.humanCooldownRemainingMs || 0,
      threadInfo: baseChat?.threadInfo || null,
      entries,
    };
  }

  function patchAutoReplyChatsFromAuditEntryImpl(autoReplyChats, entry, payload = {}, opts = {}) {
    if (!entry || !entry.sessionId) return { found: false, needsReload: true, nextChats: null };
    const chats = Array.isArray(autoReplyChats) ? autoReplyChats : [];
    const sid = entry.sessionId;
    const idx = chats.findIndex((c) => c.sessionId === sid);
    if (idx < 0) return { found: false, needsReload: true, nextChats: null };

    const getBindingId = opts.extractChannelBindingId || defaultExtractBindingId;
    const getBotName = opts.extractChannelBotName || defaultExtractBotName;
    const prevChat = chats[idx];
    const prevEntries = Array.isArray(prevChat.entries) ? prevChat.entries : [];
    const nextEntries = prevEntries.slice();
    const eIdx = nextEntries.findIndex((x) => x && x.id === entry.id);
    const prevStatus = eIdx >= 0 ? nextEntries[eIdx]?.status : "";
    if (eIdx >= 0) nextEntries[eIdx] = entry;
    else {
      nextEntries.push(entry);
      if (nextEntries.length > 300) nextEntries.shift();
    }

    const hasCooldownMeta =
      typeof payload.humanCooldownActive === "boolean" || typeof entry.humanCooldownActive === "boolean";
    const humanCooldownActive = hasCooldownMeta
      ? Boolean(payload.humanCooldownActive ?? entry.humanCooldownActive)
      : Boolean(prevChat.humanCooldownActive);
    const humanCooldownRemainingMs =
      typeof payload.humanCooldownRemainingMs === "number"
        ? payload.humanCooldownRemainingMs
        : typeof entry.humanCooldownRemainingMs === "number"
          ? entry.humanCooldownRemainingMs
          : prevChat.humanCooldownRemainingMs || 0;

    const summary = summarizeAutoReplyEntries(nextEntries, prevChat, humanCooldownActive);
    const mergedBindingId = getBindingId(prevChat) || getBindingId(entry);
    const mergedBotName = getBotName(prevChat) || getBotName(entry);
    const isPrimaryChannel =
      typeof prevChat.isPrimaryChannel === "boolean"
        ? Boolean(prevChat.isPrimaryChannel && !mergedBindingId && !mergedBotName)
        : undefined;

    const nextChats = chats.slice();
    nextChats[idx] = {
      ...prevChat,
      sessionTitle: entry.sessionTitle || prevChat.sessionTitle || sid,
      ...(typeof isPrimaryChannel === "boolean" ? { isPrimaryChannel } : {}),
      ...summary,
      humanCooldownActive,
      humanCooldownRemainingMs,
      entries: nextEntries,
    };

    const isStreaming = entry.status === "processing";
    const isTerminalTransition = !isStreaming && (prevStatus === "processing" || prevStatus !== entry.status);
    return { found: true, needsReload: Boolean(isTerminalTransition && !hasCooldownMeta), nextChats };
  }

  function resolveAutoReplyChannelMetaImpl(item, primaryChannelId = "", opts = {}) {
    if (!item || typeof item !== "object") {
      return {
        isPluginChannel: false,
        channel: "default",
        bindingId: "",
        botName: "",
        label: "",
        sidebarLabel: "",
        title: "",
      };
    }
    const getBindingId = opts.extractChannelBindingId || defaultExtractBindingId;
    const getBotName = opts.extractChannelBotName || defaultExtractBotName;
    const itemChannel = typeof item.channel === "string" ? item.channel.trim() : "";
    let channel = itemChannel;
    let bindingId = getBindingId(item);
    let botName = getBotName(item);
    const explicitPrimary = item.isPrimaryChannel === true;
    const primaryLower = typeof primaryChannelId === "string" ? primaryChannelId.trim().toLowerCase() : "";
    const isCustomChannel = (ch) => {
      const lower = ch ? ch.toLowerCase() : "";
      return Boolean(
        lower &&
          !/^(default|direct|cdp)$/.test(lower) &&
          (!primaryLower || lower !== primaryLower) &&
          !(explicitPrimary && itemChannel && lower === itemChannel.toLowerCase()),
      );
    };

    if ((!isCustomChannel(channel) || !bindingId || !botName) && Array.isArray(item.entries)) {
      for (let i = item.entries.length - 1; i >= 0; i--) {
        const ent = item.entries[i];
        if (!ent || typeof ent !== "object") continue;
        const entCh = typeof ent.channel === "string" ? ent.channel.trim() : "";
        const entBind = getBindingId(ent);
        const entBot = getBotName(ent);
        if (!channel && entCh) channel = entCh;
        if (isCustomChannel(entCh) || entBind || entBot) {
          if (!isCustomChannel(channel) && entCh) channel = entCh;
          if (!bindingId && entBind) bindingId = entBind;
          if (!botName && entBot) botName = entBot;
        }
        if (isCustomChannel(channel) && bindingId && botName) break;
      }
    }

    const isPluginChannel = Boolean(bindingId || botName) || isCustomChannel(channel);
    const resolvedChannel = channel || (bindingId ? "plugin" : "default");
    const channelDisplay = resolvedChannel.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const label = isPluginChannel ? botName || channelDisplay || "通道插件" : "";
    const sidebarLabel = isPluginChannel
      ? botName
        ? botName.length > 16
          ? `${botName.slice(0, 15)}…`
          : botName
        : channelDisplay || "通道"
      : "";
    const title = isPluginChannel
      ? [`通道: ${resolvedChannel}`, botName ? `机器人: ${botName}` : "", bindingId ? `bindingId: ${bindingId}` : ""]
          .filter(Boolean)
          .join(" · ")
      : "";
    return { isPluginChannel, channel: resolvedChannel, bindingId, botName, label, sidebarLabel, title };
  }

  function evaluateAutoReplyStatusReload({
    prevConnected = false,
    prevPrimaryChannelId = "",
    nextStatus = null,
    autoReplyChats = [],
  } = {}) {
    const nextConnected = Boolean(nextStatus?.connected);
    const nextPrimaryChannelId = String(nextStatus?.primaryChannelId || "").trim();
    const prevPrimary = String(prevPrimaryChannelId || "").trim();
    const becameConnected = !prevConnected && nextConnected;
    const primaryBecameReady = !prevPrimary && Boolean(nextPrimaryChannelId);
    const primaryChanged = prevPrimary !== nextPrimaryChannelId;
    const chats = Array.isArray(autoReplyChats) ? autoReplyChats : [];
    const hasBareTitle = chats.some((c) => {
      if (!c || !c.sessionId) return false;
      const title = String(c.sessionTitle || "").trim();
      return !title || title === c.sessionId;
    });
    return {
      nextConnected,
      nextPrimaryChannelId,
      primaryChanged,
      shouldReload: Boolean((becameConnected || primaryBecameReady) && hasBareTitle),
      shouldRefreshSidebar: Boolean(primaryChanged && chats.length > 0),
    };
  }

  const publicApi = {
    AUTO_REPLY_NOISE_REASONS,
    resolveAutoReplyThreadPreview,
    summarizeAutoReplyEntries,
    mergeAutoReplyChatWithHistoryImpl,
    patchAutoReplyChatsFromAuditEntryImpl,
    resolveAutoReplyChannelMetaImpl,
    evaluateAutoReplyStatusReload,
  };
  if (typeof window !== "undefined") window.WorkbenchAutoReplyHelpers = publicApi;
  if (typeof globalThis !== "undefined") globalThis.WorkbenchAutoReplyHelpers = publicApi;
})();
