import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  buildToolWorkLogEntry,
  extractTurnUsage,
  hasEffectiveUsageTokens,
  resolveContextWindowMax,
} from "../agy-pool.mjs";
import { StreamDeltaAccumulator, extractCodexStreamDelta } from "./stream-delta-parser.mjs";
import { cancelTurnApprovalWaits, handleCodexServerRequest, resolveCodexApprovalPolicy } from "./permission-broker.mjs";

const MAX_WORKLOG_ENTRIES = 48;

const VALID_EFFORT_SET = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

const CODEX_DIRTY_ENV_KEYS = new Set([
  "CODEX_SESSION_ID",
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID",
  "CODEX_APP_TOOLS_PIPE_PATH",
  "CODEX_MCP_PARENT_BINDING",
  "CODEX_MCP_PARENT_PID",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_SANDBOX",
  "CODEX_SHELL",
  "CODEX_CI",
  "CODEX_VERSION",
  "CODEX_APP_RUNTIME_CLI_PATH",
  "CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY",
  "CODEX_TECTONIC_PATH",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_MANAGED_BY_BUN",
  "BROWSER_USE_ACCESS_PIPE_PATH",
]);

const CODEX_DIRTY_ENV_PREFIXES = [
  "CODEX_APP_",
  "CODEX_MCP_",
  "CODEX_SANDBOX_",
  "CODEX_TASK_",
  "CODEX_SESSION_",
  "CODEX_THREAD_",
  "CODEX_TOOL_",
];

const CODEX_PRESERVED_ENV_KEYS = new Set(["CODEX_HOME"]);

const CODEX_TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "commandExecution",
  "file_change",
  "fileChange",
  "mcp_tool_call",
  "mcpToolCall",
  "web_search",
  "webSearch",
  "function_call",
  "custom_tool_call",
  "local_shell_call",
]);

function normalizeEffort(effort) {
  const e = String(effort || "").trim().toLowerCase();
  return VALID_EFFORT_SET.has(e) ? e : "";
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function mapPermissionModeForCodex(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "read-only" || norm === "plan") return "read-only";
  if (norm === "safe_auto" || norm === "workspace-write" || norm === "accept-edits" || norm === "acceptedits") {
    return "workspace-write";
  }
  if (norm === "full_auto" || norm === "danger-full-access" || norm === "bypass" || norm === "bypasspermissions") {
    return "danger-full-access";
  }
  return "";
}

function isDirtyCodexInheritedEnvKey(key) {
  const k = String(key || "").trim();
  if (!k || CODEX_PRESERVED_ENV_KEYS.has(k)) return false;
  if (CODEX_DIRTY_ENV_KEYS.has(k)) return true;
  return CODEX_DIRTY_ENV_PREFIXES.some((prefix) => k.startsWith(prefix));
}

export function sanitizeCodexSpawnEnv(baseEnv = process.env, overrideEnv = null) {
  const result = { ...(baseEnv && typeof baseEnv === "object" ? baseEnv : {}) };
  for (const key of Object.keys(result)) {
    if (isDirtyCodexInheritedEnvKey(key)) {
      delete result[key];
    }
  }
  if (overrideEnv && typeof overrideEnv === "object") {
    for (const [k, v] of Object.entries(overrideEnv)) {
      if (v === undefined) continue;
      result[k] = v;
    }
  }
  return result;
}

function hasCodexApprovalPolicyOverride(extras = []) {
  for (let i = 0; i < extras.length; i++) {
    const token = String(extras[i] || "").trim();
    if (!token) continue;
    if (token === "-a" || token === "--ask-for-approval" || token.startsWith("--ask-for-approval=")) {
      return true;
    }
    if ((token === "-c" || token === "--config") && i + 1 < extras.length) {
      const next = String(extras[i + 1] || "").trim();
      if (/^approval_policy\s*=/.test(next)) return true;
    }
    if (/^(?:-c|--config)=approval_policy\s*=/.test(token)) {
      return true;
    }
  }
  return false;
}

export function buildCodexAppServerArgs({ extraArgs = [] } = {}) {
  const args = ["app-server", "--stdio"];
  if (Array.isArray(extraArgs)) {
    // Forward only safe -c/--config/--enable/--disable flags supported by `codex app-server`
    for (let i = 0; i < extraArgs.length; i++) {
      const tok = String(extraArgs[i] || "").trim();
      if (!tok) continue;
      if (tok === "-c" || tok === "--config" || tok === "--enable" || tok === "--disable") {
        if (i + 1 < extraArgs.length) {
          args.push(tok, String(extraArgs[i + 1]));
          i++;
        }
      } else if (
        tok.startsWith("-c=") ||
        tok.startsWith("--config=") ||
        tok.startsWith("--enable=") ||
        tok.startsWith("--disable=")
      ) {
        args.push(tok);
      }
    }
  }
  return args;
}

export function buildCodexExecArgs({
  cwd = "",
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  skipGitRepoCheck = true,
  extraArgs = [],
} = {}) {
  const cleanResume = String(resumeId || "").trim();
  const cleanModel = String(model || "").trim();
  const cleanEffort = normalizeEffort(effort);
  const codexSandbox = mapPermissionModeForCodex(permissionMode);
  const extras = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a)) : [];
  const args = cleanResume ? ["exec", "resume", "--json"] : ["exec", "--json"];

  if (skipGitRepoCheck && !extras.includes("--skip-git-repo-check")) {
    args.push("--skip-git-repo-check");
  }
  if (!cleanResume && cwd) {
    args.push("-C", String(cwd));
  }
  if (cleanModel) {
    args.push("--model", cleanModel);
  }
  if (codexSandbox === "danger-full-access") {
    if (!extras.includes("--dangerously-bypass-approvals-and-sandbox")) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
  } else if (!cleanResume && codexSandbox) {
    args.push("--sandbox", codexSandbox);
    if (!hasCodexApprovalPolicyOverride(extras)) {
      args.push("-c", 'approval_policy="never"');
    }
  } else if (cleanResume && codexSandbox) {
    args.push("-c", `sandbox_mode="${codexSandbox}"`);
  }
  if (cleanEffort && cleanEffort !== "none") {
    args.push("-c", `model_reasoning_effort="${cleanEffort}"`);
  }
  if (extras.length > 0) {
    args.push(...extras);
  }
  if (cleanResume) {
    args.push(cleanResume);
  }
  args.push("-");
  return args;
}

function upsertWorkLog(workLog, entry) {
  let idx = -1;
  for (let i = workLog.length - 1; i >= 0; i--) {
    if (workLog[i].id === entry.id) {
      idx = i;
      break;
    }
  }
  if (idx >= 0) {
    workLog[idx] = { ...workLog[idx], ...entry };
  } else {
    workLog.push(entry);
    if (workLog.length > MAX_WORKLOG_ENTRIES) {
      workLog.splice(0, workLog.length - MAX_WORKLOG_ENTRIES);
    }
  }
}

function extractTextContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object") {
        if (typeof part.text === "string") return part.text;
        if (typeof part.content === "string") return part.content;
        if (typeof part.summary === "string") return part.summary;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function hasPositiveCodexContextTokens(usage) {
  if (!usage || typeof usage !== "object") return false;
  return (
    toPositiveInt(usage.input_tokens ?? usage.inputTokens ?? usage.prompt_tokens) > 0 ||
    toPositiveInt(usage.total_tokens ?? usage.totalTokens) > 0
  );
}

function killChildProcess(child, forceDelayMs = 1500) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore
  }
  const t = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // Ignore
    }
  }, forceDelayMs);
  t.unref?.();
}

function normalizeTransportMode(mode) {
  const m = String(mode || "auto").trim().toLowerCase();
  if (m === "app-server" || m === "exec" || m === "auto") return m;
  return "auto";
}

function makeAbortError(reason = "Turn aborted by caller") {
  const err = new Error(String(reason || "Turn aborted by caller"));
  err.code = "TURN_ABORTED";
  err.aborted = true;
  return err;
}

/**
 * Persistent & fallback-capable Codex CLI streaming session.
 *
 * - Prefers `codex app-server --stdio` JSON-RPC persistent session (single process
 *   supporting multi-turn & multi-thread reuse with native token-by-token delta streaming).
 * - In `transportMode: 'auto'` (default), seamlessly downgrades to `codex exec --json` /
 *   `codex exec resume --json` with prefix-diff textDelta emission if app-server is
 *   unavailable or fails handshake.
 *
 * Duck-type aligned with AgyStreamSession and ClaudeStreamSession.
 */
export class CodexStreamSession {
  constructor({
    codexBin = "",
    bin = "",
    cwd = process.cwd(),
    env = null,
    model = "",
    effort = "",
    permissionMode = "",
    permissionProfile = "",
    resumeId = "",
    skipGitRepoCheck = true,
    contextWindowMax = 0,
    extraArgs = [],
    transportMode = "auto",
    initTimeoutMs = 15000,
    rpcTimeoutMs = 15000,
    onConversationId = null,
    onPermissionRequest = null,
    spawnFn = spawn,
    clientInfo = null,
  } = {}) {
    this.provider = "codex";
    this.codexBin = String(bin || codexBin || "codex").trim() || "codex";
    this.cwd = cwd || process.cwd();
    this.env = env;
    this.model = String(model || "").trim();
    this.effort = normalizeEffort(effort);
    this.permissionMode = String(permissionMode || "").trim();
    this.permissionProfile = String(permissionProfile || "").trim().toLowerCase();
    this._resumeId = String(resumeId || "").trim();
    this.skipGitRepoCheck = Boolean(skipGitRepoCheck);
    this.contextWindowMax = toPositiveInt(contextWindowMax);
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a)) : [];
    this.transportMode = normalizeTransportMode(transportMode);
    this.initTimeoutMs = Math.max(100, Number(initTimeoutMs) || 15000);
    this.rpcTimeoutMs = Math.max(100, Number(rpcTimeoutMs) || 15000);
    this._onConversationId = typeof onConversationId === "function" ? onConversationId : null;
    this._onPermissionRequest = typeof onPermissionRequest === "function" ? onPermissionRequest : null;
    this._spawnFn = typeof spawnFn === "function" ? spawnFn : spawn;
    this.clientInfo =
      clientInfo && typeof clientInfo === "object"
        ? { name: String(clientInfo.name || "agent-workbench"), version: String(clientInfo.version || "0.1.0") }
        : { name: "agent-workbench", version: "0.1.0" };

    this.child = null;
    this._execChild = null;
    this.alive = false;
    this.ready = false;
    this.used = false;
    this.conversationId = this._resumeId;
    this.turnCount = 0;
    this.activeTransport = "";
    this.fallbackReason = "";
    this.supportsPersistent = this.transportMode !== "exec";

    this._buf = "";
    this._stdoutDecoder = new StringDecoder("utf8");
    this._stderrDecoder = new StringDecoder("utf8");
    this._stderr = "";
    this._nextRpcId = 1;
    this._pendingRpc = new Map();
    this._loadedThreadIds = new Set();
    this._pendingTurn = null; this._startingTurn = 0;
    this._closedByCaller = false;
    this._closing = false;
    this._killTimer = null;
    this._forceTimer = null;

    this._exitResolve = null;
    this._exitPromise = new Promise((resolve) => {
      this._exitResolve = resolve;
    });

    this.readyPromise = this._start();
    // Prevent unhandled rejection if a pre-warmed standby fails before anyone claims it
    this.readyPromise.catch(() => {});
  }

  get hasPendingTurn() {
    return Boolean(this._pendingTurn || this._startingTurn);
  }

  _notifyConversationId(rawId) {
    const next = String(rawId || "").trim();
    if (!next) return;
    const changed = next !== this.conversationId;
    this.conversationId = next;
    if (!changed) return;
    if (this._onConversationId) {
      try {
        this._onConversationId(next);
      } catch {
        // Ignore listener error
      }
    }
    if (this._pendingTurn?.onConversationId) {
      try {
        this._pendingTurn.onConversationId(next);
      } catch {
        // Ignore listener error
      }
    }
  }

  _start() {
    if (this.transportMode === "exec") {
      this.activeTransport = "exec";
      this.supportsPersistent = false;
      this.alive = true;
      this.ready = true;
      return Promise.resolve(this);
    }

    return this._startAppServer().catch((err) => {
      if (this.transportMode === "auto" && !this._closedByCaller) {
        this._downgradeToExec(err?.message || String(err));
        return this;
      }
      this.alive = false;
      this.ready = false;
      this.supportsPersistent = false;
      this._exitResolve?.();
      throw err;
    });
  }

  _downgradeToExec(reason) {
    this._cleanupAppServerChild();
    this.activeTransport = "exec";
    this.supportsPersistent = false;
    this.fallbackReason = String(reason || "codex app-server unavailable");
    this.alive = !this._closedByCaller;
    this.ready = !this._closedByCaller;
  }

  _cleanupAppServerChild() {
    this._clearCloseTimers();
    for (const [id, req] of this._pendingRpc) {
      clearTimeout(req.timer);
      this._pendingRpc.delete(id);
    }
    this._loadedThreadIds.clear();
    const child = this.child;
    this.child = null;
    this._buf = "";
    this._stdoutDecoder = new StringDecoder("utf8");
    this._stderrDecoder = new StringDecoder("utf8");
    if (child && child.exitCode === null) {
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // Ignore
      }
      killChildProcess(child, 800);
    }
  }

  _writeRpcMessage(msg) {
    if (!this.child?.stdin?.writable) {
      throw new Error("codex app-server stdin is not writable");
    }
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  _sendRpcRequest(method, params, timeoutMs = this.rpcTimeoutMs) {
    const id = this._nextRpcId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this._pendingRpc.has(id)) {
            this._pendingRpc.delete(id);
            const err = new Error(`codex app-server RPC '${method}' timed out after ${timeoutMs}ms`);
            err.timedOut = true;
            err.rpcMethod = method;
            reject(err);
          }
        }, timeoutMs);
        timer.unref?.();
      }
      this._pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        this._writeRpcMessage({ id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this._pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  _sendRpcNotification(method, params = undefined) {
    const payload = params !== undefined ? { method, params } : { method };
    this._writeRpcMessage(payload);
  }

  _handleServerRequest(msg) {
    handleCodexServerRequest({
      msg,
      isReadonly: mapPermissionModeForCodex(this.permissionMode) === "read-only",
      writeMessage: (payload) => this._writeRpcMessage(payload),
      getPendingTurn: () => this._pendingTurn,
      onPermissionRequest: this._onPermissionRequest,
      emitProgress: (pending, fields) => this._emitProgress(pending, fields),
      resumeTimers: (pending) => { pending.armTurnTimer?.(); pending.resetIdleTimer?.(); },
    });
  }

  _startAppServer() {
    const args = buildCodexAppServerArgs({ extraArgs: this.extraArgs });
    const effectiveCwd = this.cwd || process.cwd();
    const spawnEnv = sanitizeCodexSpawnEnv(process.env, this.env);

    let child;
    try {
      child = this._spawnFn(this.codexBin, args, {
        cwd: effectiveCwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      const wrapped = new Error(`Failed to spawn codex app-server (${this.codexBin}): ${err?.message || String(err)}`);
      wrapped.spawnError = true;
      wrapped.transport = "app-server";
      return Promise.reject(wrapped);
    }

    this.child = child;
    this.alive = true;
    this._stderr = "";
    child.stdin?.on("error", () => {});

    const onStdoutLine = (line) => {
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      // JSON-RPC response to our request
      if (msg.id !== undefined && msg.method === undefined) {
        const pendingReq = this._pendingRpc.get(msg.id);
        if (pendingReq) {
          this._pendingRpc.delete(msg.id);
          if (pendingReq.timer) clearTimeout(pendingReq.timer);
          if (msg.error) {
            const rpcErr = new Error(
              `codex app-server '${pendingReq.method}' failed: ${msg.error.message || JSON.stringify(msg.error)}`,
            );
            rpcErr.rpcCode = msg.error.code;
            rpcErr.rpcMethod = pendingReq.method;
            rpcErr.rpcError = msg.error;
            pendingReq.reject(rpcErr);
          } else {
            pendingReq.resolve(msg.result);
          }
        }
        return;
      }

      // Server -> Client JSON-RPC Request (has both id and method)
      if (msg.id !== undefined && typeof msg.method === "string") {
        this._handleServerRequest(msg);
        return;
      }

      // Server -> Client JSON-RPC Notification
      if (typeof msg.method === "string") {
        this._handleAppServerNotification(msg);
      }
    };

    child.stdout?.on("data", (chunk) => {
      if (this.child !== child) return;
      if (this._pendingTurn) this._pendingTurn.resetIdleTimer?.();
      const decoded = this._stdoutDecoder.write(chunk);
      if (!decoded) return;
      this._buf = this._buf ? this._buf + decoded : decoded;
      let start = 0;
      let nl;
      while ((nl = this._buf.indexOf("\n", start)) >= 0) {
        const line = this._buf.slice(start, nl).trim();
        start = nl + 1;
        if (line) onStdoutLine(line);
      }
      if (start > 0) {
        this._buf = start < this._buf.length ? this._buf.slice(start) : "";
      }
    });

    child.stderr?.on("data", (chunk) => {
      if (this.child !== child) return;
      const decoded = this._stderrDecoder.write(chunk);
      if (decoded) {
        this._stderr = (this._stderr + decoded).slice(-2500);
        if (this._pendingTurn) this._pendingTurn.resetIdleTimer?.();
      }
    });

    child.on("error", (err) => {
      if (this.child !== child) return;
      this._handleAppServerExit(null, err);
    });

    child.on("close", (code) => {
      if (this.child !== child) return;
      const tail = (this._buf + this._stdoutDecoder.end()).trim();
      this._buf = "";
      if (tail) {
        for (const line of tail.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) onStdoutLine(trimmed);
        }
      }
      const errTail = this._stderrDecoder.end();
      if (errTail) this._stderr = (this._stderr + errTail).slice(-2500);
      this._handleAppServerExit(code, null);
    });

    return this._sendRpcRequest("initialize", { clientInfo: this.clientInfo }, this.initTimeoutMs).then((res) => {
      if (this._closedByCaller || this.child !== child) {
        throw new Error("codex app-server closed during initialize");
      }
      this._sendRpcNotification("initialized");
      this.activeTransport = "app-server";
      this.supportsPersistent = true;
      this.alive = true;
      this.ready = true;
      this._serverInfo = res || {};
      return this;
    });
  }

  _handleAppServerExit(code, spawnErr) {
    this._clearCloseTimers();
    const cleanStderr = this._stderr.trim();
    const msg = spawnErr
      ? `Failed to spawn codex app-server (${this.codexBin}): ${spawnErr.message}`
      : this._closedByCaller
        ? "codex app-server session closed"
        : `codex app-server exited unexpectedly (code=${code})${cleanStderr ? `: ${cleanStderr}` : ""}`;
    const err = new Error(msg);
    if (spawnErr) err.spawnError = true;
    if (!this._closedByCaller) {
      err.streamError = true;
      err.exitCode = code;
      err.stderr = cleanStderr;
      err.transport = "app-server";
    }

    // Reject all in-flight JSON-RPC requests
    for (const [id, req] of this._pendingRpc) {
      clearTimeout(req.timer);
      this._pendingRpc.delete(id);
      req.reject(err);
    }

    // If this exit happened after we already switched to app-server mode (not during auto-downgrade), mark dead
    if (this.activeTransport === "app-server" || this.transportMode === "app-server" || this._closedByCaller) {
      this.alive = false;
      this._exitResolve?.();
    }

    if (this._pendingTurn && this._pendingTurn.transport === "app-server") {
      const pending = this._pendingTurn;
      this._pendingTurn = null;
      cancelTurnApprovalWaits(pending, msg);
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.idleTimer) clearTimeout(pending.idleTimer);
      err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
      err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
      err.usage = this._computeTurnUsage(pending, null);
      if (this.conversationId) err.conversationId = this.conversationId;
      pending.reject(err);
    }
  }

  _computeTurnUsage(pending, finalResultObj = null) {
    const effectiveWindowMax =
      this.contextWindowMax ||
      pending.rolloutContextWindowMax ||
      resolveContextWindowMax(this.model || "gpt-5");
    const resultIsCumulative = Boolean(
      pending.isResumed ||
        pending.toolItemIds.size > 0 ||
        pending.commentaryByItemId.size > 0 ||
        pending.turnCompletedCount > 1,
    );
    const usage = extractTurnUsage(finalResultObj, pending.usageSteps, this.model || "gpt-5", {
      contextWindowMax: effectiveWindowMax,
      resultIsCumulative,
    });
    if (!usage.durationMs) {
      usage.durationMs = Math.max(0, Date.now() - pending.startedAt);
    }
    return usage;
  }

  _emitProgress(pending, baseFields) {
    if (!pending?.onProgress) return;
    const payload = pending.accumulator.nextProgressPayload(baseFields);
    try {
      pending.onProgress(payload);
    } catch {
      // Ignore progress listener error
    }
  }

  _applyCodexItemToWorkLog(pending, item, isDone, stepIndex) {
    const itemId = String(item.id || `item_${stepIndex}`);
    const itemType = String(item.type || "").trim();
    if (CODEX_TOOL_ITEM_TYPES.has(itemType)) {
      pending.toolItemIds.add(itemId);
      pending.sawToolSinceLastText = true;
    }

    if (itemType === "commandExecution" || itemType === "command_execution") {
      const exitCodeVal = item.exitCode ?? item.exit_code;
      const exitCode = Number.isFinite(Number(exitCodeVal)) ? Number(exitCodeVal) : null;
      const failed = isDone && ((exitCode !== null && exitCode !== 0) || item.status === "failed");
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "run_command",
        parameters: { CommandLine: item.command || "" },
        output: String(item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? ""),
        state: isDone ? (failed ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      if (exitCode !== null) entry.exitCode = exitCode;
      upsertWorkLog(pending.workLog, entry);
      const detail = entry.target && entry.target !== "run_command" ? `: ${entry.target}` : "";
      return {
        toolName: "run_command",
        stepType: "tool",
        summary: `${isDone ? "完成" : "执行"} run_command${detail}`,
      };
    }

    if (itemType === "fileChange" || itemType === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const firstPath = changes[0]?.path || item.path || "";
      const outSummary = changes.map((c) => `${c.kind || "update"} ${c.path || ""}`.trim()).join("\n");
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "edit_file",
        parameters: { Path: firstPath },
        output: outSummary,
        state: isDone ? (item.status === "failed" ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(pending.workLog, entry);
      return {
        toolName: "edit_file",
        stepType: "tool",
        summary: `${isDone ? "完成" : "执行"} edit_file${firstPath ? `: ${firstPath}` : ""}`,
      };
    }

    if (itemType === "mcpToolCall" || itemType === "mcp_tool_call") {
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "call_mcp_tool",
        parameters: { ServerName: item.server || "", ToolName: item.tool || "" },
        output: typeof item.result === "string" ? item.result : JSON.stringify(item.result || item.error || ""),
        state: isDone ? (item.error ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(pending.workLog, entry);
      return {
        toolName: "call_mcp_tool",
        stepType: "tool",
        summary: `${isDone ? "完成" : "执行"} MCP ${item.server || ""}/${item.tool || ""}`.trim(),
      };
    }

    if (itemType === "webSearch" || itemType === "web_search") {
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "search_web",
        parameters: { query: item.query || "" },
        output: "",
        state: isDone ? "DONE" : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(pending.workLog, entry);
      return {
        toolName: "search_web",
        stepType: "tool",
        summary: `${isDone ? "完成" : "执行"} search_web${item.query ? `: ${item.query}` : ""}`,
      };
    }

    if (itemType === "todo_list" && Array.isArray(item.items)) {
      pending.planSteps = item.items.map((it, idx) => ({
        title: String(it.text || it.title || `步骤 ${idx + 1}`).trim(),
        status: it.completed ? "done" : "pending",
      }));
      return {
        toolName: "",
        stepType: "tool",
        summary: `更新计划步骤 (${pending.planSteps.filter((s) => s.status === "done").length}/${pending.planSteps.length})`,
      };
    }

    return null;
  }

  _handleAppServerNotification(msg) {
    const method = String(msg.method || "").trim();
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    if (method === "thread/started") {
      const tid = String(params.thread?.id || params.threadId || "").trim();
      if (tid) {
        this._loadedThreadIds.add(tid);
        this._notifyConversationId(tid);
      }
      if (params.thread?.model) this.model = String(params.thread.model).trim();
      return;
    }

    const pending = this._pendingTurn;
    if (!pending || pending.transport !== "app-server") return;

    const notifThreadId = String(params.threadId || params.thread_id || params.thread?.id || "").trim();
    if (notifThreadId && pending.threadId && notifThreadId !== pending.threadId) {
      return;
    }

    pending.resetIdleTimer?.();
    pending.onActivity?.();

    if (method === "thread/tokenUsage/updated") {
      const tu = params.tokenUsage || {};
      const win = toPositiveInt(tu.modelContextWindow ?? tu.model_context_window);
      if (win > 0) pending.rolloutContextWindowMax = win;
      if (hasPositiveCodexContextTokens(tu.last)) {
        pending.usageSteps.push({
          step_index: ++pending.stepSeq,
          model: this.model,
          usage: tu.last,
        });
      }
      if (tu.total && typeof tu.total === "object") {
        pending.totalUsageObj = { usage: tu.total, model: this.model };
      }
      return;
    }

    if (method === "turn/plan/updated") {
      if (Array.isArray(params.plan)) {
        pending.planSteps = params.plan.map((s, idx) => ({
          title: String(s.step || s.title || `步骤 ${idx + 1}`).trim(),
          status: s.status === "completed" ? "done" : s.status === "inProgress" ? "active" : "pending",
        }));
        const liveUsage = this._computeTurnUsage(pending, null);
        this._emitProgress(pending, {
          summary: `更新计划步骤 (${pending.planSteps.filter((s) => s.status === "done").length}/${pending.planSteps.length})`,
          stepType: "tool",
          state: "ACTIVE",
          toolName: "",
          stepIndex: pending.stepSeq,
          conversationId: this.conversationId || "",
          workLog: pending.workLog.map((w) => ({ ...w })),
          planSteps: pending.planSteps.map((s) => ({ ...s })),
          usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
          isFinalText: false,
        });
      }
      return;
    }

    if (method === "item/agentMessage/delta" || method === "thread/sample/textDelta") {
      const itemId = String(params.itemId || "");
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (!delta) return;

      if (itemId && pending.commentaryByItemId.has(itemId)) {
        const nextText = `${pending.commentaryByItemId.get(itemId) || ""}${delta}`;
        pending.commentaryByItemId.set(itemId, nextText);
        upsertWorkLog(pending.workLog, {
          id: `commentary_${itemId}`,
          kind: "thinking",
          stepIndex: pending.stepSeq,
          state: "running",
          text: nextText.trim().slice(0, 1500),
          durationMs: 0,
        });
        return;
      }

      if (pending.sawToolSinceLastText) {
        pending.accumulator.markBlockBoundary("\n\n");
        pending.sawToolSinceLastText = false;
      }
      pending.accumulator.appendTextDelta(delta);
      if (itemId) {
        pending.textByItemId.set(itemId, `${pending.textByItemId.get(itemId) || ""}${delta}`);
      }
      const liveUsage = this._computeTurnUsage(pending, null);
      this._emitProgress(pending, {
        summary: "正在生成回复...",
        stepType: "agent_response",
        state: "ACTIVE",
        toolName: "",
        stepIndex: pending.stepSeq,
        conversationId: this.conversationId || "",
        workLog: pending.workLog.map((w) => ({ ...w })),
        planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
        usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
        isFinalText: false,
      });
      return;
    }

    if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
      const itemId = String(params.itemId || "reasoning");
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (!delta) return;
      pending.accumulator.appendThinkingDelta(delta);
      const thinkId = `think_${itemId}`;
      let existing = null;
      for (let i = pending.workLog.length - 1; i >= 0; i--) {
        if (pending.workLog[i].id === thinkId) {
          existing = pending.workLog[i];
          break;
        }
      }
      if (existing) {
        existing.text = `${existing.text}${delta}`.slice(0, 3500);
        existing.state = "running";
      } else {
        upsertWorkLog(pending.workLog, {
          id: thinkId,
          kind: "thinking",
          stepIndex: pending.stepSeq,
          state: "running",
          text: delta.slice(0, 3500),
          durationMs: 0,
        });
      }
      const liveUsage = this._computeTurnUsage(pending, null);
      this._emitProgress(pending, {
        summary: "正在思考...",
        stepType: "thinking",
        state: "ACTIVE",
        toolName: "",
        stepIndex: pending.stepSeq,
        conversationId: this.conversationId || "",
        workLog: pending.workLog.map((w) => ({ ...w })),
        planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
        usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
        isFinalText: false,
      });
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = params.item && typeof params.item === "object" ? params.item : {};
      const itemId = String(item.id || `item_${++pending.stepSeq}`);
      const itemType = String(item.type || "").trim();
      const isDone = method === "item/completed";
      const stepIndex = ++pending.stepSeq;

      if (itemType === "agentMessage" || itemType === "agent_message" || itemType === "message") {
        const phase = String(item.phase || "").trim().toLowerCase();
        const txt = typeof item.text === "string" ? item.text : extractTextContent(item.content);
        if (phase === "commentary") {
          pending.commentaryByItemId.set(itemId, txt || pending.commentaryByItemId.get(itemId) || "");
          const clean = String(pending.commentaryByItemId.get(itemId) || "").trim();
          if (clean) {
            upsertWorkLog(pending.workLog, {
              id: `commentary_${itemId}`,
              kind: "thinking",
              stepIndex,
              state: isDone ? "done" : "running",
              text: clean.slice(0, 1500),
              durationMs: 0,
            });
          }
          return;
        }
        if (txt) {
          if (pending.sawToolSinceLastText && !pending.textByItemId.has(itemId)) {
            pending.accumulator.markBlockBoundary("\n\n");
            pending.sawToolSinceLastText = false;
          }
          pending.textByItemId.set(itemId, txt);
          const addedDelta = pending.accumulator.setSnapshotText(txt, { blockId: itemId });
          if (addedDelta || isDone) {
            const liveUsage = this._computeTurnUsage(pending, null);
            this._emitProgress(pending, {
              summary: isDone ? "已完成阶段回复" : "正在生成回复...",
              stepType: "agent_response",
              state: isDone ? "DONE" : "ACTIVE",
              toolName: "",
              stepIndex,
              conversationId: this.conversationId || "",
              workLog: pending.workLog.map((w) => ({ ...w })),
              planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
              usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
              isFinalText: false,
            });
          }
        }
        return;
      }

      if (itemType === "reasoning") {
        const txt = extractTextContent(item.text ?? item.content ?? item.summary).trim();
        if (txt) {
          pending.accumulator.setSnapshotThinking(txt);
          upsertWorkLog(pending.workLog, {
            id: `think_${itemId}`,
            kind: "thinking",
            stepIndex,
            state: isDone ? "done" : "running",
            text: txt.slice(0, 3500),
            durationMs: 0,
          });
        }
        return;
      }

      const toolResult = this._applyCodexItemToWorkLog(pending, item, isDone, stepIndex);
      if (toolResult) {
        const liveUsage = this._computeTurnUsage(pending, null);
        this._emitProgress(pending, {
          summary: toolResult.summary,
          stepType: toolResult.stepType,
          state: isDone ? "DONE" : "ACTIVE",
          toolName: toolResult.toolName,
          stepIndex,
          conversationId: this.conversationId || "",
          workLog: pending.workLog.map((w) => ({ ...w })),
          planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
          usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
          isFinalText: false,
        });
      }
      return;
    }

    if (method === "error") {
      if (!params.willRetry) {
        pending.lastError = String(params.error?.message || params.message || "codex app-server error");
      }
      return;
    }

    if (method === "turn/completed") {
      const turn = params.turn && typeof params.turn === "object" ? params.turn : {};
      if (pending.turnId && turn.id && turn.id !== pending.turnId) {
        return;
      }
      this._pendingTurn = null;
      cancelTurnApprovalWaits(pending, "turn completed");
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.idleTimer) clearTimeout(pending.idleTimer);

      const finalWorkLog = pending.workLog
        .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
        .slice(-MAX_WORKLOG_ENTRIES);
      const finalPlanSteps = Array.isArray(pending.planSteps)
        ? pending.planSteps.map((s) => ({ ...s }))
        : [];
      const finalUsage = this._computeTurnUsage(pending, pending.totalUsageObj || null);

      const status = String(turn.status || "completed").trim();
      if (status === "interrupted") {
        const err = makeAbortError("codex turn interrupted");
        err.workLog = finalWorkLog;
        err.planSteps = finalPlanSteps;
        err.usage = finalUsage;
        if (this.conversationId) err.conversationId = this.conversationId;
        pending.reject(err);
        return;
      }

      if (status === "failed" || turn.error) {
        const errMsg = String(
          turn.error?.message || turn.error || pending.lastError || `codex turn failed (status=${status})`,
        );
        const err = new Error(errMsg);
        err.streamError = true;
        err.workLog = finalWorkLog;
        err.planSteps = finalPlanSteps;
        err.usage = finalUsage;
        if (this.conversationId) err.conversationId = this.conversationId;
        pending.reject(err);
        return;
      }

      this.turnCount++;
      pending.turnCompletedCount++;
      const extracted = extractCodexStreamDelta(msg);
      const trailingDelta = extracted.snapshotText ? pending.accumulator.setSnapshotText(extracted.snapshotText) : "";
      pending.accumulator.markFinal();

      if (trailingDelta || (pending.accumulator.accumulatedText && pending.onProgress)) {
        this._emitProgress(pending, {
          summary: "已完成回复",
          stepType: "agent_response",
          state: "DONE",
          toolName: "",
          stepIndex: pending.stepSeq,
          conversationId: this.conversationId || "",
          workLog: finalWorkLog,
          planSteps: finalPlanSteps.length > 0 ? finalPlanSteps : null,
          usage: hasEffectiveUsageTokens(finalUsage) ? finalUsage : null,
          isFinalText: true,
        });
      }

      const finalResponse =
        pending.accumulator.accumulatedText.trim() ||
        [...pending.textByItemId.values()]
          .map((s) => String(s || "").trim())
          .filter(Boolean)
          .join("\n\n")
          .trim() ||
        [...pending.commentaryByItemId.values()]
          .map((s) => String(s || "").trim())
          .filter(Boolean)
          .join("\n\n")
          .trim();

      const convId = pending.threadId || this.conversationId || this._resumeId || "";
      pending.resolve({
        provider: "codex",
        transport: "app-server",
        conversationId: convId,
        conversation_id: convId,
        threadId: convId,
        turnId: String(turn.id || pending.turnId || ""),
        response: finalResponse,
        text: finalResponse,
        workLog: finalWorkLog,
        planSteps: finalPlanSteps,
        pendingAskUserQuestions: [],
        usage: finalUsage,
        rawResult: turn,
        _meta: {
          provider: "codex",
          transport: "app-server",
          status,
          streamSeq: pending.accumulator.streamSeq,
          stepCount: finalWorkLog.length,
          stderrTail: this._stderr.trim().slice(-400),
        },
      });
    }
  }

  async sendTurn(prompt, timeoutMs = 120000, { onProgress = null, onConversationId = null, onActivity = null, onPermissionRequest = null, idleTimeoutMs = 0, threadId = "" } = {}) {
    this._startingTurn += 1;
    let startReleased = false;
    const releaseStart = () => { if (!startReleased) { startReleased = true; this._startingTurn = Math.max(0, this._startingTurn - 1); } };
    try {
      await this.readyPromise;
      if (!this.alive) throw new Error("codex stream session is not alive");
      if (this._pendingTurn) throw new Error("codex stream session already has an in-flight turn");
      this.used = true;
      const opts = { onProgress, onConversationId, onActivity, onPermissionRequest, idleTimeoutMs, threadId, releaseStart };
      return await (this.activeTransport === "exec" ? this._sendTurnExec(prompt, timeoutMs, opts) : this._sendTurnAppServer(prompt, timeoutMs, opts));
    } finally { releaseStart(); }
  }

  async _sendTurnAppServer(
    prompt,
    timeoutMs,
    { onProgress = null, onConversationId = null, onActivity = null, onPermissionRequest = null, idleTimeoutMs = 0, threadId = "", releaseStart = null } = {},
  ) {
    const convListener = typeof onConversationId === "function" ? onConversationId : null;
    const effectivePermHandler = typeof onPermissionRequest === "function" ? onPermissionRequest : this._onPermissionRequest;
    const desiredThreadId = String(threadId || this.conversationId || this._resumeId || "").trim();
    const baseSandbox = mapPermissionModeForCodex(this.permissionMode);
    const sandbox = this.permissionProfile === "peer_review" && baseSandbox === "read-only" && typeof effectivePermHandler === "function"
      ? "workspace-write"
      : baseSandbox;
    const approvalPolicy = resolveCodexApprovalPolicy({ permissionMode: this.permissionMode, permissionProfile: this.permissionProfile, onPermissionRequest: effectivePermHandler });

    let activeThreadId = desiredThreadId;
    let isResumed = Boolean(desiredThreadId);

    try {
      if (!activeThreadId) {
        const startParams = {
          cwd: this.cwd,
          ...(this.model ? { model: this.model } : {}),
          ...(sandbox ? { sandbox } : {}),
          approvalPolicy,
        };
        const res = await this._sendRpcRequest("thread/start", startParams);
        activeThreadId = String(res?.thread?.id || res?.threadId || "").trim();
        if (!activeThreadId) {
          throw new Error("codex app-server thread/start did not return a thread id");
        }
        if (res?.model) this.model = String(res.model).trim();
        this._loadedThreadIds.add(activeThreadId);
        this._notifyConversationId(activeThreadId);
      } else if (!this._loadedThreadIds.has(activeThreadId)) {
        const resumeParams = {
          threadId: activeThreadId,
          cwd: this.cwd,
          ...(this.model ? { model: this.model } : {}),
          ...(sandbox ? { sandbox } : {}),
          approvalPolicy,
        };
        const res = await this._sendRpcRequest("thread/resume", resumeParams);
        const resumedId = String(res?.thread?.id || res?.threadId || activeThreadId).trim();
        if (res?.model) this.model = String(res.model).trim();
        activeThreadId = resumedId;
        this._loadedThreadIds.add(activeThreadId);
        this._notifyConversationId(activeThreadId);
      }
    } catch (err) {
      if (this.transportMode === "auto" && !this._closedByCaller && this.turnCount === 0) {
        this._downgradeToExec(err?.message || String(err));
        return this._sendTurnExec(prompt, timeoutMs, {
          onProgress,
          onConversationId,
          onActivity,
          idleTimeoutMs,
          threadId: desiredThreadId,
          releaseStart,
        });
      }
      throw err;
    }

    if (convListener && activeThreadId) {
      try {
        convListener(activeThreadId);
      } catch {
        // Ignore listener error
      }
    }

    return new Promise((resolve, reject) => {
      const pending = {
        transport: "app-server",
        threadId: activeThreadId,
        turnId: "",
        resolve,
        reject,
        timer: null,
        idleTimer: null,
        resetIdleTimer: null,
        armTurnTimer: null,
        remainingTimeoutMs: timeoutMs > 0 ? timeoutMs : 0,
        timerArmedAt: 0,
        waitingForApproval: false,
        approvalWaitCount: 0,
        approvalAborts: new Set(),
        onProgress: typeof onProgress === "function" ? onProgress : null,
        onConversationId: convListener,
        onActivity: typeof onActivity === "function" ? onActivity : null,
        onPermissionRequest: effectivePermHandler,
        accumulator: new StreamDeltaAccumulator(),
        workLog: [],
        planSteps: null,
        textByItemId: new Map(),
        commentaryByItemId: new Map(),
        toolItemIds: new Set(),
        usageSteps: [],
        rolloutContextWindowMax: 0,
        totalUsageObj: null,
        isResumed: isResumed || this.turnCount > 0,
        turnCompletedCount: 0,
        stepSeq: 0,
        sawToolSinceLastText: false,
        lastError: "",
        startedAt: Date.now(),
      };

      if (timeoutMs > 0) {
        pending.armTurnTimer = () => {
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.waitingForApproval || pending.remainingTimeoutMs <= 0) return;
          pending.timerArmedAt = Date.now();
          pending.timer = setTimeout(() => {
            if (this._pendingTurn === pending) {
              this._pendingTurn = null;
              cancelTurnApprovalWaits(pending, "turn timed out");
              if (pending.idleTimer) clearTimeout(pending.idleTimer);
              this.close({ immediate: true });
              const err = new Error(`codex app-server turn timed out after ${timeoutMs}ms`);
              err.timedOut = true;
              err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
              err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
              err.usage = this._computeTurnUsage(pending, null);
              if (this.conversationId) err.conversationId = this.conversationId;
              reject(err);
            }
          }, pending.remainingTimeoutMs);
          pending.timer.unref?.();
        };
        pending.armTurnTimer();
      }

      if (idleTimeoutMs > 0) {
        pending.resetIdleTimer = () => {
          if (pending.waitingForApproval) return;
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          pending.idleTimer = setTimeout(() => {
            if (this._pendingTurn === pending) {
              this._pendingTurn = null;
              cancelTurnApprovalWaits(pending, "turn idle timed out");
              if (pending.timer) clearTimeout(pending.timer);
              this.close({ immediate: true });
              const err = new Error(`codex app-server turn idle timeout after ${idleTimeoutMs}ms`);
              err.timedOut = true;
              err.idleTimedOut = true;
              err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
              err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
              err.usage = this._computeTurnUsage(pending, null);
              if (this.conversationId) err.conversationId = this.conversationId;
              reject(err);
            }
          }, idleTimeoutMs);
          pending.idleTimer.unref?.();
        };
        pending.resetIdleTimer();
      }

      this._pendingTurn = pending;
      releaseStart?.();

      const turnParams = {
        threadId: activeThreadId,
        input: [{ type: "text", text: String(prompt ?? "") }],
        cwd: this.cwd,
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort && this.effort !== "none" ? { effort: this.effort } : {}),
        approvalPolicy,
      };

      this._sendRpcRequest("turn/start", turnParams, Math.min(this.rpcTimeoutMs, timeoutMs > 0 ? timeoutMs : this.rpcTimeoutMs))
        .then((res) => {
          if (res?.turn?.id && this._pendingTurn === pending) {
            pending.turnId = String(res.turn.id);
          }
        })
        .catch((err) => {
          if (this._pendingTurn !== pending) return;
          this._pendingTurn = null;
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          if (
            this.transportMode === "auto" &&
            !this._closedByCaller &&
            this.turnCount === 0 &&
            !pending.accumulator.accumulatedText
          ) {
            this._downgradeToExec(err?.message || String(err));
            this._sendTurnExec(prompt, timeoutMs, {
              onProgress,
              onConversationId,
              onActivity,
              idleTimeoutMs,
              threadId: desiredThreadId,
            }).then(resolve, reject);
            return;
          }
          reject(err);
        });
    });
  }

  _sendTurnExec(
    prompt,
    timeoutMs,
    { onProgress = null, onConversationId = null, onActivity = null, idleTimeoutMs = 0, threadId = "", releaseStart = null } = {},
  ) {
    const cleanResumeId = String(threadId || this.conversationId || this._resumeId || "").trim();
    const args = buildCodexExecArgs({
      cwd: this.cwd,
      model: this.model,
      effort: this.effort,
      permissionMode: this.permissionMode,
      resumeId: cleanResumeId,
      skipGitRepoCheck: this.skipGitRepoCheck,
      extraArgs: this.extraArgs,
    });
    const effectiveCwd = this.cwd || process.cwd();
    const spawnEnv = sanitizeCodexSpawnEnv(process.env, this.env);
    const convListener = typeof onConversationId === "function" ? onConversationId : null;

    if (convListener && cleanResumeId) {
      try {
        convListener(cleanResumeId);
      } catch {
        // Ignore listener error
      }
    }

    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this._spawnFn(this.codexBin, args, {
          cwd: effectiveCwd,
          env: spawnEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        reject(new Error(`Failed to spawn codex exec (${this.codexBin}): ${err?.message || String(err)}`));
        return;
      }

      this._execChild = child;
      child.stdin?.on("error", () => {});

      const pending = {
        transport: "exec",
        child,
        resolve,
        reject,
        timer: null,
        idleTimer: null,
        resetIdleTimer: null,
        onProgress: typeof onProgress === "function" ? onProgress : null,
        onConversationId: convListener,
        onActivity: typeof onActivity === "function" ? onActivity : null,
        accumulator: new StreamDeltaAccumulator(),
        workLog: [],
        planSteps: null,
        textByItemId: new Map(),
        commentaryByItemId: new Map(),
        toolItemIds: new Set(),
        itemUsageStepIdxById: new Map(),
        usageSteps: [],
        rolloutContextWindowMax: 0,
        finalResultObj: null,
        isResumed: Boolean(cleanResumeId),
        turnCompletedCount: 0,
        stepSeq: 0,
        sawToolSinceLastText: false,
        error: "",
        startedAt: Date.now(),
      };

      let settled = false;
      let buf = "";
      let stderr = "";
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        if (this._pendingTurn === pending) this._pendingTurn = null;
        if (this._execChild === child) this._execChild = null;
        if (pending.timer) clearTimeout(pending.timer);
        if (pending.idleTimer) clearTimeout(pending.idleTimer);
        if (err) reject(err);
        else resolve(val);
      };
      pending.finish = finish;

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          killChildProcess(child);
          const err = new Error(`codex exec turn timed out after ${timeoutMs}ms`);
          err.timedOut = true;
          err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
          err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
          err.usage = this._computeTurnUsage(pending, null);
          if (this.conversationId) err.conversationId = this.conversationId;
          finish(err);
        }, timeoutMs);
        pending.timer.unref?.();
      }

      if (idleTimeoutMs > 0) {
        pending.resetIdleTimer = () => {
          if (settled) return;
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          pending.idleTimer = setTimeout(() => {
            if (settled) return;
            killChildProcess(child);
            const err = new Error(`codex exec turn idle timeout after ${idleTimeoutMs}ms`);
            err.timedOut = true;
            err.idleTimedOut = true;
            err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
            err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
            err.usage = this._computeTurnUsage(pending, null);
            if (this.conversationId) err.conversationId = this.conversationId;
            finish(err);
          }, idleTimeoutMs);
          pending.idleTimer.unref?.();
        };
        pending.resetIdleTimer();
      }

      this._pendingTurn = pending;
      releaseStart?.();

      const handleExecLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        if (!obj || typeof obj !== "object") return;

        pending.resetIdleTimer?.();
        pending.onActivity?.();

        const extracted = extractCodexStreamDelta(obj);
        if (extracted.threadId) {
          this._notifyConversationId(extracted.threadId);
        }

        const type = String(obj.type || "").trim();
        if (type === "thread.started") {
          if (obj.model) this.model = String(obj.model).trim();
          return;
        }

        if (type === "token_count" || (type === "event_msg" && obj.payload?.type === "token_count")) {
          const info =
            type === "token_count"
              ? obj.info && typeof obj.info === "object"
                ? obj.info
                : obj
              : obj.payload?.info && typeof obj.payload.info === "object"
                ? obj.payload.info
                : obj.payload;
          const lastUsage = info?.last_token_usage ?? info?.lastTokenUsage ?? null;
          const explicitWin = toPositiveInt(info?.model_context_window ?? info?.modelContextWindow);
          if (explicitWin > 0) pending.rolloutContextWindowMax = explicitWin;
          if (hasPositiveCodexContextTokens(lastUsage)) {
            pending.usageSteps.push({
              step_index: ++pending.stepSeq,
              model: String(obj.model || obj.payload?.model || info?.model || this.model || "").trim(),
              usage: lastUsage,
            });
          }
          return;
        }

        if (type === "token_usage_record") {
          const payload = obj.payload && typeof obj.payload === "object" ? obj.payload : obj;
          if (payload.model) this.model = String(payload.model).trim();
          if (hasPositiveCodexContextTokens(payload.usage)) {
            pending.usageSteps.push({
              step_index: ++pending.stepSeq,
              model: String(payload.model || this.model || "").trim(),
              usage: payload.usage,
            });
          }
          return;
        }

        if (type === "turn.started") {
          const liveUsage = this._computeTurnUsage(pending, null);
          this._emitProgress(pending, {
            summary: "正在思考与执行...",
            stepType: "agent_response",
            state: "ACTIVE",
            toolName: "",
            stepIndex: pending.stepSeq,
            conversationId: this.conversationId || "",
            workLog: pending.workLog.map((w) => ({ ...w })),
            planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
            usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
            isFinalText: false,
          });
          return;
        }

        if (type === "item.started" || type === "item.updated" || type === "item.completed") {
          const item = obj.item && typeof obj.item === "object" ? obj.item : {};
          const itemId = String(item.id || `item_${++pending.stepSeq}`);
          const itemType = String(item.type || "").trim();
          const isDone = type === "item.completed";
          const stepIndex = ++pending.stepSeq;

          if (item.usage && typeof item.usage === "object") {
            let usageStepIdx = pending.itemUsageStepIdxById.get(itemId);
            if (usageStepIdx === undefined) {
              usageStepIdx = stepIndex;
              pending.itemUsageStepIdxById.set(itemId, usageStepIdx);
            }
            pending.usageSteps.push({
              step_index: usageStepIdx,
              model: item.model || this.model,
              usage: item.usage,
            });
          }

          if (itemType === "agent_message" || itemType === "agentMessage" || itemType === "message") {
            const phase = String(item.phase || "").trim().toLowerCase();
            const isCommentary = phase === "commentary" || (!phase && pending.commentaryByItemId.has(itemId));
            if (isCommentary) {
              let currentText = pending.commentaryByItemId.get(itemId) || "";
              const txt = typeof item.text === "string" ? item.text : extractTextContent(item.content);
              if (txt) currentText = txt;
              else if (typeof item.delta === "string" && item.delta) currentText = `${currentText}${item.delta}`;
              pending.commentaryByItemId.set(itemId, currentText);
              const clean = currentText.trim();
              if (clean) {
                upsertWorkLog(pending.workLog, {
                  id: `commentary_${itemId}`,
                  kind: "thinking",
                  stepIndex,
                  state: isDone ? "done" : "running",
                  text: clean.slice(0, 1500),
                  durationMs: 0,
                });
              }
              const liveUsage = this._computeTurnUsage(pending, null);
              this._emitProgress(pending, {
                summary: clean ? clean.replace(/\s+/g, " ").slice(0, 96) : isDone ? "已完成阶段说明" : "正在分析进展...",
                stepType: "agent_response",
                state: isDone ? "DONE" : "ACTIVE",
                toolName: "",
                stepIndex,
                conversationId: this.conversationId || "",
                workLog: pending.workLog.map((w) => ({ ...w })),
                planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
                usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
                isFinalText: false,
              });
              return;
            }

            if (pending.sawToolSinceLastText && !pending.textByItemId.has(itemId)) {
              pending.accumulator.markBlockBoundary("\n\n");
              pending.sawToolSinceLastText = false;
            }
            let added = "";
            if (extracted.textDelta) {
              added = pending.accumulator.appendTextDelta(extracted.textDelta);
              pending.textByItemId.set(itemId, `${pending.textByItemId.get(itemId) || ""}${extracted.textDelta}`);
            } else if (extracted.snapshotText) {
              added = pending.accumulator.setSnapshotText(extracted.snapshotText, { blockId: itemId });
              pending.textByItemId.set(itemId, extracted.snapshotText);
            }

            if (added || isDone) {
              const liveUsage = this._computeTurnUsage(pending, null);
              this._emitProgress(pending, {
                summary: isDone ? "已完成阶段回复" : "正在生成回复...",
                stepType: "agent_response",
                state: isDone ? "DONE" : "ACTIVE",
                toolName: "",
                stepIndex,
                conversationId: this.conversationId || "",
                workLog: pending.workLog.map((w) => ({ ...w })),
                planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
                usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
                isFinalText: false,
              });
            }
            return;
          }

          if (itemType === "reasoning") {
            const hasExplicitDelta = typeof item.delta === "string" && Boolean(item.delta);
            if (hasExplicitDelta) {
              pending.accumulator.appendThinkingDelta(item.delta);
            } else if (extracted.thinkingDelta) {
              pending.accumulator.setSnapshotThinking(extracted.thinkingDelta);
            }
            const thinkText = extractTextContent(item.text ?? item.summary ?? item.content).trim() || pending.accumulator.accumulatedThinking;
            if (thinkText) {
              upsertWorkLog(pending.workLog, {
                id: `think_${itemId}`,
                kind: "thinking",
                stepIndex,
                state: isDone ? "done" : "running",
                text: thinkText.slice(0, 3500),
                durationMs: 0,
              });
            }
            const liveUsage = this._computeTurnUsage(pending, null);
            this._emitProgress(pending, {
              summary: isDone ? "已完成阶段思考" : "正在思考...",
              stepType: "thinking",
              state: isDone ? "DONE" : "ACTIVE",
              toolName: "",
              stepIndex,
              conversationId: this.conversationId || "",
              workLog: pending.workLog.map((w) => ({ ...w })),
              planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
              usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
              isFinalText: false,
            });
            return;
          }

          const toolResult = this._applyCodexItemToWorkLog(pending, item, isDone, stepIndex);
          if (toolResult) {
            const liveUsage = this._computeTurnUsage(pending, null);
            this._emitProgress(pending, {
              summary: toolResult.summary,
              stepType: toolResult.stepType,
              state: isDone ? "DONE" : "ACTIVE",
              toolName: toolResult.toolName,
              stepIndex,
              conversationId: this.conversationId || "",
              workLog: pending.workLog.map((w) => ({ ...w })),
              planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
              usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
              isFinalText: false,
            });
          }
          return;
        }

        if (type === "turn.completed") {
          pending.finalResultObj = obj;
          pending.turnCompletedCount++;
          pending.error = "";
          if (obj.model) this.model = String(obj.model).trim();
          const lastStepUsage =
            obj.last_token_usage ??
            obj.lastTokenUsage ??
            obj.usage?.last_token_usage ??
            obj.usage?.lastTokenUsage ??
            null;
          if (hasPositiveCodexContextTokens(lastStepUsage)) {
            pending.usageSteps.push({
              step_index: ++pending.stepSeq,
              model: obj.model || this.model,
              usage: lastStepUsage,
            });
          }
          return;
        }

        if (type === "turn.failed" || type === "error") {
          pending.error = String(obj.error?.message || obj.message || obj.error || "codex exec turn failed");
        }
      };

      child.stdout?.on("data", (chunk) => {
        if (chunk && chunk.length > 0) pending.resetIdleTimer?.();
        const decoded = stdoutDecoder.write(chunk);
        if (!decoded) return;
        buf = buf ? buf + decoded : decoded;
        let start = 0;
        let nl;
        while ((nl = buf.indexOf("\n", start)) >= 0) {
          handleExecLine(buf.slice(start, nl));
          start = nl + 1;
        }
        if (start > 0) buf = start < buf.length ? buf.slice(start) : "";
      });

      child.stderr?.on("data", (chunk) => {
        if (chunk && chunk.length > 0) pending.resetIdleTimer?.();
        const decoded = stderrDecoder.write(chunk);
        if (decoded) stderr = (stderr + decoded).slice(-2500);
      });

      child.on("error", (err) => {
        finish(new Error(`Failed to spawn codex exec (${this.codexBin}): ${err?.message || String(err)}`));
      });

      child.on("close", (code) => {
        const tail = (buf + stdoutDecoder.end()).trim();
        buf = "";
        if (tail) {
          for (const line of tail.split(/\r?\n/)) {
            handleExecLine(line);
          }
        }
        const errTail = stderrDecoder.end();
        if (errTail) stderr = (stderr + errTail).slice(-2500);

        const finalWorkLog = pending.workLog
          .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
          .slice(-MAX_WORKLOG_ENTRIES);
        const finalPlanSteps = Array.isArray(pending.planSteps) ? pending.planSteps : [];
        const finalUsage = this._computeTurnUsage(pending, pending.finalResultObj);

        if (pending.error || (code !== 0 && !pending.finalResultObj)) {
          const err = new Error(
            pending.error || `codex exec exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
          );
          err.exitCode = code;
          err.workLog = finalWorkLog;
          err.planSteps = finalPlanSteps;
          err.usage = finalUsage;
          if (this.conversationId) err.conversationId = this.conversationId;
          finish(err);
          return;
        }

        this.turnCount++;
        pending.accumulator.markFinal();
        if (pending.accumulator.accumulatedText && pending.onProgress) {
          this._emitProgress(pending, {
            summary: "已完成回复",
            stepType: "agent_response",
            state: "DONE",
            toolName: "",
            stepIndex: pending.stepSeq,
            conversationId: this.conversationId || "",
            workLog: finalWorkLog,
            planSteps: finalPlanSteps.length > 0 ? finalPlanSteps : null,
            usage: hasEffectiveUsageTokens(finalUsage) ? finalUsage : null,
            isFinalText: true,
          });
        }

        const finalResponse =
          pending.accumulator.accumulatedText.trim() ||
          [...pending.textByItemId.values()]
            .map((s) => String(s || "").trim())
            .filter(Boolean)
            .join("\n\n")
            .trim() ||
          [...pending.commentaryByItemId.values()]
            .map((s) => String(s || "").trim())
            .filter(Boolean)
            .join("\n\n")
            .trim();

        const convId = this.conversationId || cleanResumeId || "";
        finish(null, {
          provider: "codex",
          transport: "exec",
          conversationId: convId,
          conversation_id: convId,
          threadId: convId,
          response: finalResponse,
          text: finalResponse,
          workLog: finalWorkLog,
          planSteps: finalPlanSteps,
          pendingAskUserQuestions: [],
          usage: finalUsage,
          rawResult: pending.finalResultObj || {},
          _meta: {
            provider: "codex",
            transport: "exec",
            fallbackReason: this.fallbackReason || "",
            streamSeq: pending.accumulator.streamSeq,
            stepCount: finalWorkLog.length,
            stderrTail: stderr.trim().slice(-400),
          },
        });
      });

      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end(String(prompt ?? ""));
        }
      } catch (err) {
        killChildProcess(child);
        finish(new Error(`Failed to write prompt to codex exec stdin: ${err?.message || String(err)}`));
      }
    });
  }

  async abortTurn(reason = "Turn aborted by caller") {
    const pending = this._pendingTurn;
    if (pending) {
      if (pending.transport === "app-server" && pending.threadId && pending.turnId && this.child?.stdin?.writable) {
        try {
          this._sendRpcNotification("turn/interrupt", {
            threadId: pending.threadId,
            turnId: pending.turnId,
          });
        } catch {
          // Best-effort interrupt before closing
        }
      }
      const err = makeAbortError(reason);
      err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
      err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
      err.usage = this._computeTurnUsage(pending, null);
      if (this.conversationId) err.conversationId = this.conversationId;

      if (pending.transport === "exec" && typeof pending.finish === "function") {
        killChildProcess(pending.child, 500);
        pending.finish(err);
      } else {
        this._pendingTurn = null;
        cancelTurnApprovalWaits(pending, reason);
        if (pending.timer) clearTimeout(pending.timer);
        if (pending.idleTimer) clearTimeout(pending.idleTimer);
        pending.reject(err);
      }
    }
    await this.closeAndWait({ immediate: true });
  }

  _clearCloseTimers() {
    if (this._killTimer) {
      clearTimeout(this._killTimer);
      this._killTimer = null;
    }
    if (this._forceTimer) {
      clearTimeout(this._forceTimer);
      this._forceTimer = null;
    }
  }

  close({ immediate = false } = {}) {
    this._closedByCaller = true;
    this.alive = false;

    if (this._execChild && this._execChild.exitCode === null) {
      killChildProcess(this._execChild, immediate ? 500 : 1500);
    }

    const child = this.child;
    if (!child) {
      this._clearCloseTimers();
      this._exitResolve?.();
      return;
    }

    const isChildExited = () => child.exitCode !== null || child.signalCode !== null;
    const sendTerm = () => {
      this._killTimer = null;
      if (isChildExited()) {
        this._clearCloseTimers();
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
      if (!this._forceTimer) {
        this._forceTimer = setTimeout(() => {
          this._forceTimer = null;
          try {
            if (!isChildExited()) child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }, 1500);
        this._forceTimer.unref?.();
      }
    };

    if (this._closing) {
      if (immediate && this._killTimer) {
        clearTimeout(this._killTimer);
        this._killTimer = null;
        sendTerm();
      }
      return;
    }
    this._closing = true;
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Ignore
    }
    if (isChildExited()) {
      this._clearCloseTimers();
      return;
    }
    if (immediate) {
      sendTerm();
    } else {
      this._killTimer = setTimeout(sendTerm, 500);
      this._killTimer.unref?.();
    }
  }

  async closeAndWait({ immediate = true, waitMs = 2500 } = {}) {
    const activeExec = this._execChild;
    const execExitPromise =
      activeExec && activeExec.exitCode === null && activeExec.signalCode === null
        ? new Promise((resolve) => {
            activeExec.once("close", resolve);
            activeExec.once("exit", resolve);
          })
        : Promise.resolve();
    this.close({ immediate });
    await Promise.race([
      Promise.all([this._exitPromise, execExitPromise]),
      new Promise((resolve) => {
        const t = setTimeout(resolve, waitMs);
        t.unref?.();
      }),
    ]);
  }
}
