/**
 * Interactive permission wiring helpers for CollabChatManager.
 * Centralizes ACP session creation, per-turn approval callbacks, waiting state
 * synchronization, mode-change reconciliation, and pending approval cancellation.
 */
import { normalizePermissionMode } from "../permission-guard.mjs";
import {
  cancelMemberPendingApprovals,
  createMemberPermissionHandler,
  reconcilePendingApprovalsOnModeChange,
} from "../runtime/permission-broker.mjs";
import { createAgySessionInstance } from "../runtime/provider-session-factory.mjs";
import {
  collectMemberExtraReadDirs,
  collectPluginCommandPolicies,
  isPeerReviewMember,
  isSameNormalizedWorktreePath,
  resolveMemberPermissionProfile,
  resolveMemberProtectedPaths,
  resolveMemberReviewMode,
} from "./peer-worktree-binding.mjs";

export { cancelMemberPendingApprovals, reconcilePendingApprovalsOnModeChange };

export function shouldEnableInteractivePermission(permissionGuard, permissionMode = "") {
  if (!permissionGuard) return false;
  return normalizePermissionMode(permissionMode, "full_auto") !== "full_auto";
}

export function createCollabAgySession({
  agyBin = "agy",
  args = null,
  cwd = process.cwd(),
  env = undefined,
  model = "",
  effort = "",
  mode = "",
  permissionMode = "",
  permissionProfile = "",
  addDirs = [],
  extraArgs = [],
  resumeId = "",
  resumeConversationId = "",
  initTimeoutMs = 45000,
  onConversationId = null,
  onPermissionRequest = null,
  interactivePermission = undefined,
  transport = "",
  transportMode = "",
  spawnFn = undefined,
  buildAgyArgs = null,
} = {}) {
  const cleanResumeId = String(resumeId || resumeConversationId || "").trim();
  return createAgySessionInstance({
    agyBin,
    args,
    cwd,
    env,
    model,
    effort,
    mode,
    permissionMode,
    permissionProfile,
    addDirs,
    extraArgs,
    resumeId: cleanResumeId,
    initTimeoutMs,
    onConversationId,
    onPermissionRequest,
    interactivePermission,
    transport,
    transportMode,
    spawnFn,
    buildAgyCliArgs:
      typeof buildAgyArgs === "function"
        ? (cfg) =>
            buildAgyArgs({
              model: cfg.model,
              effort: cfg.effort,
              mode: mode || "auto",
              permissionMode: cfg.permissionMode,
              permissionProfile: cfg.permissionProfile ?? permissionProfile,
              extraArgs: cfg.extraArgs,
              addDirs: cfg.addDirs,
              resumeConversationId: cfg.resumeId,
            })
        : null,
  });
}

export function createPooledAgySessionFromProfile(
  manager,
  profile = {},
  { defaultProviderId = "agy", resolveCanonicalProviderBin, buildAgyArgs } = {},
) {
  const provider = String(profile?.provider || defaultProviderId).trim().toLowerCase() || defaultProviderId;
  if (provider !== defaultProviderId) return null;
  const env = profile?.env && typeof profile.env === "object" ? profile.env : {};
  const agyBin = resolveCanonicalProviderBin(defaultProviderId, {
    bin: profile?.bin || manager._resolveProviderRuntimeOverrides(defaultProviderId).bin || manager._config.agyBin || "agy",
    env,
  });
  const effectivePerm = normalizePermissionMode(profile?.permissionMode, "full_auto");
  const permissionProfile = String(profile?.permissionProfile || "").trim();
  const model = String(profile?.model || "").trim();
  const effort = String(profile?.effort || "").trim();
  const mode = String(profile?.mode || "auto").trim() || "auto";
  const extraArgs = Array.isArray(profile?.extraArgs) ? profile.extraArgs : manager.getEffectiveExtraArgs();
  const addDirs = Array.isArray(profile?.addDirs) ? profile.addDirs : [];
  const resumeConversationId = String(profile?.resumeConversationId || "").trim();
  const cwd = String(profile?.cwd || manager._config.defaultCwd || manager.rootDir).trim();
  const interactivePermission =
    profile?.interactivePermission !== undefined
      ? Boolean(profile.interactivePermission)
      : shouldEnableInteractivePermission(manager.permissionGuard, effectivePerm);
  const args = buildAgyArgs({
    model,
    effort,
    mode,
    permissionMode: effectivePerm,
    permissionProfile,
    printTimeout: manager._config.printTimeout,
    extraArgs,
    addDirs,
    resumeConversationId,
  });
  return createCollabAgySession({
    agyBin,
    args,
    cwd,
    env,
    model,
    effort,
    mode,
    permissionMode: effectivePerm,
    permissionProfile,
    addDirs,
    extraArgs,
    resumeId: resumeConversationId,
    initTimeoutMs: 45000,
    interactivePermission,
    onPermissionRequest: typeof profile?.onPermissionRequest === "function" ? profile.onPermissionRequest : null,
    transport: String(profile?.transport || profile?.transportMode || "").trim(),
    spawnFn: typeof profile?.spawnFn === "function" ? profile.spawnFn : undefined,
  });
}

export function syncTurnApprovalProgress(rt, progressPayload) {
  if (!rt || progressPayload?.waitingForApproval === undefined) return false;
  const next = Boolean(progressPayload.waitingForApproval);
  const changed = rt.waitingForApproval !== next;
  rt.waitingForApproval = next;
  rt.lastProgressAt = Date.now();
  return changed;
}

export function buildMemberTurnPermissionHook({
  manager,
  chat,
  member,
  rt,
  effectiveCwd,
  effectiveAddDirs = [],
  writableAddDirs = undefined,
  extraReadRoots = undefined,
  protectedPaths = undefined,
  pluginCommandPolicies = undefined,
  permissionProfile = undefined,
  memberReviewMode = undefined,
  effectivePermissionMode = "full_auto",
  isActiveTurn = () => true,
} = {}) {
  const interactivePermission = shouldEnableInteractivePermission(manager?.permissionGuard, effectivePermissionMode);
  if (!manager?.permissionGuard) {
    return { interactivePermission: false, onPermissionRequest: null };
  }
  const resolvedReviewMode =
    memberReviewMode !== undefined ? String(memberReviewMode || "").trim() : resolveMemberReviewMode(member);
  const resolvedProfile =
    permissionProfile !== undefined ? String(permissionProfile || "").trim() : resolveMemberPermissionProfile(member);
  const getCurrentCwd = () =>
    typeof manager?.getEffectiveCwd === "function" ? manager.getEffectiveCwd(chat, member) : effectiveCwd;
  const getCurrentProtectedPaths = () =>
    Array.isArray(protectedPaths) ? protectedPaths : resolveMemberProtectedPaths(chat, member, getCurrentCwd());
  const getCurrentAllowedRoots = () => {
    const cwdNow = getCurrentCwd();
    const protectedNow = getCurrentProtectedPaths();
    const rawWritable =
      typeof manager?.getWritableAddDirs === "function"
        ? manager.getWritableAddDirs(chat, member, cwdNow)
        : Array.isArray(writableAddDirs)
          ? writableAddDirs
          : Array.isArray(effectiveAddDirs)
            ? effectiveAddDirs
            : [];
    const peerNow =
      resolvedProfile === "peer_review" ||
      resolvedReviewMode === "peer_review" ||
      isPeerReviewMember(member);
    const extraWorktrees = [];
    if (member?.worktreePath) extraWorktrees.push(member.worktreePath);
    if (peerNow) {
      for (const entry of Array.isArray(chat?.peerMrWorktrees) ? chat.peerMrWorktrees : []) {
        if (entry?.worktreePath) extraWorktrees.push(entry.worktreePath);
      }
    }
    const out = [];
    for (const dir of [cwdNow, ...rawWritable, ...extraWorktrees]) {
      if (!dir) continue;
      if (protectedNow.some((p) => isSameNormalizedWorktreePath(dir, p))) continue;
      if (out.some((existing) => isSameNormalizedWorktreePath(existing, dir))) continue;
      out.push(dir);
    }
    return out;
  };
  const getCurrentExtraReadRoots = () =>
    Array.isArray(extraReadRoots)
      ? extraReadRoots
      : collectMemberExtraReadDirs({
          chat,
          member,
          workspace: manager?._resolveChatWorkspace?.(chat) || null,
          config: manager?.deps?.getRawConfig?.() || manager?._config || {},
          pluginHost: manager?.pluginHost || null,
          resolvedCwd: getCurrentCwd(),
        });
  const getCurrentPluginPolicies = () =>
    Array.isArray(pluginCommandPolicies) ? pluginCommandPolicies : collectPluginCommandPolicies(manager?.pluginHost);
  const onPermissionRequest = createMemberPermissionHandler({
    permissionGuard: manager.permissionGuard,
    chatId: chat.id,
    memberId: member.id,
    memberLabel: member.label,
    memberRole: member.role,
    memberReviewMode: resolvedReviewMode,
    permissionProfile: resolvedProfile,
    protectedPaths: getCurrentProtectedPaths(),
    getProtectedPaths: getCurrentProtectedPaths,
    pluginCommandPolicies: getCurrentPluginPolicies(),
    getPluginCommandPolicies: getCurrentPluginPolicies,
    extraReadRoots: getCurrentExtraReadRoots(),
    getExtraReadRoots: getCurrentExtraReadRoots,
    getMode: () => manager._getEffectivePermissionMode(chat, member),
    getCwd: getCurrentCwd,
    getAllowedRoots: getCurrentAllowedRoots,
    onWaitingChange: (waiting, payload) => {
      if (!isActiveTurn()) return;
      const isWaiting = Boolean(waiting);
      const now = Date.now();
      rt.waitingForApproval = isWaiting;
      rt.lastProgressAt = now;
      if (isWaiting) {
        const rawLabel = payload?.summary || payload?.command || payload?.targetPath || payload?.toolName || "敏感操作";
        rt.lastActivity = `等待权限确认: ${String(rawLabel).replace(/\s+/g, " ").trim().slice(0, 120)}`;
        manager._refreshMemberProgress(chat, member);
      }
      manager._emit("member_progress", {
        chatId: chat.id,
        memberId: member.id,
        busy: true,
        status: member.status,
        waitingForApproval: isWaiting,
        lastActivity: rt.lastActivity || "",
        progress: rt.progress,
        workLog: rt.liveWorkLog || [],
        planSteps: rt.planSteps || [],
        usage: rt.liveUsage || member.lastUsage || null,
        updatedAt: now,
      });
    },
  });
  return { interactivePermission, onPermissionRequest };
}

export function applyModeChangeToPendingApprovals(manager, chat, cleanMode, previousMode) {
  if (!manager?.permissionGuard || previousMode === cleanMode) return null;
  return reconcilePendingApprovalsOnModeChange(manager.permissionGuard, chat.id, cleanMode);
}
