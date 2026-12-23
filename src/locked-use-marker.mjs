/**
 * Persisted active-session marker helpers and macOS console lock/session
 * verification utilities for Locked Use.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const LOCKED_USE_MARKER_FILENAME = "locked-use-active.json";
const DEFAULT_FALLBACK_VERIFY_TIMEOUT_MS = 2_000;
const DEFAULT_FALLBACK_VERIFY_INTERVAL_MS = 100;
const DEFAULT_LOCK_CMD_TIMEOUT_MS = 3_000;

function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function resolveLockedUseMarkerPath({ dataDir = "", stateDir = "", markerPath = "" } = {}) {
  const explicit = typeof markerPath === "string" ? markerPath.trim() : "";
  if (explicit) return path.resolve(explicit);
  const resolvedStateDir = typeof stateDir === "string" ? stateDir.trim() : "";
  if (resolvedStateDir) return path.join(path.resolve(resolvedStateDir), LOCKED_USE_MARKER_FILENAME);
  const resolvedDataDir = typeof dataDir === "string" ? dataDir.trim() : "";
  if (resolvedDataDir) return path.join(path.resolve(resolvedDataDir), "state", LOCKED_USE_MARKER_FILENAME);
  return "";
}

export function readLockedUseMarker(markerPath) {
  if (!markerPath) return null;
  try {
    const raw = fs.readFileSync(markerPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { v: 1, active: true, corrupt: true };
    }
    return parsed;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return { v: 1, active: true, corrupt: true, readError: String(err?.message || err) };
  }
}

export function hasLockedUseMarker(markerPath) {
  if (!markerPath) return false;
  try {
    if (!fs.existsSync(markerPath)) return false;
    const marker = readLockedUseMarker(markerPath);
    if (!marker) return false;
    if (marker.corrupt) return true;
    return marker.active !== false;
  } catch {
    return false;
  }
}

export function writeLockedUseMarker(markerPath, patch = {}, { now = Date.now() } = {}) {
  if (!markerPath) return null;
  const existing = readLockedUseMarker(markerPath);
  const validExisting = existing && !existing.corrupt ? existing : null;

  const existingSessionUuid =
    typeof validExisting?.sessionUuid === "string" ? validExisting.sessionUuid.trim() : "";
  const incomingSessionUuid =
    typeof patch.sessionUuid === "string" ? patch.sessionUuid.trim() : "";
  const sessionUuid = incomingSessionUuid || existingSessionUuid;

  const ticketConsumed = Boolean(
    validExisting?.ticketConsumed === true || patch.ticketConsumed === true,
  );

  const existingUnlockedAt = Number(validExisting?.unlockedAt);
  const incomingUnlockedAt = Number(patch.unlockedAt);
  const unlockedAt =
    Number.isFinite(existingUnlockedAt) && existingUnlockedAt > 0
      ? existingUnlockedAt
      : Number.isFinite(incomingUnlockedAt) && incomingUnlockedAt > 0
        ? incomingUnlockedAt
        : null;

  const incomingSource = patch.source === "native" || patch.source === "server" ? patch.source : "";
  const existingSource =
    validExisting?.source === "native" || validExisting?.source === "server"
      ? validExisting.source
      : "";
  const source = incomingSource || existingSource || "server";

  const leaseId = String(patch.leaseId || validExisting?.leaseId || "").trim().slice(0, 128);
  const reason = String(patch.reason || validExisting?.reason || "").trim().slice(0, 200);
  const pid =
    Number.isInteger(patch.pid) && patch.pid > 1
      ? patch.pid
      : Number.isInteger(validExisting?.pid) && validExisting.pid > 1 && source === "native"
        ? validExisting.pid
        : process.pid;

  const record = {
    v: 1,
    active: true,
    source,
    leaseId,
    reason,
    sessionUuid,
    pid,
    ticketConsumed,
    unlockedAt,
    updatedAt: Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now(),
  };

  const dir = path.dirname(markerPath);
  const tmpPath = `${markerPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, markerPath);
    return record;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export function clearLockedUseMarker(markerPath) {
  if (!markerPath) return false;
  try {
    fs.unlinkSync(markerPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

export function defaultGetMacConsoleSessionInfo() {
  if (process.platform !== "darwin") return null;
  try {
    const plistXml = execFileSync("ioreg", ["-n", "Root", "-d1", "-a"], {
      timeout: DEFAULT_LOCK_CMD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const jsonOut = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "-"], {
      input: plistXml,
      encoding: "utf8",
      timeout: DEFAULT_LOCK_CMD_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const parsed = JSON.parse(jsonOut);
    const users = parsed?.IOConsoleUsers;
    if (!Array.isArray(users) || users.length === 0) return null;
    const onConsole = users.find((u) => u && typeof u === "object" && u.kCGSSessionOnConsoleKey);
    const target = onConsole || users[0];
    if (!target || typeof target !== "object") return null;
    const sessionUuid =
      typeof target.CGSSessionUniqueSessionUUID === "string"
        ? target.CGSSessionUniqueSessionUUID.trim()
        : "";
    return {
      screenLocked: target.CGSSessionScreenIsLocked === true,
      sessionUuid,
    };
  } catch {
    return null;
  }
}

export function defaultCheckMacScreenLocked() {
  const info = defaultGetMacConsoleSessionInfo();
  return info ? info.screenLocked : null;
}

export async function checkStaleMarkerDifferentSession({
  markerPath = "",
  platform = process.platform,
  hasCustomFallback = false,
  getSessionUuidFn = null,
} = {}) {
  if (!markerPath) return { differentSession: false, markerSessionUuid: "", currentSessionUuid: "" };
  const marker = readLockedUseMarker(markerPath);
  if (!marker || marker.corrupt || marker.active === false) {
    return { differentSession: false, markerSessionUuid: "", currentSessionUuid: "" };
  }
  const markerSessionUuid =
    typeof marker.sessionUuid === "string" ? marker.sessionUuid.trim() : "";
  if (!markerSessionUuid) {
    return { differentSession: false, markerSessionUuid: "", currentSessionUuid: "" };
  }
  const hasCustomSessionFn = typeof getSessionUuidFn === "function";
  const sessionFn = hasCustomSessionFn
    ? getSessionUuidFn
    : hasCustomFallback
      ? () => ""
      : platform === "darwin"
        ? () => defaultGetMacConsoleSessionInfo()?.sessionUuid || ""
        : () => "";
  let currentSessionUuid = "";
  try {
    const raw = await sessionFn();
    currentSessionUuid = typeof raw === "string" ? raw.trim() : "";
  } catch {
    currentSessionUuid = "";
  }
  if (!currentSessionUuid) {
    return { differentSession: false, markerSessionUuid, currentSessionUuid: "" };
  }
  return {
    differentSession: markerSessionUuid !== currentSessionUuid,
    markerSessionUuid,
    currentSessionUuid,
  };
}

export function defaultFallbackMacSystemLock() {
  if (process.platform !== "darwin") {
    return { ok: false, method: "unsupported", screenLocked: null, error: "仅支持 macOS 兜底锁屏" };
  }
  let sacError = "";
  try {
    execFileSync(
      "/usr/bin/python3",
      [
        "-c",
        'import ctypes, sys; lib = ctypes.CDLL("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login"); fn = lib.SACLockScreenImmediate; fn.restype = ctypes.c_int32; sys.exit(0 if fn() == 0 else 1)',
      ],
      {
        timeout: DEFAULT_LOCK_CMD_TIMEOUT_MS,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    return { ok: true, method: "sac", screenLocked: null };
  } catch (err) {
    sacError = String(err?.stderr || err?.message || err || "").trim();
  }

  try {
    execFileSync("/usr/bin/pmset", ["displaysleepnow"], {
      timeout: DEFAULT_LOCK_CMD_TIMEOUT_MS,
      stdio: ["ignore", "ignore", "pipe"],
    });
    return { ok: true, method: "pmset", screenLocked: null };
  } catch (err) {
    const pmsetError = String(err?.stderr || err?.message || err || "").trim();
    return {
      ok: false,
      method: "error",
      screenLocked: null,
      error: `兜底锁屏命令失败: ${pmsetError || sacError || "unknown"}`,
    };
  }
}

export async function fallbackLockWithVerification({
  reason = "fallback_lock",
  markerPath = "",
  platform = process.platform,
  checkScreenLockedFn = null,
  fallbackSystemLockFn = null,
  getSessionUuidFn = null,
  allowSessionMismatchSkip = true,
  verifyTimeoutMs = DEFAULT_FALLBACK_VERIFY_TIMEOUT_MS,
  verifyIntervalMs = DEFAULT_FALLBACK_VERIFY_INTERVAL_MS,
  sleepFn = sleepMs,
  logger = null,
} = {}) {
  const hasCustomFallback = typeof fallbackSystemLockFn === "function";
  const hasCustomCheck = typeof checkScreenLockedFn === "function";
  if (allowSessionMismatchSkip && markerPath) {
    const sessionCheck = await checkStaleMarkerDifferentSession({
      markerPath,
      platform,
      hasCustomFallback,
      getSessionUuidFn,
    });
    if (sessionCheck.differentSession) {
      let markerCleared = false;
      try {
        markerCleared = clearLockedUseMarker(markerPath);
      } catch (err) {
        logger?.warn?.(
          `[locked-use] failed to clear expired cross-session marker: ${err?.message || err}`,
        );
      }
      logger?.warn?.(
        `[locked-use] stale marker sessionUuid (${sessionCheck.markerSessionUuid}) != current session (${sessionCheck.currentSessionUuid}); clearing expired marker without locking`,
      );
      return {
        ok: true,
        skipped: true,
        differentSession: true,
        action: "cleared_different_session",
        alreadyLocked: false,
        screenLocked: null,
        markerCleared,
        markerSessionUuid: sessionCheck.markerSessionUuid,
        currentSessionUuid: sessionCheck.currentSessionUuid,
        method: "different_session",
      };
    }
  }
  if (!hasCustomFallback && platform !== "darwin") {
    return {
      ok: false,
      skipped: true,
      alreadyLocked: false,
      screenLocked: null,
      markerCleared: false,
      method: "unsupported",
      error: "非 macOS 平台跳过本地兜底锁屏",
    };
  }

  const checkFn = hasCustomCheck
    ? checkScreenLockedFn
    : hasCustomFallback
      ? () => null
      : () => defaultCheckMacScreenLocked();
  const lockFn = hasCustomFallback ? fallbackSystemLockFn : (opts) => defaultFallbackMacSystemLock(opts);

  const safeCheck = async () => {
    try {
      const val = await checkFn();
      return val === true ? true : val === false ? false : null;
    } catch {
      return null;
    }
  };

  const initialLocked = await safeCheck();
  if (initialLocked === true) {
    let markerCleared = false;
    try {
      markerCleared = clearLockedUseMarker(markerPath);
    } catch (err) {
      logger?.warn?.(`[locked-use] failed to clear marker after confirming lock: ${err?.message || err}`);
    }
    return {
      ok: true,
      alreadyLocked: true,
      screenLocked: true,
      markerCleared,
      method: "already_locked",
    };
  }

  let lockRes = null;
  try {
    lockRes = await lockFn({ reason, markerPath });
  } catch (err) {
    lockRes = { ok: false, method: "error", screenLocked: null, error: String(err?.message || err) };
  }

  let verifiedLocked = lockRes?.screenLocked === true ? true : await safeCheck();
  if (verifiedLocked !== true) {
    const timeout = Math.max(0, Number(verifyTimeoutMs) || 0);
    const interval = Math.max(10, Number(verifyIntervalMs) || DEFAULT_FALLBACK_VERIFY_INTERVAL_MS);
    const deadline = Date.now() + timeout;
    while (verifiedLocked !== true && Date.now() < deadline) {
      await sleepFn(Math.min(interval, Math.max(1, deadline - Date.now())));
      verifiedLocked = await safeCheck();
    }
  }

  if (verifiedLocked === true) {
    let markerCleared = false;
    try {
      markerCleared = clearLockedUseMarker(markerPath);
    } catch (err) {
      logger?.warn?.(`[locked-use] failed to clear marker after fallback lock: ${err?.message || err}`);
    }
    return {
      ok: true,
      alreadyLocked: false,
      screenLocked: true,
      markerCleared,
      method: lockRes?.method || "fallback",
    };
  }

  return {
    ok: false,
    alreadyLocked: false,
    screenLocked: verifiedLocked,
    markerCleared: false,
    method: lockRes?.method || "fallback",
    error: String(lockRes?.error || "兜底锁屏未能确认屏幕已锁定，保留活跃标记"),
  };
}
