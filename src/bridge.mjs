import fs from "node:fs";
import path from "node:path";
import {
  MessageFilter,
  normalizeIncomingMessage,
  isBotSender,
  isMentioningMe,
  isMentioningBot,
  stripLeadingSelfMention,
  matchesTopicPatterns,
  matchesGroupMentionScope,
  shouldFastSkipGroupMentionBeforeTriage,
  hasStrongReviewReference,
  REVIEW_CONTEXT_FOLLOWUP_CUE_RE,
} from "./message-filter.mjs";
import { AgentRunner, extractAutoReplyEscalation } from "./agent-runner.mjs";
import {
  collectPinnedSessionsUpdate,
  evictAuditEntriesToCap,
  selectAuditItemsToKeep,
  setLruSessionTitle,
  shouldRecordSelfHumanMessage,
} from "./autoreply-state.mjs";

const DEFAULT_FAST_MODEL = "gemini-2.5-flash";

/**
 * Convert Markdown-formatted text into clean plain text suitable for channels
 * that do not render Markdown syntax.
 */
export function formatTextForPlainChannel(text) {
  const raw = String(text ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) return "";

  const placeholders = [];
  const stash = (value) => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `\u0000WBPH${idx}\u0000`;
  };

  // 1. Protect fenced code blocks (strip triple-backtick fences, keep inner code verbatim)
  let s = raw.replace(/```[^\n`]*\n([\s\S]*?)```/g, (_m, code) => {
    const trimmedCode = String(code).replace(/\n+$/, "");
    return `\n${stash(trimmedCode)}\n`;
  });

  // 2. Protect inline code (strip backticks, preserve identifiers like single_choice / a*b)
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => stash(code));

  // 3. Images & Markdown links -> clean readable text with bare clickable URL
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt, url) => (alt.trim() ? `${alt.trim()}: ${url}` : url));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, url) => {
    const cleanLabel = label.trim();
    const cleanUrl = url.trim();
    if (!cleanLabel || cleanLabel === cleanUrl) return cleanUrl;
    return `${cleanLabel}: ${cleanUrl}`;
  });

  // 4. Process line-oriented Markdown constructs (headings, HR, blockquotes, tables, bullets)
  const lines = s.split("\n");
  const outLines = [];
  for (const line of lines) {
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line)) {
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      outLines.push("");
      continue;
    }
    const headingMatch = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      outLines.push(`【${headingMatch[1].trim()}】`);
      continue;
    }
    if (/^\s*\|.+\|\s*$/.test(line)) {
      const cells = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim());
      outLines.push(cells.join(" | "));
      continue;
    }
    let cur = line.replace(/^\s*(?:>\s?)+/, "｜ ");
    cur = cur.replace(/^(\s*)[*-]\s+/, "$1• ");
    outLines.push(cur);
  }
  s = outLines.join("\n");

  // 5. Inline emphasis & strikethrough
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])__([^_\n]+?)__(?![A-Za-z0-9_])/g, "$1");
  s = s.replace(/~~([^~\n]+?)~~/g, "$1");
  s = s.replace(/(?<!\*)\*(?!\s)([^*\n]+?)(?<!\s)\*(?!\*)/g, "$1");
  s = s.replace(/(?<![A-Za-z0-9_])_(?!\s)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g, "$1");

  // 6. Restore stashed code contents
  s = s.replace(/\u0000WBPH(\d+)\u0000/g, (_m, idx) => placeholders[Number(idx)] ?? "");

  return s.replace(/\n{3,}/g, "\n\n").trim();
}

export function splitReplyChunks(text, maxChars = 3500) {
  const str = String(text ?? "").trim();
  if (!str) return [];
  if (maxChars <= 0 || str.length <= maxChars) return [str];

  const chunks = [];
  let rest = str;
  while (rest.length > maxChars) {
    let splitAt = rest.lastIndexOf("\n\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.25)) {
      splitAt = rest.lastIndexOf("\n", maxChars);
    }
    if (splitAt < Math.floor(maxChars * 0.3)) {
      splitAt = maxChars;
    }
    chunks.push(rest.slice(0, splitAt).trim());
    rest = rest.slice(splitAt).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

function extractMentionUid(m) {
  if (!m || typeof m !== "object") return "";
  for (const key of ["uid", "targetId", "userId", "accountId", "id"]) {
    if (m[key] !== undefined && m[key] !== null && String(m[key]).trim() !== "") {
      return String(m[key]).trim();
    }
  }
  for (const [key, val] of Object.entries(m)) {
    if (/userid$/i.test(key) && val !== undefined && val !== null && String(val).trim() !== "") {
      return String(val).trim();
    }
  }
  return "";
}

export function buildMentionPayload(text, rawMentions = []) {
  const baseText = String(text ?? "");
  const normalized = [];
  const seenUid = new Set();
  for (const m of Array.isArray(rawMentions) ? rawMentions : []) {
    if (!m || typeof m !== "object") continue;
    const uid = extractMentionUid(m);
    const name = String(m.name || m.displayName || m.raw || "").replace(/^@+/, "").trim();
    if (!uid && !name) continue;
    const key = uid || name.toLowerCase();
    if (seenUid.has(key)) continue;
    seenUid.add(key);
    normalized.push({ uid, name: name || uid });
  }
  if (normalized.length === 0) {
    return { text: baseText, mentions: [] };
  }

  const missingPrefixes = [];
  for (const m of normalized) {
    const token = `@${m.name}`;
    if (!baseText.includes(token)) {
      missingPrefixes.push(token);
    }
  }
  const finalText = missingPrefixes.length
    ? `${missingPrefixes.join(" ")}${baseText ? ` ${baseText}` : ""}`
    : baseText;

  const resolved = [];
  let searchFrom = 0;
  for (const m of normalized) {
    if (!m.uid) continue;
    const token = `@${m.name}`;
    let idx = finalText.indexOf(token, searchFrom);
    if (idx < 0) idx = finalText.indexOf(token);
    if (idx >= 0) {
      resolved.push({
        uid: m.uid,
        name: m.name,
        startIndex: idx,
        length: token.length,
      });
      searchFrom = idx + token.length;
    }
  }
  resolved.sort((a, b) => a.startIndex - b.startIndex);
  const nonOverlapping = [];
  let cursor = 0;
  for (const m of resolved) {
    if (m.startIndex < cursor) continue;
    nonOverlapping.push(m);
    cursor = m.startIndex + m.length;
  }
  return { text: finalText, mentions: nonOverlapping };
}

const HEX_12_RE = /^[a-f0-9]{12}$/;
const ASCII_USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function escapeRegexLiteral(str) {
  return String(str ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isAsciiUsername(raw) {
  const s = String(raw ?? "").replace(/^@+/, "").trim();
  if (!s || /^\d+$/.test(s)) return false;
  return ASCII_USERNAME_RE.test(s);
}

function normalizeQuestionId(raw) {
  return String(raw ?? "").trim().replace(/^#/, "").toLowerCase();
}

export function mergeInboundSource(parsedSource, messageSource) {
  const p = parsedSource && typeof parsedSource === "object" && !Array.isArray(parsedSource) ? parsedSource : null;
  const m = messageSource && typeof messageSource === "object" && !Array.isArray(messageSource) ? messageSource : null;
  if (!p && !m) return null;
  const merged = { ...(p || {}) };
  if (m) {
    for (const [k, v] of Object.entries(m)) {
      if (v === undefined || v === null) continue;
      if (typeof v === "string" && v.trim() === "") continue;
      if (k === "loopCount" && v === 0 && Number(merged[k]) > 0) continue;
      merged[k] = v;
    }
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

export function extractReplyableQuestionId(source) {
  if (!source || typeof source !== "object") return "";
  const direction = String(source.direction || "").trim().toLowerCase();
  if (direction === "answer") return "";
  const qid = normalizeQuestionId(source.questionId);
  if (!qid) return "";
  if (source.kind === "bot" && direction === "ask") return qid;
  if (HEX_12_RE.test(qid)) return qid;
  return "";
}

function isBindingAdapterObj(adapter, bindingId = "") {
  return Boolean(
    bindingId ||
      typeof adapter?.findBindingBySessionId === "function" ||
      typeof adapter?.replyPeerQuestion === "function",
  );
}

function isMentionMatchingPeerTarget(mention, { peerSenderId = "", peerSenderName = "" } = {}) {
  if (!mention || typeof mention !== "object") return false;
  const uid = extractMentionUid(mention);
  const name = String(mention.name || mention.displayName || mention.raw || "").replace(/^@+/, "").trim();
  const hasPeerIdentity = Boolean(peerSenderId || peerSenderName);
  if (peerSenderId && uid && uid === peerSenderId) return true;
  if (peerSenderName && name && name.toLowerCase() === peerSenderName.toLowerCase()) return true;
  if (mention.isPeerBot === true) return true;
  if (!hasPeerIdentity && uid && /^bot:/i.test(uid)) return true;
  return false;
}

function hasMentionToken(text, token) {
  if (!token) return false;
  const re = new RegExp(`(^|[^A-Za-z0-9._-])@${escapeRegexLiteral(token)}(?![A-Za-z0-9._-])`);
  return re.test(text);
}

function buildBindingMentionPayload(text, rawMentions = [], { stripLeadingMentions = [] } = {}) {
  let workingText = String(text ?? "");
  const normalized = [];
  const seenKey = new Set();

  for (const m of Array.isArray(rawMentions) ? rawMentions : []) {
    if (!m || typeof m !== "object") continue;
    const uid = extractMentionUid(m);
    const origName = String(m.name || m.displayName || m.raw || "").replace(/^@+/, "").trim();
    const rawUsername = String(m.username || "").replace(/^@+/, "").trim();
    const username = rawUsername && isAsciiUsername(rawUsername) ? rawUsername : "";
    const token = username || origName || uid;
    if (!token) continue;
    const key = uid || token.toLowerCase();
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    normalized.push({ uid, token, origName, username });
  }

  // Strip redundant leading @peerBot mentions when replying via /calls (only if body remains non-empty)
  const stripTokens = [];
  for (const m of Array.isArray(stripLeadingMentions) ? stripLeadingMentions : []) {
    if (!m || typeof m !== "object") continue;
    for (const candidate of [m.name, m.displayName, m.username, m.raw]) {
      const clean = String(candidate || "").replace(/^@+/, "").trim();
      if (clean && !stripTokens.includes(clean)) stripTokens.push(clean);
    }
  }
  if (stripTokens.length > 0) {
    let stripped = workingText;
    let changed = true;
    while (changed) {
      changed = false;
      for (const tok of stripTokens) {
        const leadRe = new RegExp(`^@${escapeRegexLiteral(tok)}(?=\\s|$)\\s*`);
        if (leadRe.test(stripped)) {
          const next = stripped.replace(leadRe, "");
          if (next.trim()) {
            stripped = next;
            changed = true;
          }
        }
      }
    }
    workingText = stripped;
  }

  if (normalized.length === 0) {
    return { text: workingText, mentions: [] };
  }

  // Rewrite leading "@DisplayName " to "@username " when username is available so binding servers convert it
  for (const m of normalized) {
    if (!m.username || !m.origName || m.origName.toLowerCase() === m.token.toLowerCase()) continue;
    const leadDisplayRe = new RegExp(`^@${escapeRegexLiteral(m.origName)}(?=\\s|$)`);
    if (leadDisplayRe.test(workingText) && !hasMentionToken(workingText, m.token)) {
      workingText = workingText.replace(leadDisplayRe, `@${m.token}`);
    }
  }

  const missingPrefixes = [];
  for (const m of normalized) {
    if (!hasMentionToken(workingText, m.token)) {
      missingPrefixes.push(`@${m.token}`);
    }
  }
  const finalText = missingPrefixes.length
    ? `${missingPrefixes.join(" ")}${workingText ? ` ${workingText}` : ""}`
    : workingText;

  const resolved = [];
  let searchFrom = 0;
  for (const m of normalized) {
    const atToken = `@${m.token}`;
    let idx = finalText.indexOf(atToken, searchFrom);
    if (idx < 0) idx = finalText.indexOf(atToken);
    if (idx >= 0) {
      resolved.push({
        uid: m.uid,
        name: m.token,
        ...(m.username ? { username: m.username } : {}),
        ...(m.origName && m.origName !== m.token ? { displayName: m.origName } : {}),
        startIndex: idx,
        length: atToken.length,
      });
      searchFrom = idx + atToken.length;
    }
  }
  resolved.sort((a, b) => a.startIndex - b.startIndex);
  const nonOverlapping = [];
  let cursor = 0;
  for (const m of resolved) {
    if (m.startIndex < cursor) continue;
    nonOverlapping.push(m);
    cursor = m.startIndex + m.length;
  }
  return { text: finalText, mentions: nonOverlapping };
}

function isAdapterConnected(adapter) {
  if (!adapter || typeof adapter !== "object") return false;
  if (typeof adapter.isConnected === "function") return Boolean(adapter.isConnected());
  if (typeof adapter.isRunning === "function") return Boolean(adapter.isRunning());
  const st = typeof adapter.getStatus === "function" ? adapter.getStatus() : null;
  if (st && typeof st === "object") {
    if (typeof st.connected === "boolean") return st.connected;
    if (typeof st.running === "boolean") return st.running;
  }
  if (adapter.client && typeof adapter.client.isConnected === "function") {
    return Boolean(adapter.client.isConnected());
  }
  return Boolean(adapter.transport?.connected);
}

function invokeGatewayMessageHandler(gateway, msg) {
  if (!gateway || typeof gateway !== "object") return null;
  if (typeof gateway.handleChannelMessage === "function") {
    return gateway.handleChannelMessage(msg);
  }
  if (typeof gateway.handleIncomingMessage === "function") {
    return gateway.handleIncomingMessage(msg);
  }
  if (typeof gateway.handleMessage === "function") {
    return gateway.handleMessage(msg);
  }
  const proto = Object.getPrototypeOf(gateway) || {};
  const candidates = [...Object.keys(gateway), ...Object.getOwnPropertyNames(proto)];
  const legacyKey = candidates.find((k) => /^handle[A-Z][a-z]+Message$/.test(k) && typeof gateway[k] === "function");
  if (legacyKey) {
    return gateway[legacyKey](msg);
  }
  return null;
}

export class AgentBridge {
  constructor(config = {}, deps = {}) {
    this.config = config && typeof config === "object" ? config : {};
    this.logger = deps.logger || console;
    this.pluginHost = deps.pluginHost || null;
    this.profile = deps.profile || null;

    this.dryRun = Boolean(this.config.dryRun);
    this.dryRunInvokeAgent = Boolean(this.config.dryRunInvokeAgent);
    this.verbose = Boolean(this.config.verbose);
    this.dumpRawPath = this.config.dumpRawPath || "";
    this.auditLogPath = this.config.auditLogPath || "";
    this.maxAuditEntries = Math.max(50, Number(this.config.maxAuditEntries ?? 300));
    this.replyMarkdown = Boolean(this.config.reply?.markdown ?? false);
    this.quoteReplyInGroup = this.config.reply?.quoteInGroup ?? true;
    this.quoteReplyInDm = this.config.reply?.quoteInDm ?? false;
    this.maxReplyChars = this.config.reply?.maxChars ?? 3500;
    this.replyOnError = Boolean(this.config.reply?.replyOnError ?? false);
    this.reconnect = this.config.reconnect ?? true;

    this._injectedClient = deps.client || null;
    this._customFilter = Boolean(deps.filter);
    this._customAgentRunner = Boolean(deps.agentRunner);

    this.filter = deps.filter || this._createFilter(this.config);
    this.memoryStore = deps.memoryStore || null;
    this.agentRunner = deps.agentRunner || this._createAgentRunner(this.config);
    this.codeReviewGateway = deps.codeReviewGateway || deps.mrReviewManager || deps.mrGateway || null;
    this.collabChatManager = deps.collabChatManager || null;
    this.onAutoReplyEscalate = typeof deps.onAutoReplyEscalate === "function" ? deps.onAutoReplyEscalate : null;
    this.onBotCollabLaunch = typeof deps.onBotCollabLaunch === "function" ? deps.onBotCollabLaunch : null;
    this.getActiveCollabChats = typeof deps.getActiveCollabChats === "function" ? deps.getActiveCollabChats : null;
    this._botTriageChain = Promise.resolve();

    // Dynamic channel adapter registry populated via pluginHost.getChannels() or deps.channels
    this._channelDefs = new Map(); // channelId -> PluginHost channel descriptor
    this._channels = new Map(); // channelId -> mounted adapter instance
    this._channelsByConfigKey = new Map(); // configKey -> mounted adapter instance
    this._channelUnsubscribers = new Map();
    this._channelOffDisconnects = new Map();
    this._channelReconnectTimers = new Map();
    this._channelReconnectDelays = new Map();
    this._channelErrors = new Map();

    this._running = false;
    this._paused = Boolean(this.config.startPaused ?? false);
    this._startedAt = 0;
    this._lastError = "";
    this._inFlight = new Set();

    // Pinned group metadata & rolling recent chat context for fast LLM triage
    this._pinnedGroupIds = new Set();
    this._sessionTitleMap = new Map();
    this._maxSessionTitles = 2000;
    this._pinnedRefreshedAt = 0;
    this._pinnedRefreshTimer = null;
    this._recentGroupMessages = new Map();

    this._auditSeq = 0;
    this._auditEntries = [];
    this._auditMap = new Map();
    this._auditSerializedLines = new Map();
    this._auditDiskLineCount = 0;
    this._auditCompactThreshold = Math.max(this.maxAuditEntries * 2, this.maxAuditEntries + 50);
    this._auditDirEnsured = false;
    this._dumpRawDirEnsured = false;
    this._auditListeners = new Set();
    this._statusListeners = new Set();
    this._sessionTitlesListeners = new Set();
    this._stats = {
      received: 0,
      replied: 0,
      escalated: 0,
      skipped: 0,
      paused: 0,
      errors: 0,
      manualDispatches: 0,
    };

    this._loadAuditHistory();
    this._mountInjectedChannels(deps.channels);
    this._syncPluginChannels(this.config);
  }

  /**
   * Convenience accessor for the primary channel's underlying transport client, if any.
   */
  get client() {
    if (this._injectedClient) return this._injectedClient;
    const primary = this.getPrimaryChannel();
    return primary?.client || primary || null;
  }

  _mountInjectedChannels(injected) {
    if (!injected) return;
    const entries = injected instanceof Map ? [...injected.entries()] : Object.entries(injected);
    for (const [id, adapter] of entries) {
      if (!id || !adapter) continue;
      this._channels.set(id, adapter);
      if (adapter.configKey) {
        this._channelsByConfigKey.set(String(adapter.configKey), adapter);
      }
      this._bindAdapterEvents(id, adapter);
    }
  }

  _createAdapterContext(chDef, cfg = this.config) {
    return {
      config: cfg,
      channelConfig: chDef.configKey ? cfg?.[chDef.configKey] : undefined,
      profile: this.profile,
      isDev: Boolean(this.profile?.isDev),
      logger: this.logger,
      pluginHost: this.pluginHost,
      bridge: this,
      onMessage: (payload) => this._dispatchIncomingFromChannel(chDef.id, payload),
    };
  }

  _bindAdapterEvents(channelId, adapter) {
    if (!adapter || typeof adapter !== "object") return;
    if (typeof adapter.setMessageHandler === "function") {
      adapter.setMessageHandler((payload) => this._dispatchIncomingFromChannel(channelId, payload));
    }
    if (typeof adapter.on === "function") {
      adapter.on("bindings", (bindings) => {
        this._syncBindingTitles(bindings);
      });
      adapter.on("status", () => {
        this._emitStatus();
      });
    }
  }

  _syncPluginChannels(cfg = this.config) {
    if (!this.pluginHost || typeof this.pluginHost.getChannels !== "function") return;
    const defs = this.pluginHost.getChannels() || [];
    for (const chDef of defs) {
      if (!chDef?.id) continue;
      this._channelDefs.set(chDef.id, chDef);
      if (this._channels.has(chDef.id)) continue;

      let enabled = false;
      try {
        enabled = Boolean(chDef.isEnabled?.(cfg));
      } catch (err) {
        this.logger.warn?.(`[bridge] channel "${chDef.id}" isEnabled check failed: ${err?.message || err}`);
        continue;
      }
      if (!enabled) continue;

      try {
        const adapter = chDef.createAdapter(this._createAdapterContext(chDef, cfg));
        if (!adapter) continue;
        this._channels.set(chDef.id, adapter);
        if (chDef.configKey) {
          this._channelsByConfigKey.set(chDef.configKey, adapter);
        }
        this._bindAdapterEvents(chDef.id, adapter);
      } catch (err) {
        this._channelErrors.set(chDef.id, err?.message || String(err));
        this.logger.error?.(`[bridge] failed to instantiate channel "${chDef.id}": ${err?.message || err}`);
      }
    }
  }

  /**
   * Ensure a registered plugin channel is instantiated (even if initially disabled in config),
   * useful for on-demand discovery or manual start routes.
   */
  ensureChannel(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return null;
    if (this._channels.has(cleanId)) return this._channels.get(cleanId);
    const chDef = this._channelDefs.get(cleanId);
    if (!chDef) return null;
    const adapter = chDef.createAdapter(this._createAdapterContext(chDef, this.config));
    if (!adapter) return null;
    this._channels.set(cleanId, adapter);
    if (chDef.configKey) {
      this._channelsByConfigKey.set(chDef.configKey, adapter);
    }
    this._bindAdapterEvents(cleanId, adapter);
    return adapter;
  }

  getChannel(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return null;
    return this._channels.get(cleanId) || this._channelsByConfigKey.get(cleanId) || null;
  }

  getChannelByConfigKey(key) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey) return null;
    return this._channelsByConfigKey.get(cleanKey) || null;
  }

  getPrimaryChannel() {
    const cdpChannel = this._channelsByConfigKey.get("cdp");
    if (cdpChannel) return cdpChannel;
    for (const adapter of this._channels.values()) {
      if (typeof adapter?.getSessions === "function" || typeof adapter?.replyMessage === "function") {
        return adapter;
      }
    }
    for (const adapter of this._channels.values()) {
      return adapter;
    }
    return this._injectedClient || null;
  }

  getChannelsMap() {
    return new Map(this._channels);
  }

  getChannelStatus(id) {
    const adapter = this.getChannel(id);
    if (!adapter) return null;
    if (typeof adapter.getStatus === "function") {
      try {
        return adapter.getStatus();
      } catch (err) {
        return { id, connected: false, running: false, error: err?.message || String(err) };
      }
    }
    return {
      id,
      connected: isAdapterConnected(adapter),
      running: Boolean(adapter.isRunning?.() ?? isAdapterConnected(adapter)),
      error: this._channelErrors.get(id) || "",
    };
  }

  setCodeReviewGateway(gateway) {
    this.codeReviewGateway = gateway || null;
  }

  setMrReviewManager(manager) {
    this.setCodeReviewGateway(manager);
  }

  setMrGateway(gateway) {
    this.setCodeReviewGateway(gateway);
  }

  setCollabChatManager(manager) {
    this.collabChatManager = manager || null;
  }

  setAutoReplyEscalator(fn) {
    this.onAutoReplyEscalate = typeof fn === "function" ? fn : null;
  }

  setBotCollabLauncher(fn) {
    this.onBotCollabLaunch = typeof fn === "function" ? fn : null;
  }

  setActiveCollabChatsProvider(fn) {
    this.getActiveCollabChats = typeof fn === "function" ? fn : null;
  }

  _setSessionTitle(sessionId, title) {
    const res = setLruSessionTitle(this._sessionTitleMap, sessionId, title, this._maxSessionTitles);
    if (!res.sid || !res.title) return false;
    const runnerChanged = Boolean(this.agentRunner?.setSessionTitle?.(res.sid, res.title));
    return res.changed || runnerChanged;
  }
  setSessionTitle(sessionId, title) { return this._setSessionTitle(sessionId, title); }
  onSessionTitlesUpdated(listener) {
    this._sessionTitlesListeners.add(listener);
    return () => this._sessionTitlesListeners.delete(listener);
  }
  _emitSessionTitlesUpdated(changedEntries) {
    if (!Array.isArray(changedEntries) || changedEntries.length === 0) return;
    for (const fn of this._sessionTitlesListeners) { try { fn({ count: changedEntries.length, entries: changedEntries }); } catch {} }
  }

  _syncBindingTitles(bindings = []) {
    for (const b of Array.isArray(bindings) ? bindings : []) {
      if (b?.groupId && b?.groupName) {
        this._setSessionTitle(`4_${b.groupId}`, b.groupName);
      } else if (b?.sessionId && b?.title) {
        this._setSessionTitle(b.sessionId, b.title);
      }
    }
  }

  _createFilter(cfg) {
    return new MessageFilter({
      pluginHost: this.pluginHost,
      allowedSessions: cfg.allowedSessions || [],
      allowAllSessions: cfg.allowAllSessions,
      allowSelfChat: cfg.allowSelfChat ?? false,
      groupOnlyMrReview: cfg.groupOnlyMrReview ?? true,
      ignoreBotSenders: cfg.ignoreBotSenders ?? true,
      botNamePatterns: cfg.botNamePatterns,
      topicFilter: cfg.topicFilter,
      pinnedGroupTriage: cfg.pinnedGroupTriage,
      botMessageTriage: cfg.botMessageTriage,
      humanMessageGuard: cfg.humanMessageGuard,
      myUserId: cfg.account?.myUserId || "",
      myUserName: cfg.account?.myUserName || "",
      myDisplayName: cfg.account?.myDisplayName || "",
      triggerOnMentionAll: cfg.triggerOnMentionAll ?? false,
      ignoreOlderThanMs: cfg.ignoreOlderThanMs ?? 15000,
    });
  }

  _createAgentRunner(cfg) {
    return new AgentRunner({
      ...(cfg.agent || {}),
      config: cfg,
      account: cfg.account || {},
      pluginHost: this.pluginHost,
      conversationRouting: cfg.conversationRouting || {},
      pinnedGroupTriage: cfg.pinnedGroupTriage || {},
      botMessageTriage: cfg.botMessageTriage || {},
      memoryStore: this.memoryStore,
      memoryConfig: cfg.memory || {},
      stateFile: cfg.stateFile,
      logger: this.logger,
    });
  }

  isPinnedGroup(sessionId) {
    if (!sessionId) return false;
    return this._pinnedGroupIds.has(String(sessionId));
  }

  getPinnedGroups() {
    return [...this._pinnedGroupIds].map((id) => ({
      id,
      title: this._sessionTitleMap.get(id) || id,
    }));
  }

  getSessionTitle(sessionId) {
    return this._sessionTitleMap.get(String(sessionId || "")) || "";
  }

  async refreshPinnedSessions() {
    const primary = this.getPrimaryChannel();
    if (!primary || typeof primary.getSessions !== "function") return [];
    try {
      if (!isAdapterConnected(primary)) return [];
      const list = await primary.getSessions(0);
      if (!Array.isArray(list)) return [];
      const { nextPinned, changedEntries } = collectPinnedSessionsUpdate({
        list,
        extraPinnedGroups: this.config.pinnedGroupTriage?.extraPinnedGroups,
        setSessionTitle: (sid, title) => this._setSessionTitle(sid, title),
      });
      this._pinnedGroupIds = nextPinned;
      this._pinnedRefreshedAt = Date.now();
      this._emitSessionTitlesUpdated(changedEntries);
      return this.getPinnedGroups();
    } catch (err) {
      this.logger.warn?.(`[bridge] failed to refresh pinned groups: ${err.message}`);
      return [];
    }
  }

  _recordRecentGroupMessage(msg) {
    if (!msg || !msg.sessionId || msg.isSystemMessage || !msg.text) return;
    if (msg.chatType !== "group" && msg.chatType !== "dm") return;
    const now = Date.now();
    if (
      this.filter?.ignoreOlderThanMs >= 0 &&
      msg.timestampMs > 0 &&
      msg.timestampMs < this.filter.startedAt - this.filter.ignoreOlderThanMs
    ) {
      return;
    }
    let list = this._recentGroupMessages.get(msg.sessionId);
    if (list) {
      this._recentGroupMessages.delete(msg.sessionId);
      this._recentGroupMessages.set(msg.sessionId, list);
    } else {
      list = [];
      this._recentGroupMessages.set(msg.sessionId, list);
      if (this._recentGroupMessages.size > 100) {
        const oldestKey = this._recentGroupMessages.keys().next().value;
        if (oldestKey) this._recentGroupMessages.delete(oldestKey);
      }
    }
    if (msg.msgId && list.some((x) => x.msgId === msg.msgId)) return;
    list.push({
      msgId: msg.msgId || "",
      ts: msg.timestampMs || now,
      senderName: msg.senderName || "unknown",
      senderId: msg.senderId || "",
      text: String(msg.text || "").slice(0, 240),
      isFromMe: Boolean(msg.isSendByMe),
    });
    if (list.length > 12) list.splice(0, list.length - 12);
  }

  _getRecentGroupContext(sessionId, { excludeMsgId = "", limit = 6, maxAgeMs = 15 * 60 * 1000 } = {}) {
    const list = this._recentGroupMessages.get(sessionId);
    if (!list || list.length === 0 || limit <= 0) return [];
    const cutoff = Date.now() - maxAgeMs;
    return list
      .filter((m) => (!excludeMsgId || m.msgId !== excludeMsgId) && m.ts >= cutoff)
      .slice(-limit);
  }

  _loadAuditHistory() {
    if (!this.auditLogPath) return;
    try {
      if (!fs.existsSync(this.auditLogPath)) return;
      const raw = fs.readFileSync(this.auditLogPath, "utf8");
      const lines = raw.split(/\r?\n/);
      const parsed = [];
      let totalNonEmpty = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        totalNonEmpty++;
        try { const entry = JSON.parse(line); if (entry?.id) parsed.push({ entry, line }); } catch {}
      }
      const dedupMap = new Map();
      for (const item of parsed) {
        if (dedupMap.has(item.entry.id)) dedupMap.delete(item.entry.id);
        dedupMap.set(item.entry.id, item);
      }
      const recent = selectAuditItemsToKeep([...dedupMap.values()], this.maxAuditEntries, this, (item) => item.entry);
      for (const { entry, line } of recent) {
        this._auditEntries.push(entry);
        this._auditMap.set(entry.id, entry);
        this._auditSerializedLines.set(entry.id, line);
      }
      this._auditDiskLineCount = totalNonEmpty;
    } catch {
      // Ignore load error
    }
  }

  _ensureAuditDir() {
    if (this._auditDirEnsured || !this.auditLogPath) return;
    fs.mkdirSync(path.dirname(this.auditLogPath), { recursive: true });
    this._auditDirEnsured = true;
  }

  _persistAuditSnapshot() {
    if (!this.auditLogPath) return;
    try {
      this._ensureAuditDir();
      const tmp = `${this.auditLogPath}.tmp`;
      const parts = new Array(this._auditEntries.length);
      for (let i = 0; i < this._auditEntries.length; i++) {
        const e = this._auditEntries[i];
        let line = this._auditSerializedLines.get(e.id);
        if (!line) {
          line = JSON.stringify(e);
          this._auditSerializedLines.set(e.id, line);
        }
        parts[i] = line;
      }
      const body = parts.length ? `${parts.join("\n")}\n` : "";
      fs.writeFileSync(tmp, body, "utf8");
      fs.renameSync(tmp, this.auditLogPath);
      this._auditDiskLineCount = this._auditEntries.length;
    } catch (err) {
      this.logger.warn?.(`[bridge] failed to persist audit log: ${err.message}`);
    }
  }

  _appendAuditEntryToDisk(entry) {
    const line = JSON.stringify(entry);
    this._auditSerializedLines.set(entry.id, line);
    if (!this.auditLogPath) return;
    if (this._auditDiskLineCount >= this._auditCompactThreshold) {
      this._persistAuditSnapshot();
      return;
    }
    try {
      this._ensureAuditDir();
      fs.appendFileSync(this.auditLogPath, `${line}\n`, "utf8");
      this._auditDiskLineCount++;
    } catch (err) {
      this.logger.warn?.(`[bridge] failed to append audit log: ${err.message}`);
    }
  }

  onAuditEvent(listener) {
    this._auditListeners.add(listener);
    return () => this._auditListeners.delete(listener);
  }

  onStatusChange(listener) {
    this._statusListeners.add(listener);
    return () => this._statusListeners.delete(listener);
  }

  _emitAudit(eventType, entry) {
    for (const fn of this._auditListeners) {
      try {
        fn({ type: eventType, entry });
      } catch {
        // Ignore listener error
      }
    }
  }

  _emitStatus() {
    const status = this.getStatus();
    for (const fn of this._statusListeners) {
      try {
        fn(status);
      } catch {
        // Ignore listener error
      }
    }
  }

  _recordAuditEntry(entry) {
    this._auditEntries.push(entry);
    this._auditMap.set(entry.id, entry);
    const removedList = evictAuditEntriesToCap(this._auditEntries, this.maxAuditEntries, this);
    let evictedSelf = false;
    for (const removed of removedList) {
      if (removed.id === entry.id) evictedSelf = true;
      this._auditMap.delete(removed.id);
      this._auditSerializedLines.delete(removed.id);
    }
    if (!evictedSelf) {
      this._appendAuditEntryToDisk(entry);
      this._emitAudit("created", entry);
    }
    return entry;
  }

  _updateAuditEntry(entry, patch) {
    Object.assign(entry, patch, { updatedAt: Date.now() });
    if (this._auditMap.has(entry.id)) {
      this._auditSerializedLines.set(entry.id, JSON.stringify(entry));
      this._persistAuditSnapshot();
    }
    this._emitAudit("updated", entry);
    return entry;
  }

  getAuditEntries({ limit = 200, status = "", sessionId = "", search = "" } = {}) {
    let list = [...this._auditEntries].reverse();
    if (status && status !== "all") {
      list = list.filter((e) => e.status === status || e.reason === status);
    }
    if (sessionId) {
      list = list.filter((e) => e.sessionId === sessionId);
    }
    if (search) {
      const q = search.toLowerCase();
      list = list.filter(
        (e) =>
          (e.text || "").toLowerCase().includes(q) ||
          (e.senderName || "").toLowerCase().includes(q) ||
          (e.sessionId || "").toLowerCase().includes(q) ||
          (e.reason || "").toLowerCase().includes(q) ||
          (e.replyText || "").toLowerCase().includes(q),
      );
    }
    return list.slice(0, limit);
  }

  getAuditEntryById(id) {
    return this._auditMap.get(id) || null;
  }

  clearAuditEntries() {
    this._auditEntries = [];
    this._auditMap.clear();
    this._auditSerializedLines.clear();
    this._auditDiskLineCount = 0;
    this._persistAuditSnapshot();
    this._emitAudit("cleared", null);
  }

  isPaused() {
    return this._paused;
  }

  pause() {
    if (this._paused) return;
    this._paused = true;
    this.logger.log?.("[bridge] auto-reply PAUSED (still listening and auditing messages)");
    this._emitStatus();
  }

  resume() {
    if (!this._paused) return;
    this._paused = false;
    for (const adapter of this._channels.values()) {
      try {
        adapter?.clearPausedSeen?.();
      } catch {
        // Ignore adapter hook error
      }
    }
    this.logger.log?.("[bridge] auto-reply RESUMED");
    this._emitStatus();
  }

  getStatus() {
    const channelStatuses = {};
    let anyConnected = false;
    for (const [id] of this._channels.entries()) {
      const st = this.getChannelStatus(id);
      channelStatuses[id] = st;
      if (st?.connected || st?.running) anyConnected = true;
    }
    const primary = this.getPrimaryChannel();
    const primaryConnected = isAdapterConnected(primary);
    const connected = primary ? primaryConnected : anyConnected;

    return {
      running: this._running,
      paused: this._paused,
      connected,
      localOnly: this._channels.size === 0 && !this._injectedClient,
      transportMode: primary?.client?.activeMode || primary?.config?.transport || (this._channels.size === 0 ? "local" : "plugin"),
      startedAt: this._startedAt,
      lastError: this._lastError,
      dryRun: this.dryRun,
      activeChannels: [...this._channels.keys()],
      channels: channelStatuses,
      account: {
        myUserId: this.filter?.myUserId || "",
        myUserName: this.filter?.myUserName || "",
        myDisplayName: this.filter?.myDisplayName || "",
      },
      stats: { ...this._stats },
      agent: this.agentRunner?.getStatus?.() || null,
      configSummary: {
        allowAllSessions: Boolean(this.config.allowAllSessions),
        allowedSessions: Array.isArray(this.config.allowedSessions) ? this.config.allowedSessions : [],
        allowSelfChat: Boolean(this.config.allowSelfChat),
        groupOnlyMrReview: this.config.groupOnlyMrReview ?? true,
        ignoreBotSenders: this.config.ignoreBotSenders ?? true,
        topicFilterEnabled: Boolean(this.config.topicFilter?.enabled),
        pinnedGroupTriageEnabled: Boolean(this.config.pinnedGroupTriage?.enabled),
        dmTriageEnabled:
          this.config.pinnedGroupTriage?.includeDm !== undefined
            ? Boolean(this.config.pinnedGroupTriage.includeDm)
            : Boolean(this.config.pinnedGroupTriage?.enabled),
        pinnedGroupTriageModel:
          this.config.pinnedGroupTriage?.model || this.config.conversationRouting?.routerModel || DEFAULT_FAST_MODEL,
        botTriageEnabled:
          (this.config.ignoreBotSenders ?? true) &&
          (this.config.botMessageTriage?.enabled !== undefined
            ? Boolean(this.config.botMessageTriage.enabled)
            : Boolean(this.config.pinnedGroupTriage?.enabled)),
        botTriageModel:
          this.config.botMessageTriage?.model ||
          this.config.pinnedGroupTriage?.model ||
          this.config.conversationRouting?.routerModel ||
          DEFAULT_FAST_MODEL,
        botTriageAutoReplyOnComplete: Boolean(this.config.botMessageTriage?.autoReplyOnComplete ?? false),
        pinnedGroupCount: this._pinnedGroupIds.size,
        pinnedGroups: this.getPinnedGroups(),
        humanGuardEnabled: this.config.humanMessageGuard?.enabled ?? true,
      },
    };
  }

  async reloadConfig(newConfig) {
    const prevAccount = {
      userId: this.filter?.myUserId || "",
      userName: this.filter?.myUserName || "",
      displayName: this.filter?.myDisplayName || "",
    };
    const prevAgentSig = JSON.stringify({
      agent: this.config.agent || {},
      conversationRouting: this.config.conversationRouting || {},
      pinnedGroupTriage: this.config.pinnedGroupTriage || {},
      botMessageTriage: this.config.botMessageTriage || {},
      stateFile: this.config.stateFile || "",
    });
    const nextAgentSig = JSON.stringify({
      agent: newConfig.agent || {},
      conversationRouting: newConfig.conversationRouting || {},
      pinnedGroupTriage: newConfig.pinnedGroupTriage || {},
      botMessageTriage: newConfig.botMessageTriage || {},
      stateFile: newConfig.stateFile || "",
    });

    const prevDryRun = this.dryRun;

    this.config = newConfig;
    this.dryRun = Boolean(newConfig.dryRun);
    this.dryRunInvokeAgent = Boolean(newConfig.dryRunInvokeAgent);
    this.verbose = Boolean(newConfig.verbose);
    const nextDumpRawPath = newConfig.dumpRawPath || "";
    if (nextDumpRawPath !== this.dumpRawPath) {
      this._dumpRawDirEnsured = false;
    }
    this.dumpRawPath = nextDumpRawPath;
    this.replyMarkdown = Boolean(newConfig.reply?.markdown ?? false);
    this.quoteReplyInGroup = newConfig.reply?.quoteInGroup ?? true;
    this.quoteReplyInDm = newConfig.reply?.quoteInDm ?? false;
    this.maxReplyChars = newConfig.reply?.maxChars ?? 3500;
    this.replyOnError = Boolean(newConfig.reply?.replyOnError ?? false);

    if (prevDryRun && !this.dryRun) {
      for (const adapter of this._channels.values()) {
        try {
          adapter?.clearDryRunSeen?.();
        } catch {
          // Ignore hook error
        }
      }
    }

    if (!this._customFilter) {
      const nextFilter = this._createFilter(newConfig);
      if (!nextFilter.myUserId && prevAccount.userId) {
        nextFilter.setAccountInfo(prevAccount);
      }
      nextFilter.seenIds = this.filter.seenIds;
      nextFilter.ownSentIds = this.filter.ownSentIds;
      nextFilter.ownSentFingerprints = this.filter.ownSentFingerprints;
      nextFilter.startedAt = this.filter.startedAt;
      this.filter = nextFilter;
    }

    if (!this._customAgentRunner && prevAgentSig !== nextAgentSig) {
      this.agentRunner?.close?.();
      this.agentRunner = this._createAgentRunner(newConfig);
      if (this._running && (!this.dryRun || this.dryRunInvokeAgent)) {
        this.agentRunner.prewarm?.();
      }
    }

    // Reconcile dynamic plugin channels
    const prevChannels = new Set(this._channels.keys());
    this._syncPluginChannels(newConfig);

    for (const [id, chDef] of this._channelDefs.entries()) {
      const adapter = this._channels.get(id);
      if (!adapter) continue;
      let enabled = true;
      try {
        enabled = Boolean(chDef.isEnabled?.(newConfig));
      } catch {
        enabled = false;
      }
      const slice = chDef.configKey ? newConfig?.[chDef.configKey] || {} : newConfig;
      const normalizedSlice =
        typeof chDef.normalizeConfig === "function" ? chDef.normalizeConfig(slice, newConfig) : slice;

      if (typeof adapter.reloadConfig === "function") {
        await adapter.reloadConfig(normalizedSlice);
      } else if (typeof adapter.updateConfig === "function") {
        adapter.updateConfig(normalizedSlice);
      }

      if (!enabled && isAdapterConnected(adapter)) {
        await this._stopSingleChannel(id, adapter);
      } else if (enabled && !prevChannels.has(id) && this._running && !this._paused) {
        await this._startSingleChannel(id, adapter);
      }
    }

    this.logger.log?.("[bridge] configuration hot-reloaded");
    this._emitStatus();
    return this.getStatus();
  }

  _dumpRawMessage(rawMsg) {
    if (!this.dumpRawPath) return;
    const dumpPath = this.dumpRawPath;
    let payload;
    try {
      payload = JSON.stringify({ receivedAt: new Date().toISOString(), raw: rawMsg }) + "\n";
    } catch {
      return;
    }
    const ensureDir = this._dumpRawDirEnsured
      ? Promise.resolve()
      : fs.promises.mkdir(path.dirname(dumpPath), { recursive: true }).then(() => {
          if (this.dumpRawPath === dumpPath) this._dumpRawDirEnsured = true;
        });
    ensureDir
      .then(() => fs.promises.appendFile(dumpPath, payload, "utf8"))
      .catch((err) => {
        this.logger.warn?.(`[bridge] failed to dump raw message: ${err.message}`);
      });
  }

  _shouldHydrateEnvelope(envelope) {
    if (!envelope || typeof envelope !== "object") return true;
    const seen = this.filter?.seenIds;
    if (seen) {
      const seqId = envelope.seqId !== undefined && envelope.seqId !== null ? String(envelope.seqId) : "";
      const clientSeqId =
        envelope.clientSeqId !== undefined && envelope.clientSeqId !== null ? String(envelope.clientSeqId) : "";
      if ((seqId && seen.has(seqId)) || (clientSeqId && seen.has(clientSeqId))) {
        return false;
      }
    }
    return true;
  }

  _dispatchIncomingFromChannel(channelId, payload) {
    const task = this.handleChannelMessage(channelId, payload).catch((err) => {
      this.logger.error?.(`[bridge] unhandled error processing channel "${channelId}" message: ${err.message}`);
    });
    this._inFlight.add(task);
    task.finally(() => this._inFlight.delete(task));
    return task;
  }

  _scheduleChannelReconnect(channelId, adapter, reason) {
    if (!this._running || !this.reconnect) return;
    if (this._channelReconnectTimers.has(channelId)) return;
    this._channelErrors.set(channelId, String(reason || "disconnected"));
    this._lastError = String(reason || "disconnected");
    this._emitStatus();

    const prevDelay = this._channelReconnectDelays.get(channelId) || 2000;
    this._channelReconnectDelays.set(channelId, Math.min(prevDelay * 2, 15000));
    this.logger.warn?.(
      `[bridge] channel "${channelId}" disconnected (${reason}); reconnecting in ${Math.round(prevDelay / 1000)}s...`,
    );
    const timer = setTimeout(async () => {
      this._channelReconnectTimers.delete(channelId);
      if (!this._running) return;
      try {
        await this._startSingleChannel(channelId, adapter);
      } catch (err) {
        this._scheduleChannelReconnect(channelId, adapter, err?.message || String(err));
      }
    }, prevDelay);
    timer.unref?.();
    this._channelReconnectTimers.set(channelId, timer);
  }

  async _startSingleChannel(channelId, adapter) {
    if (!adapter) return;
    this._channelErrors.delete(channelId);

    if (typeof adapter.onDisconnect === "function" && !this._channelOffDisconnects.has(channelId)) {
      const off = adapter.onDisconnect((err) => {
        this._channelUnsubscribers.delete(channelId);
        this._scheduleChannelReconnect(channelId, adapter, err?.message || "socket closed");
      });
      if (typeof off === "function") {
        this._channelOffDisconnects.set(channelId, off);
      }
    }

    if (typeof adapter.start === "function") {
      await adapter.start({
        onMessage: (rawMsg) => this._dispatchIncomingFromChannel(channelId, rawMsg),
        shouldHydrate: (env) => this._shouldHydrateEnvelope(env),
      });
    } else if (typeof adapter.connect === "function") {
      await adapter.connect();
      if (typeof adapter.subscribeMessages === "function") {
        const unsub = await adapter.subscribeMessages(
          (rawMsg) => this._dispatchIncomingFromChannel(channelId, rawMsg),
          { shouldHydrate: (env) => this._shouldHydrateEnvelope(env) },
        );
        if (typeof unsub === "function") {
          this._channelUnsubscribers.set(channelId, unsub);
        }
      }
    }

    this._channelReconnectDelays.set(channelId, 2000);
    this._lastError = "";

    if ((!this.filter.myUserId || !this.filter.myDisplayName) && typeof adapter.getAccountInfo === "function") {
      try {
        const account = await adapter.getAccountInfo();
        if (account) {
          this.filter.setAccountInfo(account);
          this.logger.log?.(
            `[bridge] account detected on channel "${channelId}": ${this.filter.myDisplayName || this.filter.myUserName || "(unnamed)"} (userId=${this.filter.myUserId || "unknown"})`,
          );
        }
      } catch (err) {
        this.logger.warn?.(
          `[bridge] could not auto-detect account on channel "${channelId}" (${err.message}); set account.myUserId/myDisplayName in config if needed`,
        );
      }
    }

    if (typeof adapter.getAllBindings === "function") {
      try {
        this._syncBindingTitles(adapter.getAllBindings() || []);
      } catch {
        // Non-fatal
      }
    }

    if (typeof adapter.getSessions === "function") {
      await this.refreshPinnedSessions();
      if (!this._pinnedRefreshTimer) {
        this._pinnedRefreshTimer = setInterval(() => {
          this.refreshPinnedSessions().catch(() => {});
        }, 60 * 1000);
        this._pinnedRefreshTimer.unref?.();
      }
    }

    this._emitStatus();
  }

  async _stopSingleChannel(channelId, adapter) {
    const timer = this._channelReconnectTimers.get(channelId);
    if (timer) {
      clearTimeout(timer);
      this._channelReconnectTimers.delete(channelId);
    }
    const off = this._channelOffDisconnects.get(channelId);
    if (off) {
      try {
        off();
      } catch {
        // Ignore cleanup error
      }
      this._channelOffDisconnects.delete(channelId);
    }
    const unsub = this._channelUnsubscribers.get(channelId);
    if (unsub) {
      try {
        await unsub();
      } catch {
        // Ignore unsubscribe error
      }
      this._channelUnsubscribers.delete(channelId);
    }
    if (adapter) {
      try {
        if (typeof adapter.stop === "function") await adapter.stop();
        else if (typeof adapter.close === "function") await adapter.close();
      } catch (err) {
        this.logger.warn?.(`[bridge] error stopping channel "${channelId}": ${err?.message || err}`);
      }
    }
  }

  async start() {
    if (this._running) return;
    this._running = true;
    this._startedAt = Date.now();
    this._lastError = "";

    this._syncPluginChannels(this.config);

    if (!this.dryRun || this.dryRunInvokeAgent) {
      this.agentRunner?.prewarm?.();
    }

    // Pure local mode when no external channel adapters are enabled
    if (this._channels.size === 0 && !this._injectedClient) {
      this.logger.log?.(
        `[bridge] started in local mode (0 active channels)` +
          (this.dryRun ? " [DRY-RUN]" : "") +
          (this._paused ? " [PAUSED]" : ""),
      );
      this._emitStatus();
      return;
    }

    // Support legacy injected transport client in unit tests
    if (this._channels.size === 0 && this._injectedClient) {
      try {
        await this._startSingleChannel("primary", this._injectedClient);
      } catch (err) {
        this._lastError = err.message;
        this._emitStatus();
        if (!this.reconnect) {
          this._running = false;
          throw err;
        }
        this._scheduleChannelReconnect("primary", this._injectedClient, err.message);
      }
      return;
    }

    for (const [id, adapter] of this._channels.entries()) {
      try {
        await this._startSingleChannel(id, adapter);
        this.logger.log?.(`[bridge] channel "${id}" started`);
      } catch (err) {
        this._channelErrors.set(id, err?.message || String(err));
        this._lastError = err?.message || String(err);
        this._emitStatus();
        if (!this.reconnect) {
          this.logger.error?.(`[bridge] channel "${id}" failed to start: ${err?.message || err}`);
          throw err;
        }
        this._scheduleChannelReconnect(id, adapter, err?.message || String(err));
      }
    }

    this._emitStatus();
  }

  async sendMessageToChannel(channelId, opts = {}) {
    const adapter = this.getChannel(channelId);
    if (!adapter) {
      throw new Error(`Channel "${channelId}" is not mounted or enabled`);
    }
    const sessionId = String(opts.sessionId || opts.target || "").trim();
    const bindingId = String(opts.bindingId || "").trim();
    const text = String(opts.text ?? "");
    const refMsgId = opts.refMsgId || opts.replyToMessageId || null;
    const markdown = Boolean(opts.markdown ?? this.replyMarkdown);
    const mentions = Array.isArray(opts.mentions) ? opts.mentions : [];

    // 1. Binding-based bot channels (e.g. pull/ack bot bindings)
    const isBindingAdapter =
      Boolean(bindingId) ||
      typeof adapter.findBindingBySessionId === "function" ||
      typeof adapter.replyPeerQuestion === "function";

    if (isBindingAdapter) {
      const resolvedBindingId =
        bindingId || (sessionId ? adapter.findBindingBySessionId?.(sessionId)?.bindingId || "" : "");
      if (!resolvedBindingId) {
        throw new Error(`No binding found on channel "${channelId}" for session "${sessionId}"`);
      }
      if (opts.questionId && typeof adapter.replyPeerQuestion === "function") {
        return adapter.replyPeerQuestion(resolvedBindingId, {
          questionId: String(opts.questionId),
          text,
          ...(opts.fallbackText ? { fallbackText: String(opts.fallbackText) } : {}),
          sourceMessageId: String(opts.sourceMessageId || ""),
          clientMessageId: String(opts.clientMessageId || ""),
          groupId: String(opts.groupId || ""),
          aiTag: opts.aiTag,
        });
      }
      return adapter.sendMessage(resolvedBindingId, text, {
        clientMessageId: String(opts.clientMessageId || ""),
        groupId: String(opts.groupId || ""),
        aiTag: opts.aiTag,
      });
    }

    // 2. Session-based channels with quote-reply / direct send
    const sendOpts = {
      markdown,
      ...(mentions.length > 0 ? { mentions } : {}),
      ...(refMsgId ? { refMsgId } : {}),
      ...(opts.formatPlain !== undefined ? { formatPlain: opts.formatPlain } : {}),
      ...(opts.metadata ? { metadata: opts.metadata } : {}),
    };

    if (refMsgId && typeof adapter.replyMessage === "function") {
      try {
        return await adapter.replyMessage(sessionId, refMsgId, text, sendOpts);
      } catch (err) {
        this.logger.warn?.(`[bridge] replyMessage on "${channelId}" failed (${err.message}), falling back to sendMessage`);
        if (typeof adapter.sendMessage === "function") {
          return adapter.sendMessage(sessionId, text, sendOpts);
        }
        throw err;
      }
    }

    if (typeof adapter.send === "function") {
      return adapter.send(sessionId, text, sendOpts);
    }

    if (typeof adapter.sendMessage === "function") {
      if (adapter.sendMessage.length >= 2) {
        return adapter.sendMessage(sessionId, text, sendOpts);
      }
      return adapter.sendMessage({
        sessionId,
        text,
        replyToMessageId: refMsgId || "",
        metadata: opts.metadata || {},
      });
    }

    throw new Error(`Channel "${channelId}" does not implement a send method`);
  }

  _resolveOutboundAdapter(opts = {}) {
    const explicitChannelId = String(opts.channelId || opts.channel || "").trim();
    let targetChannelId = explicitChannelId;
    let adapter = targetChannelId ? this.getChannel(targetChannelId) : null;

    if (!adapter && opts.bindingId) {
      for (const [id, ch] of this._channels.entries()) {
        if (typeof ch.getBinding === "function" || typeof ch.findBindingBySessionId === "function") {
          targetChannelId = id;
          adapter = ch;
          break;
        }
      }
    }

    if (!adapter) {
      adapter = this.getPrimaryChannel();
      if (adapter) {
        for (const [id, ch] of this._channels.entries()) {
          if (ch === adapter) {
            targetChannelId = id;
            break;
          }
        }
        if (!targetChannelId) targetChannelId = adapter.id || "primary";
      }
    }

    return { targetChannelId, adapter };
  }

  _prepareOutboundMentions({
    adapter = null,
    bindingId = "",
    questionId = "",
    formattedBase = "",
    mentions = [],
    peerSenderId = "",
    peerSenderName = "",
  } = {}) {
    const list = Array.isArray(mentions) ? mentions : [];
    const isBindingBased = isBindingAdapterObj(adapter, bindingId);
    const isBindingCall = Boolean(
      isBindingBased && questionId && typeof adapter?.replyPeerQuestion === "function",
    );

    if (!isBindingBased) {
      const prepared = list.length > 0 ? buildMentionPayload(formattedBase, list) : { text: formattedBase, mentions: [] };
      return {
        isBindingBased: false,
        isBindingCall: false,
        primaryPrepared: prepared,
        fallbackPrepared: null,
      };
    }

    if (isBindingCall) {
      const peerInfo = {
        peerSenderId: String(peerSenderId || "").trim(),
        peerSenderName: String(peerSenderName || "").trim(),
      };
      const omittedPeerMentions = list.filter((m) => isMentionMatchingPeerTarget(m, peerInfo));
      const callMentions = list.filter((m) => !isMentionMatchingPeerTarget(m, peerInfo));
      const stripTargets = [
        ...omittedPeerMentions,
        ...(peerInfo.peerSenderName ? [{ name: peerInfo.peerSenderName }] : []),
      ];
      const fallbackPrepared = buildBindingMentionPayload(formattedBase, list);
      const callsPrepared = buildBindingMentionPayload(formattedBase, callMentions, {
        stripLeadingMentions: stripTargets,
      });
      return {
        isBindingBased: true,
        isBindingCall: true,
        primaryPrepared: callsPrepared,
        fallbackPrepared,
      };
    }

    const prepared = buildBindingMentionPayload(formattedBase, list);
    return {
      isBindingBased: true,
      isBindingCall: false,
      primaryPrepared: prepared,
      fallbackPrepared: null,
    };
  }

  async sendTextReply(sessionId, text, opts = {}) {
    const sid = String(sessionId || "").trim();
    const rawText = String(text ?? "");
    if (!sid) throw new Error("sessionId is required");
    if (!rawText.trim()) return { chunksSent: 0, outgoingIds: [], sentText: "", mentions: [] };

    const { targetChannelId, adapter } = this._resolveOutboundAdapter(opts);
    if (!adapter) {
      throw new Error("No active messaging channel available to send reply");
    }

    const useMarkdown = opts.markdown !== undefined ? Boolean(opts.markdown) : this.replyMarkdown;
    const alreadyFormatted = Boolean(opts.alreadyFormatted);
    const mentions = Array.isArray(opts.mentions) ? opts.mentions : [];
    const formattedBase = alreadyFormatted || useMarkdown ? rawText : formatTextForPlainChannel(rawText);

    let isBindingBased;
    let isBindingCall;
    let mentionPrepared;
    let fallbackPrepared = null;

    if (opts.mentionsPrepared) {
      isBindingBased = isBindingAdapterObj(adapter, opts.bindingId);
      isBindingCall = Boolean(
        isBindingBased && opts.questionId && typeof adapter.replyPeerQuestion === "function",
      );
      mentionPrepared = { text: formattedBase, mentions };
      if (isBindingCall && opts.fallbackText) {
        fallbackPrepared = {
          text: String(opts.fallbackText),
          mentions: Array.isArray(opts.fallbackMentions) ? opts.fallbackMentions : mentions,
        };
      }
    } else {
      const prepared = this._prepareOutboundMentions({
        adapter,
        bindingId: opts.bindingId,
        questionId: opts.questionId,
        formattedBase,
        mentions,
        peerSenderId: opts.peerSenderId,
        peerSenderName: opts.peerSenderName,
      });
      isBindingBased = prepared.isBindingBased;
      isBindingCall = prepared.isBindingCall;
      mentionPrepared = prepared.primaryPrepared;
      fallbackPrepared = prepared.fallbackPrepared;
    }

    if (isBindingBased) {
      const sendRes = await this.sendMessageToChannel(targetChannelId, {
        ...opts,
        sessionId: sid,
        text: mentionPrepared.text,
        ...(isBindingCall && fallbackPrepared?.text ? { fallbackText: fallbackPrepared.text } : {}),
        mentions: mentionPrepared.mentions,
        markdown: useMarkdown,
      });
      const outgoingIds = Array.isArray(sendRes?.messageKeys)
        ? sendRes.messageKeys
        : sendRes?.messageKey
          ? [sendRes.messageKey]
          : [];
      if (opts.conversationId && outgoingIds.length > 0) {
        this.agentRunner?.attachReplyMsgIds?.(sid, opts.conversationId, outgoingIds);
      }
      const usedFallbackText = Boolean(isBindingCall && sendRes?.via === "send_fallback" && fallbackPrepared?.text);
      const effectiveSentText = String(
        sendRes?.sentText || (usedFallbackText ? fallbackPrepared.text : mentionPrepared.text),
      );
      const effectiveMentions = usedFallbackText ? fallbackPrepared.mentions : mentionPrepared.mentions;
      return {
        chunksSent: sendRes?.chunksSent ?? 1,
        outgoingIds,
        sentText: effectiveSentText,
        mentions: effectiveMentions,
        sendResult: sendRes,
      };
    }

    const chunks = splitReplyChunks(mentionPrepared.text, opts.maxChars ?? this.maxReplyChars);
    const allOutgoingIds = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const useQuote = i === 0 && Boolean(opts.refMsgId);
      const chunkMentions =
        i === 0
          ? mentionPrepared.mentions.filter((m) => m.startIndex + m.length <= chunk.length)
          : [];

      this.filter?.rememberOwnSent?.(sid, chunk, null, opts.conversationId || null);

      const sendResult = await this.sendMessageToChannel(targetChannelId, {
        ...opts,
        sessionId: sid,
        text: chunk,
        refMsgId: useQuote ? opts.refMsgId : null,
        markdown: useMarkdown,
        formatPlain: false,
        mentions: chunkMentions,
      });

      const ids = this.filter?.rememberOwnSent?.(sid, chunk, sendResult, opts.conversationId || null) || [];
      allOutgoingIds.push(...ids);
    }

    if (opts.conversationId && allOutgoingIds.length > 0) {
      this.agentRunner?.attachReplyMsgIds?.(sid, opts.conversationId, allOutgoingIds);
    }

    return {
      chunksSent: chunks.length,
      outgoingIds: allOutgoingIds,
      sentText: mentionPrepared.text,
      mentions: mentionPrepared.mentions,
    };
  }

  async _sendReplyForMessage(message, replyText, conversationId, opts = {}) {
    const targetRefMsgId =
      message.isDelegatedByOwner && message.quotes?.[0]?.ids?.[0]
        ? message.quotes[0].ids[0]
        : message.msgId;
    const shouldQuote =
      Boolean(targetRefMsgId) &&
      ((message.chatType === "group" && this.quoteReplyInGroup) ||
        (message.chatType === "dm" && this.quoteReplyInDm) ||
        Boolean(message.isDelegatedByOwner && message.quotes?.[0]?.ids?.[0]));

    const isPeerBot = message.senderType === "BOT";
    return this.sendTextReply(message.sessionId, replyText, {
      ...opts,
      channelId: message.channel || opts.channelId || "",
      bindingId: message.channelMeta?.bindingId || opts.bindingId || "",
      groupId: message.channelMeta?.groupId || opts.groupId || "",
      questionId: message.channelMeta?.questionId || opts.questionId || "",
      sourceMessageId: message.channelMeta?.messageId || opts.sourceMessageId || "",
      ...(isPeerBot && message.senderId && !opts.peerSenderId ? { peerSenderId: message.senderId } : {}),
      ...(isPeerBot && message.senderName && !opts.peerSenderName ? { peerSenderName: message.senderName } : {}),
      refMsgId: shouldQuote ? targetRefMsgId : null,
      conversationId,
    });
  }

  _hasActiveThread(msg, followupWindowMs = 10 * 60 * 1000) {
    const store = this.agentRunner?.store;
    if (!store) return false;
    const quotedIds = (msg.quotes || []).flatMap((q) => q.ids || []);
    if (quotedIds.length > 0 && store.findByQuotedMsgIds(msg.sessionId, quotedIds)) {
      return true;
    }
    const candidates = store.getActiveCandidates(msg.sessionId, {
      now: Date.now(),
      idleTimeoutMs: followupWindowMs,
      maxCandidates: 3,
      maxTurnsPerConversation: 0,
    });
    if (candidates.length === 0) return false;
    const latest = candidates[0];
    const turns = latest.recentTurns || [];
    let lastUser = null;
    for (let i = turns.length - 1; i >= 0; i--) {
      if (turns[i]?.role === "user") {
        lastUser = turns[i];
        break;
      }
    }
    return Boolean(!lastUser?.sender || !msg.senderName || lastUser.sender === msg.senderName);
  }

  _hasRecentReviewContext(msg, { sameSenderWindowMs = 3 * 60 * 1000, groupWindowMs = 60 * 1000 } = {}) {
    if (!msg || msg.chatType !== "group" || !msg.sessionId) return false;
    const recent = this._getRecentGroupContext(msg.sessionId, {
      excludeMsgId: msg.msgId,
      limit: 6,
      maxAgeMs: sameSenderWindowMs,
    });
    if (recent.length === 0) return false;
    const now = Date.now();
    const text = String(msg.cleanText || msg.text || "").trim();
    const isBareMention = /^@[^\s]+(?:\s+@[^\s]+)*$/.test(text);
    const hasFollowupCue = !text || isBareMention || REVIEW_CONTEXT_FOLLOWUP_CUE_RE.test(text);
    if (!hasFollowupCue) return false;
    for (const m of recent) {
      if (!hasStrongReviewReference(m.text, { pluginHost: this.pluginHost })) continue;
      const sameSender =
        (m.senderId && msg.senderId && String(m.senderId) === String(msg.senderId)) ||
        (m.senderName && msg.senderName && m.senderName === msg.senderName);
      if (sameSender) return true;
      if (now - (m.ts || 0) <= groupWindowMs) return true;
    }
    return false;
  }

  _createAuditObject(msg, { status, reason, rawMsg }) {
    const now = Date.now();
    const channel = msg.channel ? String(msg.channel) : "";
    const meta = msg.channelMeta && typeof msg.channelMeta === "object" ? msg.channelMeta : null;
    const senderUserName = String(msg.senderUserName || "").trim();
    return {
      id: `aud_${now}_${++this._auditSeq}`,
      receivedAt: now,
      updatedAt: now,
      sessionId: msg.sessionId || "",
      chatType: msg.chatType || "dm",
      ...(channel ? { channel } : {}),
      ...(meta?.bindingId ? { bindingId: String(meta.bindingId) } : {}),
      ...(meta?.botName ? { botName: String(meta.botName) } : {}),
      ...(meta?.header ? { channelHeader: String(meta.header) } : {}),
      ...(meta?.questionId ? { questionId: String(meta.questionId) } : {}),
      ...(meta?.messageId ? { sourceMessageId: String(meta.messageId) } : {}),
      msgId: msg.msgId || "",
      senderId: msg.senderId || "",
      senderName: msg.senderName || "unknown",
      ...(senderUserName ? { senderUserName } : {}),
      senderType: msg.senderType || "",
      text: msg.text || "",
      cleanText: msg.cleanText || msg.text || "",
      quotes: msg.quotes || [],
      mentions: msg.mentions || [],
      status,
      reason,
      routing: null,
      timing: null,
      replyText: "",
      error: "",
      dispatchedManually: false,
      raw: rawMsg,
    };
  }

  async _executeAgentAndReply(msg, auditEntry, { ack = null } = {}) {
    let result;
    let lastProgressAt = 0;
    let latestLiveWorkLog = [];
    try {
      result = await this.agentRunner.handleMessage(msg, {
        onProgress: ({ summary, workLog }) => {
          if (Array.isArray(workLog) && workLog.length > 0) {
            latestLiveWorkLog = workLog;
          }
          const now = Date.now();
          if (now - lastProgressAt < 450) return;
          lastProgressAt = now;
          auditEntry.liveActivity = summary || auditEntry.liveActivity || "";
          if (Array.isArray(workLog)) auditEntry.liveWorkLog = workLog;
          this._emitAudit("updated", auditEntry);
        },
      });
    } catch (err) {
      this._stats.errors++;
      const errWorkLog =
        Array.isArray(err?.workLog) && err.workLog.length > 0
          ? err.workLog
          : latestLiveWorkLog.length > 0
            ? [...latestLiveWorkLog]
            : Array.isArray(auditEntry.liveWorkLog) && auditEntry.liveWorkLog.length > 0
              ? [...auditEntry.liveWorkLog]
              : [];
      this._updateAuditEntry(auditEntry, {
        status: "error",
        error: err.message,
        ...(errWorkLog.length > 0 ? { workLog: errWorkLog } : {}),
        liveWorkLog: [],
        liveActivity: "",
      });
      this._emitStatus();
      this.logger.error?.(`[bridge] agent error for session=${msg.sessionId}: ${err.message}`);
      if (this.replyOnError && !this.dryRun) {
        try {
          await this._sendReplyForMessage(msg, `处理消息时出错：${err.message}`, null);
        } catch {
          // Ignore secondary error
        }
      }
      return { handled: false, error: err.message, auditId: auditEntry.id };
    }

    const t = result.timing;
    const timingStr = t
      ? ` route=${t.routeMs}ms agent=${t.agentMs}ms total=${t.totalMs}ms warm=${t.warmHit}`
      : "";
    this.logger.log?.(
      `[bridge] agent done session=${msg.sessionId} routing=${result.decision.action}(${result.decision.reason}) conv=${result.conversationId || "none"}${timingStr} skipped=${result.skipped}`,
    );

    const workLog = Array.isArray(result.workLog) ? result.workLog : [];
    const { cleanText: extractedReply, escalation } = extractAutoReplyEscalation(result.replyText || "");
    const effectiveReplyText =
      extractedReply || (escalation ? "收到，我已转交后台协作群排查跟进，有结果后第一时间同步你。" : "");

    if (result.skipped || !effectiveReplyText) {
      this._stats.skipped++;
      this._updateAuditEntry(auditEntry, {
        status: "no_reply",
        workLog,
        liveWorkLog: [],
        liveActivity: "",
        routing: {
          action: result.decision.action,
          reason: result.decision.reason,
          conversationId: result.conversationId || "",
        },
        timing: t || null,
      });
      if (!this.dryRun && typeof ack === "function") {
        try {
          await ack();
        } catch (ackErr) {
          this.logger.warn?.(`[bridge] channel ack after no_reply failed: ${ackErr.message}`);
        }
      }
      this._emitStatus();
      return { handled: true, skipped: true, result, auditId: auditEntry.id };
    }

    const useMarkdown = msg.channelMeta?.markdown !== undefined ? Boolean(msg.channelMeta.markdown) : this.replyMarkdown;
    const formattedReply = useMarkdown ? effectiveReplyText : formatTextForPlainChannel(effectiveReplyText);

    if (this.dryRun) {
      this.logger.log?.(`[bridge] [dry-run] would reply to ${msg.sessionId}:\n${formattedReply}`);
      this._updateAuditEntry(auditEntry, {
        status: "dry_run",
        replyText: formattedReply,
        workLog,
        liveWorkLog: [],
        liveActivity: "",
        routing: {
          action: result.decision.action,
          reason: result.decision.reason,
          conversationId: result.conversationId || "",
        },
        timing: t || null,
      });
      this._emitStatus();
      return { handled: true, dryRun: true, result: { ...result, replyText: formattedReply, escalation }, auditId: auditEntry.id };
    }

    try {
      const sent = await this._sendReplyForMessage(msg, formattedReply, result.conversationId, {
        markdown: useMarkdown,
        alreadyFormatted: true,
      });
      if (typeof ack === "function") {
        try {
          await ack();
        } catch (ackErr) {
          this.logger.warn?.(`[bridge] channel ack after send failed: ${ackErr.message}`);
        }
      }
      this._stats.replied++;
      let escalatedChatId = "";
      if (escalation && this.onAutoReplyEscalate) {
        try {
          const created = await this.onAutoReplyEscalate({
            escalation,
            msg,
            auditEntry,
            recentMessages: this._getRecentGroupContext(msg.sessionId, { limit: 8 }),
            channel: msg.channel || "",
            channelMeta: msg.channelMeta || null,
          });
          if (created?.id) escalatedChatId = String(created.id);
        } catch (escErr) {
          this.logger.warn?.(`[bridge] auto-reply escalation failed: ${escErr.message}`);
        }
      }
      this._updateAuditEntry(auditEntry, {
        status: "replied",
        replyText: formattedReply,
        ...(escalatedChatId ? { escalatedChatId } : {}),
        workLog,
        liveWorkLog: [],
        liveActivity: "",
        routing: {
          action: result.decision.action,
          reason: result.decision.reason,
          conversationId: result.conversationId || "",
        },
        timing: t || null,
      });
      this._emitStatus();
      this.logger.log?.(
        `[bridge] replied session=${msg.sessionId} chunks=${sent.chunksSent} outgoingIds=${sent.outgoingIds.join(",") || "none"}` +
          (msg.channel ? ` channel=${msg.channel}` : "") +
          (escalatedChatId ? ` escalatedChatId=${escalatedChatId}` : ""),
      );
      return {
        handled: true,
        acked: typeof ack === "function",
        ...(msg.channel ? { channel: msg.channel } : {}),
        result: { ...result, replyText: formattedReply, escalation, escalatedChatId },
        sent,
        auditId: auditEntry.id,
      };
    } catch (err) {
      this._stats.errors++;
      this._updateAuditEntry(auditEntry, {
        status: "error",
        error: `回复发送失败: ${err.message}`,
        replyText: formattedReply,
        ...(workLog.length > 0 ? { workLog } : {}),
        liveWorkLog: [],
        liveActivity: "",
      });
      this._emitStatus();
      throw err;
    }
  }

  /**
   * Unified entry point for inbound payloads from any mounted channel plugin.
   */
  async handleChannelMessage(channelId, payload) {
    if (!payload) return { handled: false, reason: "empty_payload" };

    // Binding-based pull channel payload: { binding, message, ack }
    if (typeof payload === "object" && payload.binding && payload.message) {
      return this._handleBindingBotMessage(channelId, payload);
    }

    return this.handleRawMessage(payload, { channelId });
  }

  async _handleBindingBotMessage(channelId, { binding, message, ack = null } = {}) {
    const bindingId = String(binding.bindingId || "").trim();
    const groupId = String(binding.groupId || "").trim();
    const groupName = String(binding.groupName || binding.title || "").trim();
    const botId = String(binding.botId || "");
    const botName = String(binding.botName || "").trim();
    const sessionId = binding.sessionId || (groupId ? `4_${groupId}` : `${channelId}:${bindingId}`);

    if (groupId && groupName) {
      this._setSessionTitle(sessionId, groupName);
    }

    const adapter = this.getChannel(channelId);
    const chDef = this._channelDefs.get(channelId);
    const channelCfg = chDef?.configKey ? this.config?.[chDef.configKey] || {} : {};
    const rawText = String(message.text ?? "");
    const parsed = typeof adapter?.parseInboundText === "function" ? adapter.parseInboundText(rawText) : null;
    const cleanText = String(parsed?.cleanText ?? rawText).trim();
    const header = String(parsed?.header || "");
    const mergedSource = mergeInboundSource(parsed?.source, message.source);
    const questionId = extractReplyableQuestionId(mergedSource);
    const parsedTs = message.createdAt ? Date.parse(message.createdAt) : NaN;
    const timestampMs = Number.isFinite(parsedTs) ? parsedTs : Date.now();
    const senderName = String(message.senderName || mergedSource?.name || message.senderUserId || "unknown").trim();
    const senderId = String(message.senderUserId || mergedSource?.username || "").trim();
    const senderType = mergedSource?.kind === "bot" ? "BOT" : "USER";
    const sourceUsername = String(mergedSource?.username || "").replace(/^@+/, "").trim();
    const rawSenderUserId = String(message.senderUserId || "").trim();
    const senderUserName =
      sourceUsername ||
      (senderType !== "BOT" && isAsciiUsername(rawSenderUserId) ? rawSenderUserId : "");
    const baseTitle = groupName || sessionId;

    const msg = {
      sessionId,
      sessionTitle: header ? `${baseTitle} | ${header}` : baseTitle,
      chatType: "group",
      channel: channelId,
      isBotChannel: true,
      ...(typeof adapter?.resolveSystemPrompt === "function"
        ? { systemPromptOverride: adapter.resolveSystemPrompt(channelCfg) }
        : channelCfg.systemPrompt
          ? { systemPromptOverride: String(channelCfg.systemPrompt) }
          : {}),
      msgId: String(message.messageId || message.messageKey || ""),
      seqId: String(message.messageKey || message.messageId || ""),
      allIds: [message.messageId, message.messageKey, message.eventId].filter(Boolean).map(String),
      senderId,
      senderName,
      ...(senderUserName ? { senderUserName } : {}),
      senderType,
      isSendByMe: false,
      isSystemMessage: false,
      timestampMs,
      text: rawText,
      cleanText,
      quotes: [],
      mentions: [],
      raw: message,
      channelMeta: {
        channelId,
        bindingId,
        botId,
        botName,
        groupId,
        groupName,
        messageId: String(message.messageId || ""),
        messageKey: String(message.messageKey || ""),
        header,
        source: mergedSource,
        ...(questionId ? { questionId } : {}),
        markdown: channelCfg.markdown !== false,
      },
    };

    this._stats.received++;
    this._recordRecentGroupMessage({ ...msg, text: cleanText || rawText });

    if (!msg.cleanText) {
      this._stats.skipped++;
      return { handled: true, skipped: true, reason: "empty_text", shouldAck: true };
    }

    // Give attached code-review gateway first crack at bot-channel review/precheck callbacks
    if (this.codeReviewGateway) {
      try {
        const gwRes = await invokeGatewayMessageHandler(this.codeReviewGateway, msg);
        if (gwRes?.consumed) {
          const isDryRunOnly = this.dryRun && !this.dryRunInvokeAgent;
          const escalatedChatId = gwRes.chatId ? String(gwRes.chatId) : "";
          const auditObj = this._createAuditObject(msg, {
            status: isDryRunOnly ? "dry_run" : "escalated",
            reason: gwRes.kind || "code_review_gateway",
            rawMsg: message,
          });
          if (escalatedChatId) auditObj.escalatedChatId = escalatedChatId;
          const entry = this._recordAuditEntry(auditObj);
          if (!isDryRunOnly) {
            this._stats.escalated++;
          }
          this._emitStatus();
          if (this.verbose) {
            this.logger.log?.(
              `[bridge] routed ${channelId} message to code-review gateway task=${gwRes.taskId || ""} (${gwRes.kind || ""}) sender=${msg.senderName}`,
            );
          }
          if (isDryRunOnly) {
            return {
              handled: true,
              dryRun: true,
              mrReviewTaskId: gwRes.taskId,
              kind: gwRes.kind,
              ...(escalatedChatId ? { chatId: escalatedChatId } : {}),
              ...(gwRes.memberId ? { memberId: gwRes.memberId } : {}),
              auditId: entry.id,
            };
          }
          return {
            handled: true,
            shouldAck: true,
            mrReviewTaskId: gwRes.taskId,
            kind: gwRes.kind,
            ...(escalatedChatId ? { chatId: escalatedChatId } : {}),
            ...(gwRes.memberId ? { memberId: gwRes.memberId } : {}),
            auditId: entry.id,
          };
        }
      } catch (err) {
        this.logger.warn?.(`[bridge] codeReviewGateway callback error (${channelId}): ${err.message}`);
      }
    }

    if (this._paused) {
      this._stats.paused++;
      const entry = this._recordAuditEntry(
        this._createAuditObject(msg, {
          status: "paused",
          reason: `paused (${channelId})`,
          rawMsg: message,
        }),
      );
      this._emitStatus();
      return { handled: false, paused: true, reason: "paused", auditId: entry.id };
    }

    if (this.dryRun && !this.dryRunInvokeAgent) {
      const entry = this._recordAuditEntry(
        this._createAuditObject(msg, {
          status: "dry_run",
          reason: channelId,
          rawMsg: message,
        }),
      );
      this._emitStatus();
      return { handled: true, dryRun: true, message: msg, auditId: entry.id };
    }

    let ackedEarly = false;
    let ackInFlight = null;
    const effectiveAck =
      typeof ack === "function"
        ? async () => {
            if (ackedEarly) return { acked: 0 };
            if (ackInFlight) return ackInFlight;
            ackInFlight = (async () => {
              try {
                const res = await ack();
                ackedEarly = true;
                return res;
              } finally {
                ackInFlight = null;
              }
            })();
            return ackInFlight;
          }
        : null;

    if (channelCfg.ackBeforeReply && !this.dryRun && effectiveAck) {
      try {
        await effectiveAck();
      } catch (ackErr) {
        this.logger.warn?.(`[bridge] ${channelId} ackBeforeReply failed: ${ackErr.message}`);
      }
    }

    const auditEntry = this._recordAuditEntry(
      this._createAuditObject(msg, {
        status: "processing",
        reason: channelId,
        rawMsg: message,
      }),
    );

    const recentMessages = this._getRecentGroupContext(msg.sessionId, {
      excludeMsgId: msg.msgId,
      limit: 6,
    });
    const effectiveMsg = recentMessages.length > 0 ? { ...msg, recentGroupMessages: recentMessages } : msg;

    return this._executeAgentAndReply(effectiveMsg, auditEntry, { ack: effectiveAck });
  }

  async dispatchAuditEntry(auditId, { extraInstruction = "" } = {}) {
    const entry = this.getAuditEntryById(auditId);
    if (!entry) throw new Error(`Audit entry not found: ${auditId}`);
    if (!entry.sessionId) throw new Error("Audit entry has no sessionId");

    const baseMsg = entry.raw
      ? normalizeIncomingMessage(entry.raw)
      : {
          sessionId: entry.sessionId,
          chatType: entry.chatType,
          ...(entry.channel ? { channel: entry.channel } : {}),
          msgId: entry.msgId,
          seqId: entry.msgId,
          allIds: entry.msgId ? [entry.msgId] : [],
          senderId: entry.senderId,
          senderName: entry.senderName,
          timestampMs: entry.receivedAt,
          text: entry.text,
          quotes: entry.quotes || [],
          mentions: entry.mentions || [],
          raw: entry.raw || null,
        };

    if (entry.channel && !baseMsg.channel) baseMsg.channel = entry.channel;
    if (!baseMsg.sessionId && entry.sessionId) baseMsg.sessionId = entry.sessionId;
    if (entry.chatType && (!entry.raw || !entry.raw.sessionId)) baseMsg.chatType = entry.chatType;
    if (!baseMsg.msgId && entry.msgId) {
      baseMsg.msgId = entry.msgId;
      baseMsg.seqId = entry.msgId;
      baseMsg.allIds = [entry.msgId];
    }
    if (!baseMsg.senderId && entry.senderId) baseMsg.senderId = entry.senderId;
    if ((!baseMsg.senderName || baseMsg.senderName === "unknown") && entry.senderName) {
      baseMsg.senderName = entry.senderName;
    }
    if (!baseMsg.senderType && entry.senderType) baseMsg.senderType = entry.senderType;
    if (entry.senderUserName && !baseMsg.senderUserName) baseMsg.senderUserName = entry.senderUserName;
    if (entry.bindingId) {
      baseMsg.isBotChannel = true;
      baseMsg.channelMeta = {
        channelId: entry.channel || "",
        bindingId: entry.bindingId,
        botName: entry.botName || "",
        header: entry.channelHeader || "",
        ...(entry.questionId ? { questionId: entry.questionId } : {}),
        messageId: entry.sourceMessageId || entry.msgId || "",
      };
    }

    const note = String(extraInstruction || "").trim();
    const cleanText = note
      ? `${entry.cleanText || entry.text}\n\n[主人人工指派补充说明]: ${note}`
      : entry.cleanText || entry.text;

    const msg = { ...baseMsg, cleanText };
    this._stats.manualDispatches++;
    this._updateAuditEntry(entry, {
      status: "processing",
      dispatchedManually: true,
      error: "",
      reason: `${entry.reason} -> manual_dispatch`,
    });
    this._emitStatus();

    return this._executeAgentAndReply(msg, entry);
  }

  async sendDirectMessage(
    sessionId,
    text,
    {
      refMsgId = null,
      mentions = [],
      source = "owner_direct_send",
      authorName = "主人直发",
      channel = "",
      channelId = "",
      bindingId = "",
      questionId = "",
      sourceMessageId = "",
      clientMessageId = "",
      peerSenderId = "",
      peerSenderName = "",
      aiTag = undefined,
      markdown = undefined,
    } = {},
  ) {
    const sid = String(sessionId || "").trim();
    const rawText = String(text ?? "").trim();
    if (!sid) throw new Error("sessionId 不能为空");
    if (!rawText) throw new Error("发送内容不能为空");

    const effectiveChannel = String(channelId || channel || "").trim();
    const chatType = sid.startsWith("4_") || sid.startsWith("2_") ? "group" : "dm";
    const useMarkdown = markdown !== undefined ? Boolean(markdown) : this.replyMarkdown;
    const formattedBase = useMarkdown ? rawText : formatTextForPlainChannel(rawText);
    const { adapter } = this._resolveOutboundAdapter({ channelId: effectiveChannel, bindingId });
    const { primaryPrepared, fallbackPrepared, isBindingCall } = this._prepareOutboundMentions({
      adapter,
      bindingId,
      questionId,
      formattedBase,
      mentions,
      peerSenderId,
      peerSenderName,
    });
    const outboundText = primaryPrepared.text;

    const pseudoMsg = {
      sessionId: sid,
      chatType,
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
      ...(bindingId
        ? { channelMeta: { bindingId, ...(questionId ? { questionId } : {}), messageId: sourceMessageId } }
        : {}),
      msgId: refMsgId || "",
      senderId: this.filter?.myUserId || "",
      senderName: authorName,
      senderType: "OWNER",
      text: "",
      cleanText: "",
      quotes: [],
      mentions: primaryPrepared.mentions,
    };

    const entryObj = this._createAuditObject(pseudoMsg, {
      status: this.dryRun ? "dry_run" : "replied",
      reason: source,
      rawMsg: null,
    });
    if (this.dryRun) {
      entryObj.replyText = outboundText;
      entryObj.dispatchedManually = true;
    }
    const entry = this._recordAuditEntry(entryObj);

    if (this.dryRun) {
      this._emitStatus();
      return {
        ok: true,
        dryRun: true,
        sentText: outboundText,
        mentions: primaryPrepared.mentions,
        ...(isBindingCall && fallbackPrepared ? { fallbackText: fallbackPrepared.text } : {}),
        entry,
      };
    }

    try {
      const sent = await this.sendTextReply(sid, outboundText, {
        channelId: effectiveChannel,
        bindingId,
        questionId,
        sourceMessageId,
        clientMessageId,
        aiTag,
        refMsgId: refMsgId || null,
        mentions: primaryPrepared.mentions,
        mentionsPrepared: true,
        ...(isBindingCall && fallbackPrepared
          ? { fallbackText: fallbackPrepared.text, fallbackMentions: fallbackPrepared.mentions }
          : {}),
        markdown: useMarkdown,
        alreadyFormatted: true,
      });
      const actualSentText = String(sent.sentText || sent.sendResult?.sentText || outboundText);
      const actualMentions = Array.isArray(sent.mentions) ? sent.mentions : primaryPrepared.mentions;
      this._stats.replied++;
      this._updateAuditEntry(entry, {
        status: "replied",
        replyText: actualSentText,
        mentions: actualMentions,
        dispatchedManually: true,
      });
      this._emitStatus();
      this.logger.log?.(
        `[bridge] direct send (${source}) session=${sid} chunks=${sent.chunksSent}` +
          (actualMentions.length ? ` mentions=${actualMentions.map((m) => m.name).join(",")}` : ""),
      );
      return { ok: true, sentText: actualSentText, mentions: actualMentions, sent, entry };
    } catch (err) {
      this._stats.errors++;
      this._updateAuditEntry(entry, {
        status: "error",
        error: `发送失败: ${err.message}`,
        replyText: outboundText,
      });
      this._emitStatus();
      throw err;
    }
  }

  async sendSessionAgentMessage(
    sessionId,
    instruction,
    { authorName = "主人指令", channel = "", channelId = "", bindingId = "" } = {},
  ) {
    const sid = String(sessionId || "").trim();
    const note = String(instruction ?? "").trim();
    if (!sid) throw new Error("sessionId 不能为空");
    if (!note) throw new Error("指令内容不能为空");

    const effectiveChannel = String(channelId || channel || "").trim();
    const chatType = sid.startsWith("4_") || sid.startsWith("2_") ? "group" : "dm";
    const now = Date.now();
    const msg = {
      sessionId: sid,
      sessionTitle: this.getSessionTitle(sid) || sid,
      chatType,
      ...(effectiveChannel ? { channel: effectiveChannel } : {}),
      ...(bindingId ? { isBotChannel: true, channelMeta: { channelId: effectiveChannel, bindingId } } : {}),
      msgId: "",
      seqId: "",
      allIds: [],
      senderId: this.filter?.myUserId || "",
      senderName: authorName,
      senderType: "OWNER",
      timestampMs: now,
      text: note,
      cleanText: `[主人主动指示 - 请结合该会话上下文，直接输出要发送给对方的回复正文]:\n${note}`,
      quotes: [],
      mentions: [],
      raw: null,
    };

    this._stats.manualDispatches++;
    const entryObj = this._createAuditObject(msg, {
      status: "processing",
      reason: "owner_session_prompt",
      rawMsg: null,
    });
    entryObj.dispatchedManually = true;
    const entry = this._recordAuditEntry(entryObj);
    this._emitStatus();
    return this._executeAgentAndReply(msg, entry);
  }

  async _handleBotTriageAndLaunch(msg, rawMsg) {
    const ctxLimit = Math.max(
      0,
      Math.min(12, Number(this.config.botMessageTriage?.contextMessages ?? this.config.pinnedGroupTriage?.contextMessages ?? 6)),
    );
    const recentMessages = this._getRecentGroupContext(msg.sessionId, {
      excludeMsgId: msg.msgId,
      limit: ctxLimit,
    });
    const sessionTitle = this.getSessionTitle(msg.sessionId) || (msg.chatType === "dm" ? msg.senderName : "");
    const activeCollabChats =
      typeof this.getActiveCollabChats === "function" ? this.getActiveCollabChats() || [] : [];
    const owner = {
      myUserId: this.filter?.myUserId || "",
      myUserName: this.filter?.myUserName || "",
      myDisplayName: this.filter?.myDisplayName || "",
    };

    let triage;
    try {
      triage = await this.agentRunner.triageBotMessage(msg, {
        sessionTitle,
        recentMessages,
        activeCollabChats,
        owner,
        groupOnlyMrReview: Boolean(this.filter?.groupOnlyMrReview),
        pluginHost: this.pluginHost,
      });
    } catch (err) {
      this._stats.skipped++;
      const triageMeta = { scope: "bot", error: err.message };
      const skippedEntry = this._createAuditObject(msg, {
        status: "skipped",
        reason: "bot_triage_error",
        rawMsg,
      });
      skippedEntry.triage = triageMeta;
      this._recordAuditEntry(skippedEntry);
      this._emitStatus();
      this.logger.warn?.(
        `[bridge] bot triage failed (fail-closed) session=${sessionTitle || msg.sessionId} sender=${msg.senderName}: ${err.message}`,
      );
      return { handled: false, reason: "bot_triage_error", triage: triageMeta, auditId: skippedEntry.id };
    }

    if (!triage.shouldAccept) {
      this._stats.skipped++;
      const skippedEntry = this._createAuditObject(msg, {
        status: "skipped",
        reason: "bot_llm_reject",
        rawMsg,
      });
      skippedEntry.triage = triage;
      this._recordAuditEntry(skippedEntry);
      this._emitStatus();
      return { handled: false, reason: "bot_llm_reject", triage, auditId: skippedEntry.id };
    }

    const effectiveMsg = {
      ...msg,
      sessionTitle,
      recentGroupMessages: recentMessages,
      triage,
    };
    const plannedReason = triage.collabAction === "reuse" ? "bot_llm_reuse_chat" : "bot_llm_new_chat";

    if (this.dryRun) {
      const entryObj = this._createAuditObject(effectiveMsg, {
        status: "dry_run",
        reason: plannedReason,
        rawMsg,
      });
      entryObj.triage = triage;
      entryObj.collabAction = triage.collabAction;
      if (triage.targetChatId) entryObj.escalatedChatId = triage.targetChatId;
      const entry = this._recordAuditEntry(entryObj);
      this._emitStatus();
      return { handled: true, dryRun: true, message: effectiveMsg, triage, auditId: entry.id };
    }

    const launcher = this.onBotCollabLaunch || this.onAutoReplyEscalate;
    if (!launcher) {
      this._stats.skipped++;
      const skippedEntry = this._createAuditObject(effectiveMsg, {
        status: "skipped",
        reason: "bot_collab_unavailable",
        rawMsg,
      });
      skippedEntry.triage = triage;
      this._recordAuditEntry(skippedEntry);
      this._emitStatus();
      return { handled: false, reason: "bot_collab_unavailable", triage, auditId: skippedEntry.id };
    }

    const auditObj = this._createAuditObject(effectiveMsg, {
      status: "processing",
      reason: plannedReason,
      rawMsg,
    });
    auditObj.triage = triage;
    const auditEntry = this._recordAuditEntry(auditObj);
    this._emitStatus();

    try {
      const launchRes = await launcher({
        triage,
        msg: effectiveMsg,
        auditEntry,
        recentMessages,
        sessionTitle,
        escalation: {
          title: triage.title || "",
          prompt: triage.taskSummary || "",
          targetChatId: triage.collabAction === "reuse" ? triage.targetChatId || "" : "",
          repoName: triage.repoName || "",
          defaultCwd: "",
          autoReplyOnComplete: Boolean(this.config.botMessageTriage?.autoReplyOnComplete ?? false),
          initialRoles: [],
        },
      });
      const launchedChat = launchRes?.chat || launchRes || null;
      const reused = Boolean(launchRes?.reused);
      const escalatedChatId = launchedChat?.id ? String(launchedChat.id) : "";
      const actualAction = reused ? "reuse" : "new";
      const actualReason = reused ? "bot_llm_reuse_chat" : "bot_llm_new_chat";

      this._stats.escalated++;
      const finalTriage = {
        ...triage,
        collabAction: actualAction,
        targetChatId: escalatedChatId || triage.targetChatId || "",
      };
      this._updateAuditEntry(auditEntry, {
        status: "escalated",
        reason: actualReason,
        collabAction: actualAction,
        ...(escalatedChatId ? { escalatedChatId } : {}),
        triage: finalTriage,
      });
      this._emitStatus();
      return {
        handled: true,
        escalated: true,
        reused,
        created: !reused,
        escalatedChatId,
        chat: launchedChat,
        triage: finalTriage,
        auditId: auditEntry.id,
      };
    } catch (err) {
      this._stats.errors++;
      this._updateAuditEntry(auditEntry, {
        status: "error",
        error: `拉起协作群聊失败: ${err.message}`,
      });
      this._emitStatus();
      return { handled: false, error: err.message, triage, auditId: auditEntry.id };
    }
  }

  async _evaluateGroupMentionScope(msg, rawMsg, { auditMsg = null } = {}) {
    const recordMsg = auditMsg || msg;
    const ctxLimit = Math.max(0, Math.min(12, Number(this.config.pinnedGroupTriage?.contextMessages ?? 6)));
    const recentMessages =
      Array.isArray(msg.recentGroupMessages) && msg.recentGroupMessages.length > 0
        ? msg.recentGroupMessages
        : this._getRecentGroupContext(msg.sessionId, {
            excludeMsgId: msg.msgId,
            limit: ctxLimit,
          });
    const sessionTitle = String(msg.channelMeta?.groupName || this.getSessionTitle(msg.sessionId) || "").trim();
    const hasActiveThread = this._hasActiveThread(
      msg,
      this.filter?.topicFilter?.followupWindowMs || 10 * 60 * 1000,
    );
    const checkDeterministicScope = () =>
      matchesGroupMentionScope(msg, {
        pluginHost: this.pluginHost,
        hasRecentReviewContext: (m) => this._hasRecentReviewContext(m),
        hasActiveThread: () =>
          Boolean(this.filter?.topicFilter?.allowActiveThreadFollowup) && hasActiveThread,
      });

    const canUseFastTriage =
      Boolean(this.filter?.pinnedGroupTriage?.enabled) &&
      typeof this.agentRunner?.triagePinnedGroupMessage === "function";

    if (canUseFastTriage) {
      if (shouldFastSkipGroupMentionBeforeTriage(msg, { pluginHost: this.pluginHost, config: this.config })) {
        this._stats.skipped++;
        const skippedEntry = this._recordAuditEntry(
          this._createAuditObject(recordMsg, {
            status: "skipped",
            reason: "group_non_mr_ignored",
            rawMsg,
          }),
        );
        return {
          accept: false,
          response: { handled: false, reason: "group_non_mr_ignored", auditId: skippedEntry.id },
        };
      }

      try {
        const triage = await this.agentRunner.triagePinnedGroupMessage(msg, {
          sessionTitle,
          recentMessages,
          hasActiveThread,
          mrOnly: true,
          owner: {
            myUserId: this.filter?.myUserId || "",
            myUserName: this.filter?.myUserName || "",
            myDisplayName: this.filter?.myDisplayName || "",
          },
        });
        if (!triage.shouldReply) {
          this._stats.skipped++;
          const skippedEntry = this._createAuditObject(recordMsg, {
            status: "skipped",
            reason: "group_mr_llm_reject",
            rawMsg,
          });
          skippedEntry.triage = triage;
          this._recordAuditEntry(skippedEntry);
          return {
            accept: false,
            response: { handled: false, reason: "group_mr_llm_reject", triage, auditId: skippedEntry.id },
          };
        }
        return {
          accept: true,
          reason: "group_mr_llm_accept",
          triage,
          recentMessages,
          sessionTitle,
        };
      } catch (err) {
        const triageMeta = { error: err.message, fallback: true };
        const fallback = this.config.pinnedGroupTriage?.fallbackToTopicFilter ?? true;
        const scopeMatch = checkDeterministicScope();
        if (!fallback || !scopeMatch.matched) {
          this._stats.skipped++;
          const skippedEntry = this._createAuditObject(recordMsg, {
            status: "skipped",
            reason: "group_non_mr_ignored",
            rawMsg,
          });
          skippedEntry.triage = triageMeta;
          this._recordAuditEntry(skippedEntry);
          return {
            accept: false,
            response: {
              handled: false,
              reason: "group_non_mr_ignored",
              triage: triageMeta,
              auditId: skippedEntry.id,
            },
          };
        }
        return {
          accept: true,
          reason: "group_mr_fallback_match",
          triage: triageMeta,
          recentMessages,
          sessionTitle,
        };
      }
    }

    const scopeMatch = checkDeterministicScope();
    if (!scopeMatch.matched) {
      this._stats.skipped++;
      const skippedEntry = this._recordAuditEntry(
        this._createAuditObject(recordMsg, {
          status: "skipped",
          reason: "group_non_mr_ignored",
          rawMsg,
        }),
      );
      return {
        accept: false,
        response: { handled: false, reason: "group_non_mr_ignored", auditId: skippedEntry.id },
      };
    }

    return {
      accept: true,
      reason: scopeMatch.reason,
      triage: null,
      recentMessages,
      sessionTitle,
    };
  }

  async handleRawMessage(rawMsg, { channelId = "" } = {}) {
    this._dumpRawMessage(rawMsg);
    this._stats.received++;

    const preMsg = normalizeIncomingMessage(rawMsg);
    if (channelId && !preMsg.channel) {
      preMsg.channel = channelId;
    }

    // Give attached code-review gateway first crack at review-group callbacks
    let reviewMatchedChatId = "";
    if (this.codeReviewGateway) {
      try {
        const gwRes = await invokeGatewayMessageHandler(this.codeReviewGateway, preMsg);
        if (gwRes?.consumed) {
          if (this.verbose) {
            this.logger.log?.(
              `[bridge] routed to code-review gateway task=${gwRes.taskId} (${gwRes.kind}) sender=${preMsg.senderName}`,
            );
          }
          return { handled: true, mrReviewTaskId: gwRes.taskId, kind: gwRes.kind };
        }
        if (gwRes?.chatId) {
          reviewMatchedChatId = String(gwRes.chatId);
        }
      } catch (err) {
        this.logger.warn?.(`[bridge] codeReviewGateway callback error: ${err.message}`);
      }
    }

    if (preMsg.chatType === "group" || preMsg.chatType === "dm") {
      this._recordRecentGroupMessage(preMsg);
      if (preMsg.chatType === "group" && this.config.pinnedGroupTriage?.enabled && this._pinnedRefreshedAt === 0) {
        await this.refreshPinnedSessions();
      }
    }

    const verdict = this.filter.evaluate(rawMsg, {
      pluginHost: this.pluginHost,
      config: this.config,
      normalizedMessage: preMsg,
      isPinnedGroup: (sid) => this.isPinnedGroup(sid),
      hasActiveThread: (m, winMs) => this._hasActiveThread(m, winMs),
      hasRecentReviewContext: (m) => this._hasRecentReviewContext(m),
      inspectReplyTarget: (m, guardCfg) =>
        this.agentRunner.inspectReplyTarget?.(m.sessionId, {
          msg: m,
          myUserId: this.filter.myUserId,
          now: Date.now(),
          dmCooldownMs: guardCfg.dmCooldownMs,
          groupCooldownMs: guardCfg.groupCooldownMs,
        }),
    });
    const msg = verdict.message;

    if (!verdict.accept) {
      if (verdict.reason === "bridge_reply_echo" && msg.allIds?.length > 0) {
        this.agentRunner.attachReplyMsgIds(msg.sessionId, verdict.matchedConversationId || null, msg.allIds);
      } else if (verdict.reason === "self_message" && msg.sessionId && shouldRecordSelfHumanMessage(this, msg.sessionId)) {
        this.agentRunner.recordHumanMessage?.({
          sessionId: msg.sessionId,
          msgIds: msg.allIds || [],
          delegated: Boolean(verdict.humanDelegated),
          now: msg.timestampMs || Date.now(),
        });
      }

      if (!["duplicate", "bridge_reply_echo", "system_or_empty", "missing_session"].includes(verdict.reason)) {
        this._stats.skipped++;
        this._recordAuditEntry(
          this._createAuditObject(msg, {
            status: "skipped",
            reason: verdict.humanDelegated ? "self_message_delegated" : verdict.reason,
            rawMsg,
          }),
        );
      }

      if (this.verbose) {
        this.logger.log?.(
          `[bridge] skip (${verdict.reason}) session=${msg.sessionId || "?"} sender=${msg.senderName} text=${JSON.stringify((msg.text || "").slice(0, 60))}`,
        );
      }
      return { handled: false, reason: verdict.reason };
    }

    if (this._paused) {
      this._stats.paused++;
      const entry = this._recordAuditEntry(
        this._createAuditObject(msg, {
          status: "paused",
          reason: `paused (${verdict.reason})`,
          rawMsg,
        }),
      );
      this._emitStatus();
      return { handled: false, reason: "paused", auditId: entry.id };
    }

    let finalReason = verdict.reason;
    let triageMeta = null;
    let effectiveMsg = msg;

    if (verdict.needsTriage && verdict.triageScope === "bot") {
      if (reviewMatchedChatId) {
        return { handled: true, mrReviewChatId: reviewMatchedChatId, reason: "mr_gateway_group_comment" };
      }
      const run = this._botTriageChain
        .catch(() => {})
        .then(() => this._handleBotTriageAndLaunch(msg, rawMsg));
      this._botTriageChain = run.catch(() => {});
      return run;
    }

    if (verdict.needsTriage && verdict.triageScope === "group_mr") {
      const scopeRes = await this._evaluateGroupMentionScope(msg, rawMsg, { auditMsg: msg });
      if (!scopeRes.accept) {
        return scopeRes.response;
      }
      finalReason = scopeRes.reason;
      triageMeta = scopeRes.triage || null;
      effectiveMsg = {
        ...msg,
        sessionTitle: scopeRes.sessionTitle,
        recentGroupMessages: scopeRes.recentMessages,
        ...(scopeRes.triage ? { triage: scopeRes.triage } : {}),
        groupOnlyMrReview: true,
      };
    } else if (verdict.needsTriage) {
      const isDmTriage = verdict.triageScope === "dm" || msg.chatType === "dm";
      const acceptReason = isDmTriage ? "dm_llm_accept" : "pinned_group_llm_accept";
      const rejectReason = isDmTriage ? "dm_llm_reject" : "pinned_group_llm_reject";
      const fallbackReason = isDmTriage ? "dm_fallback_topic_match" : "pinned_group_fallback_topic_match";

      const ctxLimit = Math.max(0, Math.min(12, Number(this.config.pinnedGroupTriage?.contextMessages ?? 6)));
      const recentMessages = this._getRecentGroupContext(msg.sessionId, {
        excludeMsgId: msg.msgId,
        limit: ctxLimit,
      });
      const sessionTitle = this.getSessionTitle(msg.sessionId) || (isDmTriage ? msg.senderName : "");
      const hasActiveThread = this._hasActiveThread(msg, this.filter?.topicFilter?.followupWindowMs || 10 * 60 * 1000);

      try {
        const triage = await this.agentRunner.triagePinnedGroupMessage(msg, {
          sessionTitle,
          recentMessages,
          hasActiveThread,
          mrOnly: false,
          owner: {
            myUserId: this.filter?.myUserId || "",
            myUserName: this.filter?.myUserName || "",
            myDisplayName: this.filter?.myDisplayName || "",
          },
        });
        triageMeta = triage;
        if (!triage.shouldReply) {
          this._stats.skipped++;
          const skippedEntry = this._createAuditObject(msg, {
            status: "skipped",
            reason: rejectReason,
            rawMsg,
          });
          skippedEntry.triage = triage;
          this._recordAuditEntry(skippedEntry);
          return { handled: false, reason: rejectReason, triage, auditId: skippedEntry.id };
        }
        finalReason = acceptReason;
        effectiveMsg = {
          ...msg,
          sessionTitle,
          recentGroupMessages: recentMessages,
          triage,
        };
      } catch (err) {
        triageMeta = { error: err.message, fallback: true };
        const fallback = this.config.pinnedGroupTriage?.fallbackToTopicFilter ?? true;
        const matchedTopic =
          !this.filter?.topicFilter?.enabled ||
          matchesTopicPatterns(msg, this.filter.topicFilter.patterns) ||
          (this.filter.topicFilter.allowActiveThreadFollowup && hasActiveThread);
        if (!fallback || !matchedTopic) {
          this._stats.skipped++;
          const skippedEntry = this._createAuditObject(msg, {
            status: "skipped",
            reason: "topic_not_matched",
            rawMsg,
          });
          skippedEntry.triage = triageMeta;
          this._recordAuditEntry(skippedEntry);
          return { handled: false, reason: "topic_not_matched", triage: triageMeta, auditId: skippedEntry.id };
        }
        finalReason = fallbackReason;
        effectiveMsg = {
          ...msg,
          sessionTitle,
          recentGroupMessages: recentMessages,
        };
      }
    } else if (
      msg.chatType === "group" &&
      this.filter?.groupOnlyMrReview &&
      finalReason !== "human_explicit_delegation" &&
      finalReason !== "reply_to_delegated_human"
    ) {
      const ctxLimit = Math.max(0, Math.min(12, Number(this.config.pinnedGroupTriage?.contextMessages ?? 6)));
      const recentMessages = this._getRecentGroupContext(msg.sessionId, {
        excludeMsgId: msg.msgId,
        limit: ctxLimit,
      });
      effectiveMsg = {
        ...msg,
        sessionTitle: this.getSessionTitle(msg.sessionId) || "",
        recentGroupMessages: recentMessages,
        groupOnlyMrReview: true,
      };
    }

    this.logger.log?.(
      `[bridge] matched (${finalReason}) session=${effectiveMsg.sessionId} sender=${effectiveMsg.senderName}(${effectiveMsg.senderId}) msgId=${effectiveMsg.msgId} text=${JSON.stringify(effectiveMsg.cleanText.slice(0, 120))}`,
    );

    if (this.dryRun && !this.dryRunInvokeAgent) {
      const entryObj = this._createAuditObject(effectiveMsg, {
        status: "dry_run",
        reason: finalReason,
        rawMsg,
      });
      if (triageMeta) entryObj.triage = triageMeta;
      const entry = this._recordAuditEntry(entryObj);
      return { handled: true, dryRun: true, message: effectiveMsg, triage: triageMeta, auditId: entry.id };
    }

    const auditObj = this._createAuditObject(effectiveMsg, {
      status: "processing",
      reason: finalReason,
      rawMsg,
    });
    if (triageMeta) auditObj.triage = triageMeta;
    const auditEntry = this._recordAuditEntry(auditObj);

    return this._executeAgentAndReply(effectiveMsg, auditEntry);
  }

  async stop({ stopAllChannels = true } = {}) {
    this._running = false;
    if (this._pinnedRefreshTimer) {
      clearInterval(this._pinnedRefreshTimer);
      this._pinnedRefreshTimer = null;
    }

    if (stopAllChannels) {
      for (const [id, adapter] of this._channels.entries()) {
        await this._stopSingleChannel(id, adapter);
      }
    }
    if (this._injectedClient) {
      await this._stopSingleChannel("primary", this._injectedClient);
    }

    await Promise.allSettled([...this._inFlight]);
    this.agentRunner?.close?.();
    this._emitStatus();
  }
}

export { isBotSender, isMentioningMe, isMentioningBot };
