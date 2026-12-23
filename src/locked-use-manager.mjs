/**
 * Zero-dependency manager for macOS Locked Use (controlled screen unlock leases,
 * opt-in configuration, read-only preflight inspection, and status coordination).
 *
 * Security invariants:
 *   - Strict opt-in: `enabled` defaults to false.
 *   - Never invokes sudo or mutates /Library/Security/SecurityAgentPlugins or authorizationdb.
 *   - `login.keychain-db` remains locked during controlled unlock sessions.
 */
import crypto from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export const LOCKED_USE_MARKER_FILENAME = "locked-use-active.json";
export const DEFAULT_NATIVE_DISCONNECT_RELOCK_GRACE_MS = 3_000;
const DEFAULT_FALLBACK_VERIFY_TIMEOUT_MS = 2_000;
const DEFAULT_FALLBACK_VERIFY_INTERVAL_MS = 100;
const DEFAULT_LOCK_CMD_TIMEOUT_MS = 3_000;

export const ALLOWED_CURTAIN_STYLES = Object.freeze(["black", "wallpaper"]);

export const DEFAULT_LOCKED_USE_CONFIG = Object.freeze({
  enabled: false,
  autoUnlockForAutomations: true,
  autoUnlockForRemoteBrowser: true,
  autoUnlockForRemoteChat: false,
  curtainStyle: "black",
  maxSessionMinutes: 30,
  idleRelockMinutes: 5,
  ticketTtlSeconds: 10,
  relockOnTaskFinish: true,
  virtualDisplayFallback: false,
});

export const LOCKED_USE_COMMANDS = Object.freeze([
  Object.freeze({
    id: "preflight",
    label: "只读环境预检",
    command: "bash macos/locked-use-plugin/preflight.sh --json",
    requiresSudo: false,
  }),
  Object.freeze({
    id: "build",
    label: "构建 Universal 插件",
    command: "bash macos/locked-use-plugin/build-plugin.sh",
    requiresSudo: false,
  }),
  Object.freeze({
    id: "install",
    label: "安装插件并登记授权规则（需人工终端执行）",
    command: "sudo bash macos/locked-use-plugin/install.sh --confirm-system-install",
    requiresSudo: true,
  }),
  Object.freeze({
    id: "rollback",
    label: "一键回滚并恢复系统默认登录（需人工终端执行）",
    command: "sudo bash macos/locked-use-plugin/uninstall.sh",
    requiresSudo: true,
  }),
]);

const MAX_TIMER_DELAY_MS = 2_147_483_000; // ~24.8 days (Node setTimeout limit)
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_PREFLIGHT_TIMEOUT_MS = 10_000;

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

function toClampedInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
}

function toBool(value, fallback) {
  if (typeof value === "boolean") return value;
  return fallback;
}

export function normalizeLockedUseConfig(raw, fallback = DEFAULT_LOCKED_USE_CONFIG) {
  const base = fallback && typeof fallback === "object" ? fallback : DEFAULT_LOCKED_USE_CONFIG;
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  const rawStyle = typeof src.curtainStyle === "string" ? src.curtainStyle.trim().toLowerCase() : "";
  const curtainStyle = ALLOWED_CURTAIN_STYLES.includes(rawStyle)
    ? rawStyle
    : ALLOWED_CURTAIN_STYLES.includes(base.curtainStyle)
      ? base.curtainStyle
      : DEFAULT_LOCKED_USE_CONFIG.curtainStyle;

  return {
    enabled: toBool(src.enabled, toBool(base.enabled, DEFAULT_LOCKED_USE_CONFIG.enabled)),
    autoUnlockForAutomations: toBool(
      src.autoUnlockForAutomations,
      toBool(base.autoUnlockForAutomations, DEFAULT_LOCKED_USE_CONFIG.autoUnlockForAutomations),
    ),
    autoUnlockForRemoteBrowser: toBool(
      src.autoUnlockForRemoteBrowser,
      toBool(base.autoUnlockForRemoteBrowser, DEFAULT_LOCKED_USE_CONFIG.autoUnlockForRemoteBrowser),
    ),
    autoUnlockForRemoteChat: toBool(
      src.autoUnlockForRemoteChat,
      toBool(base.autoUnlockForRemoteChat, DEFAULT_LOCKED_USE_CONFIG.autoUnlockForRemoteChat),
    ),
    curtainStyle,
    maxSessionMinutes: toClampedInt(
      src.maxSessionMinutes,
      1,
      240,
      toClampedInt(base.maxSessionMinutes, 1, 240, DEFAULT_LOCKED_USE_CONFIG.maxSessionMinutes),
    ),
    idleRelockMinutes: toClampedInt(
      src.idleRelockMinutes,
      1,
      120,
      toClampedInt(base.idleRelockMinutes, 1, 120, DEFAULT_LOCKED_USE_CONFIG.idleRelockMinutes),
    ),
    ticketTtlSeconds: toClampedInt(
      src.ticketTtlSeconds,
      3,
      15,
      toClampedInt(base.ticketTtlSeconds, 3, 15, DEFAULT_LOCKED_USE_CONFIG.ticketTtlSeconds),
    ),
    relockOnTaskFinish: toBool(
      src.relockOnTaskFinish,
      toBool(base.relockOnTaskFinish, DEFAULT_LOCKED_USE_CONFIG.relockOnTaskFinish),
    ),
    virtualDisplayFallback: toBool(
      src.virtualDisplayFallback,
      toBool(base.virtualDisplayFallback, DEFAULT_LOCKED_USE_CONFIG.virtualDisplayFallback),
    ),
  };
}

export function validateLockedUseConfigPatch(patch, currentConfig = DEFAULT_LOCKED_USE_CONFIG) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, error: "配置内容必须为 JSON 对象" };
  }
  const base = normalizeLockedUseConfig(currentConfig);
  const next = { ...base };

  for (const key of [
    "enabled",
    "autoUnlockForAutomations",
    "autoUnlockForRemoteBrowser",
    "autoUnlockForRemoteChat",
    "relockOnTaskFinish",
    "virtualDisplayFallback",
  ]) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== "boolean") {
        return { ok: false, error: `${key} 必须为布尔值` };
      }
      next[key] = patch[key];
    }
  }

  if (patch.curtainStyle !== undefined) {
    const style = String(patch.curtainStyle || "").trim().toLowerCase();
    if (!ALLOWED_CURTAIN_STYLES.includes(style)) {
      return { ok: false, error: "curtainStyle 必须为 black 或 wallpaper" };
    }
    next.curtainStyle = style;
  }

  const numericBounds = [
    ["maxSessionMinutes", 1, 240],
    ["idleRelockMinutes", 1, 120],
    ["ticketTtlSeconds", 3, 15],
  ];
  for (const [key, min, max] of numericBounds) {
    if (patch[key] !== undefined) {
      const val = Number(patch[key]);
      if (!Number.isFinite(val) || val < min || val > max) {
        return { ok: false, error: `${key} 必须在 ${min} 到 ${max} 之间` };
      }
      next[key] = Math.round(val);
    }
  }

  return { ok: true, config: next };
}

export function buildLockedUseCommands() {
  return LOCKED_USE_COMMANDS.map((item) => ({ ...item }));
}

function normalizeCheckStatus(item) {
  if (!item || typeof item !== "object") return "unknown";
  if (item.ok === true) return "ok";
  if (typeof item.status === "string" && item.status.trim()) {
    return item.status.trim().toLowerCase();
  }
  if (item.ok === false) return "fail";
  return "unknown";
}

function normalizePreflightCheck(item, fallbackId = "check") {
  if (!item || typeof item !== "object") return null;
  const id = String(item.id || item.key || fallbackId).trim();
  const label = String(item.label || item.name || item.title || id).trim();
  const status = normalizeCheckStatus(item);
  const ok = item.ok === true || status === "ok" || status === "pass" || status === "passed" || status === "ready";
  const detail = String(item.detail || item.message || item.reason || "").trim();
  return { id, label, ok, status, detail };
}

function buildDegradedChecks({ supported, pluginInstalled = false, detail = "" }) {
  return [
    {
      id: "plugin_installed",
      label: "AuthorizationPlugin 安装",
      ok: Boolean(pluginInstalled),
      status: supported ? "unknown" : "unsupported",
      detail: detail || (supported ? "尚未完成只读预检" : "仅支持 macOS"),
    },
    {
      id: "universal_arch",
      label: "Universal 架构 (arm64 / x86_64)",
      ok: false,
      status: supported ? "unknown" : "unsupported",
      detail: supported ? "待预检确认" : "非 macOS 平台",
    },
    {
      id: "code_signature",
      label: "代码签名",
      ok: false,
      status: supported ? "unknown" : "unsupported",
      detail: supported ? "待预检确认" : "非 macOS 平台",
    },
    {
      id: "authorization_db",
      label: "authorizationdb 原生回退",
      ok: false,
      status: supported ? "unknown" : "unsupported",
      detail: supported ? "待预检确认" : "非 macOS 平台",
    },
    {
      id: "curtain_keychain_boundary",
      label: "防窥遮罩与 login.keychain-db 边界",
      ok: false,
      status: supported ? "unknown" : "unsupported",
      detail: supported ? "待预检确认（解锁后 login.keychain-db 保持锁定态）" : "非 macOS 平台",
    },
  ];
}

function normalizePreflightPayload(raw, { platform, nowTs }) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      supported: platform === "darwin",
      available: false,
      degraded: true,
      platform,
      summary: "预检返回格式无效",
      checks: buildDegradedChecks({ supported: platform === "darwin", detail: "预检输出非 JSON 对象" }),
      pluginInstalled: null,
      checkedAt: nowTs,
    };
  }

  let checks = [];
  let explicitPluginInstalled = null;
  if (Array.isArray(raw.checks)) {
    checks = raw.checks
      .map((item, idx) => normalizePreflightCheck(item, `check_${idx + 1}`))
      .filter(Boolean);
  } else if (raw.installedBundle || raw.builtBundle || raw.authorizationDb || raw.environment) {
    const installed = raw.installedBundle && typeof raw.installedBundle === "object" ? raw.installedBundle : null;
    const built = raw.builtBundle && typeof raw.builtBundle === "object" ? raw.builtBundle : null;
    const authDb = raw.authorizationDb && typeof raw.authorizationDb === "object" ? raw.authorizationDb : null;
    const envInfo = raw.environment && typeof raw.environment === "object" ? raw.environment : null;
    const bundleRef = installed?.exists ? installed : built;
    const archList = Array.isArray(built?.archs) ? built.archs.join(", ") : "";
    const keychainVal = envInfo?.keychainLocked;
    explicitPluginInstalled = Boolean(installed?.exists);

    checks = [
      normalizePreflightCheck({
        id: "plugin_installed",
        label: "AuthorizationPlugin 安装",
        ok: Boolean(installed?.exists),
        status: installed?.exists ? "ok" : built?.exists ? "unknown" : "fail",
        detail: installed?.exists
          ? `${installed.path || "已安装"}${installed.ownerRoot ? " (root)" : ""}`
          : built?.exists
            ? "已构建本地 bundle，尚未安装至系统目录（需人工执行 sudo install.sh）"
            : "尚未构建或安装插件",
      }),
      normalizePreflightCheck({
        id: "universal_arch",
        label: "Universal 架构 (arm64 / x86_64)",
        ok: Boolean(bundleRef?.universal),
        status: bundleRef?.universal ? "ok" : "fail",
        detail: archList || (bundleRef?.exists ? "未检测到双架构" : "未找到 bundle"),
      }),
      normalizePreflightCheck({
        id: "code_signature",
        label: "代码签名",
        ok: Boolean(bundleRef?.codesignValid),
        status: bundleRef?.codesignValid ? "ok" : "fail",
        detail: bundleRef?.codesignValid
          ? envInfo?.codesignIdentity
            ? `签名有效 (${envInfo.codesignIdentity}${envInfo.codesignIdentityTrusted === false ? "，证书叶校验通过" : ""})`
            : "签名校验有效"
          : "签名未通过或尚未构建",
      }),
      normalizePreflightCheck({
        id: "authorization_db",
        label: "authorizationdb 原生回退",
        ok: Boolean(authDb?.screensaverHasNativeFallback),
        status: authDb?.screensaverHasNativeFallback ? "ok" : "fail",
        detail: authDb?.screensaverHasNativeFallback
          ? `保留原生登录 UI 回退${authDb.screensaverHasCustomRight ? "（已登记自定义规则）" : "（尚未登记自定义规则）"}`
          : "未检测到原生回退规则，禁止启用",
      }),
      normalizePreflightCheck({
        id: "curtain_keychain_boundary",
        label: "防窥遮罩与 login.keychain-db 边界",
        ok: true,
        status: "ok",
        detail:
          keychainVal === true
            ? "当前 login.keychain-db 已锁定（受控解锁期间保持锁定态）"
            : keychainVal === false
              ? "当前 login.keychain-db 未锁定（受控解锁期间将保持锁定态）"
              : "受控解锁后 login.keychain-db 保持锁定态",
      }),
    ].filter(Boolean);
  } else {
    const inferred = [
      {
        id: "plugin_installed",
        label: "AuthorizationPlugin 安装",
        ok: raw.pluginInstalled,
        detail: raw.pluginPath ? String(raw.pluginPath) : "",
      },
      {
        id: "universal_arch",
        label: "Universal 架构 (arm64 / x86_64)",
        ok: raw.universal ?? raw.universalArch ?? raw.archOk,
        detail: raw.archs ? (Array.isArray(raw.archs) ? raw.archs.join(", ") : String(raw.archs)) : "",
      },
      {
        id: "code_signature",
        label: "代码签名",
        ok: raw.signed ?? raw.signatureValid ?? raw.codeSigned,
        detail: raw.signatureDetail ? String(raw.signatureDetail) : "",
      },
      {
        id: "authorization_db",
        label: "authorizationdb 原生回退",
        ok: raw.authorizationDbOk ?? raw.authDbFallback ?? raw.nativeFallbackReady,
        detail: raw.authorizationDbDetail ? String(raw.authorizationDbDetail) : "",
      },
      {
        id: "curtain_keychain_boundary",
        label: "防窥遮罩与 login.keychain-db 边界",
        ok: raw.keychainBoundaryOk ?? raw.curtainReady ?? raw.ok,
        detail: "解锁后 login.keychain-db 保持锁定态",
      },
    ];
    checks = inferred
      .filter((item) => item.ok !== undefined || item.id === "curtain_keychain_boundary")
      .map((item) => normalizePreflightCheck(item, item.id))
      .filter(Boolean);
  }

  const pluginCheck = checks.find((c) => /plugin.*install|installed/i.test(c.id));
  const pluginInstalled =
    explicitPluginInstalled !== null
      ? explicitPluginInstalled
      : typeof raw.pluginInstalled === "boolean"
        ? raw.pluginInstalled
        : pluginCheck
          ? pluginCheck.ok
          : null;

  const overallOk =
    typeof raw.ok === "boolean"
      ? raw.ok
      : checks.length > 0 && checks.every((c) => c.ok);

  const summary =
    typeof raw.summary === "string" && raw.summary.trim()
      ? raw.summary.trim()
      : explicitPluginInstalled === false && overallOk
        ? "只读预检通过（插件尚未安装至系统目录）"
        : overallOk
          ? "环境预检通过"
          : "存在未就绪的预检项";

  return {
    ...raw,
    ok: overallOk,
    supported: raw.supported !== undefined ? Boolean(raw.supported) : platform === "darwin",
    available: raw.available !== undefined ? Boolean(raw.available) : true,
    degraded: Boolean(raw.degraded),
    platform: raw.platform ? String(raw.platform) : platform,
    summary,
    pluginInstalled,
    checks: checks.length > 0 ? checks : buildDegradedChecks({ supported: platform === "darwin" }),
    checkedAt: Number.isFinite(Number(raw.checkedAt)) && Number(raw.checkedAt) > 0 ? Number(raw.checkedAt) : nowTs,
  };
}

function resolvePreflightScript(roots) {
  const seen = new Set();
  for (const raw of roots) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const scriptPath = path.join(resolved, "macos", "locked-use-plugin", "preflight.sh");
    if (fs.existsSync(scriptPath)) {
      return { cwd: resolved, scriptPath };
    }
  }
  return null;
}

function defaultExecPreflightScript({ dataDir = "", repoRoot, platform, nowTs, timeoutMs = DEFAULT_PREFLIGHT_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    if (platform !== "darwin") {
      resolve({
        ok: false,
        supported: false,
        available: false,
        degraded: true,
        platform,
        pluginInstalled: false,
        summary: "当前系统非 macOS，Locked Use 仅支持 macOS",
        checks: buildDegradedChecks({ supported: false, detail: "非 macOS 平台" }),
        checkedAt: nowTs,
      });
      return;
    }
    const resolved = resolvePreflightScript([dataDir, repoRoot]);
    if (!resolved) {
      resolve({
        ok: false,
        supported: true,
        available: false,
        scriptMissing: true,
        degraded: true,
        platform,
        pluginInstalled: null,
        summary: "未找到只读预检脚本 macos/locked-use-plugin/preflight.sh",
        checks: buildDegradedChecks({
          supported: true,
          detail: "请先完成插件模块构建或确认 preflight.sh 存在",
        }),
        checkedAt: nowTs,
      });
      return;
    }

    execFile(
      "bash",
      [resolved.scriptPath, "--json"],
      {
        cwd: resolved.cwd,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
      },
      (err, stdout, stderr) => {
        const rawOut = String(stdout || "").trim();
        if (rawOut) {
          try {
            const parsed = JSON.parse(rawOut);
            resolve(normalizePreflightPayload(parsed, { platform, nowTs }));
            return;
          } catch {
            // Fall through to degraded result
          }
        }
        const errMsg = String(stderr || err?.message || "预检脚本未返回有效 JSON").trim();
        resolve({
          ok: false,
          supported: true,
          available: false,
          degraded: true,
          platform,
          pluginInstalled: null,
          summary: `预检执行降级：${errMsg.slice(0, 180)}`,
          checks: buildDegradedChecks({ supported: true, detail: errMsg.slice(0, 180) }),
          checkedAt: nowTs,
        });
      },
    );
  });
}

export class LockedUseManager extends EventEmitter {
  constructor({
    config = {},
    repoRoot = DEFAULT_REPO_ROOT,
    dataDir = "",
    stateDir = "",
    markerPath = "",
    fallbackSystemLockFn = null,
    checkScreenLockedFn = null,
    getSessionUuidFn = null,
    nativeDisconnectRelockGraceMs = DEFAULT_NATIVE_DISCONNECT_RELOCK_GRACE_MS,
    wsServer = null,
    runPreflightFn = null,
    platform = process.platform,
    now = () => Date.now(),
    logger = null,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    preflightTimeoutMs = DEFAULT_PREFLIGHT_TIMEOUT_MS,
    onStatusChange = null,
  } = {}) {
    super();
    this._config = normalizeLockedUseConfig(config);
    this._repoRoot = repoRoot;
    this._dataDir = typeof dataDir === "string" ? dataDir : "";
    this._stateDir =
      typeof stateDir === "string" && stateDir.trim()
        ? path.resolve(stateDir.trim())
        : this._dataDir
          ? path.join(path.resolve(this._dataDir), "state")
          : "";
    this._markerPath = resolveLockedUseMarkerPath({
      dataDir: this._dataDir,
      stateDir: this._stateDir,
      markerPath,
    });
    this._fallbackSystemLockFn =
      typeof fallbackSystemLockFn === "function" ? fallbackSystemLockFn : null;
    this._checkScreenLockedFn =
      typeof checkScreenLockedFn === "function" ? checkScreenLockedFn : null;
    this._getSessionUuidFn =
      typeof getSessionUuidFn === "function" ? getSessionUuidFn : null;
    this._nativeDisconnectRelockGraceMs =
      nativeDisconnectRelockGraceMs !== undefined &&
      nativeDisconnectRelockGraceMs !== null &&
      Number.isFinite(Number(nativeDisconnectRelockGraceMs))
        ? Math.max(0, Number(nativeDisconnectRelockGraceMs))
        : DEFAULT_NATIVE_DISCONNECT_RELOCK_GRACE_MS;
    this._wsServer = wsServer;
    this._runPreflightFn = typeof runPreflightFn === "function" ? runPreflightFn : null;
    this._platform = platform;
    this._now = now;
    this._logger = logger;
    this._commandTimeoutMs = Math.max(100, Number(commandTimeoutMs) || DEFAULT_COMMAND_TIMEOUT_MS);
    this._preflightTimeoutMs = Math.max(500, Number(preflightTimeoutMs) || DEFAULT_PREFLIGHT_TIMEOUT_MS);
    this._onStatusChange = typeof onStatusChange === "function" ? onStatusChange : null;

    this._leases = new Map(); // leaseId -> { leaseId, source, reason, acquiredAt, expiresAt, timer }
    this._lastPreflight = null;
    this._lastError = "";
    this._lastUnlockAt = null;
    this._lastRelockAt = null;
    this._lastStatusSignature = "";
    this._opQueue = Promise.resolve();
    this._disposed = false;
    this._wasNativeConnected = this._isNativeConnected();
    this._lastNativeConnSeq = null;
    this._wasLockedUseActive = false;
    this._nativeDisconnectTimer = null;
    this._awaitingReconnectRecovery = false;
    this._recoveredThisConnection = false;
    this._acquireInFlightCount = 0;
    this._recoveryPromise = null;
  }

  getMarkerPath() {
    return this._markerPath;
  }

  hasPersistedMarker() {
    return hasLockedUseMarker(this._markerPath);
  }

  _writeMarker(patch = {}) {
    if (!this._markerPath) return null;
    try {
      return writeLockedUseMarker(this._markerPath, patch, { now: this._now() });
    } catch (err) {
      this._logger?.warn?.(`[locked-use] failed to write active marker: ${err?.message || err}`);
      return null;
    }
  }

  _clearMarker() {
    if (!this._markerPath) return false;
    try {
      return clearLockedUseMarker(this._markerPath);
    } catch (err) {
      this._logger?.warn?.(`[locked-use] failed to clear active marker: ${err?.message || err}`);
      return false;
    }
  }

  _executeFallbackLock(reason, { allowSessionMismatchSkip = false } = {}) {
    return fallbackLockWithVerification({
      reason,
      markerPath: this._markerPath,
      platform: this._platform,
      checkScreenLockedFn: this._checkScreenLockedFn,
      fallbackSystemLockFn: this._fallbackSystemLockFn,
      getSessionUuidFn: this._getSessionUuidFn,
      allowSessionMismatchSkip,
      logger: this._logger,
    });
  }

  _cancelNativeDisconnectTimer() {
    if (this._nativeDisconnectTimer) {
      clearTimeout(this._nativeDisconnectTimer);
      this._nativeDisconnectTimer = null;
    }
  }

  _isNativeUnlockingOrUnlocked() {
    if (!this._isNativeConnected()) return false;
    const displayState = this._getNativeDisplayState();
    const nativeLu = this._getNativeLockedUseState();
    const lockedUseActive = Boolean(
      nativeLu?.lockedUseActive ?? nativeLu?.active ?? displayState?.lockedUseActive ?? false,
    );
    const phase = String(nativeLu?.state || nativeLu?.phase || "").trim().toLowerCase();
    return lockedUseActive || phase === "unlocking" || phase === "relocking";
  }

  needsRelockOnShutdown() {
    const status = this.getStatus();
    const rawNativeLu = this._getNativeLockedUseState();
    const rawPhase = String(rawNativeLu?.state || rawNativeLu?.phase || "").trim().toLowerCase();
    return Boolean(
      status.lockedUseActive ||
        status.activeLeaseCount > 0 ||
        status.curtainActive ||
        status.state === "unlocking" ||
        status.state === "relocking" ||
        status.persistedMarkerActive ||
        rawPhase === "unlocking" ||
        rawPhase === "relocking" ||
        this._wasLockedUseActive ||
        this._nativeDisconnectTimer,
    );
  }

  _scheduleNativeDisconnectFallback() {
    this._cancelNativeDisconnectTimer();
    if (this._disposed) return;
    this._awaitingReconnectRecovery = true;
    const graceMs = this._nativeDisconnectRelockGraceMs;
    this._logger?.warn?.(
      `[locked-use] native disconnected while locked-use/marker active; scheduling fallback lock in ${graceMs}ms`,
    );
    this._nativeDisconnectTimer = setTimeout(() => {
      this._nativeDisconnectTimer = null;
      if (this._disposed || this._isNativeConnected()) return;
      if (!this.hasPersistedMarker() && !this._wasLockedUseActive) {
        this._awaitingReconnectRecovery = false;
        return;
      }
      this._runExclusive(async () => {
        if (this._disposed || this._isNativeConnected()) return;
        if (!this.hasPersistedMarker() && !this._wasLockedUseActive) {
          this._awaitingReconnectRecovery = false;
          return;
        }
        const fb = await this._executeFallbackLock("native_disconnected_while_locked_use", {
          allowSessionMismatchSkip: !this._wasLockedUseActive,
        });
        if (this._disposed) return;
        if (fb.ok) {
          this._wasLockedUseActive = false;
          this._awaitingReconnectRecovery = false;
          this._lastError = "";
          if (!fb.differentSession) {
            this._lastRelockAt = this._now();
          }
        } else {
          this._lastError = String(fb.error || "原生客户端断连后兜底锁屏未确认");
        }
        this._emitUpdate({ force: true });
      }).catch((err) => {
        this._logger?.warn?.(`[locked-use] disconnect fallback failed: ${err?.message || err}`);
      });
    }, graceMs);
    this._nativeDisconnectTimer.unref?.();
  }

  _triggerAsyncRecovery(reason) {
    if (this._disposed || this._recoveryPromise || this._acquireInFlightCount > 0) return;
    this._recoveryPromise = this.forceRelock(reason)
      .catch((err) => {
        this._logger?.warn?.(`[locked-use] async recovery (${reason}) failed: ${err?.message || err}`);
      })
      .finally(() => {
        this._recoveryPromise = null;
      });
  }

  setWsServer(wsServer) {
    this._wsServer = wsServer || null;
    this._wasNativeConnected = this._isNativeConnected();
    this._recoveredThisConnection = false;
    if (this._wsServer && typeof this._wsServer.pushLockedUseConfig === "function") {
      try {
        this._wsServer.pushLockedUseConfig(this.getConfig());
      } catch (err) {
        this._logger?.warn?.(`[locked-use] failed to push initial config: ${err?.message || err}`);
      }
    }
    this._emitUpdate({ force: true });
  }

  getConfig() {
    return { ...this._config };
  }

  applyConfig(nextRawConfig) {
    const prevJson = JSON.stringify(this._config);
    this._config = normalizeLockedUseConfig(nextRawConfig, this._config);
    const nextJson = JSON.stringify(this._config);
    if (this._wsServer && typeof this._wsServer.pushLockedUseConfig === "function") {
      try {
        this._wsServer.pushLockedUseConfig(this.getConfig());
      } catch (err) {
        this._logger?.warn?.(`[locked-use] failed to push updated config: ${err?.message || err}`);
      }
    }
    if (prevJson !== nextJson) {
      this._emitUpdate({ force: true });
    }
    return this.getConfig();
  }

  _getNativeDisplayState() {
    if (!this._wsServer || typeof this._wsServer.getNativeDisplayState !== "function") return null;
    return this._wsServer.getNativeDisplayState();
  }

  _getNativeLockedUseState() {
    if (!this._wsServer || typeof this._wsServer.getLockedUseState !== "function") return null;
    return this._wsServer.getLockedUseState();
  }

  _isNativeConnected() {
    return Boolean(this._wsServer && typeof this._wsServer.isNativeConnected === "function" && this._wsServer.isNativeConnected());
  }

  _derivePhase({ enabled, nativeConnected, lockedUseActive, screenLocked, nativeLu }) {
    if (!enabled) return "disabled";
    if (!nativeConnected) return "offline";
    const rawPhase = String(nativeLu?.state || nativeLu?.phase || "").trim().toLowerCase();
    if (rawPhase === "unlocking" || rawPhase === "relocking" || rawPhase === "error") {
      return rawPhase;
    }
    if (lockedUseActive || rawPhase === "active") return "active";
    if (screenLocked) return "locked";
    if (this._lastError && rawPhase === "failed") return "error";
    return "idle";
  }

  getStatus() {
    const config = this.getConfig();
    const nativeConnected = this._isNativeConnected();
    const displayState = this._getNativeDisplayState();
    const nativeLu = this._getNativeLockedUseState();

    const screenLocked = Boolean(displayState?.screenLocked);
    const displayAsleep = Boolean(displayState?.displayAsleep);
    const lockedUseActive = Boolean(
      nativeConnected &&
        (nativeLu?.lockedUseActive ?? nativeLu?.active ?? displayState?.lockedUseActive ?? false),
    );
    const rawKeychainLocked =
      nativeLu?.keychainLocked !== undefined && nativeLu?.keychainLocked !== null
        ? nativeLu.keychainLocked
        : displayState?.keychainLocked;
    const keychainLocked =
      rawKeychainLocked === true || rawKeychainLocked === false ? rawKeychainLocked : null;

    const pluginInstalled =
      typeof nativeLu?.pluginInstalled === "boolean"
        ? nativeLu.pluginInstalled
        : typeof this._lastPreflight?.pluginInstalled === "boolean"
          ? this._lastPreflight.pluginInstalled
          : null;

    const state = this._derivePhase({
      enabled: config.enabled,
      nativeConnected,
      lockedUseActive,
      screenLocked,
      nativeLu,
    });

    const activeLeases = [...this._leases.values()].map((lease) => ({
      leaseId: lease.leaseId,
      source: lease.source,
      reason: lease.reason,
      acquiredAt: lease.acquiredAt,
      expiresAt: lease.expiresAt,
    }));

    let sessionExpiresAt = Number(nativeLu?.sessionExpiresAt) || null;
    if (activeLeases.length > 0) {
      const maxLeaseExpiry = Math.max(...activeLeases.map((l) => l.expiresAt));
      sessionExpiresAt = sessionExpiresAt ? Math.max(sessionExpiresAt, maxLeaseExpiry) : maxLeaseExpiry;
    }

    const ready = Boolean(
      config.enabled && nativeConnected && pluginInstalled !== false,
    );

    return {
      enabled: config.enabled,
      config,
      platform: this._platform,
      supported: this._platform === "darwin",
      nativeConnected,
      screenLocked,
      displayAsleep,
      lockedUseActive,
      keychainLocked,
      state,
      curtainActive: Boolean(nativeLu?.curtainActive),
      curtainStyle: nativeLu?.curtainStyle || config.curtainStyle,
      pluginInstalled,
      pluginVersion: nativeLu?.pluginVersion ? String(nativeLu.pluginVersion) : "",
      helperReady: typeof nativeLu?.helperReady === "boolean" ? nativeLu.helperReady : null,
      socketPath: typeof nativeLu?.socketPath === "string" ? nativeLu.socketPath : "",
      credentialStored: typeof nativeLu?.credentialStored === "boolean" ? nativeLu.credentialStored : null,
      activeLeaseCount: activeLeases.length,
      activeLeases,
      persistedMarkerActive: this.hasPersistedMarker(),
      ready,
      lastError: String(nativeLu?.lastError || this._lastError || ""),
      lastUnlockAt: Number(nativeLu?.lastUnlockAt) || this._lastUnlockAt || null,
      lastRelockAt: Number(nativeLu?.lastRelockAt) || this._lastRelockAt || null,
      sessionExpiresAt,
      preflight: this._lastPreflight,
      commands: buildLockedUseCommands(),
      updatedAt: this._now(),
    };
  }

  getStatusSummary() {
    const full = this.getStatus();
    return {
      enabled: full.enabled,
      supported: full.supported,
      nativeConnected: full.nativeConnected,
      screenLocked: full.screenLocked,
      lockedUseActive: full.lockedUseActive,
      keychainLocked: full.keychainLocked,
      state: full.state,
      curtainStyle: full.curtainStyle,
      activeLeaseCount: full.activeLeaseCount,
      ready: full.ready,
      pluginInstalled: full.pluginInstalled,
      autoUnlockForAutomations: full.config.autoUnlockForAutomations,
      autoUnlockForRemoteBrowser: full.config.autoUnlockForRemoteBrowser,
      autoUnlockForRemoteChat: full.config.autoUnlockForRemoteChat,
      lastError: full.lastError,
      updatedAt: full.updatedAt,
    };
  }

  _emitUpdate({ force = false } = {}) {
    if (this._disposed) return null;
    const status = this.getStatus();
    const { updatedAt: _u, preflight: _p, commands: _c, ...sigParts } = status;
    const sig = JSON.stringify({
      ...sigParts,
      preflightAt: _p?.checkedAt || 0,
      preflightOk: _p?.ok ?? null,
    });
    if (!force && sig === this._lastStatusSignature) {
      return status;
    }
    this._lastStatusSignature = sig;
    this.emit("locked_use_updated", status);
    try {
      this._onStatusChange?.(status);
    } catch (err) {
      this._logger?.warn?.(`[locked-use] onStatusChange error: ${err?.message || err}`);
    }
    return status;
  }

  _isNativeRelockedWhileLeased() {
    if (this._leases.size === 0 || !this._isNativeConnected()) return false;
    const displayState = this._getNativeDisplayState();
    const nativeLu = this._getNativeLockedUseState();
    const screenLocked = Boolean(displayState?.screenLocked);
    const lockedUseActive = Boolean(
      nativeLu?.lockedUseActive ?? nativeLu?.active ?? displayState?.lockedUseActive ?? false,
    );
    const phase = String(nativeLu?.state || nativeLu?.phase || "").trim().toLowerCase();
    return screenLocked && !lockedUseActive && phase !== "unlocking";
  }

  _clearStaleLeasesIfNeeded({ markRelockOnScreenLock = false } = {}) {
    if (this._leases.size === 0) return 0;
    if (!this._isNativeConnected()) {
      return this._clearAllLeases();
    }
    if (this._isNativeRelockedWhileLeased()) {
      const cleared = this._clearAllLeases();
      if (cleared > 0 && markRelockOnScreenLock) {
        this._lastRelockAt = this._now();
      }
      return cleared;
    }
    return 0;
  }

  _runExclusive(fn) {
    const run = this._opQueue.then(fn, fn);
    this._opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  _reconcileNativeLifecycle({ markRelockOnScreenLock = false } = {}) {
    const nativeConnected = this._isNativeConnected();
    const wasConnected = this._wasNativeConnected;
    this._wasNativeConnected = nativeConnected;

    if (!nativeConnected) {
      if (wasConnected) {
        const hadActiveState =
          this._leases.size > 0 || this._wasLockedUseActive || this.hasPersistedMarker();
        this._clearAllLeases();
        this._recoveredThisConnection = false;
        this._lastNativeConnSeq = null;
        if (hadActiveState && !this._disposed) {
          this._scheduleNativeDisconnectFallback();
        }
      } else {
        this._clearAllLeases();
      }
      return;
    }

    if (!wasConnected) {
      this._recoveredThisConnection = false;
    }

    const displayState = this._getNativeDisplayState();
    const nativeLu = this._getNativeLockedUseState();
    if (!displayState && !nativeLu) return;

    const connSeq = Number.isInteger(displayState?.nativeConnSeq)
      ? displayState.nativeConnSeq
      : null;
    if (connSeq !== null && this._lastNativeConnSeq !== null && connSeq !== this._lastNativeConnSeq) {
      const hadActiveState =
        this._leases.size > 0 || this._wasLockedUseActive || this.hasPersistedMarker();
      this._clearAllLeases();
      this._recoveredThisConnection = false;
      if (hadActiveState) {
        this._awaitingReconnectRecovery = true;
      }
    }
    if (connSeq !== null) {
      this._lastNativeConnSeq = connSeq;
    }

    const stateReported = displayState?.stateReported !== false;
    const lockedUseActive = Boolean(
      nativeLu?.lockedUseActive ?? nativeLu?.active ?? displayState?.lockedUseActive ?? false,
    );
    const phase = String(nativeLu?.state || nativeLu?.phase || "").trim().toLowerCase();
    const screenLocked = Boolean(displayState?.screenLocked);
    const hasMarker = this.hasPersistedMarker();

    if (stateReported && screenLocked && !lockedUseActive && phase !== "unlocking") {
      this._cancelNativeDisconnectTimer();
      this._awaitingReconnectRecovery = false;
      this._wasLockedUseActive = false;
      this._recoveredThisConnection = true;
      const clearedMarker = this._clearMarker();
      const clearedLeases = this._clearAllLeases();
      if (markRelockOnScreenLock && (clearedLeases > 0 || clearedMarker)) {
        this._lastRelockAt = this._now();
      }
      return;
    }

    if (this._awaitingReconnectRecovery && stateReported && !screenLocked) {
      this._cancelNativeDisconnectTimer();
      this._awaitingReconnectRecovery = false;
      this._recoveredThisConnection = true;
      if (this._acquireInFlightCount === 0) {
        this._triggerAsyncRecovery("native_reconnected_stale_marker");
      }
      return;
    }

    if (lockedUseActive || phase === "unlocking") {
      if (
        !this._recoveredThisConnection &&
        this._leases.size === 0 &&
        this._acquireInFlightCount === 0 &&
        hasMarker &&
        stateReported &&
        !screenLocked
      ) {
        this._recoveredThisConnection = true;
        this._triggerAsyncRecovery("server_startup_stale_marker");
        return;
      }
      this._wasLockedUseActive = true;
      this._writeMarker({
        source: nativeLu?.source === "native" ? "native" : undefined,
        leaseId: typeof nativeLu?.activeLeaseId === "string" ? nativeLu.activeLeaseId : "",
        sessionUuid: typeof nativeLu?.sessionUuid === "string" ? nativeLu.sessionUuid : "",
        ticketConsumed: nativeLu?.ticketConsumed === true,
        unlockedAt: Number(nativeLu?.lastUnlockAt) || null,
      });
      if (stateReported) {
        this._recoveredThisConnection = true;
      }
      return;
    }

    if (stateReported && !screenLocked) {
      if (!this._recoveredThisConnection) {
        this._recoveredThisConnection = true;
        if (this._leases.size === 0 && this._acquireInFlightCount === 0 && hasMarker) {
          this._triggerAsyncRecovery("server_startup_stale_marker");
        }
      }
    }
  }

  handleNativeStateUpdate() {
    if (this._disposed) return;
    this._reconcileNativeLifecycle({ markRelockOnScreenLock: true });
    this._emitUpdate();
  }

  handleNativeConnectionChange() {
    if (this._disposed) return;
    this._reconcileNativeLifecycle({ markRelockOnScreenLock: true });
    this._emitUpdate();
  }

  async recoverStaleMarkerIfNeeded({ reason = "server_startup_stale_marker" } = {}) {
    if (this._disposed) {
      return { ok: true, recovered: false, reason: "disposed" };
    }
    if (!this.hasPersistedMarker()) {
      return { ok: true, recovered: false, reason: "no_marker" };
    }
    if (this._leases.size > 0) {
      return { ok: true, recovered: false, reason: "active_leases" };
    }

    if (this._isNativeConnected()) {
      const displayState = this._getNativeDisplayState();
      const nativeLu = this._getNativeLockedUseState();
      const lockedUseActive = Boolean(
        nativeLu?.lockedUseActive ?? nativeLu?.active ?? displayState?.lockedUseActive ?? false,
      );
      const phase = String(nativeLu?.state || nativeLu?.phase || "").trim().toLowerCase();
      if (displayState?.stateReported === false && !lockedUseActive && phase !== "unlocking") {
        return { ok: true, recovered: false, reason: "awaiting_native_state" };
      }
      if (displayState?.screenLocked === true && !lockedUseActive && phase !== "unlocking") {
        this._cancelNativeDisconnectTimer();
        this._awaitingReconnectRecovery = false;
        this._wasLockedUseActive = false;
        this._recoveredThisConnection = true;
        const markerCleared = this._clearMarker();
        const status = this._emitUpdate({ force: true });
        return {
          ok: true,
          recovered: true,
          action: "cleared_already_locked",
          markerCleared,
          status,
        };
      }
      this._recoveredThisConnection = true;
      const relockRes = await this.forceRelock(reason);
      if (relockRes.differentSession) {
        return {
          ...relockRes,
          recovered: true,
          action: "cleared_different_session",
        };
      }
      return {
        ...relockRes,
        recovered: Boolean(relockRes.ok),
        action: relockRes.ok ? "relocked" : "relock_failed",
      };
    }

    this._cancelNativeDisconnectTimer();
    this._awaitingReconnectRecovery = false;
    return this._runExclusive(async () => {
      if (this._disposed) return { ok: true, recovered: false, reason: "disposed" };
      if (!this.hasPersistedMarker()) return { ok: true, recovered: false, reason: "no_marker" };
      const fb = await this._executeFallbackLock(reason, {
        allowSessionMismatchSkip: !this._wasLockedUseActive,
      });
      if (fb.ok) {
        this._wasLockedUseActive = false;
        this._lastError = "";
        if (!fb.differentSession) {
          this._lastRelockAt = this._now();
        }
        const status = this._emitUpdate({ force: true });
        return {
          ok: true,
          recovered: true,
          ...(fb.differentSession ? { differentSession: true } : {}),
          action: fb.differentSession
            ? "cleared_different_session"
            : fb.alreadyLocked
              ? "cleared_already_locked"
              : "fallback_locked",
          markerCleared: Boolean(fb.markerCleared),
          fallback: fb,
          status,
        };
      }
      this._lastError = String(fb.error || this._lastError || "启动恢复兜底锁屏未确认");
      const status = this._emitUpdate({ force: true });
      return {
        ok: false,
        recovered: false,
        action: fb.skipped ? "skipped_unsupported_platform" : "fallback_failed",
        markerCleared: false,
        fallback: fb,
        status,
      };
    });
  }

  _scheduleLeaseExpiry(lease) {
    if (lease.timer) {
      clearTimeout(lease.timer);
      lease.timer = null;
    }
    if (this._disposed) return;
    const delayMs = Math.max(10, Math.min(MAX_TIMER_DELAY_MS, lease.expiresAt - this._now()));
    lease.timer = setTimeout(() => {
      lease.timer = null;
      if (this._disposed || !this._leases.has(lease.leaseId)) return;
      this.releaseLease(lease.leaseId, { relockNow: true, reason: "lease_expired" }).catch((err) => {
        this._logger?.warn?.(`[locked-use] lease expiry release failed: ${err?.message || err}`);
      });
    }, delayMs);
    lease.timer.unref?.();
  }

  _clearAllLeases() {
    const count = this._leases.size;
    for (const lease of this._leases.values()) {
      if (lease.timer) {
        clearTimeout(lease.timer);
        lease.timer = null;
      }
    }
    this._leases.clear();
    return count;
  }

  _computeExpiryMs(ttlMinutes) {
    const maxMin = this._config.maxSessionMinutes;
    const requestedMin = Number(ttlMinutes);
    const effectiveMin =
      Number.isFinite(requestedMin) && requestedMin > 0
        ? Math.min(requestedMin, maxMin)
        : maxMin;
    return this._now() + Math.max(10, Math.round(effectiveMin * 60_000));
  }

  async acquireLease({ leaseId = "", source = "manual", reason = "", ttlMinutes = null } = {}) {
    return this._runExclusive(async () => {
      if (!this._config.enabled) {
        return {
          ok: false,
          statusCode: 403,
          code: "LOCKED_USE_DISABLED",
          error: "Locked Use 未启用",
        };
      }

      const cleanId =
        typeof leaseId === "string" && leaseId.trim()
          ? leaseId.trim().slice(0, 128)
          : `lease_${this._now()}_${crypto.randomBytes(5).toString("hex")}`;
      const cleanSource = String(source || "manual").trim().slice(0, 48) || "manual";
      const cleanReason = String(reason || "").trim().slice(0, 200);
      const expiresAt = this._computeExpiryMs(ttlMinutes);

      // Reconcile stale leases before deciding whether the session can be reused or renewed
      this._clearStaleLeasesIfNeeded({ markRelockOnScreenLock: true });

      // Existing lease renewal
      if (this._leases.has(cleanId)) {
        const existing = this._leases.get(cleanId);
        existing.expiresAt = expiresAt;
        if (cleanReason) existing.reason = cleanReason;
        this._scheduleLeaseExpiry(existing);
        const status = this._emitUpdate({ force: true });
        return {
          ok: true,
          leaseId: cleanId,
          reused: true,
          renewed: true,
          activeLeaseCount: this._leases.size,
          status,
        };
      }

      // If another lease is already active on an unlocked session, increment refcount without re-issuing a ticket
      if (this._leases.size > 0 && this._isNativeConnected()) {
        const lease = {
          leaseId: cleanId,
          source: cleanSource,
          reason: cleanReason,
          acquiredAt: this._now(),
          expiresAt,
          timer: null,
        };
        this._leases.set(cleanId, lease);
        this._scheduleLeaseExpiry(lease);
        const status = this._emitUpdate({ force: true });
        return {
          ok: true,
          leaseId: cleanId,
          reused: true,
          activeLeaseCount: this._leases.size,
          status,
        };
      }

      if (!this._wsServer || typeof this._wsServer.sendLockedUseCommand !== "function") {
        const err = "Mac 原生客户端未连接";
        this._lastError = err;
        this._emitUpdate({ force: true });
        return {
          ok: false,
          statusCode: 503,
          code: "NATIVE_STREAM_OFFLINE",
          error: err,
        };
      }

      const effectiveTtlMin = Math.max(
        1,
        Math.min(
          this._config.maxSessionMinutes,
          Number.isFinite(Number(ttlMinutes)) && Number(ttlMinutes) > 0
            ? Math.ceil(Number(ttlMinutes))
            : this._config.maxSessionMinutes,
        ),
      );

      this._cancelNativeDisconnectTimer();
      this._awaitingReconnectRecovery = false;
      this._recoveredThisConnection = true;
      this._acquireInFlightCount += 1;
      let res;
      try {
        res = await this._wsServer.sendLockedUseCommand(
          {
            type: "locked_use_unlock",
            leaseId: cleanId,
            source: cleanSource,
            reason: cleanReason,
            ttlMinutes: effectiveTtlMin,
            maxSessionMinutes: this._config.maxSessionMinutes,
            idleRelockMinutes: this._config.idleRelockMinutes,
            curtainStyle: this._config.curtainStyle,
            ticketTtlSeconds: this._config.ticketTtlSeconds,
            virtualDisplayFallback: this._config.virtualDisplayFallback,
          },
          { timeoutMs: this._commandTimeoutMs },
        );
      } finally {
        this._acquireInFlightCount = Math.max(0, this._acquireInFlightCount - 1);
      }

      if (!res || !res.ok) {
        if (res?.code === "LOCKED_USE_TIMEOUT" || this._isNativeUnlockingOrUnlocked()) {
          this._wasLockedUseActive = true;
          this._writeMarker({
            source: "server",
            leaseId: cleanId,
            reason: cleanReason,
            unlockedAt: null,
          });
        }
        const errMsg = String(res?.error || res?.message || "受控解锁请求失败").trim();
        this._lastError = errMsg;
        this._emitUpdate({ force: true });
        return {
          ok: false,
          statusCode: Number(res?.statusCode) || 503,
          code: String(res?.code || "LOCKED_USE_FAILED"),
          error: errMsg,
        };
      }

      const lease = {
        leaseId: cleanId,
        source: cleanSource,
        reason: cleanReason,
        acquiredAt: this._now(),
        expiresAt,
        timer: null,
      };
      this._leases.set(cleanId, lease);
      this._scheduleLeaseExpiry(lease);
      this._lastError = "";
      this._lastUnlockAt = this._now();
      this._wasLockedUseActive = true;
      this._recoveredThisConnection = true;
      const nativeLu = this._getNativeLockedUseState();
      this._writeMarker({
        source: "server",
        leaseId: cleanId,
        reason: cleanReason,
        sessionUuid:
          typeof res?.sessionUuid === "string" && res.sessionUuid.trim()
            ? res.sessionUuid.trim()
            : typeof nativeLu?.sessionUuid === "string"
              ? nativeLu.sessionUuid.trim()
              : "",
        ticketConsumed: Boolean(res?.ticketConsumed === true || nativeLu?.ticketConsumed === true),
        unlockedAt:
          Number.isFinite(Number(res?.unlockedAt)) && Number(res.unlockedAt) > 0
            ? Number(res.unlockedAt)
            : this._lastUnlockAt,
      });
      const status = this._emitUpdate({ force: true });

      return {
        ok: true,
        leaseId: cleanId,
        reused: false,
        activeLeaseCount: this._leases.size,
        result: res,
        status,
      };
    });
  }

  async releaseLease(leaseId, { relockNow = false, reason = "" } = {}) {
    return this._runExclusive(async () => {
      const cleanId = typeof leaseId === "string" ? leaseId.trim() : "";
      if (!cleanId || !this._leases.has(cleanId)) {
        return {
          ok: true,
          released: false,
          relocked: false,
          activeLeaseCount: this._leases.size,
          status: this.getStatus(),
        };
      }

      const lease = this._leases.get(cleanId);
      if (lease.timer) {
        clearTimeout(lease.timer);
        lease.timer = null;
      }
      this._leases.delete(cleanId);

      // Keep unlocked while other active leases remain
      if (this._leases.size > 0) {
        const status = this._emitUpdate({ force: true });
        return {
          ok: true,
          released: true,
          relocked: false,
          leaseId: cleanId,
          activeLeaseCount: this._leases.size,
          status,
        };
      }

      const shouldRelock = Boolean(this._config.relockOnTaskFinish || relockNow);
      let relocked = false;
      let nativeResult = null;
      let fallbackResult = null;
      let relockError = "";

      if (this._wsServer && typeof this._wsServer.sendLockedUseCommand === "function" && this._isNativeConnected()) {
        nativeResult = await this._wsServer.sendLockedUseCommand(
          {
            type: "locked_use_release",
            leaseId: cleanId,
            relockNow: shouldRelock,
            reason: String(reason || "lease_released").trim().slice(0, 200),
          },
          { timeoutMs: this._commandTimeoutMs },
        );
        if (nativeResult?.ok && shouldRelock) {
          const confirmedLocked =
            nativeResult.screenLocked === true &&
            nativeResult.lockedUseActive !== true &&
            nativeResult.active !== true;
          if (confirmedLocked) {
            relocked = true;
            this._lastRelockAt = this._now();
            this._lastError = "";
            this._clearMarker();
            this._wasLockedUseActive = false;
            this._cancelNativeDisconnectTimer();
            this._awaitingReconnectRecovery = false;
          } else {
            fallbackResult = await this._executeFallbackLock(
              reason === "lease_expired" ? "lease_expired_fallback" : "lease_release_unconfirmed_fallback",
              { allowSessionMismatchSkip: false },
            );
            if (fallbackResult.ok) {
              relocked = true;
              this._wasLockedUseActive = false;
              this._cancelNativeDisconnectTimer();
              this._awaitingReconnectRecovery = false;
              this._lastRelockAt = this._now();
              this._lastError = "";
            } else {
              relocked = false;
              relockError = String(
                fallbackResult.error || "释放租约后未能确认屏幕已锁定，保留活跃标记",
              ).trim();
              this._lastError = relockError;
            }
          }
        } else if (nativeResult && !nativeResult.ok) {
          relockError = String(nativeResult.error || nativeResult.message || "释放租约回锁失败").trim();
          this._lastError = relockError;
          if (shouldRelock && (this.hasPersistedMarker() || this._wasLockedUseActive)) {
            fallbackResult = await this._executeFallbackLock(
              reason === "lease_expired" ? "lease_expired_fallback" : "lease_release_fallback",
              { allowSessionMismatchSkip: false },
            );
            if (fallbackResult.ok) {
              relocked = true;
              relockError = "";
              this._wasLockedUseActive = false;
              this._cancelNativeDisconnectTimer();
              this._awaitingReconnectRecovery = false;
              this._lastRelockAt = this._now();
              this._lastError = "";
            } else {
              relockError = String(fallbackResult.error || relockError).trim();
              this._lastError = relockError;
            }
          }
        }
      }

      const status = this._emitUpdate({ force: true });
      if (shouldRelock && nativeResult && !relocked) {
        return {
          ok: false,
          statusCode: 503,
          code: nativeResult.ok ? "LOCKED_USE_RELOCK_UNCONFIRMED" : String(nativeResult.code || "LOCKED_USE_RELOCK_FAILED"),
          error: relockError || "释放租约回锁未确认",
          released: true,
          relocked: false,
          shouldRelock,
          leaseId: cleanId,
          activeLeaseCount: 0,
          nativeResult,
          ...(fallbackResult ? { fallback: fallbackResult } : {}),
          status,
        };
      }
      return {
        ok: true,
        released: true,
        relocked,
        shouldRelock,
        leaseId: cleanId,
        activeLeaseCount: 0,
        ...(nativeResult ? { nativeResult } : {}),
        ...(fallbackResult ? { fallback: fallbackResult } : {}),
        status,
      };
    });
  }

  async forceRelock(reason = "manual_relock", { timeoutMs = null } = {}) {
    return this._runExclusive(async () => {
      this._cancelNativeDisconnectTimer();
      this._awaitingReconnectRecovery = false;
      const hasActiveInProcessState =
        this._leases.size > 0 ||
        this._wasLockedUseActive ||
        this._isNativeUnlockingOrUnlocked();
      const hasMarker = this.hasPersistedMarker();
      const allowSessionMismatchSkip = !hasActiveInProcessState && hasMarker;
      const hadActiveState = hasActiveInProcessState || hasMarker;
      const clearedLeases = this._clearAllLeases();
      const cleanReason = String(reason || "manual_relock").trim().slice(0, 200);
      const effectiveTimeoutMs =
        timeoutMs !== null && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 100
          ? Number(timeoutMs)
          : this._commandTimeoutMs;

      if (allowSessionMismatchSkip) {
        const sessionCheck = await checkStaleMarkerDifferentSession({
          markerPath: this._markerPath,
          platform: this._platform,
          hasCustomFallback: Boolean(this._fallbackSystemLockFn),
          getSessionUuidFn: this._getSessionUuidFn,
        });
        if (sessionCheck.differentSession) {
          const markerCleared = this._clearMarker();
          this._lastError = "";
          this._logger?.warn?.(
            `[locked-use] stale marker sessionUuid (${sessionCheck.markerSessionUuid}) != current session (${sessionCheck.currentSessionUuid}); clearing expired marker without relocking`,
          );
          const status = this._emitUpdate({ force: true });
          return {
            ok: true,
            relocked: false,
            differentSession: true,
            action: "cleared_different_session",
            markerCleared,
            clearedLeases,
            markerSessionUuid: sessionCheck.markerSessionUuid,
            currentSessionUuid: sessionCheck.currentSessionUuid,
            status,
          };
        }
      }

      if (!this._wsServer || typeof this._wsServer.sendLockedUseCommand !== "function" || !this._isNativeConnected()) {
        if (hadActiveState) {
          const fb = await this._executeFallbackLock(cleanReason, { allowSessionMismatchSkip });
          if (fb.ok) {
            this._wasLockedUseActive = false;
            this._lastError = "";
            if (!fb.differentSession) {
              this._lastRelockAt = this._now();
            }
            const status = this._emitUpdate({ force: true });
            return {
              ok: true,
              relocked: !fb.differentSession,
              ...(fb.differentSession ? { differentSession: true, action: "cleared_different_session" } : {}),
              fallbackUsed: !fb.alreadyLocked && !fb.differentSession,
              alreadyLocked: Boolean(fb.alreadyLocked),
              markerCleared: Boolean(fb.markerCleared),
              clearedLeases,
              fallback: fb,
              status,
            };
          }
          const errMsg = String(fb.error || "Mac 原生客户端未连接，已清理本地租约");
          this._lastError = errMsg;
          const status = this._emitUpdate({ force: true });
          return {
            ok: false,
            statusCode: 503,
            code: fb.skipped ? "NATIVE_STREAM_OFFLINE" : "LOCKED_USE_FALLBACK_FAILED",
            error: errMsg,
            clearedLeases,
            fallback: fb,
            status,
          };
        }
        const errMsg = "Mac 原生客户端未连接，已清理本地租约";
        this._lastError = errMsg;
        const status = this._emitUpdate({ force: true });
        return {
          ok: false,
          statusCode: 503,
          code: "NATIVE_STREAM_OFFLINE",
          error: errMsg,
          clearedLeases,
          status,
        };
      }

      const res = await this._wsServer.sendLockedUseCommand(
        {
          type: "locked_use_relock",
          reason: cleanReason,
        },
        { timeoutMs: effectiveTimeoutMs },
      );

      if (!res || !res.ok) {
        if (hadActiveState) {
          const fb = await this._executeFallbackLock(cleanReason);
          if (fb.ok) {
            this._wasLockedUseActive = false;
            this._lastError = "";
            this._lastRelockAt = this._now();
            const status = this._emitUpdate({ force: true });
            return {
              ok: true,
              relocked: true,
              fallbackUsed: !fb.alreadyLocked,
              alreadyLocked: Boolean(fb.alreadyLocked),
              markerCleared: Boolean(fb.markerCleared),
              clearedLeases,
              fallback: fb,
              status,
            };
          }
        }
        const errMsg = String(res?.error || res?.message || "立即回锁失败").trim();
        this._lastError = errMsg;
        const status = this._emitUpdate({ force: true });
        return {
          ok: false,
          statusCode: Number(res?.statusCode) || 503,
          code: String(res?.code || "LOCKED_USE_RELOCK_FAILED"),
          error: errMsg,
          clearedLeases,
          status,
        };
      }

      const confirmedLocked =
        res.screenLocked === true && res.lockedUseActive !== true && res.active !== true;
      let markerCleared = false;
      if (confirmedLocked) {
        markerCleared = this._clearMarker();
        this._wasLockedUseActive = false;
      } else if (cleanReason === "server_shutdown" && hadActiveState) {
        const fb = await this._executeFallbackLock(cleanReason);
        if (fb.ok) {
          markerCleared = Boolean(fb.markerCleared);
          this._wasLockedUseActive = false;
        }
      }

      this._lastError = "";
      this._lastRelockAt = this._now();
      const status = this._emitUpdate({ force: true });
      return {
        ok: true,
        relocked: true,
        clearedLeases,
        markerCleared,
        result: res,
        status,
      };
    });
  }

  async runPreflight() {
    const nowTs = this._now();
    let result;
    if (this._runPreflightFn) {
      try {
        const raw = await this._runPreflightFn();
        result = normalizePreflightPayload(raw, { platform: this._platform, nowTs });
      } catch (err) {
        const errMsg = String(err?.message || err || "预检执行失败").trim();
        result = {
          ok: false,
          supported: this._platform === "darwin",
          available: false,
          degraded: true,
          platform: this._platform,
          pluginInstalled: null,
          summary: `预检执行降级：${errMsg.slice(0, 180)}`,
          checks: buildDegradedChecks({
            supported: this._platform === "darwin",
            detail: errMsg.slice(0, 180),
          }),
          checkedAt: nowTs,
        };
      }
    } else {
      result = await defaultExecPreflightScript({
        dataDir: this._dataDir,
        repoRoot: this._repoRoot,
        platform: this._platform,
        nowTs,
        timeoutMs: this._preflightTimeoutMs,
      });
    }
    this._lastPreflight = result;
    this._emitUpdate({ force: true });
    return result;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._cancelNativeDisconnectTimer();
    this._awaitingReconnectRecovery = false;
    this._clearAllLeases();
    this.removeAllListeners();
  }
}

export default LockedUseManager;
