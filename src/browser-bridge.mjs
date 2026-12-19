const CONSOLE_LEVELS = new Set(["error", "warn", "log", "info", "debug"]);
const NETWORK_KINDS = new Set(["fetch", "xhr", "resource"]);
const MAX_PREVIEW_CHARS = 4096;
const RESOURCE_DEDUP_WINDOW_MS = 1500;
export const MAX_BACKGROUND_TABS = 8;
export const MAX_FOREGROUND_TABS = 12;
export const CLOSED_FOREGROUND_TAB_TOMBSTONE_MS = 10000;
const SENSITIVE_HINT_RE =
  /(?:bearer\s|basic\s|cookie|authorization|x-api-key|x-auth-token|access_?token|refresh_?token|id_?token|password|secret)/i;

export function normalizeComparableUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return raw.toLowerCase();
    u.hash = "";
    let p = u.pathname || "/";
    while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    if (p === "/") p = "";
    return `${u.protocol}//${u.host.toLowerCase()}${p}${u.search}`;
  } catch {
    return raw.replace(/#.*$/, "").replace(/\/+$/, "");
  }
}

function isBlankBackgroundUrl(rawUrl) {
  const s = String(rawUrl || "").trim().toLowerCase();
  return !s || s === "about:blank";
}

function makeHttpError(message, statusCode = 500) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function redactSensitiveText(raw, maxChars = MAX_PREVIEW_CHARS) {
  let s = String(raw ?? "");
  if (!s) return "";
  if (SENSITIVE_HINT_RE.test(s)) {
    s = s
      .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
      .replace(/\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi, "$1 [REDACTED]")
      .replace(
        /((?:^|[\r\n])\s*(?:Set-Cookie|Cookie|Authorization|X-Api-Key|X-Auth-Token)\s*:\s*)([^\r\n]+)/gi,
        "$1[REDACTED]",
      )
      .replace(/\b(Cookie|Set-Cookie|Authorization)\s*:\s*([^,\r\n}]+)/gi, "$1: [REDACTED]")
      .replace(
        /("(?:authorization|cookie|set-cookie|access_token|accessToken|refresh_token|refreshToken|id_token|idToken|password|secret)"\s*:\s*")([^"]+)(")/gi,
        "$1[REDACTED]$3",
      );
  }

  const cap = Math.max(32, Number(maxChars) || MAX_PREVIEW_CHARS);
  if (s.length <= cap) return s;
  const suffix = "...[truncated]";
  return `${s.slice(0, Math.max(0, cap - suffix.length))}${suffix}`;
}

function normalizeConsoleLevel(raw) {
  const l = String(raw || "log").trim().toLowerCase();
  if (l === "warning") return "warn";
  if (CONSOLE_LEVELS.has(l)) return l;
  return "log";
}

function normalizeNetworkKind(raw) {
  const k = String(raw || "fetch").trim().toLowerCase();
  if (k === "xmlhttprequest") return "xhr";
  if (NETWORK_KINDS.has(k)) return k;
  return "fetch";
}

function normalizeBrowserSlot(raw, fallback = "foreground") {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "background") return "background";
  if (s === "foreground") return "foreground";
  return fallback;
}

export function isNetworkEntryFailed(entry) {
  if (!entry || typeof entry !== "object") return false;
  const kind = normalizeNetworkKind(entry.kind);
  const st = Number(entry.status);
  const status = Number.isFinite(st) && st > 0 ? st : 0;
  return Boolean(entry.failed) || status >= 400 || (status === 0 && kind !== "resource");
}

function reconcileResourceNetworkEntry(list, incoming) {
  if (!Array.isArray(list) || !incoming || incoming.kind !== "resource" || !incoming.url) return null;
  const inStatus = Number.isFinite(Number(incoming.status)) && Number(incoming.status) > 0 ? Number(incoming.status) : 0;
  const inFailed = Boolean(incoming.failed);
  const inTs = Number(incoming.ts || 0);
  const inSlot = normalizeBrowserSlot(incoming.telemetrySource || incoming.source, "foreground");

  for (let i = list.length - 1; i >= 0; i--) {
    const existing = list[i];
    if (!existing || existing.kind !== "resource" || existing.url !== incoming.url) continue;
    if (normalizeBrowserSlot(existing.telemetrySource || existing.source, "foreground") !== inSlot) continue;
    if (Math.abs(inTs - Number(existing.ts || 0)) > RESOURCE_DEDUP_WINDOW_MS) continue;

    const exStatus = Number.isFinite(Number(existing.status)) && Number(existing.status) > 0 ? Number(existing.status) : 0;
    const exFailed = Boolean(existing.failed);

    if (!exFailed && exStatus === 0 && inFailed) {
      existing.failed = true;
      existing.ok = false;
      if (inStatus > 0) existing.status = inStatus;
      if (incoming.statusText) existing.statusText = incoming.statusText;
      if (incoming.error) existing.error = incoming.error;
      if (!existing.durationMs && incoming.durationMs) existing.durationMs = incoming.durationMs;
      if (!existing.transferSize && incoming.transferSize) existing.transferSize = incoming.transferSize;
      if ((!existing.initiatorType || existing.initiatorType === "other" || existing.initiatorType === "resource") && incoming.initiatorType) {
        existing.initiatorType = incoming.initiatorType;
      }
      return { matched: true, becameFailed: true };
    }

    if (exFailed && !inFailed && inStatus === 0) {
      if (!existing.durationMs && incoming.durationMs) existing.durationMs = incoming.durationMs;
      if (!existing.transferSize && incoming.transferSize) existing.transferSize = incoming.transferSize;
      return { matched: true, becameFailed: false };
    }

    if (exFailed && inFailed && (exStatus === 0 || inStatus === 0)) {
      if (exStatus === 0 && inStatus > 0) {
        existing.status = inStatus;
        if (incoming.statusText) existing.statusText = incoming.statusText;
        if (incoming.error) existing.error = incoming.error;
      } else if (!existing.error && incoming.error) {
        existing.error = incoming.error;
      }
      if (!existing.durationMs && incoming.durationMs) existing.durationMs = incoming.durationMs;
      if (!existing.transferSize && incoming.transferSize) existing.transferSize = incoming.transferSize;
      return { matched: true, becameFailed: false };
    }
  }
  return null;
}

function matchesStatusFilter(entry, rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (!s || s === "all") return true;
  const code = Number(entry.status || 0);
  if (s === "0") {
    return code === 0;
  }
  if (s === "err" || s === "error") {
    return (code === 0 && isNetworkEntryFailed(entry)) || Boolean(entry.error);
  }
  if (s === "2xx") return code >= 200 && code < 300;
  if (s === "3xx") return code >= 300 && code < 400;
  if (s === "4xx") return code >= 400 && code < 500;
  if (s === "5xx") return code >= 500 && code < 600;
  const exact = Number(s);
  if (Number.isInteger(exact)) return code === exact;
  return true;
}

export class BrowserBridge {
  constructor({
    broadcastSse = null,
    getClientCount = null,
    broadcastNativeSse = null,
    getNativeClientCount = null,
    logger = console,
    onEvent = null,
    maxConsole = 300,
    maxNetwork = 300,
    defaultTimeoutMs = 20000,
    closedForegroundTabTtlMs = CLOSED_FOREGROUND_TAB_TOMBSTONE_MS,
  } = {}) {
    this.broadcastSse = typeof broadcastSse === "function" ? broadcastSse : null;
    this.getClientCount = typeof getClientCount === "function" ? getClientCount : null;
    this.broadcastNativeSse = typeof broadcastNativeSse === "function" ? broadcastNativeSse : null;
    this.getNativeClientCount = typeof getNativeClientCount === "function" ? getNativeClientCount : null;
    this.logger = logger || console;
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.maxConsole = Math.max(10, Number(maxConsole) || 300);
    this.maxNetwork = Math.max(10, Number(maxNetwork) || 300);
    this.defaultTimeoutMs = Math.max(500, Number(defaultTimeoutMs) || 20000);
    this.closedForegroundTabTtlMs =
      closedForegroundTabTtlMs !== undefined
        ? Math.max(0, Number(closedForegroundTabTtlMs) || 0)
        : CLOSED_FOREGROUND_TAB_TOMBSTONE_MS;

    this._chats = new Map(); // chatId -> { navState, console, network, updatedAt }
    this._pending = new Map(); // cmdId -> { chatId, action, target, tabId, url, channel, resolve, reject, timer }
    this._cmdSeq = 0;
    this._consoleSeq = 0;
    this._networkSeq = 0;
  }

  getPendingCommandCount() {
    return this._pending.size;
  }

  _emitNativeActivity(payload) {
    if (!this.broadcastSse) return;
    try {
      this.broadcastSse("browser_native_activity", payload);
    } catch (err) {
      this.logger?.warn?.(`[browser-bridge] broadcast browser_native_activity failed: ${err.message}`);
    }
  }

  _getBucket(chatId, { create = false } = {}) {
    const cid = String(chatId || "").trim();
    if (!cid) return null;
    let bucket = this._chats.get(cid);
    if (!bucket && create) {
      bucket = {
        navState: { url: "", title: "", loading: false },
        foregroundNavState: { url: "", title: "", loading: false },
        backgroundNavState: { url: "", title: "", loading: false },
        foregroundTabs: new Map(), // tabId -> { tabId, url, title, loading, canGoBack, canGoForward, error, createdAt, updatedAt, lastAccessedAt }
        activeForegroundTabId: "",
        knownForegroundTabIds: new Set(),
        closedForegroundTabIds: new Map(), // tabId -> closedAtMs (short TTL tombstone against late passive telemetry)
        fgTabSeq: 0,
        backgroundTabs: new Map(), // tabId -> { tabId, url, title, loading, canGoBack, canGoForward, error, createdAt, updatedAt, lastAccessedAt }
        activeBackgroundTabId: "",
        bgTabSeq: 0,
        console: [],
        network: [],
        errorCount: 0,
        warnCount: 0,
        failedNetworkCount: 0,
        updatedAt: 0,
      };
      this._chats.set(cid, bucket);
    }
    return bucket || null;
  }

  _allocBackgroundTabId(bucket) {
    let candidate = "";
    do {
      bucket.bgTabSeq = (bucket.bgTabSeq || 0) + 1;
      candidate = `bg-${bucket.bgTabSeq}`;
    } while (bucket.backgroundTabs.has(candidate));
    return candidate;
  }

  _rememberForegroundTabId(bucket, tabId) {
    const clean = String(tabId || "").trim();
    if (!bucket || !clean) return;
    if (!(bucket.knownForegroundTabIds instanceof Set)) {
      bucket.knownForegroundTabIds = new Set();
    }
    bucket.knownForegroundTabIds.add(clean);
    if (bucket.knownForegroundTabIds.size > 256) {
      const oldest = bucket.knownForegroundTabIds.values().next().value;
      if (oldest && oldest !== clean && oldest !== bucket.activeForegroundTabId) {
        bucket.knownForegroundTabIds.delete(oldest);
      }
    }
  }

  _allocForegroundTabId(bucket) {
    let candidate = "";
    do {
      bucket.fgTabSeq = (bucket.fgTabSeq || 0) + 1;
      candidate = `fg-${bucket.fgTabSeq}`;
    } while (
      candidate === bucket.activeForegroundTabId ||
      bucket.foregroundTabs?.has(candidate) ||
      bucket.knownForegroundTabIds?.has(candidate)
    );
    this._rememberForegroundTabId(bucket, candidate);
    return candidate;
  }

  _serializeForegroundTabs(bucket) {
    if (!bucket || !bucket.foregroundTabs || bucket.foregroundTabs.size === 0) return [];
    const activeId = bucket.activeForegroundTabId || "";
    const out = [];
    for (const rec of bucket.foregroundTabs.values()) {
      out.push({
        tabId: rec.tabId,
        url: rec.url || "",
        title: rec.title || "",
        loading: Boolean(rec.loading),
        canGoBack: Boolean(rec.canGoBack),
        canGoForward: Boolean(rec.canGoForward),
        error: rec.error || "",
        active: rec.tabId === activeId,
        createdAt: rec.createdAt || 0,
        updatedAt: rec.updatedAt || 0,
        lastAccessedAt: rec.lastAccessedAt || 0,
      });
    }
    return out;
  }

  _serializeForegroundTabSummaries(bucket) {
    if (!bucket || !bucket.foregroundTabs || bucket.foregroundTabs.size === 0) return [];
    const activeId = bucket.activeForegroundTabId || "";
    const out = [];
    for (const rec of bucket.foregroundTabs.values()) {
      out.push({
        tabId: rec.tabId,
        url: rec.url || "",
        title: rec.title || "",
        loading: Boolean(rec.loading),
        active: rec.tabId === activeId,
        updatedAt: rec.updatedAt || 0,
      });
    }
    return out;
  }

  _syncForegroundNavMirror(bucket, { clearWhenInactive = false } = {}) {
    if (!bucket) return false;
    const activeRec = bucket.activeForegroundTabId ? bucket.foregroundTabs.get(bucket.activeForegroundTabId) : null;
    if (!activeRec && !clearWhenInactive) {
      return false;
    }
    const nextUrl = activeRec ? activeRec.url || "" : "";
    const nextTitle = activeRec ? activeRec.title || "" : "";
    const nextLoading = activeRec ? Boolean(activeRec.loading) : false;

    let changed = false;
    if (bucket.foregroundNavState.url !== nextUrl) {
      bucket.foregroundNavState.url = nextUrl;
      changed = true;
    }
    if (bucket.foregroundNavState.title !== nextTitle) {
      bucket.foregroundNavState.title = nextTitle;
      changed = true;
    }
    if (Boolean(bucket.foregroundNavState.loading) !== nextLoading) {
      bucket.foregroundNavState.loading = nextLoading;
      changed = true;
    }

    const hasFg = Boolean(
      bucket.foregroundNavState.url || bucket.foregroundNavState.title || bucket.foregroundNavState.loading,
    );
    const hasBg = Boolean(
      bucket.backgroundNavState.url || bucket.backgroundNavState.title || bucket.backgroundNavState.loading,
    );
    const effective = hasFg
      ? bucket.foregroundNavState
      : hasBg
        ? bucket.backgroundNavState
        : bucket.foregroundNavState;
    if (effective.url !== bucket.navState.url) {
      bucket.navState.url = effective.url;
      changed = true;
    }
    if (effective.title !== bucket.navState.title) {
      bucket.navState.title = effective.title;
      changed = true;
    }
    if (Boolean(effective.loading) !== bucket.navState.loading) {
      bucket.navState.loading = Boolean(effective.loading);
      changed = true;
    }
    return changed;
  }

  _enforceForegroundTabLimit(bucket, protectedTabId = "", extraProtectedTabIds = null) {
    const evictedTabIds = [];
    if (!bucket || !bucket.foregroundTabs || bucket.foregroundTabs.size <= MAX_FOREGROUND_TABS) {
      return evictedTabIds;
    }
    const protectedSet = new Set();
    if (protectedTabId) protectedSet.add(String(protectedTabId).trim());
    if (bucket.activeForegroundTabId) protectedSet.add(String(bucket.activeForegroundTabId).trim());
    if (Array.isArray(extraProtectedTabIds)) {
      for (const id of extraProtectedTabIds) {
        const clean = String(id || "").trim();
        if (clean) protectedSet.add(clean);
      }
    }
    while (bucket.foregroundTabs.size > MAX_FOREGROUND_TABS) {
      let victim = null;
      for (const rec of bucket.foregroundTabs.values()) {
        if (protectedSet.has(rec.tabId)) continue;
        if (
          !victim ||
          (rec.lastAccessedAt || 0) < (victim.lastAccessedAt || 0) ||
          ((rec.lastAccessedAt || 0) === (victim.lastAccessedAt || 0) && (rec.createdAt || 0) < (victim.createdAt || 0))
        ) {
          victim = rec;
        }
      }
      if (!victim) {
        for (const rec of bucket.foregroundTabs.values()) {
          if (rec.tabId === bucket.activeForegroundTabId || rec.tabId === protectedTabId) continue;
          if (!victim || (rec.lastAccessedAt || 0) < (victim.lastAccessedAt || 0)) {
            victim = rec;
          }
        }
      }
      if (!victim) break;
      bucket.foregroundTabs.delete(victim.tabId);
      evictedTabIds.push(victim.tabId);
    }
    return evictedTabIds;
  }

  _upsertForegroundTab(
    bucket,
    tabId,
    patch = null,
    { makeActive = false, touch = true, extraProtectedTabIds = null } = {},
  ) {
    const tid = String(tabId || "").trim();
    if (!bucket || !tid) {
      return { tab: null, changed: false, created: false, evictedTabIds: [] };
    }
    this._rememberForegroundTabId(bucket, tid);
    const now = Date.now();
    let rec = bucket.foregroundTabs.get(tid);
    let created = false;
    let changed = false;
    if (!rec) {
      rec = {
        tabId: tid,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: "",
        createdAt: now,
        updatedAt: now,
        lastAccessedAt: now,
      };
      bucket.foregroundTabs.set(tid, rec);
      created = true;
      changed = true;
    }
    let urlChanged = false;
    if (patch && typeof patch === "object") {
      if (typeof patch.url === "string") {
        const nextUrl = patch.url.trim().slice(0, 2048);
        const incomingIsBlank = isBlankBackgroundUrl(nextUrl);
        if (nextUrl !== rec.url && (!incomingIsBlank || !rec.url)) {
          rec.url = nextUrl;
          urlChanged = true;
          changed = true;
        }
      }
      if (typeof patch.title === "string") {
        const nextTitle = patch.title.slice(0, 512);
        if (nextTitle !== rec.title && (nextTitle.trim().length > 0 || urlChanged || !rec.title)) {
          rec.title = nextTitle;
          changed = true;
        }
      }
      if (patch.loading !== undefined && Boolean(patch.loading) !== rec.loading) {
        rec.loading = Boolean(patch.loading);
        changed = true;
      }
      if (patch.canGoBack !== undefined && Boolean(patch.canGoBack) !== rec.canGoBack) {
        rec.canGoBack = Boolean(patch.canGoBack);
        changed = true;
      }
      if (patch.canGoForward !== undefined && Boolean(patch.canGoForward) !== rec.canGoForward) {
        rec.canGoForward = Boolean(patch.canGoForward);
        changed = true;
      }
      if (typeof patch.error === "string") {
        const nextErr = patch.error.slice(0, 1024);
        if (nextErr !== rec.error) {
          rec.error = nextErr;
          changed = true;
        }
      }
    }
    if (changed) rec.updatedAt = now;
    if (touch) rec.lastAccessedAt = now;

    if (makeActive) {
      if (bucket.activeForegroundTabId !== tid) {
        bucket.activeForegroundTabId = tid;
        changed = true;
      }
    }
    const evictedTabIds = this._enforceForegroundTabLimit(bucket, tid, extraProtectedTabIds);
    if (evictedTabIds.length > 0) changed = true;
    if (makeActive || bucket.activeForegroundTabId === tid) {
      if (this._syncForegroundNavMirror(bucket)) changed = true;
    }
    return { tab: rec, changed, created, evictedTabIds };
  }

  getForegroundTabs(chatId) {
    const bucket = this._getBucket(chatId, { create: false });
    const foregroundTabs = this._serializeForegroundTabs(bucket);
    return {
      activeForegroundTabId: bucket?.activeForegroundTabId || "",
      foregroundTabs,
      tabs: foregroundTabs,
    };
  }

  _pruneClosedForegroundTabTombstones(bucket, now = Date.now()) {
    if (!bucket || !(bucket.closedForegroundTabIds instanceof Map) || bucket.closedForegroundTabIds.size === 0) return;
    const ttl = this.closedForegroundTabTtlMs;
    for (const [id, closedAt] of bucket.closedForegroundTabIds.entries()) {
      if (ttl <= 0 || now - closedAt >= ttl) {
        bucket.closedForegroundTabIds.delete(id);
      }
    }
  }

  _markForegroundTabClosed(bucket, tabId, now = Date.now()) {
    const clean = String(tabId || "").trim();
    if (!bucket || !clean || this.closedForegroundTabTtlMs <= 0) return;
    if (!(bucket.closedForegroundTabIds instanceof Map)) {
      bucket.closedForegroundTabIds = new Map();
    }
    this._pruneClosedForegroundTabTombstones(bucket, now);
    bucket.closedForegroundTabIds.set(clean, now);
  }

  _clearForegroundTabClosedTombstone(bucket, tabId) {
    const clean = String(tabId || "").trim();
    if (!bucket || !clean || !(bucket.closedForegroundTabIds instanceof Map)) return;
    bucket.closedForegroundTabIds.delete(clean);
  }

  _isForegroundTabClosedTombstoned(bucket, tabId, now = Date.now()) {
    const clean = String(tabId || "").trim();
    if (!bucket || !clean || !(bucket.closedForegroundTabIds instanceof Map)) return false;
    const closedAt = bucket.closedForegroundTabIds.get(clean);
    if (closedAt === undefined) return false;
    if (this.closedForegroundTabTtlMs <= 0 || now - closedAt >= this.closedForegroundTabTtlMs) {
      bucket.closedForegroundTabIds.delete(clean);
      return false;
    }
    return true;
  }

  closeForegroundTabRecord(chatId, tabId = "") {
    const cid = String(chatId || "").trim();
    const explicitId = String(tabId || "").trim();
    const bucket = this._getBucket(cid, { create: false });
    if (!bucket || !bucket.foregroundTabs || bucket.foregroundTabs.size === 0) {
      if (bucket && explicitId) {
        this._markForegroundTabClosed(bucket, explicitId);
      }
      return {
        closed: false,
        closedTabId: "",
        activeForegroundTabId: bucket?.activeForegroundTabId || "",
        foregroundTabs: [],
        tabs: [],
        summary: this.getSummary(cid),
      };
    }
    const targetId = String(explicitId || bucket.activeForegroundTabId || "").trim();
    if (!targetId || !bucket.foregroundTabs.has(targetId)) {
      if (targetId) {
        this._markForegroundTabClosed(bucket, targetId);
      }
      const serialized = this._serializeForegroundTabs(bucket);
      return {
        closed: false,
        closedTabId: "",
        activeForegroundTabId: bucket.activeForegroundTabId || "",
        foregroundTabs: serialized,
        tabs: serialized,
        summary: this.getSummary(cid),
      };
    }
    bucket.foregroundTabs.delete(targetId);
    this._markForegroundTabClosed(bucket, targetId);
    if (bucket.activeForegroundTabId === targetId) {
      let nextActive = null;
      for (const rec of bucket.foregroundTabs.values()) {
        if (
          !nextActive ||
          (rec.lastAccessedAt || 0) > (nextActive.lastAccessedAt || 0) ||
          ((rec.lastAccessedAt || 0) === (nextActive.lastAccessedAt || 0) && (rec.createdAt || 0) > (nextActive.createdAt || 0))
        ) {
          nextActive = rec;
        }
      }
      bucket.activeForegroundTabId = nextActive ? nextActive.tabId : "";
    }
    this._syncForegroundNavMirror(bucket, { clearWhenInactive: true });
    bucket.updatedAt = Date.now();
    this._emitEvent("browser_tab_closed", { chatId: cid, tabId: targetId, target: "foreground" });
    const serialized = this._serializeForegroundTabs(bucket);
    return {
      closed: true,
      closedTabId: targetId,
      activeForegroundTabId: bucket.activeForegroundTabId || "",
      foregroundTabs: serialized,
      tabs: serialized,
      summary: this.getSummary(cid),
    };
  }

  _serializeBackgroundTabs(bucket) {
    if (!bucket || !bucket.backgroundTabs || bucket.backgroundTabs.size === 0) return [];
    const activeId = bucket.activeBackgroundTabId || "";
    const out = [];
    for (const rec of bucket.backgroundTabs.values()) {
      out.push({
        tabId: rec.tabId,
        url: rec.url || "",
        title: rec.title || "",
        loading: Boolean(rec.loading),
        canGoBack: Boolean(rec.canGoBack),
        canGoForward: Boolean(rec.canGoForward),
        error: rec.error || "",
        active: rec.tabId === activeId,
        createdAt: rec.createdAt || 0,
        updatedAt: rec.updatedAt || 0,
        lastAccessedAt: rec.lastAccessedAt || 0,
      });
    }
    return out;
  }

  _serializeBackgroundTabSummaries(bucket) {
    if (!bucket || !bucket.backgroundTabs || bucket.backgroundTabs.size === 0) return [];
    const activeId = bucket.activeBackgroundTabId || "";
    const out = [];
    for (const rec of bucket.backgroundTabs.values()) {
      out.push({
        tabId: rec.tabId,
        url: rec.url || "",
        title: rec.title || "",
        loading: Boolean(rec.loading),
        active: rec.tabId === activeId,
        updatedAt: rec.updatedAt || 0,
      });
    }
    return out;
  }

  _syncBackgroundNavMirror(bucket) {
    if (!bucket) return false;
    const activeRec = bucket.activeBackgroundTabId ? bucket.backgroundTabs.get(bucket.activeBackgroundTabId) : null;
    const nextUrl = activeRec ? activeRec.url || "" : "";
    const nextTitle = activeRec ? activeRec.title || "" : "";
    const nextLoading = activeRec ? Boolean(activeRec.loading) : false;

    let changed = false;
    if (bucket.backgroundNavState.url !== nextUrl) {
      bucket.backgroundNavState.url = nextUrl;
      changed = true;
    }
    if (bucket.backgroundNavState.title !== nextTitle) {
      bucket.backgroundNavState.title = nextTitle;
      changed = true;
    }
    if (Boolean(bucket.backgroundNavState.loading) !== nextLoading) {
      bucket.backgroundNavState.loading = nextLoading;
      changed = true;
    }

    const hasFg = Boolean(
      bucket.foregroundNavState.url || bucket.foregroundNavState.title || bucket.foregroundNavState.loading,
    );
    const hasBg = Boolean(
      bucket.backgroundNavState.url || bucket.backgroundNavState.title || bucket.backgroundNavState.loading,
    );
    const effective = hasFg
      ? bucket.foregroundNavState
      : hasBg
        ? bucket.backgroundNavState
        : bucket.foregroundNavState;
    if (effective.url !== bucket.navState.url) {
      bucket.navState.url = effective.url;
      changed = true;
    }
    if (effective.title !== bucket.navState.title) {
      bucket.navState.title = effective.title;
      changed = true;
    }
    if (Boolean(effective.loading) !== bucket.navState.loading) {
      bucket.navState.loading = Boolean(effective.loading);
      changed = true;
    }
    return changed;
  }

  _enforceBackgroundTabLimit(bucket, protectedTabId = "", extraProtectedTabIds = null) {
    const evictedTabIds = [];
    if (!bucket || !bucket.backgroundTabs || bucket.backgroundTabs.size <= MAX_BACKGROUND_TABS) {
      return evictedTabIds;
    }
    const protectedSet = new Set();
    if (protectedTabId) protectedSet.add(String(protectedTabId).trim());
    if (bucket.activeBackgroundTabId) protectedSet.add(String(bucket.activeBackgroundTabId).trim());
    if (Array.isArray(extraProtectedTabIds)) {
      for (const id of extraProtectedTabIds) {
        const clean = String(id || "").trim();
        if (clean) protectedSet.add(clean);
      }
    }
    while (bucket.backgroundTabs.size > MAX_BACKGROUND_TABS) {
      let victim = null;
      for (const rec of bucket.backgroundTabs.values()) {
        if (protectedSet.has(rec.tabId)) continue;
        if (
          !victim ||
          (rec.lastAccessedAt || 0) < (victim.lastAccessedAt || 0) ||
          ((rec.lastAccessedAt || 0) === (victim.lastAccessedAt || 0) && (rec.createdAt || 0) < (victim.createdAt || 0))
        ) {
          victim = rec;
        }
      }
      if (!victim) {
        for (const rec of bucket.backgroundTabs.values()) {
          if (rec.tabId === protectedTabId) continue;
          if (!victim || (rec.lastAccessedAt || 0) < (victim.lastAccessedAt || 0)) {
            victim = rec;
          }
        }
      }
      if (!victim) break;
      bucket.backgroundTabs.delete(victim.tabId);
      evictedTabIds.push(victim.tabId);
    }
    return evictedTabIds;
  }

  _upsertBackgroundTab(
    bucket,
    tabId,
    patch = null,
    { makeActive = false, touch = true, extraProtectedTabIds = null } = {},
  ) {
    const tid = String(tabId || "").trim();
    if (!bucket || !tid) {
      return { tab: null, changed: false, created: false, evictedTabIds: [] };
    }
    const now = Date.now();
    let rec = bucket.backgroundTabs.get(tid);
    let created = false;
    let changed = false;
    if (!rec) {
      rec = {
        tabId: tid,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: "",
        createdAt: now,
        updatedAt: now,
        lastAccessedAt: now,
      };
      bucket.backgroundTabs.set(tid, rec);
      created = true;
      changed = true;
    }
    if (patch && typeof patch === "object") {
      if (typeof patch.url === "string") {
        const nextUrl = patch.url.slice(0, 2048);
        if (nextUrl !== rec.url) {
          rec.url = nextUrl;
          changed = true;
        }
      }
      if (typeof patch.title === "string") {
        const nextTitle = patch.title.slice(0, 512);
        if (nextTitle !== rec.title) {
          rec.title = nextTitle;
          changed = true;
        }
      }
      if (patch.loading !== undefined && Boolean(patch.loading) !== rec.loading) {
        rec.loading = Boolean(patch.loading);
        changed = true;
      }
      if (patch.canGoBack !== undefined && Boolean(patch.canGoBack) !== rec.canGoBack) {
        rec.canGoBack = Boolean(patch.canGoBack);
        changed = true;
      }
      if (patch.canGoForward !== undefined && Boolean(patch.canGoForward) !== rec.canGoForward) {
        rec.canGoForward = Boolean(patch.canGoForward);
        changed = true;
      }
      if (typeof patch.error === "string") {
        const nextErr = patch.error.slice(0, 1024);
        if (nextErr !== rec.error) {
          rec.error = nextErr;
          changed = true;
        }
      }
    }
    if (changed) rec.updatedAt = now;
    if (touch) rec.lastAccessedAt = now;

    if (makeActive || !bucket.activeBackgroundTabId || !bucket.backgroundTabs.has(bucket.activeBackgroundTabId)) {
      if (bucket.activeBackgroundTabId !== tid) {
        bucket.activeBackgroundTabId = tid;
        changed = true;
      }
    }
    const evictedTabIds = this._enforceBackgroundTabLimit(bucket, tid, extraProtectedTabIds);
    if (evictedTabIds.length > 0) changed = true;
    if (this._syncBackgroundNavMirror(bucket)) changed = true;
    return { tab: rec, changed, created, evictedTabIds };
  }

  getBackgroundTabs(chatId) {
    const bucket = this._getBucket(chatId, { create: false });
    return {
      activeBackgroundTabId: bucket?.activeBackgroundTabId || "",
      tabs: this._serializeBackgroundTabs(bucket),
    };
  }

  closeBackgroundTabRecord(chatId, tabId = "") {
    const cid = String(chatId || "").trim();
    const bucket = this._getBucket(cid, { create: false });
    if (!bucket || !bucket.backgroundTabs || bucket.backgroundTabs.size === 0) {
      return {
        closed: false,
        closedTabId: "",
        activeBackgroundTabId: "",
        tabs: [],
        summary: this.getSummary(cid),
      };
    }
    const targetId = String(tabId || bucket.activeBackgroundTabId || "").trim();
    if (!targetId || !bucket.backgroundTabs.has(targetId)) {
      return {
        closed: false,
        closedTabId: "",
        activeBackgroundTabId: bucket.activeBackgroundTabId || "",
        tabs: this._serializeBackgroundTabs(bucket),
        summary: this.getSummary(cid),
      };
    }
    bucket.backgroundTabs.delete(targetId);
    if (bucket.activeBackgroundTabId === targetId) {
      let nextActive = null;
      for (const rec of bucket.backgroundTabs.values()) {
        if (
          !nextActive ||
          (rec.lastAccessedAt || 0) > (nextActive.lastAccessedAt || 0) ||
          ((rec.lastAccessedAt || 0) === (nextActive.lastAccessedAt || 0) && (rec.createdAt || 0) > (nextActive.createdAt || 0))
        ) {
          nextActive = rec;
        }
      }
      bucket.activeBackgroundTabId = nextActive ? nextActive.tabId : "";
    }
    this._syncBackgroundNavMirror(bucket);
    bucket.updatedAt = Date.now();
    this._emitEvent("browser_tab_closed", { chatId: cid, tabId: targetId });
    return {
      closed: true,
      closedTabId: targetId,
      activeBackgroundTabId: bucket.activeBackgroundTabId || "",
      tabs: this._serializeBackgroundTabs(bucket),
      summary: this.getSummary(cid),
    };
  }

  _trimConsole(bucket) {
    if (bucket.console.length <= this.maxConsole) return;
    const excess = bucket.console.length - this.maxConsole;
    for (let i = 0; i < excess; i++) {
      const lvl = bucket.console[i]?.level;
      if (lvl === "error") bucket.errorCount--;
      else if (lvl === "warn") bucket.warnCount--;
    }
    bucket.console.splice(0, excess);
  }

  _trimNetwork(bucket) {
    if (bucket.network.length <= this.maxNetwork) return;
    const excess = bucket.network.length - this.maxNetwork;
    for (let i = 0; i < excess; i++) {
      if (bucket.network[i]?.failed) bucket.failedNetworkCount--;
    }
    bucket.network.splice(0, excess);
  }

  _applyNavState(bucket, rawNav, slot = "foreground") {
    if (!bucket || !rawNav || typeof rawNav !== "object") return false;
    const targetSlot = normalizeBrowserSlot(rawNav.source || slot, "foreground");
    const slotNav = targetSlot === "background" ? bucket.backgroundNavState : bucket.foregroundNavState;
    let changed = false;
    if (typeof rawNav.url === "string" && rawNav.url !== slotNav.url) {
      slotNav.url = rawNav.url.slice(0, 2048);
      changed = true;
    }
    if (typeof rawNav.title === "string" && rawNav.title !== slotNav.title) {
      slotNav.title = rawNav.title.slice(0, 512);
      changed = true;
    }
    if (rawNav.loading !== undefined && Boolean(rawNav.loading) !== slotNav.loading) {
      slotNav.loading = Boolean(rawNav.loading);
      changed = true;
    }
    const hasFg = Boolean(
      bucket.foregroundNavState.url || bucket.foregroundNavState.title || bucket.foregroundNavState.loading,
    );
    const hasBg = Boolean(
      bucket.backgroundNavState.url || bucket.backgroundNavState.title || bucket.backgroundNavState.loading,
    );
    const effective =
      targetSlot === "foreground"
        ? bucket.foregroundNavState
        : hasFg
          ? bucket.foregroundNavState
          : hasBg
            ? bucket.backgroundNavState
            : bucket.foregroundNavState;
    if (effective.url !== bucket.navState.url) {
      bucket.navState.url = effective.url;
      changed = true;
    }
    if (effective.title !== bucket.navState.title) {
      bucket.navState.title = effective.title;
      changed = true;
    }
    if (Boolean(effective.loading) !== bucket.navState.loading) {
      bucket.navState.loading = Boolean(effective.loading);
      changed = true;
    }
    return changed;
  }

  _emitEvent(type, payload) {
    if (!this.onEvent) return;
    try {
      this.onEvent(type, payload);
    } catch (err) {
      this.logger?.warn?.(`[browser-bridge] onEvent(${type}) failed: ${err.message}`);
    }
  }

  ingestTelemetry(chatId, { events = [], navState = null, source = "", tabId = "" } = {}) {
    const cid = String(chatId || "").trim();
    if (!cid) throw makeHttpError("Missing chatId", 400);

    const bucket = this._getBucket(cid, { create: true });
    const batchSource = normalizeBrowserSlot(source || navState?.source, "foreground");
    const cleanTabId = String(tabId || navState?.tabId || "").trim();
    let addedConsole = 0;
    let addedNetwork = 0;
    let updatedNetwork = false;
    let navChanged = false;
    let evictedTabIds = [];
    let evictedFgTabIds = [];
    const batchResourceIds = new Set();

    let fgTabTombstoned = false;
    if (batchSource === "foreground" && cleanTabId) {
      this._rememberForegroundTabId(bucket, cleanTabId);
      if (navState && typeof navState === "object" && navState.makeActive === true) {
        this._clearForegroundTabClosedTombstone(bucket, cleanTabId);
      } else if (this._isForegroundTabClosedTombstoned(bucket, cleanTabId)) {
        fgTabTombstoned = true;
      }
    }

    if (navState && typeof navState === "object") {
      if (batchSource === "background" && cleanTabId) {
        const openerTabId = String(navState.openedFromTabId || "").trim();
        const up = this._upsertBackgroundTab(bucket, cleanTabId, navState, {
          makeActive: Boolean(navState.makeActive === true || !bucket.activeBackgroundTabId),
          touch: true,
          extraProtectedTabIds: openerTabId ? [openerTabId] : null,
        });
        navChanged = up.changed || navChanged;
        evictedTabIds = up.evictedTabIds;
      } else if (batchSource === "foreground" && cleanTabId) {
        if (!fgTabTombstoned) {
          const shouldActivateFg = Boolean(
            navState.makeActive === true ||
              !bucket.activeForegroundTabId ||
              bucket.activeForegroundTabId === cleanTabId,
          );
          const up = this._upsertForegroundTab(bucket, cleanTabId, navState, {
            makeActive: shouldActivateFg,
            touch: shouldActivateFg,
          });
          navChanged = up.changed || navChanged;
          evictedFgTabIds = up.evictedTabIds;
        }
      } else {
        const prevFgUrl = bucket.foregroundNavState.url;
        const prevFgTitle = bucket.foregroundNavState.title;
        const prevFgLoading = Boolean(bucket.foregroundNavState.loading);
        if (this._applyNavState(bucket, navState, batchSource)) {
          navChanged = true;
        }
        const fgNavUpdated =
          bucket.foregroundNavState.url !== prevFgUrl ||
          bucket.foregroundNavState.title !== prevFgTitle ||
          Boolean(bucket.foregroundNavState.loading) !== prevFgLoading;
        if (batchSource === "foreground" && !cleanTabId && fgNavUpdated && bucket.activeForegroundTabId) {
          bucket.activeForegroundTabId = "";
          navChanged = true;
        }
        if (batchSource === "background" && bucket.activeBackgroundTabId && bucket.backgroundTabs.has(bucket.activeBackgroundTabId)) {
          const up = this._upsertBackgroundTab(bucket, bucket.activeBackgroundTabId, navState, {
            makeActive: false,
            touch: false,
          });
          if (up.changed) navChanged = true;
        }
      }
    } else if (batchSource === "background" && cleanTabId && !bucket.backgroundTabs.has(cleanTabId)) {
      const up = this._upsertBackgroundTab(bucket, cleanTabId, null, {
        makeActive: !bucket.activeBackgroundTabId,
        touch: true,
      });
      if (up.changed) navChanged = true;
      evictedTabIds = up.evictedTabIds;
    } else if (batchSource === "foreground" && cleanTabId && !fgTabTombstoned && !bucket.foregroundTabs.has(cleanTabId)) {
      const shouldActivateFg = !bucket.activeForegroundTabId;
      const up = this._upsertForegroundTab(bucket, cleanTabId, null, {
        makeActive: shouldActivateFg,
        touch: shouldActivateFg,
      });
      if (up.changed) navChanged = true;
      evictedFgTabIds = up.evictedTabIds;
    }

    for (const rawEv of Array.isArray(events) ? events : []) {
      if (!rawEv || typeof rawEv !== "object") continue;
      const category = String(rawEv.category || "").trim().toLowerCase();

      if (category === "console") {
        const evSlot = normalizeBrowserSlot(rawEv.telemetrySource || rawEv.slot || source, batchSource);
        const slotUrl =
          evSlot === "background"
            ? (cleanTabId && bucket.backgroundTabs.get(cleanTabId)?.url) || bucket.backgroundNavState.url
            : (cleanTabId && bucket.foregroundTabs.get(cleanTabId)?.url) || bucket.foregroundNavState.url;
        const level = normalizeConsoleLevel(rawEv.level);
        const ts = Number.isFinite(Number(rawEv.ts)) && Number(rawEv.ts) > 0 ? Number(rawEv.ts) : Date.now();
        const text = redactSensitiveText(rawEv.text ?? rawEv.argsPreview ?? "", MAX_PREVIEW_CHARS);
        const argsPreview = redactSensitiveText(rawEv.argsPreview ?? "", MAX_PREVIEW_CHARS);
        const scriptSource = String(rawEv.source || "").slice(0, 512);
        const stack = redactSensitiveText(rawEv.stack ?? "", MAX_PREVIEW_CHARS);
        const pageUrl = String(rawEv.pageUrl || slotUrl || bucket.navState.url || "").slice(0, 2048);

        bucket.console.push({
          id: `clog_${++this._consoleSeq}`,
          category: "console",
          level,
          text,
          argsPreview,
          source: scriptSource,
          telemetrySource: evSlot,
          stack,
          pageUrl,
          ts,
        });
        if (level === "error") bucket.errorCount++;
        else if (level === "warn") bucket.warnCount++;
        if (bucket.console.length > this.maxConsole * 2) {
          this._trimConsole(bucket);
        }
        addedConsole++;
        continue;
      }

      if (category === "network") {
        const evSlot = normalizeBrowserSlot(rawEv.telemetrySource || rawEv.slot || rawEv.source || source, batchSource);
        const slotUrl =
          evSlot === "background"
            ? (cleanTabId && bucket.backgroundTabs.get(cleanTabId)?.url) || bucket.backgroundNavState.url
            : (cleanTabId && bucket.foregroundTabs.get(cleanTabId)?.url) || bucket.foregroundNavState.url;
        const kind = normalizeNetworkKind(rawEv.kind);
        const ts = Number.isFinite(Number(rawEv.ts)) && Number(rawEv.ts) > 0 ? Number(rawEv.ts) : Date.now();
        const url = String(rawEv.url || "").trim().slice(0, 2048);
        const method = String(rawEv.method || "GET").trim().toUpperCase().slice(0, 16) || "GET";
        const status =
          rawEv.status !== undefined && rawEv.status !== null && rawEv.status !== "" && Number.isFinite(Number(rawEv.status))
            ? Number(rawEv.status)
            : 0;
        const statusText = String(rawEv.statusText || "").slice(0, 128);
        const error = redactSensitiveText(rawEv.error || "", 1024);
        const durationMs = Number.isFinite(Number(rawEv.durationMs)) ? Math.max(0, Math.round(Number(rawEv.durationMs))) : 0;
        const transferSize = Number.isFinite(Number(rawEv.transferSize)) ? Math.max(0, Math.round(Number(rawEv.transferSize))) : 0;
        const initiatorType = String(rawEv.initiatorType || kind).slice(0, 64);
        const requestBodyPreview = redactSensitiveText(rawEv.requestBodyPreview ?? "", MAX_PREVIEW_CHARS);
        const responseBodyPreview = redactSensitiveText(rawEv.responseBodyPreview ?? "", MAX_PREVIEW_CHARS);
        const pageUrl = String(rawEv.pageUrl || slotUrl || bucket.navState.url || "").slice(0, 2048);

        const failed =
          (rawEv.failed !== undefined ? Boolean(rawEv.failed) : rawEv.ok === false || Boolean(error)) ||
          status >= 400 ||
          (kind !== "resource" && status === 0);
        const ok = rawEv.ok !== undefined && !failed ? Boolean(rawEv.ok) : !failed;

        let replacedFromBatch = false;
        // Deduplicate `resource` entry if a matching `fetch`/`xhr` entry with same URL & slot arrived within 1500ms
        if (kind === "resource" && url) {
          let duplicateOf = null;
          for (let i = bucket.network.length - 1; i >= 0; i--) {
            const existing = bucket.network[i];
            if (
              (existing.kind === "fetch" || existing.kind === "xhr") &&
              existing.url === url &&
              normalizeBrowserSlot(existing.telemetrySource || existing.source, "foreground") === evSlot &&
              Math.abs(ts - existing.ts) <= RESOURCE_DEDUP_WINDOW_MS
            ) {
              duplicateOf = existing;
              break;
            }
          }
          if (duplicateOf) {
            if (!duplicateOf.transferSize && transferSize > 0) {
              duplicateOf.transferSize = transferSize;
            }
            continue;
          }
          const reconciled = reconcileResourceNetworkEntry(bucket.network, {
            kind,
            url,
            status,
            statusText,
            ok,
            failed,
            durationMs,
            transferSize,
            initiatorType,
            error,
            source: evSlot,
            telemetrySource: evSlot,
            ts,
          });
          if (reconciled?.matched) {
            if (reconciled.becameFailed) bucket.failedNetworkCount++;
            updatedNetwork = true;
            continue;
          }
        } else if ((kind === "fetch" || kind === "xhr") && url) {
          // If a PerformanceObserver `resource` entry arrived slightly before `fetch`/`xhr`, replace it cleanly
          for (let i = bucket.network.length - 1; i >= 0; i--) {
            const existing = bucket.network[i];
            if (
              existing.kind === "resource" &&
              existing.url === url &&
              normalizeBrowserSlot(existing.telemetrySource || existing.source, "foreground") === evSlot &&
              Math.abs(ts - existing.ts) <= RESOURCE_DEDUP_WINDOW_MS
            ) {
              if (batchResourceIds.has(existing.id)) replacedFromBatch = true;
              if (existing.failed) bucket.failedNetworkCount--;
              bucket.network.splice(i, 1);
              break;
            }
          }
        }

        const newId = `nlog_${++this._networkSeq}`;
        if (kind === "resource") batchResourceIds.add(newId);
        bucket.network.push({
          id: newId,
          category: "network",
          kind,
          method,
          url,
          status,
          statusText,
          ok,
          failed,
          durationMs,
          transferSize,
          initiatorType,
          requestBodyPreview,
          responseBodyPreview,
          error,
          source: evSlot,
          telemetrySource: evSlot,
          pageUrl,
          ts,
        });
        if (failed) bucket.failedNetworkCount++;
        if (bucket.network.length > this.maxNetwork * 2) {
          this._trimNetwork(bucket);
        }
        if (!replacedFromBatch) {
          addedNetwork++;
        }
      }
    }

    this._trimConsole(bucket);
    this._trimNetwork(bucket);

    const hasChange = navChanged || addedConsole > 0 || addedNetwork > 0 || updatedNetwork;
    if (hasChange) {
      bucket.updatedAt = Date.now();
    }

    const summary = this.getSummary(cid);
    if (hasChange || evictedTabIds.length > 0 || evictedFgTabIds.length > 0) {
      this._emitEvent("browser_telemetry", {
        chatId: cid,
        source: batchSource,
        ...(cleanTabId ? { tabId: cleanTabId } : {}),
        activeForegroundTabId: bucket.activeForegroundTabId || "",
        foregroundTabs: this._serializeForegroundTabSummaries(bucket),
        activeBackgroundTabId: bucket.activeBackgroundTabId || "",
        backgroundTabs: this._serializeBackgroundTabSummaries(bucket),
        ...(evictedTabIds.length ? { evictedTabIds } : {}),
        ...(evictedFgTabIds.length ? { evictedForegroundTabIds: evictedFgTabIds } : {}),
        summary,
        addedConsole,
        addedNetwork,
      });
    }
    return summary;
  }

  getConsoleLogs(chatId, { level = "all", q = "", limit = 100, since = 0, source = "all" } = {}) {
    const bucket = this._getBucket(chatId, { create: false });
    const navState = bucket ? { ...bucket.navState } : { url: "", title: "", loading: false };
    const all = bucket ? bucket.console : [];

    const errorCount = bucket ? bucket.errorCount : 0;
    const warnCount = bucket ? bucket.warnCount : 0;

    const levelNorm = String(level || "all").trim().toLowerCase();
    const sourceNorm = String(source || "all").trim().toLowerCase();
    const query = String(q || "").trim().toLowerCase();
    const sinceTs = Number(since) || 0;
    const maxItems = Math.max(1, Math.min(500, Number(limit) || 100));

    const filtered = all.filter((e) => {
      if (levelNorm && levelNorm !== "all" && e.level !== levelNorm) return false;
      if (sourceNorm === "foreground" || sourceNorm === "background") {
        if (normalizeBrowserSlot(e.telemetrySource, "foreground") !== sourceNorm) return false;
      }
      if (sinceTs > 0 && e.ts < sinceTs) return false;
      if (query) {
        const hay = `${e.text}\n${e.argsPreview}\n${e.source}\n${e.stack}\n${e.pageUrl}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    return {
      entries: filtered.slice(-maxItems),
      total: filtered.length,
      errorCount,
      warnCount,
      navState,
    };
  }

  getNetworkLogs(chatId, { failedOnly = false, kind = "all", filter = "", status = "", limit = 100, since = 0, source = "all" } = {}) {
    const bucket = this._getBucket(chatId, { create: false });
    const navState = bucket ? { ...bucket.navState } : { url: "", title: "", loading: false };
    const all = bucket ? bucket.network : [];

    const failedCount = bucket ? bucket.failedNetworkCount : 0;

    const kindNorm = String(kind || "all").trim().toLowerCase();
    const sourceNorm = String(source || "all").trim().toLowerCase();
    const q = String(filter || "").trim().toLowerCase();
    const sinceTs = Number(since) || 0;
    const maxItems = Math.max(1, Math.min(500, Number(limit) || 100));

    const filtered = all.filter((e) => {
      if (failedOnly && !e.failed) return false;
      if (sourceNorm === "foreground" || sourceNorm === "background") {
        if (normalizeBrowserSlot(e.telemetrySource || e.source, "foreground") !== sourceNorm) return false;
      }
      if (kindNorm && kindNorm !== "all") {
        if (kindNorm === "api") {
          if (e.kind !== "fetch" && e.kind !== "xhr") return false;
        } else if (e.kind !== kindNorm) {
          return false;
        }
      }
      if (status && !matchesStatusFilter(e, status)) return false;
      if (sinceTs > 0 && e.ts < sinceTs) return false;
      if (q) {
        const hay = `${e.method} ${e.url} ${e.status} ${e.statusText} ${e.error} ${e.initiatorType} ${e.requestBodyPreview} ${e.responseBodyPreview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return {
      entries: filtered.slice(-maxItems),
      total: filtered.length,
      failedCount,
      navState,
    };
  }

  clearTelemetry(chatId, { scope = "all" } = {}) {
    const cid = String(chatId || "").trim();
    const rawScope = String(scope || "all").trim().toLowerCase();
    const s = rawScope === "console" || rawScope === "network" ? rawScope : "all";
    const bucket = this._getBucket(cid, { create: false });
    if (bucket) {
      if (s === "console" || s === "all") {
        bucket.console = [];
        bucket.errorCount = 0;
        bucket.warnCount = 0;
      }
      if (s === "network" || s === "all") {
        bucket.network = [];
        bucket.failedNetworkCount = 0;
      }
      bucket.updatedAt = Date.now();
    }
    const summary = this.getSummary(cid);
    this._emitEvent("browser_telemetry", {
      chatId: cid,
      activeForegroundTabId: bucket?.activeForegroundTabId || "",
      foregroundTabs: this._serializeForegroundTabSummaries(bucket),
      summary,
      addedConsole: 0,
      addedNetwork: 0,
      clearedScope: s,
    });
    return summary;
  }

  getSummary(chatId) {
    const bucket = this._getBucket(chatId, { create: false });
    if (!bucket) {
      return {
        url: "",
        title: "",
        loading: false,
        foregroundNavState: { url: "", title: "", loading: false },
        backgroundNavState: { url: "", title: "", loading: false },
        activeForegroundTabId: "",
        foregroundTabs: [],
        activeBackgroundTabId: "",
        backgroundTabs: [],
        consoleTotal: 0,
        errorCount: 0,
        warnCount: 0,
        networkTotal: 0,
        failedNetworkCount: 0,
        updatedAt: 0,
      };
    }

    return {
      url: bucket.navState.url || "",
      title: bucket.navState.title || "",
      loading: Boolean(bucket.navState.loading),
      foregroundNavState: { ...bucket.foregroundNavState },
      backgroundNavState: { ...bucket.backgroundNavState },
      activeForegroundTabId: bucket.activeForegroundTabId || "",
      foregroundTabs: this._serializeForegroundTabs(bucket),
      activeBackgroundTabId: bucket.activeBackgroundTabId || "",
      backgroundTabs: this._serializeBackgroundTabs(bucket),
      consoleTotal: bucket.console.length,
      errorCount: bucket.errorCount,
      warnCount: bucket.warnCount,
      networkTotal: bucket.network.length,
      failedNetworkCount: bucket.failedNetworkCount,
      updatedAt: bucket.updatedAt || 0,
    };
  }

  _resolveBackgroundCommandTab(
    bucket,
    act,
    cleanParams,
    { explicitTabId = "", newTab = false, reuseTab = false, sameTab = false, silent = false } = {},
  ) {
    let resolvedTabId = explicitTabId;
    let evictedTabIds = [];

    if (!bucket) {
      if (act === "switch_tab") {
        if (!explicitTabId) throw makeHttpError("Missing tabId for switch_tab", 400);
        throw makeHttpError(`Background tab not found: ${explicitTabId}`, 404);
      }
      if (act === "close_tab") {
        return { resolvedTabId: "", evictedTabIds: [] };
      }
      return { resolvedTabId: explicitTabId || "bg-1", evictedTabIds: [] };
    }

    if (act === "new_tab") {
      resolvedTabId = explicitTabId && !bucket.backgroundTabs.has(explicitTabId)
        ? explicitTabId
        : this._allocBackgroundTabId(bucket);
      const rawUrl = typeof cleanParams.url === "string" ? cleanParams.url.trim() : "";
      const up = this._upsertBackgroundTab(
        bucket,
        resolvedTabId,
        rawUrl ? { url: rawUrl, loading: true, error: "" } : { loading: false },
        { makeActive: true, touch: !silent },
      );
      evictedTabIds = up.evictedTabIds;
      return { resolvedTabId, evictedTabIds };
    }

    if (act === "switch_tab") {
      const wantId = explicitTabId;
      if (!wantId) throw makeHttpError("Missing tabId for switch_tab", 400);
      if (!bucket.backgroundTabs.has(wantId)) {
        throw makeHttpError(`Background tab not found: ${wantId}`, 404);
      }
      const up = this._upsertBackgroundTab(bucket, wantId, null, { makeActive: true, touch: !silent });
      evictedTabIds = up.evictedTabIds;
      return { resolvedTabId: wantId, evictedTabIds };
    }

    if (act === "close_tab") {
      const wantId = explicitTabId || bucket.activeBackgroundTabId || "";
      if (!wantId) {
        return { resolvedTabId: "", evictedTabIds: [] };
      }
      return { resolvedTabId: wantId, evictedTabIds: [] };
    }

    if (act === "navigate") {
      const wantsNewTab = Boolean(newTab || cleanParams.newTab);
      const wantsReuseTab = Boolean(reuseTab || sameTab || cleanParams.reuseTab || cleanParams.sameTab);
      const rawUrl = typeof cleanParams.url === "string" ? cleanParams.url.trim() : "";
      const comparableUrl = normalizeComparableUrl(rawUrl);

      if (explicitTabId) {
        resolvedTabId = explicitTabId;
      } else if (wantsNewTab) {
        resolvedTabId = this._allocBackgroundTabId(bucket);
      } else if (wantsReuseTab) {
        resolvedTabId =
          bucket.activeBackgroundTabId && bucket.backgroundTabs.has(bucket.activeBackgroundTabId)
            ? bucket.activeBackgroundTabId
            : this._allocBackgroundTabId(bucket);
      } else {
        if (bucket.backgroundTabs.size === 0) {
          resolvedTabId = this._allocBackgroundTabId(bucket);
        } else {
          const activeRec = bucket.activeBackgroundTabId
            ? bucket.backgroundTabs.get(bucket.activeBackgroundTabId)
            : null;
          if (activeRec && isBlankBackgroundUrl(activeRec.url)) {
            resolvedTabId = activeRec.tabId;
          } else {
            let matched = null;
            if (comparableUrl) {
              for (const rec of bucket.backgroundTabs.values()) {
                if (normalizeComparableUrl(rec.url) === comparableUrl) {
                  matched = rec;
                  break;
                }
              }
            }
            resolvedTabId = matched ? matched.tabId : this._allocBackgroundTabId(bucket);
          }
        }
      }

      const up = this._upsertBackgroundTab(
        bucket,
        resolvedTabId,
        rawUrl ? { url: rawUrl, loading: true, error: "" } : { loading: true },
        { makeActive: true, touch: !silent },
      );
      evictedTabIds = up.evictedTabIds;
      return { resolvedTabId, evictedTabIds };
    }

    // Other interactive/read commands (click, type, dom, eval, screenshot, state, reload, back, forward, etc.)
    if (explicitTabId) {
      resolvedTabId = explicitTabId;
      if (!silent && bucket.backgroundTabs.has(resolvedTabId)) {
        const rec = bucket.backgroundTabs.get(resolvedTabId);
        rec.lastAccessedAt = Date.now();
      }
    } else if (bucket.activeBackgroundTabId && bucket.backgroundTabs.has(bucket.activeBackgroundTabId)) {
      resolvedTabId = bucket.activeBackgroundTabId;
      if (!silent) {
        const rec = bucket.backgroundTabs.get(resolvedTabId);
        rec.lastAccessedAt = Date.now();
      }
    } else {
      resolvedTabId = "bg-1";
    }
    return { resolvedTabId, evictedTabIds };
  }

  async dispatchCommand(
    chatId,
    {
      action = "",
      params = {},
      timeoutMs = 0,
      target = "",
      tabId = "",
      bringToFront,
      newTab = false,
      reuseTab = false,
      sameTab = false,
      silent = false,
    } = {},
  ) {
    const cid = String(chatId || "").trim();
    const act = String(action || "").trim();
    if (!cid) throw makeHttpError("Missing chatId", 400);
    if (!act) throw makeHttpError("Missing browser command action", 400);

    const nativeCount = this.getNativeClientCount ? Number(this.getNativeClientCount()) || 0 : 0;
    const useNativeChannel = Boolean(this.broadcastNativeSse && nativeCount > 0);
    const hasWebChannel = Boolean(this.broadcastSse && (!this.getClientCount || Number(this.getClientCount()) > 0));

    if (!useNativeChannel && !hasWebChannel) {
      throw makeHttpError("当前没有已连接的控制台窗口（AgentWorkbench.app 或浏览器），无法操作右侧浏览器", 503);
    }

    const cmdId = `bcmd_${Date.now()}_${++this._cmdSeq}`;
    const effectiveTimeoutMs = Math.max(100, Number(timeoutMs) || this.defaultTimeoutMs || 20000);
    const cleanParams = params && typeof params === "object" ? params : {};
    const isSilent = Boolean(silent) || cleanParams.silent === true;
    const resolvedTarget = normalizeBrowserSlot(
      String(target || "").trim() || String(cleanParams.target || "").trim(),
      "background",
    );
    const explicitTabId = String(tabId || cleanParams.tabId || "").trim();
    const resolvedNewTab = Boolean(newTab || cleanParams.newTab || act === "new_tab");
    const resolvedSameTab = Boolean(sameTab || cleanParams.sameTab);
    const resolvedReuseTab = Boolean(reuseTab || resolvedSameTab || cleanParams.reuseTab);
    const rawBringToFront = bringToFront !== undefined ? bringToFront : cleanParams.bringToFront;
    const isForegroundNavAction =
      resolvedTarget === "foreground" &&
      !isSilent &&
      (act === "navigate" || act === "new_tab" || act === "switch_tab");
    const resolvedBringToFront =
      rawBringToFront !== undefined ? Boolean(rawBringToFront) : isForegroundNavAction;

    let resolvedTabId = explicitTabId;
    let evictedTabIds = [];
    let evictedFgTabIds = [];
    let allocatedFgTabId = "";
    const needsFgNewTabAlloc =
      resolvedTarget === "foreground" && !isSilent && resolvedNewTab && !explicitTabId;
    const shouldUpsertFgOnDispatch =
      resolvedTarget === "foreground" &&
      !isSilent &&
      (act === "navigate" || act === "new_tab" || act === "switch_tab" || resolvedBringToFront);
    let bucket = this._getBucket(cid, {
      create:
        (resolvedTarget === "background" && (!isSilent || act === "navigate" || act === "new_tab")) ||
        needsFgNewTabAlloc ||
        (shouldUpsertFgOnDispatch && Boolean(explicitTabId)),
    });

    if (resolvedTarget === "background") {
      const routing = this._resolveBackgroundCommandTab(bucket, act, cleanParams, {
        explicitTabId,
        newTab: resolvedNewTab,
        reuseTab: resolvedReuseTab,
        sameTab: resolvedSameTab,
        silent: isSilent,
      });
      resolvedTabId = routing.resolvedTabId;
      evictedTabIds = routing.evictedTabIds;
      if (act === "close_tab" && !resolvedTabId) {
        return { closed: false, closedTabId: "", activeBackgroundTabId: "", tabs: [] };
      }
      if (!isSilent && bucket && (evictedTabIds.length > 0 || act === "navigate" || act === "new_tab" || act === "switch_tab")) {
        bucket.updatedAt = Date.now();
      }
    } else if (resolvedTarget === "foreground") {
      if (act === "close_tab") {
        resolvedTabId = explicitTabId || bucket?.activeForegroundTabId || "";
        if (!resolvedTabId) {
          return { closed: false, closedTabId: "", activeForegroundTabId: "", foregroundTabs: [] };
        }
      } else {
        if (needsFgNewTabAlloc && bucket) {
          resolvedTabId = this._allocForegroundTabId(bucket);
          allocatedFgTabId = resolvedTabId;
        }
        if (!isSilent && resolvedTabId && bucket) {
          this._clearForegroundTabClosedTombstone(bucket, resolvedTabId);
          if (shouldUpsertFgOnDispatch) {
            const rawUrl = typeof cleanParams.url === "string" ? cleanParams.url.trim() : "";
            const fgDispatchPatch =
              act === "navigate"
                ? rawUrl
                  ? { url: rawUrl, loading: true, error: "" }
                  : { loading: true }
                : act === "new_tab"
                  ? rawUrl
                    ? { url: rawUrl, loading: true, error: "" }
                    : { loading: false }
                  : rawUrl
                    ? { url: rawUrl }
                    : null;
            const up = this._upsertForegroundTab(bucket, resolvedTabId, fgDispatchPatch, {
              makeActive: true,
              touch: true,
            });
            evictedFgTabIds = up.evictedTabIds;
            bucket.updatedAt = Date.now();
          } else {
            this._rememberForegroundTabId(bucket, resolvedTabId);
            const existingFg = bucket.foregroundTabs.get(resolvedTabId);
            if (existingFg) {
              existingFg.lastAccessedAt = Date.now();
            }
          }
        } else if (explicitTabId && bucket) {
          this._rememberForegroundTabId(bucket, explicitTabId);
        }
      }
    }

    const existingBgRec =
      resolvedTarget === "background" && resolvedTabId ? bucket?.backgroundTabs?.get(resolvedTabId) || null : null;
    const existingFgRec =
      resolvedTarget === "foreground" && resolvedTabId ? bucket?.foregroundTabs?.get(resolvedTabId) || null : null;
    const existingSlotNav =
      resolvedTarget === "background"
        ? existingBgRec || bucket?.backgroundNavState
        : needsFgNewTabAlloc
          ? existingFgRec
          : existingFgRec || bucket?.foregroundNavState;
    const startUrl =
      typeof cleanParams.url === "string" && cleanParams.url.trim()
        ? cleanParams.url.trim().slice(0, 2048)
        : String(existingSlotNav?.url || "");

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._pending.get(cmdId);
        if (!pending) return;
        this._pending.delete(cmdId);
        const timeoutMsg = `Browser command "${act}" timed out after ${effectiveTimeoutMs}ms`;
        if (!pending.silent && pending.target === "background" && pending.tabId) {
          const curBucket = this._getBucket(cid, { create: false });
          if (curBucket?.backgroundTabs?.has(pending.tabId)) {
            this._upsertBackgroundTab(curBucket, pending.tabId, { loading: false, error: timeoutMsg }, { makeActive: false, touch: false });
          }
        } else if (!pending.silent && pending.target === "foreground" && pending.tabId) {
          const curBucket = this._getBucket(cid, { create: false });
          if (curBucket?.foregroundTabs?.has(pending.tabId)) {
            this._upsertForegroundTab(curBucket, pending.tabId, { loading: false, error: timeoutMsg }, { makeActive: false, touch: false });
          }
        }
        if (pending.channel === "native" && !pending.silent) {
          const curBucket = this._getBucket(cid, { create: false });
          const bgRec = pending.target === "background" && pending.tabId ? curBucket?.backgroundTabs?.get(pending.tabId) : null;
          const fgRec = pending.target === "foreground" && pending.tabId ? curBucket?.foregroundTabs?.get(pending.tabId) : null;
          const slotNav =
            pending.target === "background"
              ? bgRec || curBucket?.backgroundNavState
              : fgRec || curBucket?.foregroundNavState;
          this._emitNativeActivity({
            phase: "end",
            cmdId,
            chatId: cid,
            action: act,
            target: resolvedTarget,
            tabId: resolvedTabId,
            ok: false,
            error: timeoutMsg,
            url: String(slotNav?.url || pending.url || ""),
            title: String(slotNav?.title || ""),
            loading: false,
            bringToFront: Boolean(pending.bringToFront),
            newTab: Boolean(pending.newTab),
            reuseTab: Boolean(pending.reuseTab),
            activeForegroundTabId: curBucket?.activeForegroundTabId || "",
            foregroundTabs: this._serializeForegroundTabSummaries(curBucket),
            activeBackgroundTabId: curBucket?.activeBackgroundTabId || "",
            backgroundTabs: this._serializeBackgroundTabSummaries(curBucket),
          });
        }
        reject(makeHttpError(timeoutMsg, 504));
      }, effectiveTimeoutMs);

      this._pending.set(cmdId, {
        chatId: cid,
        action: act,
        target: resolvedTarget,
        tabId: resolvedTabId,
        allocatedFgTabId,
        url: startUrl,
        bringToFront: resolvedBringToFront,
        newTab: resolvedNewTab,
        reuseTab: resolvedReuseTab,
        sameTab: resolvedSameTab,
        evictedTabIds,
        evictedForegroundTabIds: evictedFgTabIds,
        silent: isSilent,
        channel: useNativeChannel ? "native" : "web",
        resolve,
        reject,
        timer,
      });

      const cmdPayload = {
        cmdId,
        chatId: cid,
        action: act,
        params: cleanParams,
        target: resolvedTarget,
        ...(resolvedTarget === "background" || resolvedTabId ? { tabId: resolvedTabId } : {}),
        ...(resolvedBringToFront ? { bringToFront: true } : {}),
        ...(resolvedNewTab ? { newTab: true } : {}),
        ...(resolvedReuseTab ? { reuseTab: true } : {}),
        ...(resolvedSameTab ? { sameTab: true } : {}),
        ...(evictedTabIds.length ? { evictedTabIds } : {}),
        ...(isSilent ? { silent: true } : {}),
      };

      try {
        if (useNativeChannel) {
          this.broadcastNativeSse("browser_cmd", {
            ...cmdPayload,
            tabId: resolvedTabId,
          });
          if (!isSilent) {
            this._emitNativeActivity({
              phase: "start",
              cmdId,
              chatId: cid,
              action: act,
              target: resolvedTarget,
              tabId: resolvedTabId,
              url: startUrl,
              bringToFront: resolvedBringToFront,
              newTab: resolvedNewTab,
              reuseTab: resolvedReuseTab,
              activeForegroundTabId: bucket?.activeForegroundTabId || "",
              foregroundTabs: this._serializeForegroundTabSummaries(bucket),
              activeBackgroundTabId: bucket?.activeBackgroundTabId || "",
              backgroundTabs: this._serializeBackgroundTabSummaries(bucket),
              ...(evictedTabIds.length ? { evictedTabIds } : {}),
              ...(evictedFgTabIds.length ? { evictedForegroundTabIds: evictedFgTabIds } : {}),
            });
          }
        } else {
          this.broadcastSse("browser_cmd", cmdPayload);
        }
        this._emitEvent("browser_command", {
          chatId: cid,
          action: act,
          target: resolvedTarget,
          tabId: resolvedTabId,
          silent: isSilent,
        });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(cmdId);
        reject(makeHttpError(`Failed to dispatch browser command "${act}": ${err.message}`, 500));
      }
    });
  }

  resolveCommandResult(cmdId, { ok = true, result = null, error = "", target = "", tabId = "" } = {}) {
    const id = String(cmdId || "").trim();
    if (!id) return false;
    const pending = this._pending.get(id);
    if (!pending) return false;

    this._pending.delete(id);
    clearTimeout(pending.timer);

    const isSilent = Boolean(pending.silent);
    const resolvedTarget = normalizeBrowserSlot(
      String(target || "").trim() || String(result?.target || "").trim() || pending.target,
      "background",
    );
    const resolvedTabId = String(tabId || result?.tabId || pending.tabId || "").trim();

    if (ok) {
      let navPatch = null;
      let closedTabId = "";
      let evictedTabIds = [];
      let evictedFgTabIds = [];
      let finalResult = result;

      if (resolvedTarget === "background" && pending.action === "close_tab") {
        const targetCloseId = String(result?.closedTabId || pending.tabId || resolvedTabId || "").trim();
        const closedInfo = this.closeBackgroundTabRecord(pending.chatId, targetCloseId);
        closedTabId = closedInfo.closedTabId || targetCloseId;
        const reportedActive = String(result?.activeTabId || result?.activeBackgroundTabId || "").trim();
        const bucket = this._getBucket(pending.chatId, { create: false });
        if (
          bucket &&
          reportedActive &&
          reportedActive !== closedTabId &&
          bucket.backgroundTabs.has(reportedActive) &&
          bucket.activeBackgroundTabId !== reportedActive
        ) {
          bucket.activeBackgroundTabId = reportedActive;
          this._syncBackgroundNavMirror(bucket);
          closedInfo.activeBackgroundTabId = reportedActive;
          closedInfo.tabs = this._serializeBackgroundTabs(bucket);
        }
        finalResult = {
          ...(result && typeof result === "object" ? result : {}),
          closed: true,
          closedTabId,
          activeBackgroundTabId: closedInfo.activeBackgroundTabId,
          tabs: closedInfo.tabs,
        };
      } else if (resolvedTarget === "foreground" && pending.action === "close_tab") {
        const targetCloseId = String(result?.closedTabId || pending.tabId || resolvedTabId || "").trim();
        const closedInfo = this.closeForegroundTabRecord(pending.chatId, targetCloseId);
        closedTabId = closedInfo.closedTabId || targetCloseId;
        const reportedActive = String(result?.activeTabId || result?.activeForegroundTabId || "").trim();
        const bucket = this._getBucket(pending.chatId, { create: false });
        if (
          bucket &&
          reportedActive &&
          reportedActive !== closedTabId &&
          bucket.foregroundTabs.has(reportedActive) &&
          bucket.activeForegroundTabId !== reportedActive
        ) {
          bucket.activeForegroundTabId = reportedActive;
          this._syncForegroundNavMirror(bucket, { clearWhenInactive: true });
          closedInfo.activeForegroundTabId = reportedActive;
          closedInfo.foregroundTabs = this._serializeForegroundTabs(bucket);
        }
        finalResult = {
          ...(result && typeof result === "object" ? result : {}),
          closed: true,
          closedTabId,
          activeForegroundTabId: closedInfo.activeForegroundTabId,
          foregroundTabs: closedInfo.foregroundTabs,
        };
      } else if (resolvedTarget === "background" && pending.action === "switch_tab") {
        const bucket = this._getBucket(pending.chatId, { create: true });
        if (resolvedTabId && bucket.backgroundTabs.has(resolvedTabId)) {
          this._upsertBackgroundTab(bucket, resolvedTabId, result && typeof result === "object" ? result : null, {
            makeActive: true,
            touch: !isSilent,
          });
          if (!isSilent) {
            bucket.updatedAt = Date.now();
          }
        }
        const activeRec = bucket.activeBackgroundTabId ? bucket.backgroundTabs.get(bucket.activeBackgroundTabId) : null;
        finalResult = {
          ...(result && typeof result === "object" ? result : {}),
          tabId: bucket.activeBackgroundTabId || resolvedTabId,
          url: activeRec?.url || "",
          title: activeRec?.title || "",
          activeBackgroundTabId: bucket.activeBackgroundTabId || "",
          tabs: this._serializeBackgroundTabs(bucket),
        };
      } else {
        if (result && typeof result === "object") {
          const isScreenshot = pending.action === "screenshot";
          navPatch = isScreenshot
            ? {
                ...(typeof result.pageUrl === "string" && result.pageUrl
                  ? { url: result.pageUrl }
                  : typeof result.url === "string" && !result.url.startsWith("/api/resource-files/")
                    ? { url: result.url }
                    : {}),
                ...(typeof result.pageTitle === "string"
                  ? { title: result.pageTitle }
                  : typeof result.title === "string"
                    ? { title: result.title }
                    : {}),
                ...(result.loading !== undefined ? { loading: result.loading } : {}),
              }
            : result;
        }
        const hasNavFields = Boolean(
          navPatch &&
            (typeof navPatch.url === "string" ||
              typeof navPatch.title === "string" ||
              navPatch.loading !== undefined ||
              navPatch.canGoBack !== undefined ||
              navPatch.canGoForward !== undefined),
        );
        const isNavCmd =
          pending.action === "navigate" ||
          pending.action === "new_tab" ||
          pending.action === "reload" ||
          pending.action === "back" ||
          pending.action === "forward";

        if (resolvedTarget === "background" && resolvedTabId) {
          if (result && typeof result === "object") {
            const bucket = this._getBucket(pending.chatId, { create: !isSilent });
            if (bucket && (hasNavFields || isNavCmd) && (!isSilent || bucket.backgroundTabs.has(resolvedTabId))) {
              const patch = isSilent
                ? {
                    ...navPatch,
                    ...(navPatch.loading !== undefined ? { loading: Boolean(navPatch.loading) } : {}),
                  }
                : {
                    ...navPatch,
                    loading: navPatch.loading !== undefined ? Boolean(navPatch.loading) : false,
                    error: "",
                  };
              const up = this._upsertBackgroundTab(bucket, resolvedTabId, patch, {
                makeActive: isSilent ? false : isNavCmd || !bucket.activeBackgroundTabId,
                touch: !isSilent,
              });
              evictedTabIds = up.evictedTabIds;
              if (!isSilent) {
                bucket.updatedAt = Date.now();
              }
            }
            if (pending.action === "new_tab") {
              const b = bucket || this._getBucket(pending.chatId, { create: false });
              finalResult = {
                ...(result && typeof result === "object" ? result : {}),
                tabId: resolvedTabId,
                activeBackgroundTabId: b?.activeBackgroundTabId || resolvedTabId,
                tabs: this._serializeBackgroundTabs(b),
                ...(pending.evictedTabIds?.length ? { evictedTabIds: pending.evictedTabIds } : {}),
              };
            }
          } else if (!isSilent) {
            const bucket = this._getBucket(pending.chatId, { create: false });
            if (bucket?.backgroundTabs?.has(resolvedTabId)) {
              this._upsertBackgroundTab(bucket, resolvedTabId, { loading: false, error: "" }, { makeActive: false, touch: true });
            }
          }
        } else if (resolvedTarget === "foreground" && resolvedTabId) {
          const fgBucket = this._getBucket(pending.chatId, { create: !isSilent });
          const blockedByTombstone = Boolean(
            fgBucket &&
              this._isForegroundTabClosedTombstoned(fgBucket, resolvedTabId) &&
              (isSilent || pending.tabId === resolvedTabId),
          );
          if (fgBucket && !blockedByTombstone) {
            if (!isSilent) {
              this._clearForegroundTabClosedTombstone(fgBucket, resolvedTabId);
            }
            if (
              pending.allocatedFgTabId &&
              resolvedTabId !== pending.allocatedFgTabId &&
              fgBucket.foregroundTabs.has(pending.allocatedFgTabId)
            ) {
              fgBucket.foregroundTabs.delete(pending.allocatedFgTabId);
              if (fgBucket.activeForegroundTabId === pending.allocatedFgTabId) {
                fgBucket.activeForegroundTabId = "";
              }
            }
            const shouldMakeActive = !isSilent || !fgBucket.activeForegroundTabId;
            const fgPatch = navPatch
              ? isSilent
                ? {
                    ...(typeof navPatch.url === "string" ? { url: navPatch.url } : {}),
                    ...(typeof navPatch.title === "string" ? { title: navPatch.title } : {}),
                    ...(navPatch.loading !== undefined ? { loading: Boolean(navPatch.loading) } : {}),
                    ...(navPatch.canGoBack !== undefined ? { canGoBack: Boolean(navPatch.canGoBack) } : {}),
                    ...(navPatch.canGoForward !== undefined ? { canGoForward: Boolean(navPatch.canGoForward) } : {}),
                  }
                : {
                    ...(typeof navPatch.url === "string" ? { url: navPatch.url } : {}),
                    ...(typeof navPatch.title === "string" ? { title: navPatch.title } : {}),
                    ...(navPatch.canGoBack !== undefined ? { canGoBack: Boolean(navPatch.canGoBack) } : {}),
                    ...(navPatch.canGoForward !== undefined ? { canGoForward: Boolean(navPatch.canGoForward) } : {}),
                    ...(navPatch.loading !== undefined
                      ? { loading: Boolean(navPatch.loading) }
                      : isNavCmd
                        ? { loading: false }
                        : {}),
                    ...(isNavCmd ? { error: "" } : {}),
                  }
              : !isSilent && isNavCmd
                ? { loading: false, error: "" }
                : null;
            if (!isSilent || fgBucket.foregroundTabs.has(resolvedTabId) || hasNavFields || shouldMakeActive) {
              const up = this._upsertForegroundTab(fgBucket, resolvedTabId, fgPatch, {
                makeActive: shouldMakeActive,
                touch: !isSilent,
              });
              evictedFgTabIds = up.evictedTabIds;
              if (!isSilent && (up.changed || isNavCmd)) {
                fgBucket.updatedAt = Date.now();
              }
            } else {
              this._rememberForegroundTabId(fgBucket, resolvedTabId);
            }
          }
          if (pending.action === "new_tab") {
            finalResult = {
              ...(result && typeof result === "object" ? result : {}),
              tabId: resolvedTabId,
              activeForegroundTabId: fgBucket?.activeForegroundTabId || resolvedTabId,
              foregroundTabs: this._serializeForegroundTabs(fgBucket),
              ...(pending.evictedForegroundTabIds?.length
                ? { evictedForegroundTabIds: pending.evictedForegroundTabIds }
                : {}),
            };
          } else if (pending.action === "switch_tab") {
            const activeRec = fgBucket?.activeForegroundTabId
              ? fgBucket.foregroundTabs.get(fgBucket.activeForegroundTabId)
              : null;
            finalResult = {
              ...(result && typeof result === "object" ? result : {}),
              tabId: fgBucket?.activeForegroundTabId || resolvedTabId,
              url: activeRec?.url || (typeof result?.url === "string" ? result.url : ""),
              title: activeRec?.title || (typeof result?.title === "string" ? result.title : ""),
              activeForegroundTabId: fgBucket?.activeForegroundTabId || resolvedTabId,
              foregroundTabs: this._serializeForegroundTabs(fgBucket),
            };
          }
        } else if (navPatch && (typeof navPatch.url === "string" || typeof navPatch.title === "string")) {
          const bucket = this._getBucket(pending.chatId, { create: !isSilent });
          if (bucket) {
            const prevFgUrl = bucket.foregroundNavState.url;
            const prevFgTitle = bucket.foregroundNavState.title;
            const prevFgLoading = Boolean(bucket.foregroundNavState.loading);
            this._applyNavState(bucket, navPatch, resolvedTarget);
            const fgNavUpdated =
              bucket.foregroundNavState.url !== prevFgUrl ||
              bucket.foregroundNavState.title !== prevFgTitle ||
              Boolean(bucket.foregroundNavState.loading) !== prevFgLoading;
            if (resolvedTarget === "foreground" && !resolvedTabId && fgNavUpdated && bucket.activeForegroundTabId) {
              bucket.activeForegroundTabId = "";
            }
            if (!isSilent) {
              bucket.updatedAt = Date.now();
            }
          }
        }
      }

      if (pending.channel === "native" && !isSilent) {
        const bucket = this._getBucket(pending.chatId, { create: false });
        const bgRec =
          resolvedTarget === "background" && !closedTabId && resolvedTabId
            ? bucket?.backgroundTabs?.get(resolvedTabId) || null
            : null;
        const fgRec =
          resolvedTarget === "foreground" && !closedTabId && resolvedTabId
            ? bucket?.foregroundTabs?.get(resolvedTabId) || null
            : null;
        const slotNav =
          resolvedTarget === "background"
            ? bgRec || bucket?.backgroundNavState
            : fgRec || bucket?.foregroundNavState;
        const closedNavState =
          resolvedTarget === "foreground" ? bucket?.foregroundNavState : bucket?.backgroundNavState;
        const endUrl = closedTabId
          ? String(closedNavState?.url || "")
          : typeof navPatch?.url === "string" && navPatch.url
            ? navPatch.url
            : String(slotNav?.url || pending.url || "");
        const endTitle = closedTabId
          ? String(closedNavState?.title || "")
          : typeof navPatch?.title === "string"
            ? navPatch.title
            : String(slotNav?.title || "");
        const endLoading = closedTabId ? false : navPatch?.loading !== undefined ? Boolean(navPatch.loading) : false;
        this._emitNativeActivity({
          phase: "end",
          cmdId: id,
          chatId: pending.chatId,
          action: pending.action,
          target: resolvedTarget,
          tabId: closedTabId || resolvedTabId,
          ok: true,
          error: "",
          url: endUrl,
          title: endTitle,
          loading: endLoading,
          bringToFront: Boolean(pending.bringToFront),
          newTab: Boolean(pending.newTab),
          reuseTab: Boolean(pending.reuseTab),
          activeForegroundTabId: bucket?.activeForegroundTabId || "",
          foregroundTabs: this._serializeForegroundTabSummaries(bucket),
          activeBackgroundTabId: bucket?.activeBackgroundTabId || "",
          backgroundTabs: this._serializeBackgroundTabSummaries(bucket),
          ...(evictedTabIds.length ? { evictedTabIds } : {}),
          ...(evictedFgTabIds.length ? { evictedForegroundTabIds: evictedFgTabIds } : {}),
          ...(closedTabId ? { closedTabId } : {}),
        });
      }
      pending.resolve(finalResult);
    } else {
      const errMsg = String(error || `Browser command "${pending.action}" failed`);
      if (!isSilent && resolvedTarget === "background" && resolvedTabId) {
        const bucket = this._getBucket(pending.chatId, { create: false });
        if (bucket?.backgroundTabs?.has(resolvedTabId)) {
          this._upsertBackgroundTab(bucket, resolvedTabId, { loading: false, error: errMsg }, { makeActive: false, touch: false });
        }
      } else if (!isSilent && resolvedTarget === "foreground" && resolvedTabId) {
        const bucket = this._getBucket(pending.chatId, { create: false });
        if (bucket?.foregroundTabs?.has(resolvedTabId)) {
          this._upsertForegroundTab(bucket, resolvedTabId, { loading: false, error: errMsg }, { makeActive: false, touch: false });
        }
      }
      if (pending.channel === "native" && !isSilent) {
        const bucket = this._getBucket(pending.chatId, { create: false });
        const bgRec = resolvedTarget === "background" && resolvedTabId ? bucket?.backgroundTabs?.get(resolvedTabId) : null;
        const fgRec = resolvedTarget === "foreground" && resolvedTabId ? bucket?.foregroundTabs?.get(resolvedTabId) : null;
        const slotNav =
          resolvedTarget === "background"
            ? bgRec || bucket?.backgroundNavState
            : fgRec || bucket?.foregroundNavState;
        this._emitNativeActivity({
          phase: "end",
          cmdId: id,
          chatId: pending.chatId,
          action: pending.action,
          target: resolvedTarget,
          tabId: resolvedTabId,
          ok: false,
          error: errMsg,
          url: String(slotNav?.url || pending.url || ""),
          title: String(slotNav?.title || ""),
          loading: false,
          bringToFront: Boolean(pending.bringToFront),
          newTab: Boolean(pending.newTab),
          reuseTab: Boolean(pending.reuseTab),
          activeForegroundTabId: bucket?.activeForegroundTabId || "",
          foregroundTabs: this._serializeForegroundTabSummaries(bucket),
          activeBackgroundTabId: bucket?.activeBackgroundTabId || "",
          backgroundTabs: this._serializeBackgroundTabSummaries(bucket),
        });
      }
      pending.reject(makeHttpError(errMsg, 500));
    }
    return true;
  }

  clearChat(chatId) {
    const cid = String(chatId || "").trim();
    if (!cid) return;
    this._chats.delete(cid);
    for (const [cmdId, pending] of this._pending.entries()) {
      if (pending.chatId === cid) {
        clearTimeout(pending.timer);
        this._pending.delete(cmdId);
        const errMsg = `Chat "${cid}" was cleared while browser command "${pending.action}" was pending`;
        if (pending.channel === "native" && !pending.silent) {
          this._emitNativeActivity({
            phase: "end",
            cmdId,
            chatId: cid,
            action: pending.action,
            target: pending.target,
            tabId: pending.tabId || "",
            ok: false,
            error: errMsg,
            url: String(pending.url || ""),
            title: "",
            loading: false,
            bringToFront: Boolean(pending.bringToFront),
            newTab: Boolean(pending.newTab),
            reuseTab: Boolean(pending.reuseTab),
            activeForegroundTabId: "",
            foregroundTabs: [],
            activeBackgroundTabId: "",
            backgroundTabs: [],
          });
        }
        pending.reject(makeHttpError(errMsg, 410));
      }
    }
  }

  close() {
    for (const [cmdId, pending] of this._pending.entries()) {
      clearTimeout(pending.timer);
      this._pending.delete(cmdId);
      const errMsg = `BrowserBridge closed while command "${pending.action}" was pending`;
      if (pending.channel === "native" && !pending.silent) {
        this._emitNativeActivity({
          phase: "end",
          cmdId,
          chatId: pending.chatId,
          action: pending.action,
          target: pending.target,
          tabId: pending.tabId || "",
          ok: false,
          error: errMsg,
          url: String(pending.url || ""),
          title: "",
          loading: false,
          bringToFront: Boolean(pending.bringToFront),
          newTab: Boolean(pending.newTab),
          reuseTab: Boolean(pending.reuseTab),
          activeForegroundTabId: "",
          foregroundTabs: [],
          activeBackgroundTabId: "",
          backgroundTabs: [],
        });
      }
      pending.reject(makeHttpError(errMsg, 503));
    }
    this._chats.clear();
  }
}
