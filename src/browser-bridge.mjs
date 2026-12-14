const CONSOLE_LEVELS = new Set(["error", "warn", "log", "info", "debug"]);
const NETWORK_KINDS = new Set(["fetch", "xhr", "resource"]);
const MAX_PREVIEW_CHARS = 4096;
const RESOURCE_DEDUP_WINDOW_MS = 1500;
const SENSITIVE_HINT_RE =
  /(?:bearer\s|basic\s|cookie|authorization|x-api-key|x-auth-token|access_?token|refresh_?token|id_?token|password|secret)/i;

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
    logger = console,
    onEvent = null,
    maxConsole = 300,
    maxNetwork = 300,
    defaultTimeoutMs = 20000,
  } = {}) {
    this.broadcastSse = typeof broadcastSse === "function" ? broadcastSse : null;
    this.getClientCount = typeof getClientCount === "function" ? getClientCount : null;
    this.logger = logger || console;
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.maxConsole = Math.max(10, Number(maxConsole) || 300);
    this.maxNetwork = Math.max(10, Number(maxNetwork) || 300);
    this.defaultTimeoutMs = Math.max(500, Number(defaultTimeoutMs) || 20000);

    this._chats = new Map(); // chatId -> { navState, console, network, updatedAt }
    this._pending = new Map(); // cmdId -> { chatId, action, resolve, reject, timer }
    this._cmdSeq = 0;
    this._consoleSeq = 0;
    this._networkSeq = 0;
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

  ingestTelemetry(chatId, { events = [], navState = null, source = "" } = {}) {
    const cid = String(chatId || "").trim();
    if (!cid) throw makeHttpError("Missing chatId", 400);

    const bucket = this._getBucket(cid, { create: true });
    const batchSource = normalizeBrowserSlot(source || navState?.source, "foreground");
    let addedConsole = 0;
    let addedNetwork = 0;
    let updatedNetwork = false;
    let navChanged = false;
    const batchResourceIds = new Set();

    if (navState && typeof navState === "object") {
      navChanged = this._applyNavState(bucket, navState, batchSource);
    }

    for (const rawEv of Array.isArray(events) ? events : []) {
      if (!rawEv || typeof rawEv !== "object") continue;
      const category = String(rawEv.category || "").trim().toLowerCase();

      if (category === "console") {
        const evSlot = normalizeBrowserSlot(rawEv.telemetrySource || rawEv.slot || source, batchSource);
        const slotUrl = evSlot === "background" ? bucket.backgroundNavState.url : bucket.foregroundNavState.url;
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
        const slotUrl = evSlot === "background" ? bucket.backgroundNavState.url : bucket.foregroundNavState.url;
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
    if (hasChange) {
      this._emitEvent("browser_telemetry", {
        chatId: cid,
        source: batchSource,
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
      consoleTotal: bucket.console.length,
      errorCount: bucket.errorCount,
      warnCount: bucket.warnCount,
      networkTotal: bucket.network.length,
      failedNetworkCount: bucket.failedNetworkCount,
      updatedAt: bucket.updatedAt || 0,
    };
  }

  async dispatchCommand(chatId, { action = "", params = {}, timeoutMs = 0, target = "" } = {}) {
    const cid = String(chatId || "").trim();
    const act = String(action || "").trim();
    if (!cid) throw makeHttpError("Missing chatId", 400);
    if (!act) throw makeHttpError("Missing browser command action", 400);

    if (this.getClientCount && this.getClientCount() <= 0) {
      throw makeHttpError("当前没有已连接的控制台窗口（AgentWorkbench.app 或浏览器），无法操作右侧浏览器", 503);
    }
    if (!this.broadcastSse) {
      throw makeHttpError("当前没有已连接的控制台窗口（AgentWorkbench.app 或浏览器），无法操作右侧浏览器", 503);
    }

    const cmdId = `bcmd_${Date.now()}_${++this._cmdSeq}`;
    const effectiveTimeoutMs = Math.max(100, Number(timeoutMs) || this.defaultTimeoutMs || 20000);
    const cleanParams = params && typeof params === "object" ? params : {};
    const resolvedTarget = normalizeBrowserSlot(
      String(target || "").trim() || String(cleanParams.target || "").trim(),
      "background",
    );

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(cmdId)) return;
        this._pending.delete(cmdId);
        reject(makeHttpError(`Browser command "${act}" timed out after ${effectiveTimeoutMs}ms`, 504));
      }, effectiveTimeoutMs);

      this._pending.set(cmdId, {
        chatId: cid,
        action: act,
        target: resolvedTarget,
        resolve,
        reject,
        timer,
      });

      try {
        this.broadcastSse("browser_cmd", {
          cmdId,
          chatId: cid,
          action: act,
          params: cleanParams,
          target: resolvedTarget,
        });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(cmdId);
        reject(makeHttpError(`Failed to dispatch browser command "${act}": ${err.message}`, 500));
      }
    });
  }

  resolveCommandResult(cmdId, { ok = true, result = null, error = "", target = "" } = {}) {
    const id = String(cmdId || "").trim();
    if (!id) return false;
    const pending = this._pending.get(id);
    if (!pending) return false;

    this._pending.delete(id);
    clearTimeout(pending.timer);

    if (ok) {
      // Keep cached slot navState in sync if command returned fresh page metadata
      if (result && typeof result === "object") {
        const isScreenshot = pending.action === "screenshot";
        const navPatch = isScreenshot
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
        if (typeof navPatch.url === "string" || typeof navPatch.title === "string") {
          const bucket = this._getBucket(pending.chatId, { create: true });
          const resolvedTarget = normalizeBrowserSlot(
            String(target || "").trim() || String(result.target || "").trim() || pending.target,
            "background",
          );
          this._applyNavState(bucket, navPatch, resolvedTarget);
          bucket.updatedAt = Date.now();
        }
      }
      pending.resolve(result);
    } else {
      pending.reject(makeHttpError(String(error || `Browser command "${pending.action}" failed`), 500));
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
        pending.reject(makeHttpError(`Chat "${cid}" was cleared while browser command "${pending.action}" was pending`, 410));
      }
    }
  }

  close() {
    for (const [cmdId, pending] of this._pending.entries()) {
      clearTimeout(pending.timer);
      this._pending.delete(cmdId);
      pending.reject(makeHttpError(`BrowserBridge closed while command "${pending.action}" was pending`, 503));
    }
    this._chats.clear();
  }
}
