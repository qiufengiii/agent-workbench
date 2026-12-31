import { beginTurnApprovalWait, endTurnApprovalWait } from "./permission-broker.mjs";

export function mapClaudeToolName(name) {
  const n = String(name || "").trim();
  const lower = n.toLowerCase();
  if (lower === "bash") return "run_command";
  if (lower === "read") return "read_file";
  if (lower === "write") return "write_file";
  if (lower === "edit" || lower === "multiedit") return "edit_file";
  if (lower === "grep" || lower === "glob") return "grep_search";
  if (lower === "ls") return "list_dir";
  return n || "tool";
}

export function mapClaudeToolParams(name, input = {}) {
  const inp = input && typeof input === "object" ? input : {};
  const mapped = mapClaudeToolName(name);
  if (mapped === "run_command") {
    return { ...inp, CommandLine: inp.command ?? inp.CommandLine ?? "" };
  }
  if (mapped === "read_file" || mapped === "write_file" || mapped === "edit_file") {
    return {
      ...inp,
      Path: inp.file_path ?? inp.path ?? inp.Path ?? "",
      Target: inp.old_string ?? inp.Target ?? "",
      Replacement: inp.new_string ?? inp.Replacement ?? "",
      Content: inp.content ?? inp.Content ?? "",
    };
  }
  if (mapped === "grep_search") {
    return { ...inp, Pattern: inp.pattern ?? inp.query ?? "", SearchPath: inp.path ?? "" };
  }
  return inp;
}

export function hasClaudePermissionPromptToolArg(args = []) {
  if (!Array.isArray(args)) return false;
  for (let i = 0; i < args.length; i++) {
    const tok = String(args[i] || "").trim();
    if (tok === "--permission-prompt-tool" || tok.startsWith("--permission-prompt-tool=")) {
      return true;
    }
  }
  return false;
}

export function mapPermissionModeForClaude(permissionMode = "", { permissionProfile = "", interactive = false } = {}) {
  const norm = String(permissionMode || "").trim().toLowerCase();
  const prof = String(permissionProfile || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "plan") {
    return prof === "peer_review" && interactive ? "default" : "plan";
  }
  if (norm === "safe_auto" || norm === "acceptedits" || norm === "accept-edits") return "acceptEdits";
  if (norm === "full_auto" || norm === "bypass" || norm === "bypasspermissions") return "bypassPermissions";
  if (norm === "auto" || norm === "manual") return norm;
  if (norm === "dontask") return "dontAsk";
  return "";
}

function isFullAutoClaudeMode(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  return norm === "full_auto" || norm === "bypass" || norm === "bypasspermissions";
}

export function shouldAttachClaudePermissionPromptTool({
  interactivePermission = false,
  onPermissionRequest = null,
  permissionMode = "",
  extraArgs = [],
} = {}) {
  if (!interactivePermission && typeof onPermissionRequest !== "function") return false;
  if (isFullAutoClaudeMode(permissionMode)) return false;
  if (hasClaudePermissionPromptToolArg(extraArgs)) return false;
  return true;
}

export function appendClaudePermissionPromptArg(args, options = {}) {
  if (!Array.isArray(args)) return args;
  if (shouldAttachClaudePermissionPromptTool(options)) {
    args.push("--permission-prompt-tool", "stdio");
  }
  return args;
}

/**
 * Build CLI arguments for persistent Claude Code streaming session.
 */
export function buildClaudePersistentArgs({
  model = "",
  effort = "",
  permissionMode = "",
  permissionProfile = "",
  resumeId = "",
  addDirs = [],
  extraArgs = [],
  interactivePermission = false,
  onPermissionRequest = null,
} = {}) {
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
  ];
  const cleanResume = String(resumeId || "").trim();
  if (cleanResume) args.push("--resume", cleanResume);
  const cleanModel = String(model || "").trim();
  if (cleanModel) args.push("--model", cleanModel);
  const cleanEffort = String(effort || "").trim().toLowerCase();
  const validEfforts = new Set(["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  if (cleanEffort && validEfforts.has(cleanEffort)) args.push("--effort", cleanEffort);
  const attachPromptTool = shouldAttachClaudePermissionPromptTool({ interactivePermission, onPermissionRequest, permissionMode, extraArgs });
  const hasStdioPromptTool = attachPromptTool || (Array.isArray(extraArgs) && extraArgs.some((a, i, arr) => {
    const tok = String(a || "").trim();
    return tok === "--permission-prompt-tool=stdio" || (tok === "--permission-prompt-tool" && String(arr[i + 1] || "").trim() === "stdio");
  }));
  const claudePerm = mapPermissionModeForClaude(permissionMode, { permissionProfile, interactive: hasStdioPromptTool });
  if (claudePerm) args.push("--permission-mode", claudePerm);
  if (Array.isArray(addDirs) && addDirs.length > 0) {
    const seen = new Set();
    for (const rawDir of addDirs) {
      const cleanDir = String(rawDir || "").trim();
      if (!cleanDir || seen.has(cleanDir)) continue;
      seen.add(cleanDir);
      args.push("--add-dir", cleanDir);
    }
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs.map((a) => String(a)));
  }
  appendClaudePermissionPromptArg(args, { interactivePermission, onPermissionRequest, permissionMode, extraArgs });
  return args;
}

export function parseClaudeControlRequest(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (String(obj.type || "").trim() !== "control_request") return null;
  const requestId = String(obj.request_id || "").trim();
  const req = obj.request && typeof obj.request === "object" ? obj.request : null;
  if (!requestId || !req) return null;
  if (String(req.subtype || "").trim() !== "can_use_tool") return null;

  const rawToolName = String(req.tool_name || "").trim();
  const input = req.input && typeof req.input === "object" ? req.input : {};
  const mappedToolName = mapClaudeToolName(rawToolName);
  const mappedParams = mapClaudeToolParams(rawToolName, input);
  const command = String(mappedParams.CommandLine || input.command || "").trim();
  const targetPath = String(mappedParams.Path || input.file_path || input.path || req.blocked_path || "").trim();
  const reason = String(req.decision_reason || req.reason || "").trim();

  return {
    requestId,
    rawToolName,
    toolName: mappedToolName,
    input,
    command,
    targetPath,
    reason,
    permissionSuggestions: req.permission_suggestions || null,
  };
}

export function buildClaudeControlResponse({ requestId, allowed, input = {}, reason = "" } = {}) {
  return {
    type: "control_response",
    response: {
      subtype: "success",
      request_id: String(requestId || ""),
      response: allowed
        ? {
            behavior: "allow",
            updatedInput: input && typeof input === "object" ? input : {},
          }
        : {
            behavior: "deny",
            message: String(reason || "用户已拒绝该操作"),
          },
    },
  };
}

export function handleClaudeControlRequest({
  obj,
  getPendingTurn,
  onPermissionRequest = null,
  writeObject,
  emitProgress = null,
  resumeTimers = null,
} = {}) {
  if (!obj || typeof obj !== "object" || String(obj.type || "").trim() !== "control_request") {
    return false;
  }

  const parsed = parseClaudeControlRequest(obj);
  if (!parsed) {
    const requestId = String(obj.request_id || "").trim();
    const subtype = String(obj.request?.subtype || "unknown").trim();
    if (requestId) {
      try {
        writeObject?.({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: requestId,
            error: `Unsupported control_request subtype: ${subtype}`,
          },
        });
      } catch {
        // Ignore write errors
      }
    }
    return true;
  }

  const pending = typeof getPendingTurn === "function" ? getPendingTurn() : null;
  const handler = typeof pending?.onPermissionRequest === "function"
    ? pending.onPermissionRequest
    : typeof onPermissionRequest === "function"
      ? onPermissionRequest
      : null;

  if (!handler) {
    try {
      writeObject?.(
        buildClaudeControlResponse({
          requestId: parsed.requestId,
          allowed: false,
          reason: "未配置交互式权限审批处理器",
        }),
      );
    } catch {
      // Ignore write errors
    }
    return true;
  }

  const abortCtrl = new AbortController();
  beginTurnApprovalWait(pending, abortCtrl);
  emitProgress?.(pending, {
    waitingForApproval: true,
    summary: "等待权限审批...",
    state: "WAITING_APPROVAL",
    stepType: "permission_request",
    toolName: parsed.toolName,
    approvalRequest: {
      requestId: parsed.requestId,
      rawToolName: parsed.rawToolName,
      toolName: parsed.toolName,
      command: parsed.command,
      targetPath: parsed.targetPath,
      reason: parsed.reason,
    },
  });

  Promise.resolve()
    .then(() =>
      handler({
        toolName: parsed.toolName,
        rawToolName: parsed.rawToolName,
        command: parsed.command,
        targetPath: parsed.targetPath,
        reason: parsed.reason,
        input: parsed.input,
        permissionSuggestions: parsed.permissionSuggestions,
        signal: abortCtrl.signal,
      }),
    )
    .catch((err) => ({ allowed: false, decision: "deny", reason: err?.message || "权限审批失败" }))
    .then((res) => {
      const allowed = Boolean(res?.allowed && !abortCtrl.signal.aborted);
      if (!abortCtrl.signal.aborted) {
        try {
          writeObject?.(
            buildClaudeControlResponse({
              requestId: parsed.requestId,
              allowed,
              input: res?.updatedInput ?? parsed.input,
              reason:
                res?.reason ||
                (res?.timedOut ? "权限审批超时，已自动拒绝" : "用户已拒绝该操作"),
            }),
          );
        } catch {
          // Ignore write errors if child exited during approval wait
        }
      }
      return allowed;
    })
    .then((allowed) => {
      const stillActive = () => Boolean(pending && getPendingTurn?.() === pending && !abortCtrl.signal.aborted);
      endTurnApprovalWait(pending, abortCtrl, {
        isActive: stillActive,
        onResumeTimers: () => resumeTimers?.(pending),
      });
      if (stillActive()) {
        emitProgress?.(pending, {
          waitingForApproval: false,
          summary: allowed ? "权限已允许，继续执行..." : "权限已拒绝",
          state: "ACTIVE",
          stepType: "permission_request",
          toolName: parsed.toolName,
        });
      }
    });

  return true;
}
