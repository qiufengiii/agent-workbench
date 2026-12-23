/**
 * Zero-model-call quota collector with burn-rate forecasting and resilient scheduling.
 *
 * - Per-provider independent single-flight execution (no cross-provider blocking).
 * - Running 2m / Idle 3m cadence with 0-60s jitter, plus 5-15s turn-completion debounce.
 * - Strictly NO background polling for Antigravity (`agy`); CLI runs only on manual refresh.
 * - 10m grace window retaining last valid reading on transient failures.
 * - Exponential backoff (60s -> 2x -> 15m) honoring Retry-After headers.
 * - Persists preferences, agy status-line cache (30d expiry), and burn-rate samples
 *   atomically to `<dataDir>/state/quota-state.json`.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  AGY_STATUS_LINE_FRESH_MS,
  AGY_STATUS_LINE_MAX_AGE_MS,
  CLAUDE_CACHE_REUSE_MS,
  DEFAULT_STATUS_PAGE_URLS,
  STATUS_PAGE_MIN_INTERVAL_MS,
  normalizeAgyStatusLineReport,
  parseAgyUsageJson,
  parseRetryAfterMs,
  probeStatusPage,
  readClaudeQuotas,
  readCodexQuotas,
  roundNum,
  sanitizeNoticeText,
} from "./quota-readers.mjs";
import { writeJsonAtomic } from "./quota-utils.mjs";

const defaultExecFile = promisify(execFile);

const PROVIDER_META = Object.freeze([
  { id: "claude", name: "Claude Code" },
  { id: "codex", name: "Codex" },
  { id: "agy", name: "Antigravity" },
]);
const PROVIDER_MAP = new Map(PROVIDER_META.map((p) => [p.id, p]));

const RUNNING_INTERVAL_MS = 2 * 60_000;
const IDLE_INTERVAL_MS = 3 * 60_000;
const JITTER_MAX_MS = 60_000;
const TURN_DEBOUNCE_MIN_MS = 5_000;
const TURN_DEBOUNCE_MAX_MS = 15_000;
const GRACE_WINDOW_MS = 10 * 60_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;
const HISTORY_RETENTION_MS = 24 * 3_600_000;
const HISTORY_MAX_SAMPLES = 200;
const MIN_BURN_SPAN_MS = 10_000;
const ACTIVE_TTL_MS = 5 * 60_000;

function normalizeHomes(raw) {
  return Array.isArray(raw) ? [...new Set(raw.map((s) => String(s || "").trim()).filter(Boolean))] : [];
}

function createDefaultState() {
  return {
    version: 1,
    preferences: { displayMode: "remaining", claudeHomes: [], codexHomes: [], statusPageEnabled: false },
    agyStatusLine: null,
    agyLastManual: null,
    history: {},
    statusPages: {},
  };
}

function computeBurnEstimate(samples, usedPct, resetAt, nowMs) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return { burnRatePerHour: null, exhaustsAt: usedPct >= 100 ? nowMs : null };
  }
  let startIdx = samples.length - 1;
  while (startIdx > 0 && samples[startIdx].usedPct >= samples[startIdx - 1].usedPct) startIdx -= 1;
  const first = samples[startIdx];
  const last = samples[samples.length - 1];
  const spanMs = last.ts - first.ts;
  const deltaPct = last.usedPct - first.usedPct;
  if (spanMs < MIN_BURN_SPAN_MS || deltaPct <= 0) {
    return { burnRatePerHour: null, exhaustsAt: usedPct >= 100 ? last.ts : null };
  }
  const burnRatePerHour = roundNum(deltaPct / (spanMs / 3_600_000), 2);
  if (usedPct >= 100) return { burnRatePerHour, exhaustsAt: last.ts };
  const projected = nowMs + Math.round((Math.max(0, 100 - usedPct) / burnRatePerHour) * 3_600_000);
  return { burnRatePerHour, exhaustsAt: resetAt && projected > resetAt ? null : projected };
}

function cloneAccounts(accounts) {
  return (Array.isArray(accounts) ? accounts : []).map((a) => ({
    ...a,
    windows: (Array.isArray(a.windows) ? a.windows : []).map((w) => ({ ...w })),
  }));
}

/**
 * Create a QuotaCollector instance managing local/manual quota reads and scheduling.
 */
export function createQuotaCollector({
  dataDir,
  stateFile = "",
  agyBin = "agy",
  execFileFn = defaultExecFile,
  fetchFn = globalThis.fetch,
  fsOps = fs,
  env = process.env,
  homeDir = os.homedir(),
  nowFn = () => Date.now(),
  randomFn = () => Math.random(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  statusPageUrls = {},
  autoStart = false,
} = {}) {
  const filePath = stateFile || path.join(String(dataDir || "."), "state", "quota-state.json");
  const urls = { ...DEFAULT_STATUS_PAGE_URLS, ...(statusPageUrls || {}) };

  const state = createDefaultState();
  let started = false;
  const runtimeByProvider = new Map();
  const inFlightByProvider = new Map();

  for (const meta of PROVIDER_META) {
    runtimeByProvider.set(meta.id, {
      status: "unavailable",
      notice: meta.id === "agy" ? "Manual refresh required (background polling disabled)" : "",
      lastReadAt: null,
      nextReadAt: null,
      accounts: [],
      lastValidAccounts: null,
      lastValidAt: null,
      consecutiveFailures: 0,
      firstFailureAt: null,
      lastActivityAt: 0,
      timer: null,
      debounceTimer: null,
    });
  }

  const persistState = () => writeJsonAtomic(filePath, state, fsOps);

  function loadState() {
    if (!fsOps.existsSync(filePath)) return;
    let parsed;
    try { parsed = JSON.parse(fsOps.readFileSync(filePath, "utf8")); } catch { return; }
    if (!parsed || typeof parsed !== "object") return;
    const prefs = parsed.preferences || {};
    state.preferences = {
      displayMode: prefs.displayMode === "used" ? "used" : "remaining",
      claudeHomes: normalizeHomes(prefs.claudeHomes),
      codexHomes: normalizeHomes(prefs.codexHomes),
      statusPageEnabled: Boolean(prefs.statusPageEnabled),
    };
    const nowMs = nowFn();
    if (parsed.agyStatusLine && nowMs - (Number(parsed.agyStatusLine.ts) || 0) <= AGY_STATUS_LINE_MAX_AGE_MS) state.agyStatusLine = parsed.agyStatusLine;
    if (parsed.agyLastManual && nowMs - (Number(parsed.agyLastManual.ts) || 0) <= AGY_STATUS_LINE_MAX_AGE_MS) state.agyLastManual = parsed.agyLastManual;
    if (parsed.history && typeof parsed.history === "object") state.history = parsed.history;
    if (parsed.statusPages && typeof parsed.statusPages === "object") state.statusPages = parsed.statusPages;
  }

  function recordSamples(providerId, accounts, sampleTs) {
    const cutoff = sampleTs - HISTORY_RETENTION_MS;
    for (const acct of accounts) {
      for (const win of acct.windows) {
        const key = `${providerId}:${acct.id}:${win.id}`;
        const list = Array.isArray(state.history[key]) ? state.history[key].filter((s) => s && s.ts >= cutoff) : [];
        const last = list[list.length - 1];
        if (!last || sampleTs > last.ts) list.push({ ts: sampleTs, usedPct: win.usedPct });
        else if (sampleTs === last.ts && last.usedPct !== win.usedPct) last.usedPct = win.usedPct;
        state.history[key] = list.slice(-HISTORY_MAX_SAMPLES);
      }
    }
  }

  function enrichWithBurnRates(providerId, accounts, nowMs) {
    return cloneAccounts(accounts).map((acct) => ({
      ...acct,
      windows: acct.windows.map((win) => ({ ...win, ...computeBurnEstimate(state.history[`${providerId}:${acct.id}:${win.id}`], win.usedPct, win.resetAt, nowMs) })),
    }));
  }

  function applyAgyCacheView(nowMs) {
    const rt = runtimeByProvider.get("agy");
    if (state.agyStatusLine && nowMs - state.agyStatusLine.ts > AGY_STATUS_LINE_MAX_AGE_MS) state.agyStatusLine = null;
    if (state.agyLastManual && nowMs - state.agyLastManual.ts > AGY_STATUS_LINE_MAX_AGE_MS) state.agyLastManual = null;
    const sl = state.agyStatusLine;
    const mn = state.agyLastManual;
    const [pick, source] = sl && mn ? (sl.ts >= mn.ts ? [sl, "statusline"] : [mn, "manual"]) : sl ? [sl, "statusline"] : mn ? [mn, "manual"] : [null, ""];
    if (!pick) {
      rt.status = "unavailable";
      rt.notice = "Manual refresh required (background polling disabled)";
      rt.lastReadAt = null;
      rt.accounts = [];
      return;
    }
    const ageMs = Math.max(0, nowMs - pick.ts);
    const isFresh = ageMs <= AGY_STATUS_LINE_FRESH_MS;
    rt.lastReadAt = pick.ts;
    rt.lastValidAt = pick.ts;
    rt.lastValidAccounts = cloneAccounts(pick.accounts);
    rt.accounts = enrichWithBurnRates("agy", pick.accounts, nowMs);
    rt.status = isFresh ? "ok" : "stale";
    rt.notice = isFresh ? "" : `Cached ${source} reading (${Math.round(ageMs / 60_000)}m old); click refresh for live update`;
  }

  function computeCadenceDelay(providerId, nowMs) {
    const rt = runtimeByProvider.get(providerId);
    const active = rt && rt.lastActivityAt > 0 && nowMs - rt.lastActivityAt <= ACTIVE_TTL_MS;
    const jitter = Math.floor(Math.max(0, Math.min(1, randomFn())) * JITTER_MAX_MS);
    return (active ? RUNNING_INTERVAL_MS : IDLE_INTERVAL_MS) + jitter;
  }

  function clearProviderTimer(providerId) {
    const rt = runtimeByProvider.get(providerId);
    if (rt?.timer) {
      clearTimeoutFn(rt.timer);
      rt.timer = null;
    }
  }

  function scheduleNext(providerId, delayMs) {
    const rt = runtimeByProvider.get(providerId);
    if (!rt) return;
    rt.nextReadAt = providerId === "agy" ? null : nowFn() + delayMs;
    if (!started || providerId === "agy") return;
    clearProviderTimer(providerId);
    rt.timer = setTimeoutFn(() => {
      rt.timer = null;
      void refreshProvider(providerId, { occasion: "timer" });
    }, delayMs);
    rt.timer?.unref?.();
  }

  async function maybeProbeStatusPage(providerId, nowMs) {
    if (!state.preferences.statusPageEnabled || !urls[providerId]) return;
    const existing = state.statusPages[providerId];
    if (existing?.checkedAt && nowMs - existing.checkedAt < STATUS_PAGE_MIN_INTERVAL_MS) return;
    const status = await probeStatusPage(urls[providerId], { fetchFn, nowMs });
    if (status) {
      state.statusPages[providerId] = status;
      persistState();
    }
  }

  function handleProviderError(providerId, err, nowMs) {
    const rt = runtimeByProvider.get(providerId);
    rt.consecutiveFailures += 1;
    if (rt.firstFailureAt === null) rt.firstFailureAt = nowMs;
    const expBackoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * (2 ** (rt.consecutiveFailures - 1)));
    const delayMs = Math.max(expBackoff, parseRetryAfterMs(err, nowMs));
    const msg = sanitizeNoticeText(err?.stderr || err?.message || String(err));
    const withinGrace = rt.lastValidAccounts && rt.lastValidAt !== null && nowMs - rt.lastValidAt < GRACE_WINDOW_MS;
    if (withinGrace) {
      rt.status = "stale";
      rt.accounts = enrichWithBurnRates(providerId, rt.lastValidAccounts, nowMs);
      rt.notice = `Retaining previous reading (grace window): ${msg}`;
    } else {
      rt.status = "error";
      rt.accounts = [];
      rt.notice = msg || "Quota read failed";
    }
    scheduleNext(providerId, delayMs);
  }

  async function executeProviderRead(providerId, occasion) {
    const nowMs = nowFn();
    const rt = runtimeByProvider.get(providerId);

    if (providerId === "agy") {
      if (occasion !== "manual") {
        applyAgyCacheView(nowMs);
        return;
      }
      try {
        const res = await execFileFn(agyBin, ["usage", "--json"], { timeout: 15_000, env });
        const parsed = parseAgyUsageJson(typeof res === "string" ? res : String(res?.stdout ?? ""), nowMs);
        if (parsed.accounts.length === 0) throw new Error("Empty usage buckets returned by agy usage --json");
        const readAt = parsed.lastReadAt ?? nowMs;
        state.agyLastManual = { ts: readAt, accounts: parsed.accounts };
        recordSamples("agy", parsed.accounts, readAt);
        rt.consecutiveFailures = 0;
        rt.firstFailureAt = null;
        rt.lastReadAt = readAt;
        rt.lastValidAt = readAt;
        rt.lastValidAccounts = cloneAccounts(parsed.accounts);
        rt.accounts = enrichWithBurnRates("agy", parsed.accounts, nowMs);
        rt.status = "ok";
        rt.notice = "";
        persistState();
        await maybeProbeStatusPage("agy", nowMs);
      } catch (err) {
        handleProviderError("agy", err, nowMs);
      }
      return;
    }

    if (providerId === "claude" && occasion !== "manual" && rt.lastValidAccounts && rt.lastValidAt !== null && nowMs - rt.lastValidAt < CLAUDE_CACHE_REUSE_MS) {
      rt.status = "ok";
      rt.notice = "Reused fresh cachedUsageUtilization (<60s)";
      rt.accounts = enrichWithBurnRates("claude", rt.lastValidAccounts, nowMs);
      scheduleNext("claude", computeCadenceDelay("claude", nowMs));
      return;
    }

    try {
      const result = providerId === "claude"
        ? readClaudeQuotas({ claudeHomes: state.preferences.claudeHomes, env, homeDir, fsOps, nowMs })
        : readCodexQuotas({ codexHomes: state.preferences.codexHomes, env, homeDir, fsOps, nowMs });

      rt.consecutiveFailures = 0;
      rt.firstFailureAt = null;
      rt.status = result.status;
      rt.notice = result.notice || "";
      if (result.status === "ok" && result.accounts.length > 0) {
        const readAt = result.lastReadAt ?? nowMs;
        rt.lastReadAt = readAt;
        rt.lastValidAt = readAt;
        rt.lastValidAccounts = cloneAccounts(result.accounts);
        recordSamples(providerId, result.accounts, readAt);
        rt.accounts = enrichWithBurnRates(providerId, result.accounts, nowMs);
        persistState();
      } else {
        rt.lastReadAt = result.lastReadAt;
        rt.accounts = [];
      }
      await maybeProbeStatusPage(providerId, nowMs);
      scheduleNext(providerId, computeCadenceDelay(providerId, nowMs));
    } catch (err) {
      handleProviderError(providerId, err, nowMs);
    }
  }

  function refreshProvider(providerId, { occasion = "manual" } = {}) {
    if (!PROVIDER_MAP.has(providerId)) return Promise.resolve(null);
    const existing = inFlightByProvider.get(providerId);
    if (existing) return existing;
    const job = executeProviderRead(providerId, occasion).finally(() => inFlightByProvider.delete(providerId));
    inFlightByProvider.set(providerId, job);
    return job;
  }

  function getSnapshot() {
    const nowMs = nowFn();
    const agyRt = runtimeByProvider.get("agy");
    if (!inFlightByProvider.has("agy") && agyRt.consecutiveFailures === 0) applyAgyCacheView(nowMs);
    return {
      ok: true,
      generatedAt: nowMs,
      displayMode: state.preferences.displayMode,
      providers: PROVIDER_META.map((meta) => {
        const rt = runtimeByProvider.get(meta.id);
        return {
          id: meta.id,
          name: meta.name,
          status: rt.status,
          notice: rt.notice,
          lastReadAt: rt.lastReadAt,
          nextReadAt: rt.nextReadAt,
          serviceStatus: state.statusPages[meta.id] || null,
          accounts: rt.accounts.length > 0 ? enrichWithBurnRates(meta.id, rt.accounts, nowMs) : [],
        };
      }),
    };
  }

  async function refresh({ provider = "", occasion = "manual" } = {}) {
    const targets = provider && PROVIDER_MAP.has(provider) ? [provider] : PROVIDER_META.map((p) => p.id);
    await Promise.all(targets.map((id) => refreshProvider(id, { occasion })));
    return getSnapshot();
  }

  function notifyTurnCompleted(providerId) {
    const id = String(providerId || "").trim().toLowerCase();
    const rt = runtimeByProvider.get(id);
    if (!rt) return { scheduled: false, delayMs: 0 };
    rt.lastActivityAt = nowFn();
    if (id === "agy") {
      applyAgyCacheView(nowFn());
      return { scheduled: false, delayMs: 0 };
    }
    if (rt.debounceTimer) clearTimeoutFn(rt.debounceTimer);
    const delayMs = TURN_DEBOUNCE_MIN_MS + Math.floor(Math.max(0, Math.min(1, randomFn())) * (TURN_DEBOUNCE_MAX_MS - TURN_DEBOUNCE_MIN_MS));
    rt.nextReadAt = nowFn() + delayMs;
    rt.debounceTimer = setTimeoutFn(() => {
      rt.debounceTimer = null;
      void refreshProvider(id, { occasion: "turn_completed" });
    }, delayMs);
    rt.debounceTimer?.unref?.();
    return { scheduled: true, delayMs };
  }

  function recordStatusLineReport(report) {
    const nowMs = nowFn();
    const normalized = normalizeAgyStatusLineReport(report, nowMs);
    if (!normalized) return { ok: false, reason: "invalid_or_expired" };
    state.agyStatusLine = normalized;
    recordSamples("agy", normalized.accounts, normalized.ts);
    applyAgyCacheView(nowMs);
    persistState();
    return { ok: true, ts: normalized.ts, accounts: normalized.accounts };
  }

  function updatePreferences(patch = {}) {
    if (patch.displayMode === "remaining" || patch.displayMode === "used") state.preferences.displayMode = patch.displayMode;
    if (patch.claudeHomes !== undefined) state.preferences.claudeHomes = normalizeHomes(patch.claudeHomes);
    if (patch.codexHomes !== undefined) state.preferences.codexHomes = normalizeHomes(patch.codexHomes);
    if (typeof patch.statusPageEnabled === "boolean") state.preferences.statusPageEnabled = patch.statusPageEnabled;
    persistState();
    return { ...state.preferences };
  }

  function start() {
    if (started) return;
    started = true;
    for (const meta of PROVIDER_META) {
      if (meta.id !== "agy") scheduleNext(meta.id, computeCadenceDelay(meta.id, nowFn()));
    }
  }

  function stop() {
    started = false;
    for (const meta of PROVIDER_META) {
      clearProviderTimer(meta.id);
      const rt = runtimeByProvider.get(meta.id);
      if (rt?.debounceTimer) {
        clearTimeoutFn(rt.debounceTimer);
        rt.debounceTimer = null;
      }
    }
  }

  loadState();
  applyAgyCacheView(nowFn());
  if (autoStart) start();

  return {
    getSnapshot,
    refresh,
    notifyTurnCompleted,
    recordStatusLineReport,
    updatePreferences,
    getPreferences: () => ({ ...state.preferences }),
    start,
    stop,
    getStateFilePath: () => filePath,
  };
}
