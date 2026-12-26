/**
 * Human-takeover cooldown classification and configuration normalization /
 * validation helpers for Locked Use.
 */

export const ALLOWED_CURTAIN_STYLES = Object.freeze(["black", "wallpaper"]);

const HUMAN_TAKEOVER_RELOCK_REASONS = new Set([
  "manual_relock",
  "lock_mac",
  "remote_soft_lock_command",
  "remote_locked_use_relock",
]);

export function isHumanTakeoverRelockReason(reason) {
  const clean = String(reason || "").trim().toLowerCase();
  if (!clean) return false;
  return clean.startsWith("physical_") || HUMAN_TAKEOVER_RELOCK_REASONS.has(clean);
}

export const DEFAULT_LOCKED_USE_CONFIG = Object.freeze({
  enabled: false,
  autoUnlockForAutomations: true,
  autoUnlockForRemoteBrowser: true,
  autoUnlockForRemoteChat: false,
  autoUnlockForAgentGui: true,
  curtainStyle: "black",
  maxSessionMinutes: 30,
  idleRelockMinutes: 5,
  ticketTtlSeconds: 10,
  humanTakeoverCooldownSeconds: 60,
  relockOnTaskFinish: true,
  virtualDisplayFallback: false,
});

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
    autoUnlockForAgentGui: toBool(
      src.autoUnlockForAgentGui,
      toBool(base.autoUnlockForAgentGui, DEFAULT_LOCKED_USE_CONFIG.autoUnlockForAgentGui),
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
    humanTakeoverCooldownSeconds: toClampedInt(
      src.humanTakeoverCooldownSeconds,
      0,
      600,
      toClampedInt(
        base.humanTakeoverCooldownSeconds,
        0,
        600,
        DEFAULT_LOCKED_USE_CONFIG.humanTakeoverCooldownSeconds,
      ),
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
    "autoUnlockForAgentGui",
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
    ["humanTakeoverCooldownSeconds", 0, 600],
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
