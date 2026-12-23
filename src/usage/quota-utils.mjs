/**
 * Shared pure utilities for quota parsing, secret redaction, atomic JSON writes,
 * Retry-After handling, and optional Statuspage probing.
 */
import crypto from "node:crypto";
import path from "node:path";

const SECRET_SCRUB_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]+|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|AIza[0-9A-Za-z_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})/gi;

export function roundNum(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

export function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return roundNum(Math.min(100, Math.max(0, n)), 1);
}

export function sanitizeNoticeText(raw, maxLen = 180) {
  return String(raw || "")
    .replace(SECRET_SCRUB_RE, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function normalizeTimestampMs(raw) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? Math.floor(raw * 1000) : Math.floor(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 10_000_000_000 ? Math.floor(asNum * 1000) : Math.floor(asNum);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function classifyWindowStatus(usedPct) {
  const pct = Number(usedPct) || 0;
  if (pct >= 100) return "exhausted";
  if (pct >= 90) return "danger";
  if (pct >= 75) return "warn";
  return "normal";
}

export function stableHomeId(providerId, homePath) {
  const hash = crypto.createHash("sha256").update(String(homePath)).digest("hex").slice(0, 8);
  return `${providerId}-${hash}`;
}

export function safeHomeLabel(homePath, defaultBase) {
  const base = path.basename(String(homePath || "").trim());
  if (!base || base === defaultBase) return "default";
  const stripped = base.replace(new RegExp(`^\\.?${defaultBase.replace(/^\./, "")}[-_]?`, "i"), "");
  return (stripped || base).slice(0, 32);
}

export function formatWindowFromMinutes(mins) {
  const m = Number(mins);
  if (!Number.isFinite(m) || m <= 0) return { window: "unknown", label: "Quota" };
  if (m === 300) return { window: "5h", label: "5-hour" };
  if (m === 10080) return { window: "7d", label: "7-day" };
  if (m === 1440) return { window: "1d", label: "Daily" };
  if (m % 1440 === 0) return { window: `${m / 1440}d`, label: `${m / 1440}-day` };
  if (m % 60 === 0) return { window: `${m / 60}h`, label: `${m / 60}-hour` };
  return { window: `${Math.round(m)}m`, label: `${Math.round(m)}m` };
}

export function buildWindow({ id, label, window, usedPct, resetAt }) {
  const used = clampPct(usedPct);
  return {
    id: String(id || window || "default"),
    label: String(label || id || "Quota"),
    window: String(window || ""),
    usedPct: used,
    remainingPct: clampPct(100 - used),
    resetAt: normalizeTimestampMs(resetAt),
    burnRatePerHour: null,
    exhaustsAt: null,
    status: classifyWindowStatus(used),
  };
}

export function parsePercentPair(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.remaining_fraction !== undefined || obj.remainingFraction !== undefined) {
    const frac = Number(obj.remaining_fraction ?? obj.remainingFraction);
    if (Number.isFinite(frac)) return clampPct((1 - Math.min(1, Math.max(0, frac))) * 100);
  }
  if (obj.used_fraction !== undefined || obj.usedFraction !== undefined) {
    const frac = Number(obj.used_fraction ?? obj.usedFraction);
    if (Number.isFinite(frac)) return clampPct(Math.min(1, Math.max(0, frac)) * 100);
  }
  if (obj.used_percent !== undefined || obj.usedPercent !== undefined || obj.usedPct !== undefined) {
    const pct = Number(obj.used_percent ?? obj.usedPercent ?? obj.usedPct);
    if (Number.isFinite(pct)) return clampPct(pct);
  }
  if (obj.utilization !== undefined) {
    const pct = Number(obj.utilization);
    if (Number.isFinite(pct)) return clampPct(pct);
  }
  if (obj.remaining_percent !== undefined || obj.remainingPercent !== undefined || obj.remainingPct !== undefined) {
    const pct = Number(obj.remaining_percent ?? obj.remainingPercent ?? obj.remainingPct);
    if (Number.isFinite(pct)) return clampPct(100 - pct);
  }
  return null;
}

export function writeJsonAtomic(filePath, data, fsOps) {
  fsOps.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  try {
    fsOps.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fsOps.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fsOps.existsSync(tmpPath)) fsOps.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Extract Retry-After delay in milliseconds from an error or HTTP response object.
 */
export function parseRetryAfterMs(errOrRes, nowMs = Date.now()) {
  if (!errOrRes) return 0;
  const direct = Number(errOrRes.retryAfterMs);
  if (Number.isFinite(direct) && direct > 0) return Math.ceil(direct);
  let headerVal = null;
  const headers = errOrRes.headers;
  if (headers) {
    if (typeof headers.get === "function") headerVal = headers.get("retry-after");
    else if (typeof headers === "object") headerVal = headers["retry-after"] ?? headers["Retry-After"];
  }
  if (headerVal == null) {
    const match = `${errOrRes.message || ""} ${errOrRes.stderr || ""}`.match(/retry[- ]after[:\s]+(\d+)/i);
    if (match) headerVal = match[1];
  }
  if (headerVal == null || headerVal === "") return 0;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs * 1000);
  const dateMs = Date.parse(String(headerVal));
  if (Number.isFinite(dateMs) && dateMs > nowMs) return dateMs - nowMs;
  return 0;
}

/**
 * Optional low-frequency Statuspage summary.json probe with redirects strictly disabled.
 */
export async function probeStatusPage(url, { fetchFn = globalThis.fetch, nowMs = Date.now(), timeoutMs = 8000 } = {}) {
  if (!url || typeof fetchFn !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(url, {
      method: "GET",
      redirect: "error",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res || res.redirected || (res.status >= 300 && res.status < 400) || !res.ok) return null;
    const data = await res.json();
    return {
      indicator: String(data?.status?.indicator || "unknown").trim(),
      description: sanitizeNoticeText(data?.status?.description || "", 120),
      checkedAt: nowMs,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
