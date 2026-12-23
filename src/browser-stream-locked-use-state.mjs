/**
 * Pure Locked Use state initialization, normalization, and merge helpers for
 * browser-stream-ws.
 */

export const ALLOWED_SOFT_LOCK_STYLES = new Set(["black", "wallpaper"]);

export function createDefaultLockedUseState(now = Date.now()) {
  return {
    active: false,
    lockedUseActive: false,
    state: "idle",
    keychainLocked: null,
    curtainActive: false,
    curtainStyle: "black",
    pluginInstalled: null,
    pluginVersion: "",
    helperReady: null,
    credentialStored: null,
    lastError: "",
    lastUnlockAt: null,
    lastRelockAt: null,
    lastRelockReason: "",
    cooldownUntil: null,
    cooldownRemainingMs: 0,
    cooldownReason: "",
    inHumanTakeoverCooldown: null,
    sessionExpiresAt: null,
    updatedAt: now,
  };
}

export function mergeNativeLockedUseState(current, incoming, now = Date.now()) {
  const base = current ? { ...current } : createDefaultLockedUseState(now);
  if (!incoming || typeof incoming !== "object") return { state: base, changed: !current };
  const src =
    incoming.lockedUseState && typeof incoming.lockedUseState === "object" && !Array.isArray(incoming.lockedUseState)
      ? { ...incoming, ...incoming.lockedUseState }
      : incoming;

  let changed = !current;
  const next = { ...base };

  const activeInput =
    src.lockedUseActive !== undefined
      ? src.lockedUseActive
      : src.active !== undefined
        ? src.active
        : undefined;
  if (activeInput !== undefined) {
    const nextActive = Boolean(activeInput);
    if (next.active !== nextActive || next.lockedUseActive !== nextActive) changed = true;
    next.active = nextActive;
    next.lockedUseActive = nextActive;
  }

  for (const boolField of ["keychainLocked", "pluginInstalled", "helperReady", "credentialStored", "clamshellClosed"]) {
    if (src[boolField] === true || src[boolField] === false) {
      if (next[boolField] !== src[boolField]) changed = true;
      next[boolField] = src[boolField];
    } else if (src[boolField] === null && next[boolField] !== null) {
      next[boolField] = null;
      changed = true;
    }
  }

  if (src.brokerReady === true || src.brokerReady === false) {
    if (next.helperReady !== src.brokerReady) changed = true;
    next.helperReady = src.brokerReady;
  }

  if (typeof src.activeLeaseId === "string" || src.activeLeaseId === null) {
    const val = src.activeLeaseId ? String(src.activeLeaseId) : null;
    if (next.activeLeaseId !== val) {
      next.activeLeaseId = val;
      changed = true;
    }
  }

  if (typeof src.lastRelockReason === "string" || src.lastRelockReason === null) {
    const val = src.lastRelockReason ? String(src.lastRelockReason) : "";
    if (next.lastRelockReason !== val) {
      next.lastRelockReason = val;
      changed = true;
    }
  }

  if (src.cooldownUntil !== undefined) {
    const n = Number(src.cooldownUntil);
    const normalized = src.cooldownUntil === null ? null : Number.isFinite(n) && n > 0 ? n : null;
    if (next.cooldownUntil !== normalized) {
      next.cooldownUntil = normalized;
      changed = true;
    }
  }

  if (src.cooldownRemainingMs !== undefined) {
    const n = Number(src.cooldownRemainingMs);
    const normalized =
      src.cooldownRemainingMs === null ? 0 : Number.isFinite(n) && n >= 0 ? Math.max(0, Math.round(n)) : 0;
    if (next.cooldownRemainingMs !== normalized) {
      next.cooldownRemainingMs = normalized;
      changed = true;
    }
  }

  if (typeof src.cooldownReason === "string" || src.cooldownReason === null) {
    const val = src.cooldownReason ? String(src.cooldownReason).trim() : "";
    if (next.cooldownReason !== val) {
      next.cooldownReason = val;
      changed = true;
    }
  }

  if (src.inHumanTakeoverCooldown === true || src.inHumanTakeoverCooldown === false) {
    if (next.inHumanTakeoverCooldown !== src.inHumanTakeoverCooldown) {
      next.inHumanTakeoverCooldown = src.inHumanTakeoverCooldown;
      changed = true;
    }
  } else if (src.inHumanTakeoverCooldown === null && next.inHumanTakeoverCooldown !== null) {
    next.inHumanTakeoverCooldown = null;
    changed = true;
  }

  if (typeof src.socketPath === "string" && next.socketPath !== src.socketPath) {
    next.socketPath = src.socketPath;
    changed = true;
  }

  if (typeof src.sessionUuid === "string" && src.sessionUuid.trim()) {
    const cleanUuid = src.sessionUuid.trim();
    if (next.sessionUuid !== cleanUuid) {
      next.sessionUuid = cleanUuid;
      changed = true;
    }
  }

  if (src.ticketConsumed === true || src.ticketConsumed === false) {
    if (next.ticketConsumed !== src.ticketConsumed) {
      next.ticketConsumed = src.ticketConsumed;
      changed = true;
    }
  }

  if (src.screenLocked === true || src.screenLocked === false) {
    if (next.screenLocked !== src.screenLocked) {
      next.screenLocked = src.screenLocked;
      changed = true;
    }
  }

  if (src.source === "native" || src.source === "server") {
    if (next.source !== src.source) {
      next.source = src.source;
      changed = true;
    }
  }

  if (src.curtainActive !== undefined) {
    const nextCurtain = Boolean(src.curtainActive);
    if (next.curtainActive !== nextCurtain) changed = true;
    next.curtainActive = nextCurtain;
  }

  if (typeof src.curtainStyle === "string" && src.curtainStyle.trim()) {
    const style = src.curtainStyle.trim().toLowerCase();
    if (ALLOWED_SOFT_LOCK_STYLES.has(style) && next.curtainStyle !== style) {
      next.curtainStyle = style;
      changed = true;
    }
  }

  const rawPhase = src.phase !== undefined ? src.phase : src.state;
  if (typeof rawPhase === "string" && rawPhase.trim()) {
    const cleanPhase = rawPhase.trim().toLowerCase();
    if (next.state !== cleanPhase) {
      next.state = cleanPhase;
      changed = true;
    }
  } else if (activeInput !== undefined && !next.lockedUseActive && next.state === "active") {
    next.state = "idle";
    changed = true;
  }

  if (typeof src.pluginVersion === "string" && next.pluginVersion !== src.pluginVersion) {
    next.pluginVersion = src.pluginVersion;
    changed = true;
  }

  const errText =
    src.lastError !== undefined
      ? src.lastError === null
        ? ""
        : String(src.lastError)
      : src.error !== undefined && src.ok === false
        ? src.error === null
          ? ""
          : String(src.error)
        : undefined;
  const hasExplicitNonEmptyError =
    (typeof src.lastError === "string" && src.lastError.trim().length > 0) ||
    (typeof src.error === "string" && src.error.trim().length > 0);
  if (errText !== undefined) {
    const normalizedErr = next.lockedUseActive === true && !hasExplicitNonEmptyError ? "" : errText;
    if (next.lastError !== normalizedErr) {
      next.lastError = normalizedErr;
      changed = true;
    }
  } else if (next.lockedUseActive === true && !hasExplicitNonEmptyError && next.lastError !== "") {
    next.lastError = "";
    changed = true;
  }

  const tsAliases = [
    ["lastUnlockAt", src.lastUnlockAt !== undefined ? src.lastUnlockAt : src.unlockedAt],
    ["lastRelockAt", src.lastRelockAt],
    ["sessionExpiresAt", src.sessionExpiresAt !== undefined ? src.sessionExpiresAt : src.expiresAt],
  ];
  for (const [tsField, rawTs] of tsAliases) {
    if (rawTs !== undefined) {
      const n = Number(rawTs);
      const normalized = Number.isFinite(n) && n > 0 ? n : null;
      if (next[tsField] !== normalized) {
        next[tsField] = normalized;
        changed = true;
      }
    }
  }

  const incomingTs = Number(src.updatedAt);
  next.updatedAt = Number.isFinite(incomingTs) && incomingTs > 0 ? incomingTs : now;
  return { state: next, changed };
}

export function hasAnyLockedUseStateField(msg) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.lockedUseState && typeof msg.lockedUseState === "object") return true;
  return (
    msg.lockedUseActive !== undefined ||
    msg.active !== undefined ||
    msg.keychainLocked !== undefined ||
    msg.curtainActive !== undefined ||
    msg.curtainStyle !== undefined ||
    msg.pluginInstalled !== undefined ||
    msg.pluginVersion !== undefined ||
    msg.helperReady !== undefined ||
    msg.credentialStored !== undefined ||
    msg.phase !== undefined ||
    msg.sessionExpiresAt !== undefined ||
    msg.expiresAt !== undefined ||
    msg.lastUnlockAt !== undefined ||
    msg.unlockedAt !== undefined ||
    msg.lastRelockAt !== undefined ||
    msg.lastRelockReason !== undefined ||
    msg.cooldownUntil !== undefined ||
    msg.cooldownRemainingMs !== undefined ||
    msg.cooldownReason !== undefined ||
    msg.inHumanTakeoverCooldown !== undefined ||
    msg.brokerReady !== undefined ||
    msg.clamshellClosed !== undefined ||
    msg.socketPath !== undefined ||
    msg.activeLeaseId !== undefined ||
    msg.sessionUuid !== undefined ||
    msg.ticketConsumed !== undefined ||
    msg.lastError !== undefined
  );
}
