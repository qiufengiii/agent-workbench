/**
 * Zero-model-call provider quota readers for Claude Code, Codex, and Antigravity (agy).
 *
 * Reads only non-secret usage/rate-limit metadata from local CLI caches,
 * explicit manual `agy usage --json` outputs, and external status-line reports.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildWindow,
  classifyWindowStatus,
  formatWindowFromMinutes,
  normalizeTimestampMs,
  parsePercentPair,
  parseRetryAfterMs,
  probeStatusPage,
  roundNum,
  safeHomeLabel,
  sanitizeNoticeText,
  stableHomeId,
} from "./quota-utils.mjs";

export { classifyWindowStatus, parseRetryAfterMs, probeStatusPage, roundNum, sanitizeNoticeText };

export const CLAUDE_CACHE_REUSE_MS = 60_000;
export const AGY_STATUS_LINE_FRESH_MS = 5 * 60_000;
export const AGY_STATUS_LINE_MAX_AGE_MS = 30 * 86_400_000;
export const STATUS_PAGE_MIN_INTERVAL_MS = 5 * 60_000;

export const DEFAULT_STATUS_PAGE_URLS = Object.freeze({
  claude: "https://status.anthropic.com/api/v2/summary.json",
  codex: "https://status.openai.com/api/v2/summary.json",
  agy: "",
});

const MAX_ROLLOUT_DEPTH = 4;
const MAX_ROLLOUT_FILES_CHECKED = 4;
const MAX_ROLLOUT_TAIL_BYTES = 512 * 1024;

const CLAUDE_WINDOW_META = Object.freeze({
  five_hour: { label: "5-hour", window: "5h" },
  seven_day: { label: "7-day", window: "7d" },
  seven_day_opus: { label: "7-day Opus", window: "7d" },
  seven_day_sonnet: { label: "7-day Sonnet", window: "7d" },
  seven_day_oauth_apps: { label: "7-day OAuth", window: "7d" },
  daily: { label: "Daily", window: "1d" },
  monthly: { label: "Monthly", window: "30d" },
  extra_usage: { label: "Extra usage", window: "monthly" },
});

export function resolveClaudeHomes({ claudeHomes = [], env = process.env, homeDir = os.homedir() } = {}) {
  const list = Array.isArray(claudeHomes) && claudeHomes.length > 0
    ? claudeHomes
    : [env.CLAUDE_CONFIG_DIR || path.join(homeDir, ".claude")];
  return [...new Set(list.map((p) => String(p || "").trim()).filter(Boolean))];
}

export function resolveCodexHomes({ codexHomes = [], env = process.env, homeDir = os.homedir() } = {}) {
  const list = Array.isArray(codexHomes) && codexHomes.length > 0
    ? codexHomes
    : [env.CODEX_HOME || path.join(homeDir, ".codex")];
  return [...new Set(list.map((p) => String(p || "").trim()).filter(Boolean))];
}

function parseWindowList(list) {
  return list
    .map((w, i) => {
      const usedPct = parsePercentPair(w);
      if (usedPct === null) return null;
      return buildWindow({
        id: w.id || w.name || `w-${i}`,
        label: w.label || w.name || w.id || w.window || `Window ${i + 1}`,
        window: w.window || "",
        usedPct,
        resetAt: w.resets_at ?? w.reset_at ?? w.resetAt ?? w.reset_time,
      });
    })
    .filter(Boolean);
}

function parseClaudeUtilizationObject(cached) {
  if (!cached || typeof cached !== "object") return [];
  const source = cached.data && typeof cached.data === "object" ? cached.data : cached;
  const list = Array.isArray(source.windows) ? source.windows : Array.isArray(source.buckets) ? source.buckets : null;
  if (list) return parseWindowList(list);

  const windows = [];
  for (const [key, val] of Object.entries(source)) {
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const usedPct = parsePercentPair(val);
    if (usedPct === null) continue;
    const meta = CLAUDE_WINDOW_META[key] || { label: key.replace(/_/g, " "), window: key };
    windows.push(buildWindow({ id: key, label: val.label || meta.label, window: val.window || meta.window, usedPct, resetAt: val.resets_at ?? val.reset_at ?? val.resetAt ?? val.reset_time }));
  }
  return windows;
}

function findClaudeConfigFile(homePath, homeDir, fsOps) {
  const candidates = [path.join(homePath, ".claude.json")];
  if (path.resolve(homePath) === path.resolve(path.join(homeDir, ".claude"))) {
    candidates.push(path.join(homeDir, ".claude.json"));
  }
  let best = null;
  for (const file of candidates) {
    try {
      if (!fsOps.existsSync(file)) continue;
      const stat = fsOps.statSync(file);
      if (!best || (stat.mtimeMs || 0) > best.mtimeMs) best = { filePath: file, mtimeMs: stat.mtimeMs || 0 };
    } catch {
      // Ignore inaccessible candidate
    }
  }
  return best;
}

/**
 * Read non-secret cachedUsageUtilization across configured Claude config directories.
 */
export function readClaudeQuotas({ claudeHomes = [], env = process.env, homeDir = os.homedir(), fsOps = fs, nowMs = Date.now() } = {}) {
  const homes = resolveClaudeHomes({ claudeHomes, env, homeDir });
  const accounts = [];
  let foundAnyFile = false;
  let foundAnyAccount = false;
  let latestReadAt = null;
  let allCacheFresh = true;
  let lastReadError = null;

  for (let i = 0; i < homes.length; i++) {
    const homePath = homes[i];
    const hit = findClaudeConfigFile(homePath, homeDir, fsOps);
    if (!hit) continue;
    foundAnyFile = true;

    let parsed;
    try {
      parsed = JSON.parse(fsOps.readFileSync(hit.filePath, "utf8"));
    } catch (err) {
      if (!(err instanceof SyntaxError) && err?.code !== "ENOENT") lastReadError = err;
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;

    // Never read tokens, API keys, refresh tokens, or emails
    const acctMeta = parsed.oauthAccount && typeof parsed.oauthAccount === "object" ? parsed.oauthAccount : null;
    if (acctMeta) foundAnyAccount = true;
    const plan = String(acctMeta?.subscriptionType || acctMeta?.plan || parsed.planType || "").trim();
    const cached = parsed.cachedUsageUtilization;
    const windows = parseClaudeUtilizationObject(cached);
    if (windows.length === 0) continue;

    const cacheTs =
      normalizeTimestampMs(cached?.updatedAt ?? cached?.fetchedAt ?? cached?.cachedAt ?? cached?.timestamp ?? parsed.cachedUsageUtilizationUpdatedAt ?? parsed.cachedUsageUtilizationFetchedAt) ??
      Math.floor(hit.mtimeMs || nowMs);
    if (nowMs - cacheTs >= CLAUDE_CACHE_REUSE_MS) allCacheFresh = false;
    if (latestReadAt === null || cacheTs > latestReadAt) latestReadAt = cacheTs;

    accounts.push({ id: stableHomeId("claude", homePath), label: safeHomeLabel(homePath, ".claude"), plan, isCurrent: i === 0, windows });
  }

  if (accounts.length > 0) {
    return { status: "ok", notice: allCacheFresh ? "Reused fresh cachedUsageUtilization (<60s)" : "", lastReadAt: latestReadAt ?? nowMs, accounts, cacheReused: allCacheFresh };
  }
  if (lastReadError) throw lastReadError;
  if (!foundAnyFile || !foundAnyAccount) {
    return { status: "signed_out", notice: "No Claude Code usage cache or signed-in config found", lastReadAt: null, accounts: [], cacheReused: false };
  }
  return { status: "unavailable", notice: "Claude Code config found without cachedUsageUtilization", lastReadAt: null, accounts: [], cacheReused: false };
}

function collectJsonlFiles(dirPath, fsOps, depth = 0, out = []) {
  if (depth > MAX_ROLLOUT_DEPTH) return out;
  let entries;
  try { entries = fsOps.readdirSync(dirPath, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const name = typeof entry === "string" ? entry : entry.name;
    if (!name) continue;
    const full = path.join(dirPath, name);
    let isDir = false;
    let isFile = false;
    if (typeof entry === "string") {
      try {
        const st = fsOps.statSync(full);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch { continue; }
    } else {
      isDir = entry.isDirectory();
      isFile = entry.isFile();
    }
    if (isDir) collectJsonlFiles(full, fsOps, depth + 1, out);
    else if (isFile && name.endsWith(".jsonl")) {
      try { out.push({ filePath: full, mtimeMs: fsOps.statSync(full).mtimeMs || 0 }); } catch { /* ignore */ }
    }
  }
  return out;
}

function readTailText(filePath, fsOps, maxBytes = MAX_ROLLOUT_TAIL_BYTES) {
  if (typeof fsOps.openSync === "function" && typeof fsOps.fstatSync === "function" && typeof fsOps.readSync === "function") {
    let fd;
    try {
      fd = fsOps.openSync(filePath, "r");
      const size = Number(fsOps.fstatSync(fd).size) || 0;
      if (size <= 0) return "";
      const start = Math.max(0, size - maxBytes);
      const len = size - start;
      const buf = Buffer.allocUnsafe(len);
      let read = 0;
      while (read < len) {
        const n = fsOps.readSync(fd, buf, read, len - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      let text = buf.subarray(0, read).toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        text = nl >= 0 ? text.slice(nl + 1) : "";
      }
      return text;
    } finally {
      if (fd !== undefined && typeof fsOps.closeSync === "function") {
        try { fsOps.closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  const full = String(fsOps.readFileSync(filePath, "utf8") || "");
  return full.length > maxBytes ? full.slice(-maxBytes) : full;
}

function parseCodexRateLimits(rateLimits) {
  if (!rateLimits || typeof rateLimits !== "object") return [];
  const windows = [];
  const pushSlot = (slotKey, slot) => {
    if (!slot || typeof slot !== "object") return;
    const usedPct = parsePercentPair(slot);
    if (usedPct === null) return;
    const meta = formatWindowFromMinutes(slot.window_minutes ?? slot.windowMinutes);
    windows.push(buildWindow({ id: slot.id || slot.limit_id || slotKey, label: slot.label || meta.label, window: slot.window || meta.window, usedPct, resetAt: slot.resets_at ?? slot.reset_at ?? slot.resetAt }));
  };
  pushSlot("primary", rateLimits.primary);
  pushSlot("secondary", rateLimits.secondary);
  if (Array.isArray(rateLimits.buckets)) rateLimits.buckets.forEach((b, idx) => pushSlot(b?.id || `bucket-${idx}`, b));
  return windows;
}

function parseCodexRolloutForLimits(text) {
  const lines = String(text || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (!trimmed || (!trimmed.includes("rate_limits") && !trimmed.includes("token_count"))) continue;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { continue; }
    const rateLimits = obj?.payload?.rate_limits ?? obj?.payload?.info?.rate_limits ?? obj?.rate_limits ?? null;
    const windows = parseCodexRateLimits(rateLimits);
    if (windows.length === 0) continue;
    return {
      windows,
      plan: String(rateLimits?.plan_type ?? rateLimits?.plan ?? "").trim(),
      ts: normalizeTimestampMs(obj?.timestamp ?? obj?.payload?.timestamp),
    };
  }
  return null;
}

/**
 * Read latest token_count / rate_limits records from Codex session rollout files.
 */
export function readCodexQuotas({ codexHomes = [], env = process.env, homeDir = os.homedir(), fsOps = fs, nowMs = Date.now() } = {}) {
  const homes = resolveCodexHomes({ codexHomes, env, homeDir });
  const accounts = [];
  let foundAnyDir = false;
  let foundAnyRollout = false;
  let latestReadAt = null;
  let lastReadError = null;

  for (let i = 0; i < homes.length; i++) {
    const homePath = homes[i];
    if (!fsOps.existsSync(homePath)) continue;
    foundAnyDir = true;
    const sessionsDir = path.join(homePath, "sessions");
    if (!fsOps.existsSync(sessionsDir)) continue;
    const files = collectJsonlFiles(sessionsDir, fsOps).sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (files.length === 0) continue;
    foundAnyRollout = true;

    for (const f of files.slice(0, MAX_ROLLOUT_FILES_CHECKED)) {
      let text = "";
      try {
        text = readTailText(f.filePath, fsOps);
      } catch (err) {
        if (err?.code !== "ENOENT") lastReadError = err;
        continue;
      }
      const hit = parseCodexRolloutForLimits(text);
      if (!hit) continue;
      const readAt = hit.ts ?? Math.floor(f.mtimeMs || nowMs);
      if (latestReadAt === null || readAt > latestReadAt) latestReadAt = readAt;
      accounts.push({ id: stableHomeId("codex", homePath), label: safeHomeLabel(homePath, ".codex"), plan: hit.plan, isCurrent: i === 0, windows: hit.windows });
      break;
    }
  }

  if (accounts.length > 0) return { status: "ok", notice: "", lastReadAt: latestReadAt ?? nowMs, accounts };
  if (lastReadError) throw lastReadError;
  if (!foundAnyDir) return { status: "signed_out", notice: "No Codex home directory found", lastReadAt: null, accounts: [] };
  return {
    status: "unavailable",
    notice: foundAnyRollout ? "No rate_limits records found in recent Codex sessions" : "No Codex session rollouts found",
    lastReadAt: null,
    accounts: [],
  };
}

/**
 * Parse `agy usage --json` output supporting `command.data.groups[].buckets[]`.
 */
export function parseAgyUsageJson(rawOutput, nowMs = Date.now()) {
  const payload = typeof rawOutput === "string" ? JSON.parse(rawOutput) : rawOutput;
  const groups = payload?.command?.data?.groups ?? payload?.data?.groups ?? payload?.groups ?? [];
  if (!Array.isArray(groups) || groups.length === 0) return { accounts: [], lastReadAt: null };

  const windows = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const groupLabel = String(group?.label || group?.name || group?.id || "").trim();
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi];
      const usedPct = parsePercentPair(b);
      if (usedPct === null) continue;
      const winStr = String(b.window || b.period || "").trim();
      const baseLabel = String(b.label || b.name || b.id || winStr || `Bucket ${bi + 1}`).trim();
      const label = groupLabel && !baseLabel.toLowerCase().includes(groupLabel.toLowerCase()) ? `${groupLabel} · ${baseLabel}` : baseLabel;
      windows.push(buildWindow({ id: b.id || `${group?.id || gi}-${b.name || winStr || bi}`, label, window: winStr, usedPct, resetAt: b.reset_time ?? b.resetTime ?? b.reset_at ?? b.resetAt }));
    }
  }
  if (windows.length === 0) return { accounts: [], lastReadAt: null };
  const plan = String(payload?.command?.data?.plan ?? payload?.data?.plan ?? payload?.plan ?? "").trim();
  const readAt = normalizeTimestampMs(payload?.command?.data?.updated_at ?? payload?.updated_at) ?? nowMs;
  return { accounts: [{ id: "agy-default", label: "default", plan, isCurrent: true, windows }], lastReadAt: readAt };
}

/**
 * Normalize an external agy status-line callback report.
 */
export function normalizeAgyStatusLineReport(report, nowMs = Date.now()) {
  if (!report || typeof report !== "object") return null;
  const ts = normalizeTimestampMs(report.ts ?? report.timestamp ?? report.updatedAt) ?? nowMs;
  if (nowMs - ts > AGY_STATUS_LINE_MAX_AGE_MS) return null;

  if (Array.isArray(report.groups) || report.command?.data?.groups) {
    const parsed = parseAgyUsageJson(report, ts);
    return parsed.accounts.length > 0 ? { ts, accounts: parsed.accounts } : null;
  }
  if (Array.isArray(report.accounts) && report.accounts.length > 0) {
    const accounts = report.accounts
      .map((a, i) => {
        const wins = parseWindowList(Array.isArray(a?.windows) ? a.windows : []);
        return wins.length > 0 ? { id: String(a.id || `agy-${i}`), label: String(a.label || "default"), plan: String(a.plan || ""), isCurrent: Boolean(a.isCurrent ?? i === 0), windows: wins } : null;
      })
      .filter(Boolean);
    return accounts.length > 0 ? { ts, accounts } : null;
  }
  if (Array.isArray(report.windows) || Array.isArray(report.buckets)) {
    const windows = parseWindowList(report.windows || report.buckets);
    return windows.length > 0 ? { ts, accounts: [{ id: "agy-default", label: String(report.label || "default"), plan: String(report.plan || ""), isCurrent: true, windows }] } : null;
  }
  const usedPct = parsePercentPair(report);
  if (usedPct === null) return null;
  return {
    ts,
    accounts: [{
      id: "agy-default",
      label: "default",
      plan: String(report.plan || ""),
      isCurrent: true,
      windows: [buildWindow({ id: report.id || report.window || "default", label: report.label || report.window || "Quota", window: report.window || "", usedPct, resetAt: report.resetAt ?? report.reset_at ?? report.reset_time })],
    }],
  };
}
