/**
 * HTTP route handlers for `/api/locked-use/*` extracted from admin-server.
 */
import { validateLockedUseConfigPatch } from "./locked-use-manager.mjs";

export async function handleLockedUseRoute({
  req,
  res,
  method,
  pathname,
  readJsonBody,
  sendJson,
  lockedUseManager,
  getRawConfig,
  saveAndReloadConfig,
  getBrowserStreamWsServer,
  clearRemoteBrowserCmdIdleTimer,
}) {
  if (method === "GET" && pathname === "/api/locked-use/status") {
    sendJson(res, 200, {
      ok: true,
      status: lockedUseManager.getStatus(),
    });
    return true;
  }

  if (method === "PUT" && pathname === "/api/locked-use/config") {
    const body = await readJsonBody(req);
    const rawConfig = getRawConfig();
    const validated = validateLockedUseConfigPatch(body, rawConfig.lockedUse || {});
    if (!validated.ok) {
      sendJson(res, 400, { ok: false, error: validated.error });
      return true;
    }
    await saveAndReloadConfig({ ...rawConfig, lockedUse: validated.config });
    sendJson(res, 200, {
      ok: true,
      config: validated.config,
      status: lockedUseManager.getStatus(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/locked-use/preflight") {
    const preflight = await lockedUseManager.runPreflight();
    sendJson(res, 200, {
      ok: true,
      preflight,
      status: lockedUseManager.getStatus(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/locked-use/unlock") {
    const body = await readJsonBody(req);
    const luCfg = lockedUseManager.getConfig();
    if (!luCfg.enabled) {
      sendJson(res, 403, {
        ok: false,
        code: "LOCKED_USE_DISABLED",
        error: "Locked Use 未启用",
      });
      return true;
    }
    const isAuto = body?.auto === true;
    const source =
      typeof body?.source === "string" && body.source.trim() ? body.source.trim() : "manual";
    if (isAuto && source === "remote_browser" && !luCfg.autoUnlockForRemoteBrowser) {
      sendJson(res, 403, {
        ok: false,
        code: "AUTO_UNLOCK_DISABLED",
        error: "远程浏览器自动解锁已关闭",
        status: lockedUseManager.getStatus(),
      });
      return true;
    }
    const browserStreamWsServer = getBrowserStreamWsServer?.();
    if (isAuto) {
      const cooldown = lockedUseManager.getCooldownState?.();
      if (source === "remote_browser" && browserStreamWsServer?.isAutoUnlockSuppressed?.()) {
        sendJson(res, 409, {
          ok: false,
          code: "AUTO_UNLOCK_SUPPRESSED",
          error: "已手动锁定 Mac",
          ...(cooldown?.inHumanTakeoverCooldown
            ? {
                cooldownUntil: cooldown.cooldownUntil,
                cooldownRemainingMs: cooldown.cooldownRemainingMs,
                cooldownReason: cooldown.cooldownReason,
              }
            : {}),
          status: lockedUseManager.getStatus(),
        });
        return true;
      }
      if (cooldown?.inHumanTakeoverCooldown) {
        sendJson(res, 409, {
          ok: false,
          code: "HUMAN_TAKEOVER_COOLDOWN",
          error: "检测到本地人工接管/手动锁屏，冷却期内暂停自动解锁",
          cooldownUntil: cooldown.cooldownUntil,
          cooldownRemainingMs: cooldown.cooldownRemainingMs,
          cooldownReason: cooldown.cooldownReason,
          status: lockedUseManager.getStatus(),
        });
        return true;
      }
    }
    if (!isAuto) {
      browserStreamWsServer?.clearManualLockSuppression?.();
      lockedUseManager.clearHumanTakeoverCooldown?.();
    }
    const outcome = await lockedUseManager.acquireLease({
      leaseId: typeof body?.leaseId === "string" ? body.leaseId : "",
      source,
      reason: typeof body?.reason === "string" ? body.reason : "手动受控解锁",
      ttlMinutes: body?.ttlMinutes,
      allowDuringCooldown: !isAuto,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.statusCode || 503, {
        ok: false,
        code: outcome.code || "LOCKED_USE_FAILED",
        error: outcome.error || "受控解锁失败",
        ...(outcome.cooldownUntil !== undefined ? { cooldownUntil: outcome.cooldownUntil } : {}),
        ...(outcome.cooldownRemainingMs !== undefined
          ? { cooldownRemainingMs: outcome.cooldownRemainingMs }
          : {}),
        ...(outcome.cooldownReason !== undefined ? { cooldownReason: outcome.cooldownReason } : {}),
        status: outcome.status || lockedUseManager.getStatus(),
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      ...(outcome.leased === false ? { leased: false } : {}),
      ...(outcome.alreadyUnlockedByUser ? { alreadyUnlockedByUser: true } : {}),
      leaseId: outcome.leaseId,
      reused: Boolean(outcome.reused),
      activeLeaseCount: outcome.activeLeaseCount,
      status: outcome.status || lockedUseManager.getStatus(),
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/locked-use/release") {
    const body = await readJsonBody(req);
    const outcome = await lockedUseManager.releaseLease(
      typeof body?.leaseId === "string" ? body.leaseId : "",
      {
        relockNow: Boolean(body?.relockNow),
        reason: typeof body?.reason === "string" ? body.reason : "manual_release",
      },
    );
    sendJson(res, outcome.ok ? 200 : outcome.statusCode || 500, outcome);
    return true;
  }

  if (method === "POST" && pathname === "/api/locked-use/relock") {
    const body = await readJsonBody(req);
    clearRemoteBrowserCmdIdleTimer?.();
    const outcome = await lockedUseManager.forceRelock(
      typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim() : "manual_relock",
    );
    sendJson(res, outcome.ok ? 200 : outcome.statusCode || 503, outcome);
    return true;
  }

  return false;
}
