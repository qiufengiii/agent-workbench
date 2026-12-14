import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  AgyStreamSession,
  buildAgyPermissionArgs,
  buildToolWorkLogEntry,
  extractTurnUsage,
  resolveContextWindowMax,
} from "./agy-pool.mjs";

export const DEFAULT_PROVIDER_ID = "agy";

const MAX_WORKLOG_ENTRIES = 48;
const DEFAULT_DETECT_TIMEOUT_MS = 3500;
const DEFAULT_DETECT_CACHE_TTL_MS = 30_000;

const COMMON_BIN_DIRS = [
  path.join(os.homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  path.join(os.homedir(), ".npm-global", "bin"),
  path.join(os.homedir(), ".cargo", "bin"),
];

export const PROVIDER_PRESETS = Object.freeze({
  agy: {
    id: "agy",
    name: "Antigravity (agy)",
    binary: "agy",
    versionArgs: ["--version"],
    defaultModel: "gemini-2.5-pro",
    capabilities: {
      streaming: true,
      resume: true,
      effort: true,
      permissionModes: ["readonly", "safe_auto", "full_auto"],
      warmPool: true,
    },
    models: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", baseId: "gemini-2.5-pro", effort: "", provider: "Google", contextWindowMax: 1_000_000 },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", baseId: "gemini-2.5-flash", effort: "", provider: "Google", contextWindowMax: 1_000_000 },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1", baseId: "claude-opus-4-1", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", baseId: "claude-sonnet-4-5", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "gpt-5", label: "GPT-5", baseId: "gpt-5", effort: "", provider: "OpenAI", contextWindowMax: 272_000 },
    ],
  },
  claude: {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    versionArgs: ["--version"],
    defaultModel: "sonnet",
    capabilities: {
      streaming: true,
      resume: true,
      effort: true,
      permissionModes: ["readonly", "safe_auto", "full_auto"],
      warmPool: false,
    },
    models: [
      { id: "opus", label: "Claude Opus (Latest)", baseId: "claude-opus", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "sonnet", label: "Claude Sonnet (Latest)", baseId: "claude-sonnet", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "haiku", label: "Claude Haiku (Latest)", baseId: "claude-haiku", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "claude-opus-4-1", label: "Claude Opus 4.1", baseId: "claude-opus-4-1", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
      { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", baseId: "claude-sonnet-4-5", effort: "", provider: "Anthropic", contextWindowMax: 200_000 },
    ],
  },
  codex: {
    id: "codex",
    name: "Codex CLI",
    binary: "codex",
    versionArgs: ["--version"],
    defaultModel: "gpt-5",
    capabilities: {
      streaming: true,
      resume: true,
      effort: true,
      permissionModes: ["readonly", "safe_auto", "full_auto"],
      warmPool: false,
    },
    models: [
      { id: "gpt-5", label: "GPT-5", baseId: "gpt-5", effort: "", provider: "OpenAI", contextWindowMax: 272_000 },
      { id: "gpt-5-codex", label: "GPT-5 Codex", baseId: "gpt-5-codex", effort: "", provider: "OpenAI", contextWindowMax: 272_000 },
      { id: "o3", label: "OpenAI o3", baseId: "o3", effort: "", provider: "OpenAI", contextWindowMax: 272_000 },
      { id: "o4-mini", label: "OpenAI o4-mini", baseId: "o4-mini", effort: "", provider: "OpenAI", contextWindowMax: 272_000 },
    ],
  },
});

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a CLI binary name to its absolute executable path, searching both PATH
 * and common macOS/Linux user binary directories (helps when launched from .app bundle).
 */
export function resolveBinaryPath(bin, { env = process.env, extraDirs = COMMON_BIN_DIRS } = {}) {
  const raw = String(bin || "").trim();
  if (!raw) return "";
  if (raw.includes(path.sep) || (process.platform === "win32" && raw.includes("/"))) {
    const resolved = path.resolve(raw);
    return isExecutableFile(resolved) ? resolved : "";
  }
  const pathEntries = String(env?.PATH || "")
    .split(path.delimiter)
    .filter(Boolean);
  const dirs = [];
  const seen = new Set();
  for (const d of [...pathEntries, ...(Array.isArray(extraDirs) ? extraDirs : [])]) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    dirs.push(d);
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, raw);
    if (isExecutableFile(candidate)) return candidate;
  }
  return "";
}

function defaultExecFile(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: DEFAULT_DETECT_TIMEOUT_MS, maxBuffer: 256 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function parseVersionLine(stdout = "", stderr = "") {
  const raw = `${stdout}\n${stderr}`
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .trim();
  if (!raw) return "";
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim()) || "";
  return firstLine.trim().slice(0, 120);
}

function makeAbortError(reason = "Turn aborted by caller") {
  const err = new Error(String(reason || "Turn aborted by caller"));
  err.code = "TURN_ABORTED";
  err.aborted = true;
  return err;
}

function killChildGracefully(child, forceDelayMs = 1500) {
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore
  }
  const forceTimer = setTimeout(() => {
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {
      // Ignore
    }
  }, forceDelayMs);
  forceTimer.unref?.();
}

function normalizeEffort(effort) {
  const e = String(effort || "").trim().toLowerCase();
  if (["none", "low", "medium", "high", "xhigh", "max"].includes(e)) return e;
  return "";
}

// ==================== CLI Arg Builders ====================

export function mapPermissionModeForClaude(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "plan") return "plan";
  if (norm === "safe_auto" || norm === "acceptedits" || norm === "accept-edits") return "acceptEdits";
  if (norm === "full_auto" || norm === "bypass" || norm === "bypasspermissions") return "bypassPermissions";
  if (["auto", "manual", "dontask"].includes(norm)) {
    return norm === "dontask" ? "dontAsk" : norm;
  }
  return "";
}

export function mapPermissionModeForCodex(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "read-only" || norm === "plan") return "read-only";
  if (norm === "safe_auto" || norm === "workspace-write" || norm === "accept-edits") return "workspace-write";
  if (norm === "full_auto" || norm === "danger-full-access" || norm === "bypass") return "danger-full-access";
  return "";
}

export function buildClaudeCliArgs({
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  extraArgs = [],
} = {}) {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  const cleanResume = String(resumeId || "").trim();
  if (cleanResume) {
    args.push("--resume", cleanResume);
  }
  const cleanModel = String(model || "").trim();
  if (cleanModel) {
    args.push("--model", cleanModel);
  }
  const cleanEffort = normalizeEffort(effort);
  if (cleanEffort && cleanEffort !== "none") {
    args.push("--effort", cleanEffort);
  }
  const claudePerm = mapPermissionModeForClaude(permissionMode);
  if (claudePerm) {
    args.push("--permission-mode", claudePerm);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs.map((a) => String(a)));
  }
  return args;
}

export function buildCodexCliArgs({
  cwd = "",
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  extraArgs = [],
} = {}) {
  const cleanResume = String(resumeId || "").trim();
  const cleanModel = String(model || "").trim();
  const cleanEffort = normalizeEffort(effort);
  const codexSandbox = mapPermissionModeForCodex(permissionMode);
  const args = cleanResume ? ["exec", "resume", "--json"] : ["exec", "--json"];

  if (!cleanResume && cwd) {
    args.push("-C", String(cwd));
  }
  if (cleanModel) {
    args.push("--model", cleanModel);
  }
  if (!cleanResume && codexSandbox) {
    args.push("--sandbox", codexSandbox);
  } else if (cleanResume && codexSandbox === "danger-full-access") {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  }
  if (cleanEffort && cleanEffort !== "none") {
    args.push("-c", `model_reasoning_effort="${cleanEffort}"`);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs.map((a) => String(a)));
  }
  if (cleanResume) {
    args.push(cleanResume);
  }
  // Read prompt from stdin safely without shell-escaping or ARG_MAX limits
  args.push("-");
  return args;
}

function buildAgyCliArgs({ model = "", effort = "", permissionMode = "", resumeId = "", extraArgs = [] } = {}) {
  const args = [];
  const cleanModel = String(model || "").trim();
  if (cleanModel) args.push("--model", cleanModel);
  const cleanEffort = normalizeEffort(effort);
  if (cleanEffort) args.push("--effort", cleanEffort);
  const cleanResume = String(resumeId || "").trim();
  if (cleanResume) args.push("--resume", cleanResume);
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    args.push(...extraArgs.map((a) => String(a)));
  }
  return permissionMode ? buildAgyPermissionArgs(permissionMode, args) : args;
}

// ==================== Stream Parsers ====================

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
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function mapClaudeToolName(name) {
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

function mapClaudeToolParams(name, input = {}) {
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

export function createClaudeStreamState(initialModel = "") {
  return {
    conversationId: "",
    model: String(initialModel || "").trim(),
    stepSeq: 0,
    workLog: [],
    planSteps: null,
    toolByUseId: new Map(),
    textChunks: [],
    usageSteps: [],
    finalText: "",
    finalResultObj: null,
    error: "",
    startedAt: Date.now(),
  };
}

export function parseClaudeStreamEvent(obj, state) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.session_id) state.conversationId = String(obj.session_id).trim();
  const type = String(obj.type || "").trim();

  if (type === "system") {
    if (obj.model) state.model = String(obj.model).trim();
    return null;
  }

  if (type === "assistant") {
    const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
    if (msg.model) state.model = String(msg.model).trim();
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const stepIndex = ++state.stepSeq;
    if (msg.usage && typeof msg.usage === "object") {
      state.usageSteps.push({
        step_index: stepIndex,
        model: msg.model || state.model,
        usage: msg.usage,
      });
    }

    let progressSummary = "";
    let lastToolName = "";
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && typeof b.text === "string" && b.text) {
        state.textChunks.push(b.text);
        if (!progressSummary) progressSummary = "正在生成回复...";
      } else if (b.type === "thinking") {
        const thinkText = String(b.thinking ?? b.text ?? "").trim();
        if (thinkText) {
          upsertWorkLog(state.workLog, {
            id: `think_${stepIndex}_${i}`,
            kind: "thinking",
            stepIndex,
            state: "done",
            text: thinkText.slice(0, 3500),
            durationMs: 0,
          });
          if (!progressSummary) progressSummary = "已完成阶段思考";
        }
      } else if (b.type === "tool_use") {
        const mappedName = mapClaudeToolName(b.name);
        const mappedParams = mapClaudeToolParams(b.name, b.input);
        const entry = buildToolWorkLogEntry({
          stepIndex: stepIndex + i * 0.01,
          toolName: mappedName,
          parameters: mappedParams,
          output: "",
          state: "ACTIVE",
        });
        if (b.id) {
          entry.id = `tool_${b.id}`;
          state.toolByUseId.set(String(b.id), { entry, mappedName, mappedParams });
        }
        upsertWorkLog(state.workLog, entry);
        lastToolName = mappedName;
        const detail = entry.target && entry.target !== mappedName ? `: ${entry.target}` : "";
        progressSummary = `执行 ${mappedName}${detail}`;
      }
    }

    const usage = extractTurnUsage(null, state.usageSteps, state.model);
    if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);
    return {
      summary: progressSummary,
      stepType: lastToolName ? "tool" : "agent_response",
      state: lastToolName ? "ACTIVE" : "DONE",
      toolName: lastToolName,
      stepIndex,
      conversationId: state.conversationId,
      workLog: state.workLog.map((w) => ({ ...w })),
      planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
      usage,
    };
  }

  if (type === "user") {
    const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
    let progress = null;
    for (const b of blocks) {
      if (!b || b.type !== "tool_result") continue;
      const rec = state.toolByUseId.get(String(b.tool_use_id || ""));
      if (!rec) continue;
      const outText = extractTextContent(b.content);
      const updated = buildToolWorkLogEntry({
        stepIndex: rec.entry.stepIndex,
        toolName: rec.mappedName,
        parameters: rec.mappedParams,
        output: outText,
        state: b.is_error ? "ERROR" : "DONE",
      });
      updated.id = rec.entry.id;
      upsertWorkLog(state.workLog, updated);
      const usage = extractTurnUsage(null, state.usageSteps, state.model);
      if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);
      const detail = updated.target && updated.target !== rec.mappedName ? `: ${updated.target}` : "";
      progress = {
        summary: `完成 ${rec.mappedName}${detail}`,
        stepType: "tool",
        state: b.is_error ? "ERROR" : "DONE",
        toolName: rec.mappedName,
        stepIndex: rec.entry.stepIndex,
        conversationId: state.conversationId,
        workLog: state.workLog.map((w) => ({ ...w })),
        planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
        usage,
      };
    }
    return progress;
  }

  if (type === "result") {
    state.finalResultObj = obj;
    if (typeof obj.result === "string" && obj.result.trim()) {
      state.finalText = obj.result.trim();
    }
    if (obj.is_error || String(obj.subtype || "").startsWith("error")) {
      state.error = String(obj.error || obj.result || `claude turn failed (${obj.subtype || "error"})`);
    }
    return null;
  }

  return null;
}

export function createCodexStreamState(initialModel = "") {
  return {
    conversationId: "",
    model: String(initialModel || "").trim(),
    stepSeq: 0,
    workLog: [],
    planSteps: null,
    textByItemId: new Map(),
    usageSteps: [],
    finalResultObj: null,
    error: "",
    startedAt: Date.now(),
  };
}

export function parseCodexStreamEvent(obj, state) {
  if (!obj || typeof obj !== "object") return null;
  const type = String(obj.type || "").trim();

  if (type === "thread.started") {
    const tid = String(obj.thread_id || obj.session_id || "").trim();
    if (tid) state.conversationId = tid;
    return null;
  }

  if (type === "turn.started") {
    return {
      summary: "正在思考与执行...",
      stepType: "agent_response",
      state: "ACTIVE",
      toolName: "",
      stepIndex: state.stepSeq,
      conversationId: state.conversationId,
      workLog: state.workLog.map((w) => ({ ...w })),
      planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
      usage: extractTurnUsage(null, state.usageSteps, state.model),
    };
  }

  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = obj.item && typeof obj.item === "object" ? obj.item : {};
    const itemId = String(item.id || `item_${++state.stepSeq}`);
    const itemType = String(item.type || "").trim();
    const isDone = type === "item.completed";
    const stepIndex = ++state.stepSeq;

    let summary = "";
    let toolName = "";
    let stepType = "tool";

    if (itemType === "agent_message" || itemType === "message") {
      const txt = typeof item.text === "string" ? item.text : extractTextContent(item.content);
      if (txt) state.textByItemId.set(itemId, txt);
      stepType = "agent_response";
      summary = isDone ? "已完成阶段回复" : "正在生成回复...";
    } else if (itemType === "reasoning") {
      const txt = String(item.text || item.summary || "").trim();
      if (txt) {
        upsertWorkLog(state.workLog, {
          id: `think_${itemId}`,
          kind: "thinking",
          stepIndex,
          state: isDone ? "done" : "running",
          text: txt.slice(0, 3500),
          durationMs: 0,
        });
      }
      stepType = "agent_response";
      summary = isDone ? "已完成阶段思考" : "正在思考...";
    } else if (itemType === "command_execution") {
      toolName = "run_command";
      const exitCode = Number.isFinite(Number(item.exit_code)) ? Number(item.exit_code) : null;
      const failed = isDone && ((exitCode !== null && exitCode !== 0) || item.status === "failed");
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "run_command",
        parameters: { CommandLine: item.command || "" },
        output: String(item.aggregated_output ?? item.output ?? ""),
        state: isDone ? (failed ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      if (exitCode !== null) entry.exitCode = exitCode;
      upsertWorkLog(state.workLog, entry);
      const detail = entry.target && entry.target !== toolName ? `: ${entry.target}` : "";
      summary = `${isDone ? "完成" : "执行"} ${toolName}${detail}`;
    } else if (itemType === "file_change") {
      toolName = "edit_file";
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
      upsertWorkLog(state.workLog, entry);
      summary = `${isDone ? "完成" : "执行"} edit_file${firstPath ? `: ${firstPath}` : ""}`;
    } else if (itemType === "mcp_tool_call") {
      toolName = "call_mcp_tool";
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "call_mcp_tool",
        parameters: { ServerName: item.server || "", ToolName: item.tool || "" },
        output: typeof item.result === "string" ? item.result : JSON.stringify(item.result || item.error || ""),
        state: isDone ? (item.error ? "ERROR" : "DONE") : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(state.workLog, entry);
      summary = `${isDone ? "完成" : "执行"} MCP ${item.server || ""}/${item.tool || ""}`.trim();
    } else if (itemType === "web_search") {
      toolName = "search_web";
      const entry = buildToolWorkLogEntry({
        stepIndex,
        toolName: "search_web",
        parameters: { query: item.query || "" },
        output: "",
        state: isDone ? "DONE" : "ACTIVE",
      });
      entry.id = `tool_${itemId}`;
      upsertWorkLog(state.workLog, entry);
      summary = `${isDone ? "完成" : "执行"} search_web${item.query ? `: ${item.query}` : ""}`;
    } else if (itemType === "todo_list" && Array.isArray(item.items)) {
      state.planSteps = item.items.map((it, idx) => ({
        title: String(it.text || it.title || `步骤 ${idx + 1}`).trim(),
        status: it.completed ? "done" : "pending",
      }));
      summary = `更新计划步骤 (${state.planSteps.filter((s) => s.status === "done").length}/${state.planSteps.length})`;
    } else {
      return null;
    }

    const usage = extractTurnUsage(null, state.usageSteps, state.model);
    if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);
    return {
      summary,
      stepType,
      state: isDone ? "DONE" : "ACTIVE",
      toolName,
      stepIndex,
      conversationId: state.conversationId,
      workLog: state.workLog.map((w) => ({ ...w })),
      planSteps: state.planSteps ? state.planSteps.map((s) => ({ ...s })) : null,
      usage,
    };
  }

  if (type === "turn.completed") {
    state.finalResultObj = obj;
    if (obj.usage && typeof obj.usage === "object") {
      state.usageSteps.push({
        step_index: ++state.stepSeq,
        model: obj.model || state.model,
        usage: obj.usage,
      });
    }
    return null;
  }

  if (type === "turn.failed" || type === "error") {
    state.error = String(obj.error?.message || obj.message || obj.error || "codex turn failed");
    return null;
  }

  return null;
}

// ==================== Generic Subprocess JSONL Runner ====================

function runJsonlSubprocess({
  providerId,
  bin,
  args,
  prompt,
  cwd,
  env,
  signal,
  timeoutMs = 0,
  spawnFn = spawn,
  onLine,
  onClose,
}) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason || `${providerId} turn aborted before start`));
  }

  return new Promise((resolve, reject) => {
    let child;
    const effectiveCwd = cwd || process.cwd();
    try {
      child = spawnFn(bin, args, {
        cwd: effectiveCwd,
        env: { ...process.env, ...(env || {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(new Error(`Failed to spawn ${providerId} (${bin}): ${err?.message || String(err)}`));
      return;
    }

    let settled = false;
    let buf = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => {
      killChildGracefully(child);
      finish(makeAbortError(signal?.reason || `${providerId} turn aborted by signal`));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        killChildGracefully(child);
        const err = new Error(`${providerId} turn timed out after ${timeoutMs}ms`);
        err.timedOut = true;
        finish(err);
      }, timeoutMs);
      timer.unref?.();
    }

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      try {
        onLine(obj);
      } catch {
        // Ignore handler error on malformed event
      }
    };

    child.stdout?.on("data", (chunk) => {
      const decoded = stdoutDecoder.write(chunk);
      if (!decoded) return;
      buf = buf ? buf + decoded : decoded;
      let start = 0;
      let nl;
      while ((nl = buf.indexOf("\n", start)) >= 0) {
        processLine(buf.slice(start, nl));
        start = nl + 1;
      }
      if (start > 0) buf = start < buf.length ? buf.slice(start) : "";
    });

    child.stderr?.on("data", (chunk) => {
      const decoded = stderrDecoder.write(chunk);
      if (decoded) stderr = (stderr + decoded).slice(-2500);
    });

    child.on("error", (err) => {
      finish(new Error(`Failed to spawn ${providerId} (${bin}): ${err?.message || String(err)}`));
    });

    child.on("close", (code) => {
      const tail = (buf + stdoutDecoder.end()).trim();
      buf = "";
      if (tail) {
        for (const line of tail.split(/\r?\n/)) {
          processLine(line);
        }
      }
      const errTail = stderrDecoder.end();
      if (errTail) stderr = (stderr + errTail).slice(-2500);
      try {
        const result = onClose({ code, stderr: stderr.trim() });
        finish(null, result);
      } catch (err) {
        finish(err);
      }
    });

    // Write prompt to stdin and close stdin so CLI starts executing immediately
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end(String(prompt ?? ""));
      }
    } catch (err) {
      killChildGracefully(child);
      finish(new Error(`Failed to write prompt to ${providerId} stdin: ${err?.message || String(err)}`));
    }
  });
}

// ==================== Built-in Provider Adapters ====================

function createAgyAdapter() {
  const preset = PROVIDER_PRESETS.agy;
  return {
    ...preset,
    async run({
      prompt,
      cwd = process.cwd(),
      model = "",
      effort = "",
      permissionMode = "",
      resumeId = "",
      onProgress = null,
      signal = null,
      timeoutMs = 120_000,
      idleTimeoutMs = 0,
      pool = null,
      bin = "",
      env = null,
      extraArgs = [],
      brainDirs = undefined,
    } = {}) {
      if (signal?.aborted) {
        throw makeAbortError(signal.reason || "agy turn aborted before start");
      }

      // Delegate to an existing AgySessionPool when provided and no custom model/effort/bin override prevents pool reuse
      const canUsePool = Boolean(pool && typeof pool.runMainTurn === "function" && !model && !effort && !bin && (!extraArgs || extraArgs.length === 0));
      if (canUsePool) {
        const { result, warmHit } = await pool.runMainTurn({
          prompt,
          resumeConversationId: resumeId || undefined,
          timeoutMs,
          idleTimeoutMs,
          onProgress,
          permissionMode,
        });
        const defaultModel = this?.defaultModel || preset.defaultModel;
        const usage = result.usage || extractTurnUsage(result, [], model || defaultModel);
        return {
          provider: "agy",
          conversationId: String(result.conversation_id || resumeId || ""),
          response: String(result.response ?? result.text ?? ""),
          workLog: Array.isArray(result.workLog) ? result.workLog : [],
          planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
          pendingAskUserQuestions: Array.isArray(result.pendingAskUserQuestions) ? result.pendingAskUserQuestions : [],
          usage,
          warmHit: Boolean(warmHit),
          rawResult: result,
        };
      }

      const agyBin = String(bin || "").trim() || resolveBinaryPath(preset.binary, { env }) || preset.binary;
      const cliArgs = buildAgyCliArgs({ model, effort, permissionMode, resumeId, extraArgs });
      const session = new AgyStreamSession({
        agyBin,
        args: cliArgs,
        cwd,
        env: env || undefined,
        model: model || "",
        permissionMode: permissionMode || "",
        ...(brainDirs ? { brainDirs } : {}),
      });

      const onAbort = () => {
        void session.abortTurn(signal?.reason || "agy turn aborted by signal");
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        const result = await session.sendTurn(prompt, timeoutMs, { onProgress, idleTimeoutMs });
        const defaultModel = this?.defaultModel || preset.defaultModel;
        const usage = result.usage || extractTurnUsage(result, [], session.model || model || defaultModel);
        return {
          provider: "agy",
          conversationId: String(result.conversation_id || session.conversationId || resumeId || ""),
          response: String(result.response ?? result.text ?? ""),
          workLog: Array.isArray(result.workLog) ? result.workLog : [],
          planSteps: Array.isArray(result.planSteps) ? result.planSteps : [],
          pendingAskUserQuestions: Array.isArray(result.pendingAskUserQuestions) ? result.pendingAskUserQuestions : [],
          usage,
          warmHit: false,
          rawResult: result,
        };
      } finally {
        if (signal) signal.removeEventListener("abort", onAbort);
        session.close({ immediate: false });
      }
    },
  };
}

function createClaudeAdapter() {
  const preset = PROVIDER_PRESETS.claude;
  return {
    ...preset,
    async run({
      prompt,
      cwd = process.cwd(),
      model = "",
      effort = "",
      permissionMode = "",
      resumeId = "",
      onProgress = null,
      signal = null,
      timeoutMs = 120_000,
      bin = "",
      env = null,
      extraArgs = [],
      spawnFn = spawn,
    } = {}) {
      const claudeBin = String(bin || "").trim() || resolveBinaryPath(preset.binary, { env }) || preset.binary;
      const args = buildClaudeCliArgs({ model, effort, permissionMode, resumeId, extraArgs });
      const defaultModel = this?.defaultModel || preset.defaultModel;
      const state = createClaudeStreamState(model || defaultModel);

      return runJsonlSubprocess({
        providerId: "claude",
        bin: claudeBin,
        args,
        prompt,
        cwd,
        env,
        signal,
        timeoutMs,
        spawnFn,
        onLine(obj) {
          const prog = parseClaudeStreamEvent(obj, state);
          if (prog && typeof onProgress === "function") {
            try {
              onProgress(prog);
            } catch {
              // Ignore progress callback error
            }
          }
        },
        onClose({ code, stderr }) {
          const finalWorkLog = state.workLog
            .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
            .slice(-MAX_WORKLOG_ENTRIES);
          const usage = extractTurnUsage(state.finalResultObj, state.usageSteps, state.model || model || defaultModel);
          if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);

          if (state.error || (code !== 0 && !state.finalResultObj)) {
            const err = new Error(
              state.error || `claude exited with code ${code}${stderr ? `: ${stderr}` : ""}`,
            );
            err.exitCode = code;
            err.workLog = finalWorkLog;
            err.usage = usage;
            if (state.conversationId) err.conversationId = state.conversationId;
            throw err;
          }

          const response = state.finalText || state.textChunks.join("\n").trim();
          return {
            provider: "claude",
            conversationId: state.conversationId || String(resumeId || ""),
            response,
            workLog: finalWorkLog,
            planSteps: Array.isArray(state.planSteps) ? state.planSteps : [],
            pendingAskUserQuestions: [],
            usage,
            rawResult: state.finalResultObj || {},
          };
        },
      });
    },
  };
}

function createCodexAdapter() {
  const preset = PROVIDER_PRESETS.codex;
  return {
    ...preset,
    async run({
      prompt,
      cwd = process.cwd(),
      model = "",
      effort = "",
      permissionMode = "",
      resumeId = "",
      onProgress = null,
      signal = null,
      timeoutMs = 120_000,
      bin = "",
      env = null,
      extraArgs = [],
      spawnFn = spawn,
    } = {}) {
      const codexBin = String(bin || "").trim() || resolveBinaryPath(preset.binary, { env }) || preset.binary;
      const args = buildCodexCliArgs({ cwd, model, effort, permissionMode, resumeId, extraArgs });
      const defaultModel = this?.defaultModel || preset.defaultModel;
      const state = createCodexStreamState(model || defaultModel);

      return runJsonlSubprocess({
        providerId: "codex",
        bin: codexBin,
        args,
        prompt,
        cwd,
        env,
        signal,
        timeoutMs,
        spawnFn,
        onLine(obj) {
          const prog = parseCodexStreamEvent(obj, state);
          if (prog && typeof onProgress === "function") {
            try {
              onProgress(prog);
            } catch {
              // Ignore progress callback error
            }
          }
        },
        onClose({ code, stderr }) {
          const finalWorkLog = state.workLog
            .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
            .slice(-MAX_WORKLOG_ENTRIES);
          const usage = extractTurnUsage(state.finalResultObj, state.usageSteps, state.model || model || defaultModel);
          if (!usage.durationMs) usage.durationMs = Math.max(0, Date.now() - state.startedAt);

          if (state.error || (code !== 0 && !state.finalResultObj)) {
            const err = new Error(
              state.error || `codex exited with code ${code}${stderr ? `: ${stderr}` : ""}`,
            );
            err.exitCode = code;
            err.workLog = finalWorkLog;
            err.usage = usage;
            if (state.conversationId) err.conversationId = state.conversationId;
            throw err;
          }

          const response = [...state.textByItemId.values()].join("\n\n").trim();
          return {
            provider: "codex",
            conversationId: state.conversationId || String(resumeId || ""),
            response,
            workLog: finalWorkLog,
            planSteps: Array.isArray(state.planSteps) ? state.planSteps : [],
            pendingAskUserQuestions: [],
            usage,
            rawResult: state.finalResultObj || {},
          };
        },
      });
    },
  };
}

// ==================== ProviderRegistry ====================

export class ProviderRegistry {
  constructor({ registerDefaults = true } = {}) {
    this._adapters = new Map();
    this._detectCache = null;
    this._detectCacheAt = 0;

    if (registerDefaults) {
      this.register("agy", createAgyAdapter());
      this.register("claude", createClaudeAdapter());
      this.register("codex", createCodexAdapter());
    }
  }

  getDefaultId() {
    return DEFAULT_PROVIDER_ID;
  }

  register(id, adapter) {
    const cleanId = String(id || adapter?.id || "").trim().toLowerCase();
    if (!cleanId) throw new Error("Provider id is required");
    if (!adapter || typeof adapter.run !== "function") {
      throw new Error(`Provider adapter "${cleanId}" must implement run(options)`);
    }
    this._adapters.set(cleanId, {
      id: cleanId,
      name: String(adapter.name || cleanId),
      binary: String(adapter.binary || cleanId),
      versionArgs: Array.isArray(adapter.versionArgs) ? [...adapter.versionArgs] : ["--version"],
      defaultModel: String(adapter.defaultModel || ""),
      models: Array.isArray(adapter.models)
        ? adapter.models.map((m) => ({
            ...m,
            contextWindowMax: m.contextWindowMax || resolveContextWindowMax(m.id),
          }))
        : [],
      capabilities: {
        streaming: true,
        resume: true,
        effort: false,
        permissionModes: ["readonly", "safe_auto", "full_auto"],
        warmPool: false,
        ...(adapter.capabilities || {}),
      },
      run: adapter.run,
    });
    this._detectCache = null;
    return this;
  }

  unregister(id) {
    const cleanId = String(id || "").trim().toLowerCase();
    this._detectCache = null;
    return this._adapters.delete(cleanId);
  }

  registerModelPresets(providerId, models = [], { prepend = false, replace = false, defaultModel = "" } = {}) {
    const cleanId = String(providerId || "").trim().toLowerCase();
    const adapter = this._adapters.get(cleanId);
    if (!adapter) {
      return { ok: false, providerId: cleanId, added: 0, updated: 0, total: 0, models: [] };
    }

    const incoming = [];
    const incomingIds = new Set();
    for (const rawModel of Array.isArray(models) ? models : []) {
      if (!rawModel || typeof rawModel !== "object") continue;
      const modelId = String(rawModel.id || "").trim();
      if (!modelId || incomingIds.has(modelId)) continue;
      incomingIds.add(modelId);
      incoming.push({
        ...rawModel,
        id: modelId,
        label: String(rawModel.label || modelId).trim(),
        baseId: String(rawModel.baseId || modelId).trim(),
        effort: String(rawModel.effort || ""),
        provider: String(rawModel.provider || ""),
        contextWindowMax: rawModel.contextWindowMax || resolveContextWindowMax(modelId),
      });
    }

    let added = 0;
    let updated = 0;

    if (replace) {
      adapter.models = incoming;
      added = incoming.length;
    } else if (prepend) {
      const existingById = new Map(adapter.models.map((m) => [m.id, m]));
      for (const m of incoming) {
        if (existingById.has(m.id)) updated += 1;
        else added += 1;
      }
      const remaining = adapter.models.filter((m) => !incomingIds.has(m.id));
      adapter.models = [...incoming, ...remaining];
    } else {
      const nextModels = adapter.models.map((m) => ({ ...m }));
      const indexById = new Map(nextModels.map((m, i) => [m.id, i]));
      for (const m of incoming) {
        if (indexById.has(m.id)) {
          nextModels[indexById.get(m.id)] = m;
          updated += 1;
        } else {
          indexById.set(m.id, nextModels.length);
          nextModels.push(m);
          added += 1;
        }
      }
      adapter.models = nextModels;
    }

    const cleanDefaultModel = String(defaultModel || "").trim();
    if (cleanDefaultModel) {
      adapter.defaultModel = cleanDefaultModel;
    }

    this._detectCache = null;
    return {
      ok: true,
      providerId: cleanId,
      added,
      updated,
      total: adapter.models.length,
      models: adapter.models.map((m) => ({ ...m })),
    };
  }

  has(id) {
    const cleanId = String(id || "").trim().toLowerCase();
    return this._adapters.has(cleanId);
  }

  get(id) {
    const cleanId = String(id || DEFAULT_PROVIDER_ID).trim().toLowerCase();
    return this._adapters.get(cleanId) || null;
  }

  list() {
    return [...this._adapters.values()].map((a) => ({
      id: a.id,
      name: a.name,
      binary: a.binary,
      defaultModel: a.defaultModel,
      models: a.models.map((m) => ({ ...m })),
      capabilities: { ...a.capabilities },
    }));
  }

  async detectOne(id, { binOverride = "", env = process.env, whichFn = null, execFileFn = defaultExecFile, timeoutMs = DEFAULT_DETECT_TIMEOUT_MS } = {}) {
    const adapter = this.get(id);
    if (!adapter) {
      return {
        id: String(id || ""),
        name: String(id || ""),
        available: false,
        binary: String(id || ""),
        binaryPath: "",
        version: "",
        defaultModel: "",
        models: [],
        capabilities: {},
        error: `Unknown provider: ${id}`,
      };
    }

    const binName = String(binOverride || adapter.binary || adapter.id).trim();
    const binaryPath = typeof whichFn === "function"
      ? String((await whichFn(binName)) || "").trim()
      : resolveBinaryPath(binName, { env });

    if (!binaryPath) {
      return {
        id: adapter.id,
        name: adapter.name,
        available: false,
        binary: binName,
        binaryPath: "",
        version: "",
        defaultModel: adapter.defaultModel,
        models: adapter.models.map((m) => ({ ...m })),
        capabilities: { ...adapter.capabilities },
        error: `CLI binary "${binName}" not found in PATH`,
      };
    }

    try {
      const { stdout, stderr } = await execFileFn(binaryPath, adapter.versionArgs, {
        env,
        timeout: timeoutMs,
      });
      return {
        id: adapter.id,
        name: adapter.name,
        available: true,
        binary: binName,
        binaryPath,
        version: parseVersionLine(stdout, stderr),
        defaultModel: adapter.defaultModel,
        models: adapter.models.map((m) => ({ ...m })),
        capabilities: { ...adapter.capabilities },
        error: "",
      };
    } catch (err) {
      return {
        id: adapter.id,
        name: adapter.name,
        available: false,
        binary: binName,
        binaryPath,
        version: "",
        defaultModel: adapter.defaultModel,
        models: adapter.models.map((m) => ({ ...m })),
        capabilities: { ...adapter.capabilities },
        error: err?.message || `Failed to execute ${binName} --version`,
      };
    }
  }

  async detectAll({
    providers = null,
    binOverrides = {},
    env = process.env,
    whichFn = null,
    execFileFn = defaultExecFile,
    cacheTtlMs = DEFAULT_DETECT_CACHE_TTL_MS,
    forceRefresh = false,
    timeoutMs = DEFAULT_DETECT_TIMEOUT_MS,
  } = {}) {
    const canUseCache =
      !forceRefresh &&
      !providers &&
      !whichFn &&
      execFileFn === defaultExecFile &&
      Object.keys(binOverrides || {}).length === 0 &&
      cacheTtlMs > 0 &&
      this._detectCache &&
      Date.now() - this._detectCacheAt < cacheTtlMs;

    if (canUseCache) {
      return this._detectCache.map((item) => ({
        ...item,
        models: item.models.map((m) => ({ ...m })),
        capabilities: { ...item.capabilities },
      }));
    }

    const ids = Array.isArray(providers) && providers.length > 0
      ? providers.map((p) => String(p).trim().toLowerCase()).filter(Boolean)
      : [...this._adapters.keys()];

    const results = await Promise.all(
      ids.map((id) =>
        this.detectOne(id, {
          binOverride: binOverrides?.[id] || "",
          env,
          whichFn,
          execFileFn,
          timeoutMs,
        }),
      ),
    );

    if (!providers && !whichFn && execFileFn === defaultExecFile && Object.keys(binOverrides || {}).length === 0) {
      this._detectCache = results;
      this._detectCacheAt = Date.now();
    }
    return results.map((item) => ({
      ...item,
      models: item.models.map((m) => ({ ...m })),
      capabilities: { ...item.capabilities },
    }));
  }

  async run(options = {}) {
    const providerId = String(options.provider || DEFAULT_PROVIDER_ID).trim().toLowerCase();
    const adapter = this.get(providerId);
    if (!adapter) {
      const known = [...this._adapters.keys()].join(", ");
      throw new Error(`Unsupported agent provider "${providerId}". Registered providers: ${known}`);
    }
    return adapter.run(options);
  }
}

export const defaultProviderRegistry = new ProviderRegistry({ registerDefaults: true });

export function registerModelPresets(providerId, models = [], options = {}) {
  const registry = options?.registry instanceof ProviderRegistry ? options.registry : defaultProviderRegistry;
  return registry.registerModelPresets(providerId, models, options);
}

export function applyPluginModelPresets(pluginHost, options = {}) {
  const registry = options?.registry instanceof ProviderRegistry ? options.registry : defaultProviderRegistry;
  const entries =
    pluginHost && typeof pluginHost.getModelPresetExtensions === "function"
      ? pluginHost.getModelPresetExtensions()
      : [];

  let applied = 0;
  let modelsAdded = 0;
  let modelsUpdated = 0;
  const touchedProviders = new Set();

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.providerId || !Array.isArray(entry.models)) continue;
    const res = registry.registerModelPresets(entry.providerId, entry.models, {
      defaultModel: entry.defaultModel || "",
      prepend: Boolean(entry.prepend),
      replace: Boolean(entry.replace),
    });
    if (res.ok) {
      applied += 1;
      modelsAdded += res.added;
      modelsUpdated += res.updated;
      touchedProviders.add(res.providerId);
    }
  }

  return {
    applied,
    modelsAdded,
    modelsUpdated,
    providers: [...touchedProviders],
  };
}

export function detectAvailableProviders(options = {}) {
  return defaultProviderRegistry.detectAll(options);
}

export function runWithProvider(options = {}) {
  const registry = options?.registry instanceof ProviderRegistry ? options.registry : defaultProviderRegistry;
  return registry.run(options);
}
