import os from "node:os";
import path from "node:path";
import { isReadOnlyShellCommand, normalizePermissionMode } from "../permission-guard.mjs";

export const DEFAULT_INTERACTIVE_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

const SHELL_TOOL_NAMES = new Set([
  "run_command", "bash", "shell", "exec", "command_execution", "terminal", "execute_command",
]);
const WRITE_TOOL_NAMES = new Set([
  "write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content",
  "delete_file", "remove_file", "move_file", "rename_file", "create_file", "patch_file",
  "apply_patch", "notebook_edit", "notebookedit", "write", "edit", "multiedit", "file_change",
]);
const CODEX_DECISION_APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
  "execCommandApproval", "applyPatchApproval",
]);
const CODEX_PERMISSIONS_APPROVAL_METHOD = "item/permissions/requestApproval";

let brokerSeq = 0;

function expandHome(rawPath) {
  const s = String(rawPath || "").trim();
  if (!s) return "";
  if (s === "~") return os.homedir();
  return s.startsWith("~/") ? path.join(os.homedir(), s.slice(2)) : s;
}

function normalizeShellToolAlias(toolName) {
  const lower = String(toolName || "").trim().toLowerCase();
  return SHELL_TOOL_NAMES.has(lower) ? "run_command" : lower;
}

function isMcpToolName(toolName) {
  const lower = String(toolName || "").trim().toLowerCase();
  return lower === "call_mcp_tool" || lower.startsWith("mcp_") || lower.startsWith("mcp__") || lower.includes(":mcp:");
}

function normalizeInteractiveCategory(toolName, command) {
  const lower = String(toolName || "").trim().toLowerCase();
  if (SHELL_TOOL_NAMES.has(lower) || (!lower && Boolean(command))) return "workspace_command";
  if (WRITE_TOOL_NAMES.has(lower)) return "workspace_write";
  return isMcpToolName(lower) ? "mcp_tool" : "cli_permission";
}

function escapeWildcardRegex(pattern, glob = false) {
  let escaped = String(pattern || "").replace(/[.+^${}()|[\]\\]/g, "\\$&");
  if (glob) {
    escaped = escaped.replace(/\*\*/g, "<<<DS>>>").replace(/\*/g, "[^/\\n]*").replace(/<<<DS>>>/g, ".*").replace(/\?/g, ".");
  } else {
    escaped = escaped.replace(/\*/g, ".*");
  }
  return new RegExp(`^${escaped}$`, "i");
}

function matchWildcardOrSubstr(value, pattern) {
  if (!value) return false;
  return pattern.includes("*") ? escapeWildcardRegex(pattern).test(value) : value.toLowerCase().includes(pattern.toLowerCase());
}

function matchInteractiveAllowRule(rule, ctx) {
  if (!rule?.category || String(rule.category).trim().toLowerCase() !== String(ctx.category || "").toLowerCase()) {
    return false;
  }
  if (rule.toolName) {
    const rt = normalizeShellToolAlias(rule.toolName);
    if (rt !== "*" && rt !== normalizeShellToolAlias(ctx.toolName)) return false;
  }
  if (rule.commandPrefix) {
    const cmd = String(ctx.command || "").trim().toLowerCase();
    const pref = String(rule.commandPrefix).trim().toLowerCase();
    if (!cmd || !(cmd === pref || cmd.startsWith(`${pref} `) || cmd.startsWith(`${pref}\t`))) return false;
  }
  if (rule.commandPattern && !matchWildcardOrSubstr(String(ctx.command || "").trim(), rule.commandPattern)) return false;
  if (rule.pathPrefix) {
    const resolved = ctx.targetPath ? path.resolve(expandHome(ctx.cwd || process.cwd()), expandHome(ctx.targetPath)) : "";
    if (!resolved) return false;
    const normPrefix = path.resolve(expandHome(rule.pathPrefix));
    if (rule.pathPrefix.includes("*") ? !escapeWildcardRegex(normPrefix, true).test(resolved) : !(resolved === normPrefix || resolved.startsWith(normPrefix + path.sep))) {
      return false;
    }
  }
  if (rule.pattern) {
    const haystack = [ctx.toolName, ctx.command, ctx.targetPath, ctx.category].filter(Boolean).join(" ");
    if (!matchWildcardOrSubstr(haystack, rule.pattern)) return false;
  }
  return true;
}

function findInteractiveAllowRule(permissionGuard, chatId, ctx) {
  const sessionRules = typeof permissionGuard?.getSessionRules === "function" ? permissionGuard.getSessionRules(chatId)?.allowRules || [] : [];
  const globalRules = typeof permissionGuard?.getGlobalRules === "function" ? permissionGuard.getGlobalRules()?.allowRules || [] : [];
  for (const rule of [...sessionRules, ...globalRules]) {
    if (matchInteractiveAllowRule(rule, ctx)) return { ...rule };
  }
  return null;
}

function buildInteractiveAskDetails({ category, toolName, requestReason, requestRiskLevel }) {
  const suffix = requestReason ? `：${requestReason}` : "";
  const highOverride = requestRiskLevel === "high" || requestRiskLevel === "critical" ? requestRiskLevel : "";
  const cleanTool = String(toolName || "").trim();
  if (category === "workspace_command") {
    return {
      riskLevel: highOverride || "medium",
      reason: `安全自动模式：命令需要你确认允许后才会在本地执行${suffix}`,
      suggestedRule: { scope: "session", category: "workspace_command", toolName: "run_command", label: "本会话允许工作区常规命令（高危操作仍会询问）" },
    };
  }
  if (category === "workspace_write") {
    return {
      riskLevel: highOverride || "low",
      reason: `安全自动模式：文件修改需要你确认允许后才会执行${suffix}`,
      suggestedRule: { scope: "session", category: "workspace_write", toolName: cleanTool || "write_file", label: "本会话允许工作区文件修改（工作区外仍会询问）" },
    };
  }
  if (category === "mcp_tool") {
    return {
      riskLevel: highOverride || "medium",
      reason: `安全自动模式：外部工具调用需要你确认允许后才会执行${suffix}`,
      suggestedRule: { scope: "session", category: "mcp_tool", toolName: cleanTool || "call_mcp_tool", label: `本会话允许工具 ${cleanTool || "MCP 工具"}` },
    };
  }
  return {
    riskLevel: highOverride || "medium",
    reason: `安全自动模式：该操作需要你确认允许后才会执行${suffix}`,
    suggestedRule: { scope: "session", category: "cli_permission", ...(cleanTool ? { toolName: cleanTool } : {}), label: cleanTool ? `本会话允许操作 ${cleanTool}` : "本会话允许同类操作" },
  };
}

/**
 * Evaluate an interactive permission request from an agent CLI against PermissionGuard.
 * Preserves explicit rules and guarantees remembered `workspace_command` rules never
 * bypass PermissionGuard's high-risk or outside-workspace checks.
 */
export function evaluateInteractivePermission({
  permissionGuard, chatId = "", memberId = "", memberLabel = "", memberRole = "",
  memberReviewMode = "", permissionProfile = "", cwd = process.cwd(), allowedRoots = [],
  protectedPaths = [], extraReadRoots = [], pluginCommandPolicies = [], mode = "safe_auto", request = {},
} = {}) {
  const normMode = normalizePermissionMode(mode, "safe_auto");
  const provider = String(request?.provider || "").trim();
  const toolName = String(request?.toolName || "").trim();
  const command = String(request?.command || "").trim();
  const targetPath = String(request?.targetPath || "").trim();
  const requestReason = String(request?.reason || "").trim();
  const requestRiskLevel = String(request?.riskLevel || "").trim().toLowerCase();
  const withProvider = (res) => (provider ? { ...res, provider } : res);

  if (!permissionGuard || typeof permissionGuard.evaluateAction !== "function") {
    const allow = normMode === "full_auto";
    return withProvider({
      action: allow ? "allow" : "deny", decision: allow ? "allow" : "deny",
      allowed: allow, denied: !allow, requiresApproval: false, mode: normMode,
      riskLevel: "medium", category: "cli_permission",
      reason: allow ? "全自动模式放行" : "权限守卫不可用",
      matchedRule: null, suggestedRule: null,
      summary: command || targetPath || toolName || "action", memberLabel, memberRole,
    });
  }

  const evalRes = permissionGuard.evaluateAction({
    chatId, memberId, memberRole, memberReviewMode, permissionProfile, cwd,
    allowedRoots, protectedPaths, extraReadRoots, pluginCommandPolicies, mode: normMode, toolName, command, targetPath,
  });
  if (evalRes.matchedRule) {
    const action = evalRes.allowed ? "allow" : "deny";
    return withProvider({ ...evalRes, action, decision: action });
  }
  if (normMode === "full_auto") {
    return withProvider({ ...evalRes, action: "allow", decision: "allow", allowed: true, denied: false, requiresApproval: false });
  }
  if (normMode === "readonly") {
    const action = evalRes.allowed ? "allow" : "deny";
    return withProvider({ ...evalRes, action, decision: action });
  }
  if (evalRes.requiresApproval) {
    return withProvider({ ...evalRes, action: "ask", decision: "ask", allowed: false, denied: false, requiresApproval: true });
  }
  if (!evalRes.allowed) {
    return withProvider({ ...evalRes, action: "deny", decision: "deny" });
  }

  const isPureReadOnly =
    evalRes.category === "read" ||
    evalRes.category === "readonly_command" ||
    (Boolean(command) && isReadOnlyShellCommand(command) && evalRes.category !== "outside_workspace");
  if (isPureReadOnly) {
    return withProvider({ ...evalRes, action: "allow", decision: "allow", allowed: true, denied: false, requiresApproval: false });
  }

  const category = normalizeInteractiveCategory(toolName, command);
  const effectiveTool = toolName || (command ? "run_command" : "");
  // Reconcile category-scoped rules (workspace_command / mcp_tool / cli_permission)
  // that PermissionGuard evaluates under its raw pre-return category ("command").
  const matchedInteractiveRule = findInteractiveAllowRule(permissionGuard, chatId, {
    category, toolName: effectiveTool, command, targetPath, cwd,
  });
  if (matchedInteractiveRule) {
    return withProvider({
      ...evalRes, action: "allow", decision: "allow", allowed: true, denied: false, requiresApproval: false,
      category, matchedRule: matchedInteractiveRule, suggestedRule: null,
      reason: `命中允许规则 (${matchedInteractiveRule.label || matchedInteractiveRule.raw || matchedInteractiveRule.id})`,
    });
  }

  const details = buildInteractiveAskDetails({ category, toolName: effectiveTool, requestReason, requestRiskLevel });
  return withProvider({
    ...evalRes, action: "ask", decision: "ask", allowed: false, denied: false, requiresApproval: true,
    category, riskLevel: details.riskLevel, reason: details.reason, suggestedRule: details.suggestedRule,
  });
}

export function cancelPendingApprovalById(permissionGuard, chatId, reqId, reason = "审批请求已取消") {
  if (!permissionGuard || !chatId || !reqId) return false;
  if (typeof permissionGuard.cancelApproval === "function") {
    try { return Boolean(permissionGuard.cancelApproval(chatId, reqId, reason)); } catch { return false; }
  }
  if (typeof permissionGuard.decideApproval !== "function") return false;
  try {
    permissionGuard.decideApproval(chatId, reqId, {
      decision: "deny", decidedBy: "system_cancel", reason: String(reason || "审批请求已取消"),
    });
    return true;
  } catch {
    return false;
  }
}

export function cancelMemberPendingApprovals(permissionGuard, chatId, memberId, reason = "成员任务已取消") {
  if (!permissionGuard || typeof permissionGuard.listPending !== "function" || !chatId || !memberId) return 0;
  let pendingList = [];
  try { pendingList = permissionGuard.listPending(chatId) || []; } catch { return 0; }
  const targetMemberId = String(memberId);
  let count = 0;
  for (const item of pendingList) {
    if (item && String(item.memberId || "") === targetMemberId && cancelPendingApprovalById(permissionGuard, chatId, item.id, reason)) {
      count += 1;
    }
  }
  return count;
}

export function reconcilePendingApprovalsOnModeChange(permissionGuard, chatId, newMode) {
  const mode = normalizePermissionMode(newMode, "");
  if (!permissionGuard || typeof permissionGuard.listPending !== "function" || !chatId || (mode !== "full_auto" && mode !== "readonly")) {
    return { mode, allowed: 0, denied: 0, total: 0 };
  }
  let pendingList = [];
  try { pendingList = permissionGuard.listPending(chatId) || []; } catch { return { mode, allowed: 0, denied: 0, total: 0 }; }

  let allowed = 0;
  let denied = 0;
  for (const item of pendingList) {
    if (!item?.id) continue;
    let decision = "allow_once";
    if (mode === "readonly") {
      const check = permissionGuard.evaluateAction({
        chatId, memberId: item.memberId || "", cwd: item.cwd || process.cwd(), mode: "readonly",
        toolName: item.toolName || "", command: item.command || "", targetPath: item.targetPath || "",
      });
      decision = check?.allowed ? "allow_once" : "deny";
    }
    try {
      permissionGuard.decideApproval(chatId, item.id, { decision, decidedBy: `mode_change:${mode}` });
      if (decision === "allow_once") allowed += 1;
      else denied += 1;
    } catch {
      // Ignore already settled/timed-out entries
    }
  }
  return { mode, allowed, denied, total: allowed + denied };
}

export function createMemberPermissionHandler({
  permissionGuard, chatId = "", memberId = "", memberLabel = "", memberRole = "",
  memberReviewMode = "", getMemberReviewMode = null, permissionProfile = "", getPermissionProfile = null,
  protectedPaths = [], getProtectedPaths = null, extraReadRoots = [], getExtraReadRoots = null,
  pluginCommandPolicies = [], getPluginCommandPolicies = null,
  getMode = () => "safe_auto", getCwd = () => process.cwd(), getAllowedRoots = () => [],
  timeoutMs = DEFAULT_INTERACTIVE_APPROVAL_TIMEOUT_MS, onWaitingChange = null,
} = {}) {
  const effTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 0 ? Number(timeoutMs) : DEFAULT_INTERACTIVE_APPROVAL_TIMEOUT_MS;
  const readDyn = (fn, val, fb) => (typeof fn === "function" ? fn() : typeof val === "function" ? val() : val ?? fb);
  let activeWaitCount = 0;
  const notifyWaiting = (waiting, payload) => {
    if (typeof onWaitingChange === "function") try { onWaitingChange(waiting, payload); } catch { /* ignore */ }
  };

  return async function onPermissionRequest(req = {}) {
    const mode = readDyn(getMode, null, "safe_auto");
    const cwd = readDyn(getCwd, null, process.cwd());
    const allowedRoots = readDyn(getAllowedRoots, null, []);
    const evalRes = evaluateInteractivePermission({
      permissionGuard, chatId, memberId, memberLabel, memberRole, cwd, allowedRoots, mode, request: req,
      memberReviewMode: readDyn(getMemberReviewMode, memberReviewMode, ""),
      permissionProfile: readDyn(getPermissionProfile, permissionProfile, ""),
      protectedPaths: readDyn(getProtectedPaths, protectedPaths, []),
      extraReadRoots: readDyn(getExtraReadRoots, extraReadRoots, []),
      pluginCommandPolicies: readDyn(getPluginCommandPolicies, pluginCommandPolicies, []),
    });

    if (evalRes.action === "allow") {
      return { allowed: true, decision: evalRes.matchedRule ? "allow_rule" : "allow", reason: evalRes.reason || "", timedOut: false, cancelled: false };
    }
    if (evalRes.action === "deny") {
      return { allowed: false, decision: "deny", reason: evalRes.reason || "当前权限模式已拒绝该操作", timedOut: false, cancelled: false };
    }
    if (req?.signal?.aborted) {
      return { allowed: false, decision: "deny", reason: String(req.signal.reason || "审批请求已取消"), timedOut: false, cancelled: true };
    }

    const reqId = `perm_br_${Date.now()}_${++brokerSeq}`;
    const approvalProvider = String(req?.provider || evalRes.provider || "").trim();
    const approvalPayload = {
      id: reqId, chatId, memberId, memberLabel, memberRole, mode: evalRes.mode,
      ...(approvalProvider ? { provider: approvalProvider } : {}),
      toolName: String(req?.toolName || "").trim(), command: String(req?.command || "").trim(),
      targetPath: String(req?.targetPath || "").trim(), cwd, riskLevel: evalRes.riskLevel,
      category: evalRes.category, reason: evalRes.reason,
      summary: String(req?.summary || evalRes.summary || "").trim(),
      suggestedRule: evalRes.suggestedRule ? { ...evalRes.suggestedRule } : null,
    };
    const onAbort = () => cancelPendingApprovalById(permissionGuard, chatId, reqId, String(req.signal?.reason || "审批等待已取消"));

    activeWaitCount += 1;
    notifyWaiting(true, { ...approvalPayload });
    req?.signal?.addEventListener?.("abort", onAbort, { once: true });
    try {
      const res = await permissionGuard.requestApproval(approvalPayload, { timeoutMs: effTimeoutMs });
      const cancelled = Boolean(res?.cancelled || res?.decidedBy === "system_cancel" || req?.signal?.aborted);
      const allowed = Boolean(res?.allowed && !cancelled);
      return {
        allowed,
        decision: String(res?.decision || "deny"),
        reason: String(res?.reason || (cancelled ? String(req?.signal?.reason || "审批等待已取消") : allowed ? "" : "用户已拒绝该操作")),
        timedOut: Boolean(res?.timedOut),
        cancelled,
      };
    } finally {
      req?.signal?.removeEventListener?.("abort", onAbort);
      activeWaitCount = Math.max(0, activeWaitCount - 1);
      if (activeWaitCount === 0) notifyWaiting(false, null);
    }
  };
}

// ==================== Shared Runtime Turn Approval Wait Helpers ====================

export function beginTurnApprovalWait(pending, abortCtrl) {
  if (!pending) return;
  if (!pending.approvalAborts) pending.approvalAborts = new Set();
  if (abortCtrl) pending.approvalAborts.add(abortCtrl);
  pending.approvalWaitCount = (pending.approvalWaitCount || 0) + 1;
  if (pending.approvalWaitCount !== 1) return;
  if (pending.remainingTimeoutMs > 0 && pending.timerArmedAt > 0) {
    pending.remainingTimeoutMs = Math.max(1, pending.remainingTimeoutMs - Math.max(0, Date.now() - pending.timerArmedAt));
  }
  if (pending.timer) { clearTimeout(pending.timer); pending.timer = null; }
  if (pending.idleTimer) { clearTimeout(pending.idleTimer); pending.idleTimer = null; }
  pending.timerArmedAt = 0;
  pending.waitingForApproval = true;
}

export function endTurnApprovalWait(pending, abortCtrl, { isActive = () => false, onResumeTimers = null } = {}) {
  if (!pending) return;
  if (abortCtrl && pending.approvalAborts) pending.approvalAborts.delete(abortCtrl);
  pending.approvalWaitCount = Math.max(0, (pending.approvalWaitCount || 1) - 1);
  if (pending.approvalWaitCount === 0) {
    pending.waitingForApproval = false;
    if (isActive()) onResumeTimers?.();
  }
}

export function cancelTurnApprovalWaits(pending, reason = "Turn aborted") {
  if (!pending) return;
  const ctrls = pending.approvalAborts ? [...pending.approvalAborts] : [];
  pending.approvalAborts?.clear();
  pending.approvalWaitCount = 0;
  pending.waitingForApproval = false;
  for (const ctrl of ctrls) {
    try { if (!ctrl.signal.aborted) ctrl.abort(reason); } catch { /* ignore */ }
  }
}

// ==================== Codex App-Server Approval Protocol Helpers ====================

export function resolveCodexApprovalPolicy({ permissionMode = "", permissionProfile = "", onPermissionRequest = null } = {}) {
  const norm = String(permissionMode || "").trim().toLowerCase();
  const isPeer = String(permissionProfile || "").trim().toLowerCase() === "peer_review" && ["readonly", "read-only", "plan"].includes(norm);
  const isSafeAuto = ["safe_auto", "workspace-write", "accept-edits", "acceptedits"].includes(norm);
  return typeof onPermissionRequest === "function" && (isSafeAuto || isPeer) ? "on-request" : "never";
}

function unwrapShellCommandArray(cmd) {
  if (typeof cmd === "string") return cmd.trim();
  if (!Array.isArray(cmd)) return "";
  const parts = cmd.map((c) => String(c ?? "")).filter(Boolean);
  if (parts.length === 3 && /^(?:\/[\w./-]*\/)?(?:ba|z|da|k|fi)?sh$/i.test(parts[0]) && /^-l?c$/.test(parts[1])) {
    return parts[2].trim();
  }
  return parts.join(" ").trim();
}

function extractFirstCodexFilePath(params) {
  if (!params || typeof params !== "object") return "";
  const direct = params.filePath || params.file_path || params.path || params.grantRoot || "";
  if (direct) return String(direct).trim();
  if (Array.isArray(params.changes) && params.changes[0]?.path) return String(params.changes[0].path).trim();
  const mapObj = params.changes && typeof params.changes === "object" ? params.changes : params.fileChanges;
  if (mapObj && typeof mapObj === "object") {
    const firstKey = Object.keys(mapObj)[0];
    if (firstKey) return String(firstKey).trim();
  }
  const fsPerm = params.permissions?.fileSystem;
  const fsPath = (Array.isArray(fsPerm?.write) && fsPerm.write[0]) || (Array.isArray(fsPerm?.read) && fsPerm.read[0]) || "";
  return fsPath ? String(fsPath).trim() : "";
}

export function parseCodexApprovalRequest(msg) {
  const method = String(msg?.method || "").trim();
  const params = msg?.params && typeof msg.params === "object" ? msg.params : {};
  const base = { method, cwd: String(params.cwd || "").trim(), reason: String(params.reason || "").trim(), params };
  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
    return { ...base, toolName: "run_command", command: unwrapShellCommandArray(params.command ?? params.cmd ?? ""), targetPath: "" };
  }
  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
    return { ...base, toolName: method === "applyPatchApproval" ? "apply_patch" : "edit_file", command: "", targetPath: extractFirstCodexFilePath(params) };
  }
  if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) {
    return {
      ...base, toolName: "request_permissions", command: "", targetPath: extractFirstCodexFilePath(params),
      permissions: params.permissions && typeof params.permissions === "object" ? params.permissions : {},
    };
  }
  return null;
}

export function buildCodexApprovalResponse(method, allowed, params = {}, decision = "") {
  if (method === CODEX_PERMISSIONS_APPROVAL_METHOD) {
    if (!allowed) return { permissions: {}, scope: "turn" };
    return {
      permissions: params?.permissions && typeof params.permissions === "object" ? params.permissions : {},
      scope: params?.scope === "session" || decision === "allow_session" ? "session" : "turn",
    };
  }
  return { decision: allowed ? "accept" : "decline" };
}

export function handleCodexServerRequest({
  msg, isReadonly = false, writeMessage, getPendingTurn, onPermissionRequest = null, emitProgress = null, resumeTimers = null,
} = {}) {
  const { id, method } = msg || {};
  const isPermMethod = method === CODEX_PERMISSIONS_APPROVAL_METHOD;
  if (!CODEX_DECISION_APPROVAL_METHODS.has(method) && !isPermMethod) {
    try { writeMessage?.({ id, error: { code: -32601, message: `Unsupported client server-request method: ${method}` } }); } catch { /* ignore */ }
    return;
  }
  const pending = typeof getPendingTurn === "function" ? getPendingTurn() : null;
  const handler = typeof pending?.onPermissionRequest === "function" ? pending.onPermissionRequest : typeof onPermissionRequest === "function" ? onPermissionRequest : null;
  if (!handler) {
    const result = isPermMethod ? { permissions: {}, scope: "turn" } : { decision: isReadonly ? "decline" : "accept" };
    try { writeMessage?.({ id, result }); } catch { /* ignore */ }
    return;
  }

  const parsed = parseCodexApprovalRequest(msg);
  const abortCtrl = new AbortController();
  beginTurnApprovalWait(pending, abortCtrl);
  emitProgress?.(pending, {
    waitingForApproval: true, summary: "等待权限审批...", state: "WAITING_APPROVAL", stepType: "permission_request", toolName: parsed.toolName,
    approvalRequest: { method: parsed.method, toolName: parsed.toolName, command: parsed.command, targetPath: parsed.targetPath, reason: parsed.reason },
  });

  Promise.resolve()
    .then(() => handler({
      toolName: parsed.toolName, command: parsed.command, targetPath: parsed.targetPath, cwd: parsed.cwd, reason: parsed.reason,
      ...(parsed.permissions ? { permissions: parsed.permissions } : {}), signal: abortCtrl.signal,
    }))
    .catch((err) => ({ allowed: false, decision: "deny", reason: err?.message || "权限审批失败" }))
    .then((res) => {
      const allowed = Boolean(res?.allowed && !abortCtrl.signal.aborted);
      if (!abortCtrl.signal.aborted) {
        try { writeMessage?.({ id, result: buildCodexApprovalResponse(method, allowed, parsed.params, res?.decision || "") }); } catch { /* ignore */ }
      }
      return allowed;
    })
    .then((allowed) => {
      const stillActive = () => Boolean(pending && getPendingTurn?.() === pending && !abortCtrl.signal.aborted);
      endTurnApprovalWait(pending, abortCtrl, { isActive: stillActive, onResumeTimers: () => resumeTimers?.(pending) });
      if (stillActive()) {
        emitProgress?.(pending, {
          waitingForApproval: false, summary: allowed ? "权限已允许，继续执行..." : "权限已拒绝",
          state: "ACTIVE", stepType: "permission_request", toolName: parsed.toolName,
        });
      }
    });
}
