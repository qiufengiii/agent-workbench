/**
 * HTTP route handlers for `/api/locked-use/*` and shared Agent Locked Use
 * execution helpers reused by both HTTP routes and Local MCP handlers.
 */
import {
  buildAgentGuiLeaseId,
  validateLockedUseConfigPatch,
} from "./locked-use-manager.mjs";

function pickAgentLockedUseStatus(rawStatus = {}) {
  const src = rawStatus && typeof rawStatus === "object" ? rawStatus : {};
  return {
    enabled: Boolean(src.enabled),
    autoUnlockForAgentGui: Boolean(
      src.autoUnlockForAgentGui ?? src.config?.autoUnlockForAgentGui,
    ),
    ready: Boolean(src.ready),
    nativeConnected: Boolean(src.nativeConnected),
    screenLocked: Boolean(src.screenLocked),
    lockedUseActive: Boolean(src.lockedUseActive),
    curtainActive: Boolean(src.curtainActive),
    keychainLocked:
      src.keychainLocked === true || src.keychainLocked === false ? src.keychainLocked : null,
    inHumanTakeoverCooldown: Boolean(src.inHumanTakeoverCooldown),
    cooldownRemainingMs: Number(src.cooldownRemainingMs) || 0,
    cooldownReason: String(src.cooldownReason || ""),
    activeLeaseCount: Number(src.activeLeaseCount) || 0,
    lastError: String(src.lastError || ""),
  };
}

function resolveEffectiveMemberPermissionMode(chat, member) {
  const chatMode = String(chat?.permissionMode || "").trim().toLowerCase();
  if (chatMode === "readonly") return "readonly";
  const memberMode = String(member?.permissionMode || "").trim().toLowerCase();
  if (memberMode) return memberMode;
  const role = String(member?.role || "").trim();
  if ((role === "mr_review" || role === "code_review") && member?.engine === "agy") {
    return "readonly";
  }
  return chatMode || "full_auto";
}

function buildCooldownFields(cooldown) {
  if (!cooldown || !cooldown.inHumanTakeoverCooldown) return {};
  return {
    cooldown,
    cooldownUntil: cooldown.cooldownUntil,
    cooldownRemainingMs: cooldown.cooldownRemainingMs,
    cooldownReason: cooldown.cooldownReason,
  };
}

export function executeAgentLockedUseStatus({ lockedUseManager } = {}) {
  const fullStatus = lockedUseManager?.getStatus?.();
  if (!fullStatus) {
    return {
      ok: false,
      statusCode: 503,
      code: "LOCKED_USE_UNAVAILABLE",
      error: "Locked Use 管理器未就绪",
    };
  }
  return {
    ok: true,
    statusCode: 200,
    status: pickAgentLockedUseStatus(fullStatus),
  };
}

export async function executeAgentLockedUseAcquire({
  lockedUseManager,
  collabChats,
  getBrowserStreamWsServer,
  chatId = "",
  memberId = "",
  reason = "",
  ttlMinutes = undefined,
} = {}) {
  const cleanChatId = typeof chatId === "string" ? chatId.trim() : "";
  const cleanMemberId = typeof memberId === "string" ? memberId.trim() : "";
  if (!cleanChatId || !cleanMemberId) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_AGENT_IDENTITY",
      error: "缺少有效的 chatId 或 memberId",
    };
  }
  const leaseId = buildAgentGuiLeaseId(cleanChatId, cleanMemberId);
  if (leaseId.length > 128) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_AGENT_IDENTITY",
      error: "chatId 与 memberId 组合长度超出限制",
    };
  }

  const luCfg = lockedUseManager?.getConfig?.();
  if (!luCfg) {
    return {
      ok: false,
      statusCode: 503,
      code: "LOCKED_USE_UNAVAILABLE",
      error: "Locked Use 管理器未就绪",
    };
  }
  if (!luCfg.enabled) {
    return {
      ok: false,
      statusCode: 403,
      code: "LOCKED_USE_DISABLED",
      error: "Locked Use 未启用",
    };
  }
  if (!luCfg.autoUnlockForAgentGui) {
    return {
      ok: false,
      statusCode: 403,
      code: "AGENT_GUI_UNLOCK_DISABLED",
      error: "Agent GUI 自动解锁已关闭",
      status: lockedUseManager.getStatus?.(),
    };
  }

  const lookupChat =
    typeof collabChats?.getRawChat === "function"
      ? (id) => collabChats.getRawChat(id)
      : typeof collabChats?.getChat === "function"
        ? (id) => collabChats.getChat(id)
        : null;
  if (!lookupChat) {
    return {
      ok: false,
      statusCode: 503,
      code: "COLLAB_UNAVAILABLE",
      error: "协作对话服务未就绪",
    };
  }
  const chat = lookupChat(cleanChatId);
  if (!chat) {
    return { ok: false, statusCode: 404, code: "CHAT_NOT_FOUND", error: `协作对话不存在: ${cleanChatId}` };
  }
  if (String(chat.status || "").trim().toLowerCase() === "archived") {
    return { ok: false, statusCode: 409, code: "CHAT_ARCHIVED", error: `协作对话已归档: ${cleanChatId}` };
  }
  const member = Array.isArray(chat.members) ? chat.members.find((m) => m?.id === cleanMemberId) : null;
  if (!member) {
    return { ok: false, statusCode: 404, code: "MEMBER_NOT_FOUND", error: `对话成员不存在: ${cleanMemberId}` };
  }

  if (resolveEffectiveMemberPermissionMode(chat, member) === "readonly") {
    return {
      ok: false,
      statusCode: 403,
      code: "READONLY_FORBIDDEN",
      error: "只读模式成员禁止申请自动解锁",
    };
  }

  // Human takeover always wins: never clear manual suppression or cooldown.
  const browserStreamWsServer = getBrowserStreamWsServer?.();
  const cooldown = lockedUseManager.getCooldownState?.() || null;
  if (browserStreamWsServer?.isAutoUnlockSuppressed?.()) {
    return {
      ok: false,
      statusCode: 409,
      code: "AUTO_UNLOCK_SUPPRESSED",
      error: "已手动锁定 Mac",
      ...buildCooldownFields(cooldown),
      status: lockedUseManager.getStatus?.(),
    };
  }
  if (cooldown?.inHumanTakeoverCooldown) {
    return {
      ok: false,
      statusCode: 409,
      code: "HUMAN_TAKEOVER_COOLDOWN",
      error: "检测到本地人工接管/手动锁屏，冷却期内暂停自动解锁",
      ...buildCooldownFields(cooldown),
      status: lockedUseManager.getStatus?.(),
    };
  }

  const parsedTtl = Number(ttlMinutes);
  const safeTtl = Number.isFinite(parsedTtl) && parsedTtl > 0 ? parsedTtl : undefined;
  const cleanReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim().slice(0, 200)
      : "Agent GUI 受控解锁";

  const outcome = await lockedUseManager.acquireLease({
    leaseId,
    source: "agent_gui",
    owner: { chatId: cleanChatId, memberId: cleanMemberId },
    reason: cleanReason,
    ...(safeTtl !== undefined ? { ttlMinutes: safeTtl } : {}),
    allowDuringCooldown: false,
  });

  if (!outcome.ok) {
    const postCooldown =
      outcome.code === "HUMAN_TAKEOVER_COOLDOWN"
        ? lockedUseManager.getCooldownState?.() || null
        : null;
    return {
      ok: false,
      statusCode: outcome.statusCode || 503,
      code: outcome.code || "LOCKED_USE_FAILED",
      error: outcome.error || "受控解锁失败",
      ...(postCooldown?.inHumanTakeoverCooldown ? { cooldown: postCooldown } : {}),
      ...(outcome.cooldownUntil !== undefined ? { cooldownUntil: outcome.cooldownUntil } : {}),
      ...(outcome.cooldownRemainingMs !== undefined
        ? { cooldownRemainingMs: outcome.cooldownRemainingMs }
        : {}),
      ...(outcome.cooldownReason !== undefined ? { cooldownReason: outcome.cooldownReason } : {}),
      status: outcome.status || lockedUseManager.getStatus?.(),
    };
  }

  return {
    ok: true,
    statusCode: 200,
    ...(outcome.leased === false ? { leased: false } : {}),
    ...(outcome.alreadyUnlockedByUser ? { alreadyUnlockedByUser: true } : {}),
    leaseId: outcome.leaseId,
    reused: Boolean(outcome.reused),
    ...(outcome.renewed ? { renewed: true } : {}),
    activeLeaseCount: outcome.activeLeaseCount,
    status: outcome.status || lockedUseManager.getStatus?.(),
  };
}

export async function executeAgentLockedUseRelease({
  lockedUseManager,
  chatId = "",
  memberId = "",
  leaseId = "",
  reason = "",
} = {}) {
  const cleanChatId = typeof chatId === "string" ? chatId.trim() : "";
  const cleanMemberId = typeof memberId === "string" ? memberId.trim() : "";
  if (!cleanChatId || !cleanMemberId) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_AGENT_IDENTITY",
      error: "缺少有效的 chatId 或 memberId",
    };
  }
  const expectedLeaseId = buildAgentGuiLeaseId(cleanChatId, cleanMemberId);
  if (expectedLeaseId.length > 128) {
    return {
      ok: false,
      statusCode: 400,
      code: "INVALID_AGENT_IDENTITY",
      error: "chatId 与 memberId 组合长度超出限制",
    };
  }
  const cleanLeaseId = typeof leaseId === "string" ? leaseId.trim() : "";
  if (cleanLeaseId && cleanLeaseId !== expectedLeaseId) {
    return { ok: false, statusCode: 403, code: "LEASE_OWNER_MISMATCH", error: "禁止释放非本人归属的 Locked Use 租约" };
  }
  if (typeof lockedUseManager?.releaseLease !== "function") {
    return { ok: false, statusCode: 503, code: "LOCKED_USE_UNAVAILABLE", error: "Locked Use 管理器未就绪" };
  }
  const cleanReason =
    typeof reason === "string" && reason.trim()
      ? reason.trim().slice(0, 200)
      : "agent_gui_released";
  const outcome = await lockedUseManager.releaseLease(expectedLeaseId, {
    relockNow: false,
    reason: cleanReason,
  });
  return {
    ...outcome,
    statusCode: outcome.ok ? 200 : outcome.statusCode || 500,
  };
}

export async function handleLockedUseRoute({
  req,
  res,
  method,
  pathname,
  readJsonBody,
  sendJson,
  lockedUseManager,
  collabChats,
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

  if (method === "POST" && pathname === "/api/locked-use/agent/acquire") {
    const body = await readJsonBody(req);
    const { statusCode, ...payload } = await executeAgentLockedUseAcquire({
      lockedUseManager,
      collabChats,
      getBrowserStreamWsServer,
      chatId: body?.chatId,
      memberId: body?.memberId,
      reason: body?.reason,
      ttlMinutes: body?.ttlMinutes,
    });
    sendJson(res, statusCode, payload);
    return true;
  }

  if (method === "POST" && pathname === "/api/locked-use/agent/release") {
    const body = await readJsonBody(req);
    const { statusCode, ...payload } = await executeAgentLockedUseRelease({
      lockedUseManager,
      chatId: body?.chatId,
      memberId: body?.memberId,
      leaseId: body?.leaseId,
      reason: body?.reason,
    });
    sendJson(res, statusCode, payload);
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
    if (source.toLowerCase() === "agent_gui") {
      sendJson(res, 403, {
        ok: false,
        code: luCfg.autoUnlockForAgentGui ? "AGENT_GUI_ROUTE_REQUIRED" : "AGENT_GUI_UNLOCK_DISABLED",
        error: luCfg.autoUnlockForAgentGui
          ? "agent_gui 租约必须通过 /api/locked-use/agent/acquire 受控申请"
          : "Agent GUI 自动解锁已关闭",
        status: lockedUseManager.getStatus(),
      });
      return true;
    }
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
