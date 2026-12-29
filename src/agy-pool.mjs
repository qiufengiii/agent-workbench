import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { normalizePlanSteps } from "./member-progress.mjs";
import { isExistingDir } from "./workspace-store.mjs";
import {
  classifyAskQuestionToolOutcome,
  extractAskUserQuestionFromTool,
  isAskUserQuestionToolName,
  summarizeAskUserQuestion,
} from "./ask-user-question.mjs";
import { StreamDeltaAccumulator, extractAgyStepTextDelta } from "./runtime/stream-delta-parser.mjs";
import {
  ConversationLeaseError,
  ConversationLeaseGuard,
  buildAgyIsolationArgs,
  supportsNoServerFlag,
} from "./runtime/agy-isolation.mjs";

export { extractAskUserQuestionFromTool, isAskUserQuestionToolName };

const _agyVersionProbeCache = new Map();

function isCustomAgyStubBinary(agyBin) {
  const raw = String(agyBin || "").trim();
  if (!raw || path.basename(raw).toLowerCase() !== "agy") return true;
  if (path.isAbsolute(raw)) {
    const norm = path.resolve(raw);
    const tmp = path.resolve(os.tmpdir());
    if (norm.startsWith(tmp + path.sep) || norm.startsWith("/tmp/") || norm.startsWith("/private/tmp/")) {
      return true;
    }
  }
  return false;
}

function probeAgyVersionCached(agyBin) {
  const key = String(agyBin || "agy").trim() || "agy";
  if (_agyVersionProbeCache.has(key)) return _agyVersionProbeCache.get(key);
  let version = "";
  try {
    version = String(execFileSync(key, ["--version"], { timeout: 1500, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) || "").trim();
  } catch {
    version = "";
  }
  _agyVersionProbeCache.set(key, version);
  return version;
}

export function resolveAgyIsolationArgs({
  agyBin = "agy",
  args = [],
  isolationMode = "",
  agyVersion = "",
  helpText = "",
  slotId = "",
  dataDir = "",
  baseDir = "",
  transport = "stream-json",
} = {}) {
  const rawMode = String(isolationMode || process.env.WORKBENCH_AGY_ISOLATION || "auto").trim().toLowerCase();
  const baseArgs = Array.isArray(args) ? [...args] : [];
  if (rawMode === "shared") return buildAgyIsolationArgs({ mode: "shared", existingArgs: baseArgs, transport });
  if (rawMode === "auto") {
    const hasExplicitProbe = Boolean(String(agyVersion || "").trim() || String(helpText || "").trim());
    if (!hasExplicitProbe && isCustomAgyStubBinary(agyBin)) {
      return { mode: "auto", effectiveMode: "shared", transport, fallbackUsed: true, fallbackReason: "custom/stub agy binary; skipping --no-server in auto mode", isolatedDataDir: "", args: baseArgs };
    }
    const detected = hasExplicitProbe ? String(agyVersion || "") : probeAgyVersionCached(agyBin);
    if (!hasExplicitProbe && !detected) {
      return { mode: "auto", effectiveMode: "shared", transport, fallbackUsed: true, fallbackReason: "agy version probe unavailable", isolatedDataDir: "", args: baseArgs };
    }
    if (!supportsNoServerFlag({ agyVersion: detected, helpText })) {
      return { mode: "auto", effectiveMode: "shared", transport, fallbackUsed: true, fallbackReason: `agy ${detected || "help"} does not support --no-server`, isolatedDataDir: "", args: baseArgs };
    }
    return buildAgyIsolationArgs({ mode: "no_server", agyVersion: detected, helpText, transport, existingArgs: baseArgs });
  }
  return buildAgyIsolationArgs({ mode: rawMode, agyVersion, helpText, slotId, dataDir, baseDir, transport, existingArgs: baseArgs });
}

export function buildAgySpawnError(agyBin, cwd, err, { action = "spawn" } = {}) {
  const code = err?.code || "";
  const rawCwd = String(cwd || "").trim();
  const isMissingCwd = code === "ENOENT" && (!rawCwd || !isExistingDir(rawCwd));
  const msg = isMissingCwd
    ? `Failed to ${action} ${agyBin}: working directory does not exist (工作目录不存在: ${rawCwd || "<empty>"})`
    : `Failed to ${action} ${agyBin}: ${err?.message || String(err)}`;
  const wrapped = new Error(msg);
  wrapped.spawnError = true;
  wrapped.causeCode = code;
  if (isMissingCwd) {
    wrapped.missingCwd = true;
    wrapped.cwd = rawCwd;
  }
  return wrapped;
}

const DEFAULT_BRAIN_DIRS = [
  path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
  path.join(os.homedir(), ".gemini", "antigravity", "brain"),
];

const MAX_WORKLOG_ENTRIES = 48;
const MAX_OUTPUT_PREVIEW = 3500;
const MAX_FULL_OUTPUT = 16000;
const MAX_PARAMS_PREVIEW = 1000;
const MAX_DIFF_LINES = 72;

function cleanRawPath(rawPath) {
  const val = unquoteArg(rawPath);
  if (typeof val !== "string") return "";
  return val.trim().replace(/^["']|["']$/g, "");
}

function clipFullOutput(text, maxLen = MAX_FULL_OUTPUT) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length <= maxLen) return trimmed;
  const marker = "\n...[output truncated]...\n";
  const budget = maxLen - marker.length;
  const headLen = Math.floor(budget * 0.45);
  const tailLen = budget - headLen;
  return `${trimmed.slice(0, headLen)}${marker}${trimmed.slice(trimmed.length - tailLen)}`;
}

function shortFilePath(rawPath) {
  const p = String(rawPath || "").trim().replace(/^["']|["']$/g, "");
  if (!p) return "";
  const parts = p.split("/").filter(Boolean);
  if (parts.length <= 3) return p;
  return parts.slice(-3).join("/");
}

function unquoteArg(val) {
  if (val == null) return "";
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return val;
}

function computeSimpleDiff(oldText, newText, maxLines = MAX_DIFF_LINES) {
  const oldLines = String(oldText ?? "").replace(/\r\n/g, "\n").split("\n");
  const newLines = String(newText ?? "").replace(/\r\n/g, "\n").split("\n");
  // Trim common prefix/suffix for crisp diff display
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const ctxBefore = oldLines.slice(Math.max(0, prefix - 1), prefix);
  const ctxAfter = oldLines.slice(oldLines.length - suffix, Math.min(oldLines.length, oldLines.length - suffix + 1));

  const lines = [];
  for (const l of ctxBefore) lines.push({ type: "ctx", text: `  ${l}` });
  for (const l of removed) lines.push({ type: "del", text: `- ${l}` });
  for (const l of added) lines.push({ type: "add", text: `+ ${l}` });
  for (const l of ctxAfter) lines.push({ type: "ctx", text: `  ${l}` });

  return {
    added: added.length,
    removed: removed.length,
    lines: lines.slice(0, maxLines),
  };
}

const PLAN_STEPS_TOOL_NAMES = new Set([
  "update_steps",
  "todo_write",
  "todowrite",
  "update_plan",
  "updateplan",
]);

export function isPlanStepsToolName(toolName) {
  const raw = String(toolName || "").trim().toLowerCase();
  if (!raw) return false;
  const colonIdx = raw.lastIndexOf(":");
  const base = colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw;
  return PLAN_STEPS_TOOL_NAMES.has(base);
}

export function extractPlanStepsFromTool(toolName, parameters = {}) {
  if (!isPlanStepsToolName(toolName)) return null;
  const params = parameters && typeof parameters === "object" ? parameters : {};
  const rawSteps =
    params.steps ??
    params.todos ??
    params.plan ??
    params.items ??
    params.tasks ??
    null;
  if (rawSteps == null) return null;
  const candidate = typeof rawSteps === "string" ? unquoteArg(rawSteps) : rawSteps;
  const normalized = normalizePlanSteps(candidate);
  return normalized.length > 0 ? normalized : null;
}

export function upsertCapturedAskUserQuestion(
  list,
  { stepIndex = 0, toolName = "ask_question", parameters = {}, output = "", state = "" } = {},
) {
  if (!Array.isArray(list) || !isAskUserQuestionToolName(toolName)) return null;
  const parsedPayload = extractAskUserQuestionFromTool(toolName, parameters);
  const idx = Number(stepIndex) || 0;
  const outStr = String(output ?? "");
  const st = String(state || "").trim();
  const outcome = classifyAskQuestionToolOutcome({ state: st, output: outStr });

  let existing = null;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].stepIndex === idx) {
      existing = list[i];
      break;
    }
  }

  if (existing) {
    if (parsedPayload) existing.payload = parsedPayload;
    if (toolName) existing.toolName = String(toolName);
    if (st) existing.state = st;
    if (
      outStr ||
      st === "DONE" ||
      st === "ERROR" ||
      st === "FAILED" ||
      st === "CANCELLED" ||
      st === "CANCELED"
    ) {
      existing.output = outStr.slice(0, 1200);
      existing.rejected = outcome.rejected;
      existing.answered = outcome.answered;
      existing.rejectReason = outcome.reason;
    }
    return existing;
  }

  if (!parsedPayload) return null;
  const record = {
    stepIndex: idx,
    toolName: String(toolName),
    state: st,
    output: outStr.slice(0, 1200),
    rejected: outcome.rejected,
    answered: outcome.answered,
    rejectReason: outcome.reason,
    payload: parsedPayload,
  };
  list.push(record);
  return record;
}

export function finalizePendingAskUserQuestions(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out = [];
  for (const item of list) {
    if (!item || !item.payload || item.answered === true) continue;
    out.push({
      stepIndex: item.stepIndex,
      toolName: item.toolName,
      state: item.state,
      output: item.output,
      rejected: Boolean(item.rejected),
      answered: false,
      rejectReason: item.rejectReason || "",
      payload: structuredClone(item.payload),
    });
  }
  return out;
}

export function buildToolWorkLogEntry({
  stepIndex = 0,
  toolName = "tool",
  parameters = {},
  output = "",
  durationSeconds = 0,
  state = "DONE",
} = {}) {
  const name = String(toolName || "tool");
  const params = parameters && typeof parameters === "object" ? parameters : {};
  const outStr = String(output ?? "");
  const isRunning = state === "ACTIVE" || state === "RUNNING";

  let verb = "Called";
  let target = name;
  let exitCode = null;
  let diffStats = null;
  let diffLines = null;
  const rawPath = cleanRawPath(params.Path || params.AbsolutePath || params.TargetFile || params.DirectoryPath || "");
  const rawCommand = name === "run_command" ? String(unquoteArg(params.CommandLine) || "").trim() : "";

  if (name === "run_command") {
    verb = isRunning ? "Running" : "Ran";
    target = String(unquoteArg(params.CommandLine) || params.toolSummary || "command")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    const codeMatch = outStr.match(/Command exited with code (\d+)/);
    if (codeMatch) exitCode = Number(codeMatch[1]);
  } else if (name === "read_file" || name === "view_file") {
    verb = "Read";
    const p = shortFilePath(unquoteArg(params.Path || params.AbsolutePath || params.TargetFile));
    const start = params.StartLine ?? params.start_line;
    const end = params.EndLine ?? params.end_line;
    const range = start || end ? ` (L${start || 1}-${end || ""})` : "";
    target = `${p || "file"}${range}`;
  } else if (
    name === "edit_file" ||
    name === "replace_file_content" ||
    name === "multi_replace_file_content" ||
    name === "write_file" ||
    name === "write_to_file"
  ) {
    verb = name.startsWith("write") ? "Wrote" : "Edited";
    target = shortFilePath(unquoteArg(params.Path || params.TargetFile || params.AbsolutePath)) || name;

    if (name === "edit_file" || name === "replace_file_content") {
      const oldT = unquoteArg(params.Target ?? params.TargetContent ?? "");
      const newT = unquoteArg(params.Replacement ?? params.ReplacementContent ?? "");
      let editsList = Array.isArray(params.Edits) ? params.Edits : null;
      if (!editsList && typeof params.Edits === "string" && params.Edits.trim().startsWith("[")) {
        try {
          const parsed = JSON.parse(params.Edits);
          if (Array.isArray(parsed)) editsList = parsed;
        } catch {
          // Truncated JSON string in compact transcript — fallback to output (+N/-M) below
        }
      }
      if (oldT || newT) {
        const d = computeSimpleDiff(oldT, newT);
        diffStats = { added: d.added, removed: d.removed };
        diffLines = d.lines;
      } else if (Array.isArray(editsList)) {
        let added = 0;
        let removed = 0;
        const lines = [];
        for (const e of editsList.slice(0, 6)) {
          const d = computeSimpleDiff(e.Target || "", e.Replacement || "", 24);
          added += d.added;
          removed += d.removed;
          if (lines.length < MAX_DIFF_LINES) {
            lines.push({ type: "hunk", text: "@@ edit @@" }, ...d.lines);
          }
        }
        diffStats = { added, removed };
        diffLines = lines.slice(0, MAX_DIFF_LINES);
      }
    } else if (name === "write_file" || name === "write_to_file") {
      const content = String(unquoteArg(params.Content ?? params.CodeContent ?? ""));
      if (content) {
        const lineList = content.replace(/\r\n/g, "\n").split("\n");
        diffStats = { added: lineList.length, removed: 0 };
        diffLines = lineList.slice(0, 36).map((l) => ({ type: "add", text: `+ ${l}` }));
      }
    }
    if (!diffStats && outStr) {
      const statMatch = outStr.match(/\(\+(\d+)\/-(\d+)\s+lines?\)/i);
      if (statMatch) {
        diffStats = { added: Number(statMatch[1]), removed: Number(statMatch[2]) };
      }
    }
  } else if (name === "grep_search" || name === "find_by_name" || name === "search_web") {
    verb = "Searched";
    const q = String(unquoteArg(params.Query || params.Pattern || params.query || "")).slice(0, 90);
    const dir = shortFilePath(unquoteArg(params.SearchPath || params.SearchDirectory || ""));
    target = dir ? `${q} in ${dir}` : q || name;
  } else if (name === "list_dir") {
    verb = "Listed";
    target = shortFilePath(unquoteArg(params.DirectoryPath || params.Path || ".")) || ".";
  } else if (name === "call_mcp_tool") {
    verb = "MCP";
    target = `${unquoteArg(params.ServerName) || ""}/${unquoteArg(params.ToolName) || ""}`.replace(/^\/|\/$/g, "") || name;
  } else if (isPlanStepsToolName(name)) {
    const parsedSteps = extractPlanStepsFromTool(name, params);
    verb = "Plan";
    if (parsedSteps && parsedSteps.length > 0) {
      const doneCnt = parsedSteps.filter((s) => s.status === "done" || s.status === "skipped").length;
      const activeStep = parsedSteps.find((s) => s.status === "active");
      target = activeStep
        ? `${activeStep.title} (${doneCnt}/${parsedSteps.length})`
        : `步骤清单 (${doneCnt}/${parsedSteps.length})`;
    } else {
      target = name;
    }
  } else if (isAskUserQuestionToolName(name)) {
    const parsedAsk = extractAskUserQuestionFromTool(name, params);
    verb = "Ask";
    target = parsedAsk ? summarizeAskUserQuestion(parsedAsk) : "向用户询问";
  } else {
    verb = "Called";
    target = name;
  }

  let paramsPreview = "";
  try {
    const cleanParams = {};
    for (const [k, v] of Object.entries(params)) {
      if (k === "Content" || k === "CodeContent" || k === "Target" || k === "Replacement" || k === "Edits") continue;
      cleanParams[k] = typeof v === "string" ? unquoteArg(v).slice(0, 240) : v;
    }
    if (Object.keys(cleanParams).length > 0) {
      paramsPreview = JSON.stringify(cleanParams, null, 2).slice(0, MAX_PARAMS_PREVIEW);
    }
  } catch {
    // Ignore stringify error
  }

  const outputPreview = outStr.trim().slice(0, MAX_OUTPUT_PREVIEW);
  const fullOutput = name === "run_command" ? clipFullOutput(outStr, MAX_FULL_OUTPUT) : "";
  let computedDurationMs = durationSeconds ? Math.round(Number(durationSeconds) * 1000) : 0;
  if (!computedDurationMs && outStr) {
    const createdM = outStr.match(/^Created At:\s*(.+)$/m);
    const completedM = outStr.match(/^Completed At:\s*(.+)$/m);
    if (createdM && completedM) {
      const t0 = Date.parse(createdM[1].trim());
      const t1 = Date.parse(completedM[1].trim());
      if (Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0) {
        computedDurationMs = t1 - t0;
      }
    }
  }
  const failed =
    !isRunning &&
    ((exitCode !== null && exitCode !== 0) ||
      /^Encountered error/i.test(outputPreview) ||
      state === "ERROR" ||
      state === "FAILED");

  return {
    id: `tool_${stepIndex}_${name}`,
    kind: "tool",
    stepIndex: Number(stepIndex) || 0,
    state: isRunning ? "running" : failed ? "error" : "done",
    toolName: name,
    verb,
    target,
    rawPath,
    rawCommand,
    durationMs: computedDurationMs,
    exitCode,
    diffStats,
    diffLines,
    paramsPreview,
    outputPreview,
    fullOutput,
  };
}

export function summarizeWorkLogDiffStats(workLog = []) {
  let added = 0;
  let removed = 0;
  for (const item of workLog || []) {
    if (item?.diffStats) {
      added += Number(item.diffStats.added || 0);
      removed += Number(item.diffStats.removed || 0);
    }
  }
  return added > 0 || removed > 0 ? { added, removed } : null;
}

const MAX_TRANSCRIPT_PATH_CACHE = 256;
const _transcriptPathCache = new Map();

const MAX_WORKLOG_CACHE = 64;
const _worklogTranscriptCache = new Map();
const _thinkingReaderCache = new Map();
const _usageReaderCache = new Map();
const _finalResponseRowCache = new Map();
const _fullResponseReaderCache = new Map();
const TRANSCRIPT_TRUNCATED_MARKER_RE = /(?:^|\r?\n)<truncated \d+ bytes>(?:\r?\n|$)/;

function isTranscriptContentTruncated(obj, content = obj?.content) {
  if (obj && Array.isArray(obj.truncated_fields) && obj.truncated_fields.includes("content")) {
    return true;
  }
  return typeof content === "string" && TRANSCRIPT_TRUNCATED_MARKER_RE.test(content);
}

function findSiblingFullTranscriptPath(transcriptPath) {
  if (!transcriptPath) return "";
  const fullPath = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
  try {
    return fs.existsSync(fullPath) ? fullPath : "";
  } catch {
    return "";
  }
}

const DEFAULT_CONTEXT_WINDOW_MAX = 200_000;
const GEMINI_CONTEXT_WINDOW_MAX = 1_000_000;
const CLAUDE_CONTEXT_WINDOW_MAX = 200_000;
const GPT_CONTEXT_WINDOW_MAX = 272_000;

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function toNonNegMs(msVal, secVal) {
  const ms = Number(msVal);
  if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
  const sec = Number(secVal);
  if (Number.isFinite(sec) && sec > 0) return Math.round(sec * 1000);
  return 0;
}

/**
 * Resolve reasonable default context window limit (in tokens) by model name.
 * Gemini -> 1_000_000, Claude -> 200_000, GPT/o1/o3/o4/Codex -> 272_000, unknown -> 200_000.
 * An explicit numeric override or options object `{ contextWindowMax }` takes precedence when positive.
 */
export function resolveContextWindowMax(modelName, override = null) {
  const overrideVal =
    typeof override === "number"
      ? toNonNegInt(override)
      : override && typeof override === "object"
        ? toNonNegInt(override.contextWindowMax ?? override.context_window ?? override.maxContextWindow)
        : 0;
  if (overrideVal > 0) return overrideVal;

  const raw = String(modelName || "").trim().toLowerCase();
  if (!raw) return DEFAULT_CONTEXT_WINDOW_MAX;
  if (raw.includes("gemini") || raw.includes("orchestrator")) {
    return GEMINI_CONTEXT_WINDOW_MAX;
  }
  if (raw.includes("claude") || /(?:^|\/)(?:opus|sonnet|haiku)\b/.test(raw)) {
    if (/(?:^|[-_[\s])1m(?:$|[-_\]\s])/.test(raw)) return 1_000_000;
    return CLAUDE_CONTEXT_WINDOW_MAX;
  }
  if (
    raw.includes("gpt") ||
    raw.includes("codex") ||
    /(?:^|\/)o[134](?:$|[-_.])/.test(raw)
  ) {
    return GPT_CONTEXT_WINDOW_MAX;
  }
  return DEFAULT_CONTEXT_WINDOW_MAX;
}

function readMaxNonNegInt(nested, obj, keys) {
  let best = 0;
  if (nested && typeof nested === "object") {
    for (const k of keys) {
      const v = toNonNegInt(nested[k]);
      if (v > best) best = v;
    }
  }
  if (obj && typeof obj === "object") {
    for (const k of keys) {
      const v = toNonNegInt(obj[k]);
      if (v > best) best = v;
    }
  }
  return best;
}

function extractRawUsageSlice(obj) {
  if (!obj || typeof obj !== "object") return null;
  const nested =
    (obj.usage && typeof obj.usage === "object" && obj.usage) ||
    (obj.token_usage && typeof obj.token_usage === "object" && obj.token_usage) ||
    (obj.tokenUsage && typeof obj.tokenUsage === "object" && obj.tokenUsage) ||
    (obj.stats && typeof obj.stats === "object" && obj.stats) ||
    null;
  const src = nested ? { ...obj, ...nested } : obj;

  const inputTokens = readMaxNonNegInt(nested, obj, [
    "input_tokens",
    "inputTokens",
    "prompt_tokens",
    "promptTokens",
    "promptTokenCount",
  ]);
  const outputTokens = readMaxNonNegInt(nested, obj, [
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "completionTokens",
    "candidatesTokenCount",
  ]);

  // Separate additive cache tokens (Anthropic / agy transcript convention) vs subset cached tokens (OpenAI/generic)
  const cacheRead = readMaxNonNegInt(nested, obj, [
    "cache_read_tokens",
    "cacheReadTokens",
    "cache_read_input_tokens",
    "cacheReadInputTokens",
  ]);
  const cacheCreation = readMaxNonNegInt(nested, obj, [
    "cache_creation_tokens",
    "cacheCreationTokens",
    "cache_creation_input_tokens",
    "cacheCreationInputTokens",
  ]);
  const genericCached = Math.max(
    readMaxNonNegInt(nested, obj, [
      "cached_tokens",
      "cachedTokens",
      "cached_input_tokens",
      "cachedInputTokens",
      "cachedContentTokenCount",
    ]),
    toNonNegInt(
      nested?.prompt_tokens_details?.cached_tokens ??
        nested?.input_tokens_details?.cached_tokens ??
        obj.prompt_tokens_details?.cached_tokens ??
        obj.input_tokens_details?.cached_tokens,
    ),
  );

  const hasSeparateCacheFields = cacheRead > 0 || cacheCreation > 0;
  const cachedTokens = hasSeparateCacheFields ? cacheRead + cacheCreation : genericCached;

  const thinkingTokens = Math.max(
    readMaxNonNegInt(nested, obj, [
      "thinking_tokens",
      "thinkingTokens",
      "reasoning_tokens",
      "reasoningTokens",
      "reasoning_output_tokens",
      "reasoningOutputTokens",
      "thoughtsTokenCount",
    ]),
    toNonNegInt(
      nested?.output_tokens_details?.reasoning_tokens ??
        nested?.output_tokens_details?.thinking_tokens ??
        nested?.completion_tokens_details?.reasoning_tokens ??
        obj.output_tokens_details?.reasoning_tokens ??
        obj.output_tokens_details?.thinking_tokens ??
        obj.completion_tokens_details?.reasoning_tokens,
    ),
  );

  const explicitTotal = readMaxNonNegInt(nested, obj, [
    "total_tokens",
    "totalTokens",
    "totalTokenCount",
  ]);
  const durationMs = Math.max(
    toNonNegMs(nested?.duration_ms ?? nested?.durationMs, nested?.duration_seconds ?? nested?.durationSeconds),
    toNonNegMs(obj.duration_ms ?? obj.durationMs, obj.duration_seconds ?? obj.durationSeconds),
  );
  const explicitWindowMax = readMaxNonNegInt(nested, obj, [
    "context_window_max",
    "contextWindowMax",
    "context_window",
    "contextWindow",
    "model_context_window",
    "modelContextWindow",
  ]);
  const model = String(src.model || obj.model || "").trim();

  const hasAnyToken =
    inputTokens > 0 ||
    outputTokens > 0 ||
    cachedTokens > 0 ||
    thinkingTokens > 0 ||
    explicitTotal > 0;

  // Determine effective prompt input tokens for total/context calculations without double-counting
  const additiveCache = hasSeparateCacheFields
    ? cacheRead + cacheCreation
    : genericCached > inputTokens
      ? genericCached
      : 0;
  const promptInput = inputTokens + additiveCache;
  const computedTotal = explicitTotal > 0 ? explicitTotal : promptInput + outputTokens + thinkingTokens;
  // Single-step context window occupancy requires prompt input (or explicit total_tokens),
  // never a partial thinking-only or output-only delta update.
  const hasContextMetrics = promptInput > 0 || explicitTotal > 0;
  const contextTokens = promptInput > 0 ? promptInput + outputTokens : explicitTotal > 0 ? explicitTotal : 0;

  return {
    hasAnyToken,
    hasContextMetrics,
    inputTokens,
    outputTokens,
    cacheRead,
    cacheCreation,
    genericCached,
    cachedTokens,
    thinkingTokens,
    promptInput,
    totalTokens: computedTotal,
    contextTokens,
    explicitTotal,
    durationMs,
    explicitWindowMax,
    model,
    stepIndex: Number.isFinite(Number(obj.step_index ?? obj.stepIndex))
      ? Number(obj.step_index ?? obj.stepIndex)
      : null,
  };
}

function mergeStepUsageRecords(existing, incoming, stepIdx = null) {
  const a = extractRawUsageSlice(existing);
  const b = extractRawUsageSlice(incoming);
  if (!a && !b) return null;
  const resolvedStepIdx = Number.isFinite(Number(stepIdx))
    ? Number(stepIdx)
    : b?.stepIndex !== null && b?.stepIndex !== undefined
      ? b.stepIndex
      : a?.stepIndex !== null && a?.stepIndex !== undefined
        ? a.stepIndex
        : undefined;
  const merged = {
    ...(resolvedStepIdx !== undefined ? { step_index: resolvedStepIdx } : {}),
    model: b?.model || a?.model || "",
    input_tokens: Math.max(a?.inputTokens || 0, b?.inputTokens || 0),
    output_tokens: Math.max(a?.outputTokens || 0, b?.outputTokens || 0),
    cache_read_tokens: Math.max(a?.cacheRead || 0, b?.cacheRead || 0),
    cache_creation_tokens: Math.max(a?.cacheCreation || 0, b?.cacheCreation || 0),
    cached_tokens: Math.max(a?.genericCached || 0, b?.genericCached || 0),
    thinking_tokens: Math.max(a?.thinkingTokens || 0, b?.thinkingTokens || 0),
    total_tokens: Math.max(a?.explicitTotal || 0, b?.explicitTotal || 0),
    duration_ms: Math.max(a?.durationMs || 0, b?.durationMs || 0),
    context_window_max: b?.explicitWindowMax || a?.explicitWindowMax || 0,
  };
  return merged;
}

/**
 * Return true iff a normalized usage object carries at least one positive token metric.
 * Used to avoid emitting all-zero usage snapshots on early onProgress callbacks before
 * any tokens have been collected for the current turn.
 */
export function hasEffectiveUsageTokens(usage) {
  if (!usage || typeof usage !== "object") return false;
  return (
    toNonNegInt(usage.totalTokens) > 0 ||
    toNonNegInt(usage.inputTokens) > 0 ||
    toNonNegInt(usage.outputTokens) > 0 ||
    toNonNegInt(usage.cachedTokens) > 0 ||
    toNonNegInt(usage.cacheReadTokens) > 0 ||
    toNonNegInt(usage.cacheWriteTokens) > 0 ||
    toNonNegInt(usage.thinkingTokens) > 0 ||
    toNonNegInt(usage.reasoningTokens) > 0 ||
    toNonNegInt(usage.contextTokens) > 0
  );
}

/**
 * Extract and aggregate turn token/cache/context usage from a result object and/or step events.
 * Always returns a normalized usage object with contextWindowMax, contextUsagePct, and contextUsageReliable.
 */
export function extractTurnUsage(resultObj = null, steps = [], modelName = "", options = null) {
  const resultSlice = extractRawUsageSlice(resultObj);
  const stepList = Array.isArray(steps) ? steps : [];

  // Deduplicate steps with the same stepIndex (keeping the latest / richest update per step)
  const dedupedSteps = [];
  const stepByIdx = new Map();
  for (const rawStep of stepList) {
    const slice = extractRawUsageSlice(rawStep);
    if (!slice) continue;
    if (!slice.hasAnyToken && !slice.durationMs && !slice.model) continue;
    if (slice.stepIndex !== null && slice.stepIndex >= 0) {
      const prevPos = stepByIdx.get(slice.stepIndex);
      if (prevPos !== undefined) {
        const prev = dedupedSteps[prevPos];
        const mergedInput = Math.max(prev.inputTokens, slice.inputTokens);
        const mergedOutput = Math.max(prev.outputTokens, slice.outputTokens);
        const mergedCacheRead = Math.max(prev.cacheRead, slice.cacheRead);
        const mergedCacheCreation = Math.max(prev.cacheCreation, slice.cacheCreation);
        const mergedGenericCached = Math.max(prev.genericCached, slice.genericCached);
        const hasSepCache = mergedCacheRead > 0 || mergedCacheCreation > 0;
        const mergedCached = hasSepCache ? mergedCacheRead + mergedCacheCreation : mergedGenericCached;
        const mergedThinking = Math.max(prev.thinkingTokens, slice.thinkingTokens);
        const mergedExplicitTotal = Math.max(prev.explicitTotal, slice.explicitTotal);
        const mergedAdditiveCache = hasSepCache
          ? mergedCacheRead + mergedCacheCreation
          : mergedGenericCached > mergedInput
            ? mergedGenericCached
            : 0;
        const mergedPromptInput = mergedInput + mergedAdditiveCache;
        const mergedHasContext = mergedPromptInput > 0 || mergedExplicitTotal > 0;
        const mergedContext =
          mergedPromptInput > 0
            ? mergedPromptInput + mergedOutput
            : mergedExplicitTotal > 0
              ? mergedExplicitTotal
              : 0;
        const mergedTotal =
          mergedExplicitTotal > 0
            ? mergedExplicitTotal
            : Math.max(prev.totalTokens, slice.totalTokens, mergedPromptInput + mergedOutput + mergedThinking);
        dedupedSteps[prevPos] = {
          ...prev,
          ...slice,
          inputTokens: mergedInput,
          outputTokens: mergedOutput,
          cacheRead: mergedCacheRead,
          cacheCreation: mergedCacheCreation,
          genericCached: mergedGenericCached,
          cachedTokens: mergedCached,
          thinkingTokens: mergedThinking,
          promptInput: mergedPromptInput,
          explicitTotal: mergedExplicitTotal,
          totalTokens: mergedTotal,
          hasContextMetrics: mergedHasContext,
          contextTokens: mergedContext,
          durationMs: Math.max(prev.durationMs, slice.durationMs),
          model: slice.model || prev.model,
          explicitWindowMax: slice.explicitWindowMax || prev.explicitWindowMax,
          hasAnyToken: prev.hasAnyToken || slice.hasAnyToken,
        };
      } else {
        stepByIdx.set(slice.stepIndex, dedupedSteps.length);
        dedupedSteps.push(slice);
      }
    } else {
      dedupedSteps.push(slice);
    }
  }

  let stepInput = 0;
  let stepOutput = 0;
  let stepCacheRead = 0;
  let stepCacheCreation = 0;
  let stepCached = 0;
  let stepThinking = 0;
  let stepTotal = 0;
  let stepDurationMs = 0;
  let lastStepContextTokens = 0;
  let lastIndexedContextStep = -Infinity;
  let stepModel = "";
  let stepWindowMax = 0;
  let stepsWithTokens = 0;

  for (const s of dedupedSteps) {
    if (s.model) stepModel = s.model;
    if (s.explicitWindowMax > 0) stepWindowMax = s.explicitWindowMax;
    stepDurationMs += s.durationMs;
    if (s.hasAnyToken) {
      stepsWithTokens++;
      stepInput += s.inputTokens;
      stepOutput += s.outputTokens;
      stepCacheRead += s.cacheRead;
      stepCacheCreation += s.cacheCreation;
      stepCached += s.cachedTokens;
      stepThinking += s.thinkingTokens;
      stepTotal += s.totalTokens;
      if (s.hasContextMetrics && s.contextTokens > 0) {
        if (s.stepIndex !== null) {
          if (s.stepIndex >= lastIndexedContextStep) {
            lastIndexedContextStep = s.stepIndex;
            lastStepContextTokens = s.contextTokens;
          }
        } else {
          lastStepContextTokens = s.contextTokens;
        }
      }
    }
  }

  const fallbackContextSlice =
    options && typeof options === "object" && options.fallbackContextStep
      ? extractRawUsageSlice(options.fallbackContextStep)
      : null;

  const resolvedModel =
    String(modelName || "").trim() ||
    resultSlice?.model ||
    stepModel ||
    fallbackContextSlice?.model ||
    "";

  // Check if resultObj also carries a modelUsage map (e.g. Claude stream-json result)
  let modelUsageWindow = 0;
  if (resultObj && typeof resultObj.modelUsage === "object" && resultObj.modelUsage) {
    const targetModelLower = resolvedModel.toLowerCase();
    for (const [mKey, entry] of Object.entries(resultObj.modelUsage)) {
      const cw = toNonNegInt(entry?.contextWindow ?? entry?.context_window);
      if (cw <= 0) continue;
      if (targetModelLower && String(mKey || "").trim().toLowerCase() === targetModelLower) {
        modelUsageWindow = cw;
        break;
      }
      if (!modelUsageWindow) {
        modelUsageWindow = cw;
      }
    }
  }

  const fallbackWindowMax =
    typeof options === "number"
      ? toNonNegInt(options)
      : options && typeof options === "object"
        ? toNonNegInt(options.contextWindowMax ?? options.context_window ?? options.maxContextWindow)
        : 0;

  const contextWindowMax =
    resultSlice?.explicitWindowMax ||
    modelUsageWindow ||
    stepWindowMax ||
    fallbackWindowMax ||
    fallbackContextSlice?.explicitWindowMax ||
    resolveContextWindowMax(resolvedModel);

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let thinkingTokens = 0;
  let totalTokens = 0;
  let contextTokens = 0;
  let contextUsageReliable = false;

  if (resultSlice?.hasAnyToken) {
    inputTokens = resultSlice.inputTokens || stepInput;
    outputTokens = resultSlice.outputTokens || stepOutput;
    cachedTokens = resultSlice.cachedTokens || stepCached;
    cacheWriteTokens = resultSlice.cacheCreation || stepCacheCreation;
    cacheReadTokens =
      resultSlice.cacheRead ||
      (resultSlice.cacheCreation > 0 ? 0 : resultSlice.genericCached || stepCacheRead || cachedTokens);
    thinkingTokens = resultSlice.thinkingTokens || stepThinking;
    totalTokens =
      resultSlice.explicitTotal > 0
        ? resultSlice.explicitTotal
        : Math.max(resultSlice.totalTokens, stepTotal);
  } else if (stepsWithTokens > 0) {
    inputTokens = stepInput;
    outputTokens = stepOutput;
    cachedTokens = stepCached;
    cacheWriteTokens = stepCacheCreation;
    cacheReadTokens = Math.max(stepCacheRead, stepCached - stepCacheCreation);
    thinkingTokens = stepThinking;
    totalTokens = stepTotal;
  }
  const reasoningTokens = thinkingTokens;

  const explicitCumulative = Boolean(
    options && typeof options === "object" && options.resultIsCumulative === true,
  );
  const resultMultiTurnHint = Boolean(
    resultObj &&
      typeof resultObj === "object" &&
      (toNonNegInt(resultObj.num_turns ?? resultObj.numTurns) > 1 ||
        toNonNegInt(resultObj.num_steps ?? resultObj.numSteps) > 1 ||
        toNonNegInt(resultObj.turns) > 1 ||
        toNonNegInt(resultObj.steps) > 1),
  );
  const resultExceedsWindow = Boolean(
    resultSlice?.hasContextMetrics &&
      contextWindowMax > 0 &&
      (resultSlice.promptInput > contextWindowMax * 1.05 ||
        resultSlice.contextTokens > contextWindowMax * 1.15),
  );
  const resultLooksCumulative = explicitCumulative || resultMultiTurnHint || resultExceedsWindow;

  if (lastStepContextTokens > 0) {
    // Always prefer the real single-step context metric (even when stepsWithTokens === 1),
    // never let a cumulative session/turn result overwrite it via Math.max.
    contextTokens = lastStepContextTokens;
    contextUsageReliable = true;
  } else if (fallbackContextSlice?.hasContextMetrics && fallbackContextSlice.contextTokens > 0) {
    // Stale pre-turn single-step transcript snapshot: keep watermark bounded without claiming fresh reliability
    contextTokens = fallbackContextSlice.contextTokens;
    contextUsageReliable = false;
  } else if (resultSlice?.hasContextMetrics && resultSlice.contextTokens > 0) {
    if (resultLooksCumulative) {
      // Do not pass a cumulative multi-step/session aggregate off as single-step context occupancy
      contextTokens = 0;
      contextUsageReliable = false;
    } else {
      contextTokens = resultSlice.contextTokens;
      contextUsageReliable = true;
    }
  } else {
    contextTokens = 0;
    contextUsageReliable = false;
  }

  const durationMs = resultSlice?.durationMs || stepDurationMs || 0;
  const rawPct = contextWindowMax > 0 && contextTokens > 0 ? (contextTokens / contextWindowMax) * 100 : 0;
  const contextUsagePct = Math.min(100, Math.max(0, Math.round(rawPct * 10) / 10));

  return {
    inputTokens, outputTokens, cachedTokens, cacheReadTokens, cacheWriteTokens,
    thinkingTokens, reasoningTokens, totalTokens, contextTokens, contextWindowMax,
    contextUsagePct, durationMs, contextUsageReliable, resultIsCumulative: resultLooksCumulative,
    ...(stepsWithTokens > 0 ? { stepUsage: { inputTokens: stepInput, outputTokens: stepOutput, reasoningTokens: stepThinking, cacheWriteTokens: stepCacheCreation, cacheReadTokens: Math.max(stepCacheRead, stepCached - stepCacheCreation) } } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
  };
}

export function extractModelFromArgs(args = []) {
  if (!Array.isArray(args)) return "";
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || "").trim();
    if (a === "--model" || a === "-m") {
      return String(args[i + 1] || "").trim();
    }
    if (a.startsWith("--model=")) {
      return a.slice("--model=".length).trim();
    }
  }
  return "";
}

/**
 * Map unified permissionMode ('readonly' | 'safe_auto' | 'full_auto') to agy CLI flags.
 * When permissionMode is empty/omitted, returns existingArgs untouched for 100% backward compatibility.
 */
export function buildAgyPermissionArgs(permissionMode = "", existingArgs = []) {
  const base = Array.isArray(existingArgs) ? [...existingArgs] : [];
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return base;

  const stripFlag = (list, flag, takesValue = false) => {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const tok = String(list[i] || "");
      if (tok === flag) {
        if (takesValue) i++;
        continue;
      }
      if (takesValue && tok.startsWith(`${flag}=`)) continue;
      out.push(list[i]);
    }
    return out;
  };

  if (norm === "readonly" || norm === "plan") {
    const cleaned = stripFlag(stripFlag(base, "--dangerously-skip-permissions", false), "--mode", true);
    cleaned.push("--mode", "plan");
    return cleaned;
  }
  if (norm === "safe_auto" || norm === "accept-edits" || norm === "acceptedits") {
    const cleaned = stripFlag(stripFlag(base, "--dangerously-skip-permissions", false), "--mode", true);
    cleaned.push("--mode", "accept-edits");
    return cleaned;
  }
  if (norm === "full_auto" || norm === "bypass" || norm === "bypasspermissions") {
    const hasBypass = base.some((a) => String(a || "") === "--dangerously-skip-permissions");
    if (!hasBypass) base.push("--dangerously-skip-permissions");
    return base;
  }
  return base;
}

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function findTranscriptPath(conversationId, brainDirs = DEFAULT_BRAIN_DIRS) {
  const cid = String(conversationId || "").trim();
  if (!cid || cid.includes("/") || cid.includes("..")) return "";
  const isDefaultDirs = brainDirs === DEFAULT_BRAIN_DIRS;
  if (isDefaultDirs) {
    const cached = _transcriptPathCache.get(cid);
    if (cached && fs.existsSync(cached)) {
      lruSet(_transcriptPathCache, cid, cached, MAX_TRANSCRIPT_PATH_CACHE);
      return cached;
    }
    if (cached) _transcriptPathCache.delete(cid);
  }
  for (const dir of brainDirs) {
    const p = path.join(dir, cid, ".system_generated", "logs", "transcript.jsonl");
    if (fs.existsSync(p)) {
      if (isDefaultDirs) lruSet(_transcriptPathCache, cid, p, MAX_TRANSCRIPT_PATH_CACHE);
      return p;
    }
  }
  return "";
}

function parseThinkingLine(line, outMap, responseMap = null) {
  if (!line || !line.includes("PLANNER_RESPONSE")) return;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (obj.type !== "PLANNER_RESPONSE") return;
  const idx = Number(obj.step_index ?? -1);
  if (idx < 0) return;
  if (outMap instanceof Map && typeof obj.thinking === "string" && obj.thinking.trim()) {
    outMap.set(idx, {
      stepIndex: idx,
      thinking: obj.thinking.trim(),
      model: obj.model || "",
      createdAt: obj.created_at || "",
    });
  }
  if (responseMap instanceof Map && (!Array.isArray(obj.tool_calls) || obj.tool_calls.length === 0)) {
    const contentTruncated = isTranscriptContentTruncated(obj);
    if (contentTruncated) {
      responseMap.set(idx, {
        stepIndex: idx,
        content: "",
        truncated: true,
        model: obj.model || "",
        createdAt: obj.created_at || "",
      });
    } else if (typeof obj.content === "string" && obj.content.trim()) {
      responseMap.set(idx, {
        stepIndex: idx,
        content: obj.content,
        truncated: false,
        model: obj.model || "",
        createdAt: obj.created_at || "",
      });
    }
  }
}

function readFullTranscriptResponseByStep(transcriptPath, stepIdx) {
  if (!Number.isFinite(stepIdx) || stepIdx < 0) return null;
  const fullPath = findSiblingFullTranscriptPath(transcriptPath);
  if (!fullPath) return null;

  let state = _fullResponseReaderCache.get(fullPath);
  if (!state) {
    state = {
      filePath: fullPath,
      ino: 0,
      mtimeMs: 0,
      byteOffset: 0,
      remainder: "",
      decoder: new StringDecoder("utf8"),
      entries: null,
      responseEntries: new Map(),
    };
  }
  lruSet(_fullResponseReaderCache, fullPath, state, MAX_WORKLOG_CACHE);

  try {
    readNewTranscriptBytes(state, fullPath);
  } catch {
    state.filePath = "";
    _fullResponseReaderCache.delete(fullPath);
    return null;
  }

  const rec = state.responseEntries.get(stepIdx);
  if (!rec || rec.truncated || !rec.content || isTranscriptContentTruncated(null, rec.content)) {
    return null;
  }
  return rec;
}

function readNewTranscriptBytes(state, filePath) {
  if (state.filePath === filePath && state.byteOffset > 0) {
    const quickStat = fs.statSync(filePath);
    if (
      quickStat.ino === state.ino &&
      quickStat.size === state.byteOffset &&
      quickStat.mtimeMs === state.mtimeMs
    ) {
      return;
    }
  }
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const sameSizeRewritten = stat.size === state.byteOffset && stat.mtimeMs !== state.mtimeMs;
    if (state.filePath !== filePath || state.ino !== stat.ino || stat.size < state.byteOffset || sameSizeRewritten) {
      state.filePath = filePath;
      state.ino = stat.ino;
      state.mtimeMs = stat.mtimeMs;
      state.byteOffset = 0;
      state.remainder = "";
      state.decoder = new StringDecoder("utf8");
      state.entries?.clear?.();
      state.responseEntries?.clear?.();
    }
    const delta = stat.size - state.byteOffset;
    if (delta <= 0) {
      state.mtimeMs = stat.mtimeMs;
      return;
    }

    const buf = Buffer.allocUnsafe(delta);
    let totalRead = 0;
    while (totalRead < delta) {
      const n = fs.readSync(fd, buf, totalRead, delta - totalRead, state.byteOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    state.byteOffset += totalRead;
    state.mtimeMs = stat.mtimeMs;
    if (totalRead <= 0) return;

    const chunkStr = state.decoder.write(totalRead === delta ? buf : buf.subarray(0, totalRead));
    const combined = state.remainder ? state.remainder + chunkStr : chunkStr;
    let start = 0;
    let nlIdx;
    while ((nlIdx = combined.indexOf("\n", start)) >= 0) {
      const line = combined.slice(start, nlIdx).trim();
      start = nlIdx + 1;
      if (line) parseThinkingLine(line, state.entries, state.responseEntries || null);
    }
    state.remainder = start < combined.length ? combined.slice(start) : "";
    // Handle a complete JSONL object on the final line even before trailing newline is flushed
    if (state.remainder) {
      const trimmedTail = state.remainder.trim();
      if (trimmedTail.startsWith("{") && trimmedTail.endsWith("}")) {
        try {
          if (trimmedTail.includes("PLANNER_RESPONSE")) {
            parseThinkingLine(trimmedTail, state.entries, state.responseEntries || null);
          } else {
            JSON.parse(trimmedTail);
          }
          state.remainder = "";
        } catch {
          // Incomplete line; keep in remainder until next append
        }
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

export function readTranscriptThinkingByStep(
  conversationId,
  { minStepIndex = 0, brainDirs = DEFAULT_BRAIN_DIRS, readerState = null } = {},
) {
  const filePath =
    readerState && readerState.conversationId === conversationId && readerState.filePath
      ? readerState.filePath
      : findTranscriptPath(conversationId, brainDirs);
  if (!filePath) return new Map();

  let state = readerState;
  const usingSharedCache = !state;
  if (state) {
    if (state.conversationId !== conversationId) {
      state.conversationId = conversationId;
      state.filePath = "";
      state.ino = 0;
      state.mtimeMs = 0;
      state.byteOffset = 0;
      state.remainder = "";
      state.decoder = new StringDecoder("utf8");
      state.entries?.clear?.();
      state.responseEntries?.clear?.();
    }
  } else {
    state = _thinkingReaderCache.get(filePath);
    if (!state) {
      state = {
        conversationId,
        filePath,
        ino: 0,
        mtimeMs: 0,
        byteOffset: 0,
        remainder: "",
        decoder: new StringDecoder("utf8"),
        entries: new Map(),
      };
    }
    lruSet(_thinkingReaderCache, filePath, state, MAX_WORKLOG_CACHE);
  }

  try {
    readNewTranscriptBytes(state, filePath);
  } catch {
    state.filePath = "";
    if (usingSharedCache) _thinkingReaderCache.delete(filePath);
    return new Map();
  }

  if (minStepIndex <= 0) {
    return usingSharedCache ? new Map(state.entries) : state.entries;
  }
  const filtered = new Map();
  for (const [idx, rec] of state.entries) {
    if (idx >= minStepIndex) filtered.set(idx, rec);
  }
  return filtered;
}

function parseUsageLine(line, outMap) {
  if (!line || !line.includes("PLANNER_RESPONSE")) return;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (obj.type !== "PLANNER_RESPONSE") return;
  const idx = Number(obj.step_index ?? -1);
  if (idx < 0) return;
  const slice = extractRawUsageSlice(obj);
  if (!slice || (!slice.hasAnyToken && !slice.model && !slice.durationMs)) return;
  outMap.set(idx, {
    step_index: idx,
    model: obj.model || "",
    input_tokens: obj.input_tokens ?? obj.usage?.input_tokens ?? 0,
    cache_read_tokens:
      obj.cache_read_tokens ??
      obj.cache_read_input_tokens ??
      obj.usage?.cache_read_tokens ??
      obj.usage?.cache_read_input_tokens ??
      0,
    cache_creation_tokens:
      obj.cache_creation_tokens ??
      obj.cache_creation_input_tokens ??
      obj.usage?.cache_creation_tokens ??
      obj.usage?.cache_creation_input_tokens ??
      0,
    cached_tokens:
      obj.cached_tokens ??
      obj.cached_input_tokens ??
      obj.usage?.cached_tokens ??
      obj.usage?.cached_input_tokens ??
      0,
    output_tokens: obj.output_tokens ?? obj.usage?.output_tokens ?? 0,
    thinking_tokens:
      obj.thinking_tokens ??
      obj.reasoning_tokens ??
      obj.reasoning_output_tokens ??
      obj.usage?.thinking_tokens ??
      obj.usage?.reasoning_tokens ??
      obj.usage?.reasoning_output_tokens ??
      0,
    total_tokens: obj.total_tokens ?? obj.usage?.total_tokens ?? 0,
    duration_seconds: obj.duration_seconds ?? 0,
    duration_ms: obj.duration_ms ?? 0,
  });
}

function readNewTranscriptUsageBytes(state, filePath) {
  if (state.filePath === filePath && state.byteOffset > 0) {
    const quickStat = fs.statSync(filePath);
    if (
      quickStat.ino === state.ino &&
      quickStat.size === state.byteOffset &&
      quickStat.mtimeMs === state.mtimeMs
    ) {
      return;
    }
  }
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const sameSizeRewritten = stat.size === state.byteOffset && stat.mtimeMs !== state.mtimeMs;
    if (state.filePath !== filePath || state.ino !== stat.ino || stat.size < state.byteOffset || sameSizeRewritten) {
      state.filePath = filePath;
      state.ino = stat.ino;
      state.mtimeMs = stat.mtimeMs;
      state.byteOffset = 0;
      state.remainder = "";
      state.decoder = new StringDecoder("utf8");
      state.entries?.clear?.();
      state.responseEntries?.clear?.();
    }
    const delta = stat.size - state.byteOffset;
    if (delta <= 0) {
      state.mtimeMs = stat.mtimeMs;
      return;
    }

    const buf = Buffer.allocUnsafe(delta);
    let totalRead = 0;
    while (totalRead < delta) {
      const n = fs.readSync(fd, buf, totalRead, delta - totalRead, state.byteOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    state.byteOffset += totalRead;
    state.mtimeMs = stat.mtimeMs;
    if (totalRead <= 0) return;

    const chunkStr = state.decoder.write(totalRead === delta ? buf : buf.subarray(0, totalRead));
    const combined = state.remainder ? state.remainder + chunkStr : chunkStr;
    let start = 0;
    let nlIdx;
    while ((nlIdx = combined.indexOf("\n", start)) >= 0) {
      const line = combined.slice(start, nlIdx).trim();
      start = nlIdx + 1;
      if (line) parseUsageLine(line, state.entries);
    }
    state.remainder = start < combined.length ? combined.slice(start) : "";
    if (state.remainder) {
      const trimmedTail = state.remainder.trim();
      if (trimmedTail.startsWith("{") && trimmedTail.endsWith("}")) {
        try {
          JSON.parse(trimmedTail);
          parseUsageLine(trimmedTail, state.entries);
          state.remainder = "";
        } catch {
          // Incomplete trailing JSONL line; keep for next incremental read
        }
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

export function readTranscriptUsageByStep(
  conversationId,
  { minStepIndex = 0, brainDirs = DEFAULT_BRAIN_DIRS, readerState = null } = {},
) {
  const filePath =
    readerState && readerState.conversationId === conversationId && readerState.filePath
      ? readerState.filePath
      : findTranscriptPath(conversationId, brainDirs);
  if (!filePath) return new Map();

  let state = readerState;
  const usingSharedCache = !state;
  if (state) {
    if (state.conversationId !== conversationId) {
      state.conversationId = conversationId;
      state.filePath = "";
      state.ino = 0;
      state.mtimeMs = 0;
      state.byteOffset = 0;
      state.remainder = "";
      state.decoder = new StringDecoder("utf8");
      state.entries?.clear?.();
      state.responseEntries?.clear?.();
    }
  } else {
    state = _usageReaderCache.get(filePath);
    if (!state) {
      state = {
        conversationId,
        filePath,
        ino: 0,
        mtimeMs: 0,
        byteOffset: 0,
        remainder: "",
        decoder: new StringDecoder("utf8"),
        entries: new Map(),
      };
    }
    lruSet(_usageReaderCache, filePath, state, MAX_WORKLOG_CACHE);
  }

  try {
    readNewTranscriptUsageBytes(state, filePath);
  } catch {
    state.filePath = "";
    if (usingSharedCache) _usageReaderCache.delete(filePath);
    return new Map();
  }

  if (minStepIndex <= 0) {
    return usingSharedCache ? new Map(state.entries) : state.entries;
  }
  const filtered = new Map();
  for (const [idx, rec] of state.entries) {
    if (idx >= minStepIndex) filtered.set(idx, rec);
  }
  return filtered;
}

export function readTranscriptLatestUsage(
  conversationId,
  { brainDirs = DEFAULT_BRAIN_DIRS, readerState = null } = {},
) {
  const map = readTranscriptUsageByStep(conversationId, {
    minStepIndex: 0,
    brainDirs,
    readerState,
  });
  let latest = null;
  let maxIdx = -1;
  for (const [idx, rec] of map) {
    const slice = extractRawUsageSlice(rec);
    if (!slice || !slice.hasContextMetrics || slice.contextTokens <= 0) continue;
    if (idx >= maxIdx) {
      maxIdx = idx;
      latest = rec;
    }
  }
  return latest;
}

function parseLastTranscriptRowFromText(raw) {
  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      return { parsed: true, row: JSON.parse(line) };
    } catch {
      continue;
    }
  }
  return { parsed: false, row: null };
}

function readLastTranscriptRowFromFile(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) return null;
  const cached = _finalResponseRowCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
    lruSet(_finalResponseRowCache, filePath, cached, MAX_WORKLOG_CACHE);
    return cached.row;
  }

  let parsedTail = { parsed: false, row: null };
  const TAIL_BYTES = 65536;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const readLen = Math.min(stat.size, TAIL_BYTES);
    const offset = stat.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let tailText = (totalRead === readLen ? buf : buf.subarray(0, totalRead)).toString("utf8");
    if (offset > 0) {
      const firstNl = tailText.indexOf("\n");
      tailText = firstNl >= 0 ? tailText.slice(firstNl + 1) : "";
    }
    if (tailText.trim()) {
      parsedTail = parseLastTranscriptRowFromText(tailText);
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }

  // Fallback to full read only if the final JSONL line exceeded 64KB and could not be parsed from the tail
  let lastRow = parsedTail.row;
  if (!parsedTail.parsed && stat.size > TAIL_BYTES) {
    const raw = fs.readFileSync(filePath, "utf8");
    lastRow = parseLastTranscriptRowFromText(raw).row;
  }
  lruSet(
    _finalResponseRowCache,
    filePath,
    { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, row: lastRow },
    MAX_WORKLOG_CACHE,
  );
  return lastRow;
}

function isCompletedPlannerResponseRow(row) {
  return Boolean(
    row &&
      row.type === "PLANNER_RESPONSE" &&
      (!Array.isArray(row.tool_calls) || row.tool_calls.length === 0),
  );
}

export function readTranscriptFinalResponse(conversationId, { minStepIndex = 0, brainDirs = DEFAULT_BRAIN_DIRS } = {}) {
  const filePath = findTranscriptPath(conversationId, brainDirs);
  if (!filePath) return "";
  try {
    const lastRow = readLastTranscriptRowFromFile(filePath);
    if (lastRow && Number(lastRow.step_index ?? -1) < minStepIndex) {
      return "";
    }

    // Only recover when the very last step of this turn is a completed PLANNER_RESPONSE with final content (no trailing tool calls)
    if (!isCompletedPlannerResponseRow(lastRow)) {
      return "";
    }

    if (isTranscriptContentTruncated(lastRow)) {
      const targetStepIdx = Number(lastRow.step_index ?? -1);
      const fullPath = findSiblingFullTranscriptPath(filePath);
      if (fullPath) {
        const fullLastRow = readLastTranscriptRowFromFile(fullPath);
        if (
          isCompletedPlannerResponseRow(fullLastRow) &&
          Number(fullLastRow.step_index ?? -1) === targetStepIdx &&
          !isTranscriptContentTruncated(fullLastRow) &&
          typeof fullLastRow.content === "string" &&
          fullLastRow.content.trim()
        ) {
          return fullLastRow.content.trim();
        }
        const fullRec = readFullTranscriptResponseByStep(filePath, targetStepIdx);
        if (fullRec?.content?.trim()) {
          return fullRec.content.trim();
        }
      }
      return "";
    }

    if (typeof lastRow.content === "string" && lastRow.content.trim()) {
      return lastRow.content.trim();
    }
  } catch {
    // Non-fatal
  }
  return "";
}

/**
 * Parse a persisted agy transcript.jsonl into per-turn WorkLog structures (thinking + tool calls + outputs),
 * allowing historical MR / subtask / auto-reply conversations to display full traces retroactively.
 */
export function readConversationTranscriptWorkLog(conversationId, { brainDirs = DEFAULT_BRAIN_DIRS, maxTurns = 16 } = {}) {
  const filePath = findTranscriptPath(conversationId, brainDirs);
  if (!filePath) return { found: false, conversationId, turns: [] };

  try {
    const stat = fs.statSync(filePath);
    const cacheKey = `${filePath}\0${maxTurns}`;
    const cached = _worklogTranscriptCache.get(cacheKey);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
      lruSet(_worklogTranscriptCache, cacheKey, cached, MAX_WORKLOG_CACHE);
      return cached.value;
    }

    const raw = fs.readFileSync(filePath, "utf8");
    const turns = [];
    let current = null;
    let pendingTools = [];

    let start = 0;
    const rawLen = raw.length;
    while (start < rawLen) {
      const nlIdx = raw.indexOf("\n", start);
      const end = nlIdx >= 0 ? nlIdx : rawLen;
      const line = raw.slice(start, end).trim();
      start = end + 1;
      if (!line) continue;

      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }

      if (row.type === "USER_INPUT") {
        if (current) turns.push(current);
        const cleanUser = String(row.content || "")
          .replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, "")
          .replace(/<\/?USER_REQUEST>/gi, "")
          .trim();
        current = {
          turnIndex: turns.length + 1,
          stepIndex: Number(row.step_index || 0),
          createdAt: row.created_at || "",
          userPreview: cleanUser.slice(0, 200),
          workLog: [],
          responsePreview: "",
          _usageSteps: [],
        };
        pendingTools = [];
        continue;
      }

      if (!current) {
        current = {
          turnIndex: 1,
          stepIndex: 0,
          createdAt: row.created_at || "",
          userPreview: "",
          workLog: [],
          responsePreview: "",
          _usageSteps: [],
        };
      }

      if (row.type === "PLANNER_RESPONSE") {
        if (
          row.input_tokens ||
          row.output_tokens ||
          row.cache_read_tokens ||
          row.thinking_tokens ||
          row.usage
        ) {
          current._usageSteps.push(row);
        }
        if (typeof row.thinking === "string" && row.thinking.trim()) {
          current.workLog.push({
            id: `think_${row.step_index}`,
            kind: "thinking",
            stepIndex: Number(row.step_index || 0),
            state: "done",
            text: row.thinking.trim().slice(0, 3500),
            durationMs: 0,
            model: row.model || "",
          });
        }
        if (Array.isArray(row.tool_calls) && row.tool_calls.length > 0) {
          for (let i = 0; i < row.tool_calls.length; i++) {
            const tc = row.tool_calls[i];
            const entry = buildToolWorkLogEntry({
              stepIndex: Number(row.step_index || 0) + 0.01 * (i + 1),
              toolName: tc.name || "tool",
              parameters: tc.args || {},
              output: "",
              state: "DONE",
            });
            current.workLog.push(entry);
            pendingTools.push(entry);
          }
        }
        if (isTranscriptContentTruncated(row)) {
          const fullRec = readFullTranscriptResponseByStep(filePath, Number(row.step_index ?? -1));
          if (fullRec?.content?.trim()) {
            current.responsePreview = fullRec.content.trim().slice(0, 600);
          }
        } else if (typeof row.content === "string" && row.content.trim()) {
          current.responsePreview = row.content.trim().slice(0, 600);
        }
      } else if (row.type === "GENERIC" && pendingTools.length > 0) {
        const targetEntry = pendingTools.shift();
        const outText = String(row.content || "").trim();
        if (targetEntry && outText) {
          const updated = buildToolWorkLogEntry({
            stepIndex: targetEntry.stepIndex,
            toolName: targetEntry.toolName,
            parameters: {},
            output: outText,
            state: "DONE",
          });
          targetEntry.outputPreview = updated.outputPreview;
          if (updated.fullOutput) targetEntry.fullOutput = updated.fullOutput;
          targetEntry.exitCode = updated.exitCode;
          targetEntry.state = updated.state;
          if (!targetEntry.diffStats && updated.diffStats) targetEntry.diffStats = updated.diffStats;
          if (!targetEntry.durationMs && updated.durationMs) targetEntry.durationMs = updated.durationMs;
        }
      }
    }

    if (current) turns.push(current);

    const value = {
      found: true,
      conversationId,
      turns: turns.slice(-maxTurns).map((t) => {
        const usageSteps = Array.isArray(t._usageSteps) ? t._usageSteps : [];
        const { _usageSteps, ...rest } = t;
        return {
          ...rest,
          workLog: t.workLog.slice(-MAX_WORKLOG_ENTRIES),
          diffStats: summarizeWorkLogDiffStats(t.workLog),
          ...(usageSteps.length > 0 ? { usage: extractTurnUsage(null, usageSteps) } : {}),
        };
      }),
    };
    lruSet(
      _worklogTranscriptCache,
      cacheKey,
      { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, value },
      MAX_WORKLOG_CACHE,
    );
    return value;
  } catch (err) {
    return { found: false, conversationId, error: err.message, turns: [] };
  }
}

export function formatStepUpdateSummary(step) {
  if (!step || typeof step !== "object") return "";
  const stepType = String(step.step_type || "");
  const state = String(step.state || "");
  if (stepType === "tool") {
    const toolName = String(step.tool_name || step.tool_info?.name || "tool");
    const entry = buildToolWorkLogEntry({
      stepIndex: step.step_index,
      toolName,
      parameters: step.tool_info?.parameters || {},
      output: step.tool_info?.output || "",
      durationSeconds: step.duration_seconds,
      state,
    });
    const prefix = state === "DONE" ? "完成" : "执行";
    const detail = entry.target && entry.target !== toolName ? `: ${entry.target}` : "";
    return `${prefix} ${toolName}${detail}`;
  }
  if (stepType === "agent_response") {
    return state === "DONE" ? "已完成阶段思考" : "正在思考与生成回复...";
  }
  return "";
}

export function extractAgyResultMeta(result = {}) {
  const src = result && typeof result === "object" ? result : {};
  const finishedReason = String(src.finished_reason || src.finish_reason || "").trim();
  const rawStopReason = String(src.stop_reason || "").trim();
  const stopReason = String(rawStopReason || finishedReason || src.reason || "").trim();
  const timedOut = Boolean(
    src.timed_out ||
      src.timeout ||
      String(src.status || "").toUpperCase() === "TIMEOUT" ||
      /timeout/i.test(finishedReason) ||
      /timeout/i.test(rawStopReason),
  );
  return {
    status: String(src.status || ""),
    stopReason,
    timedOut,
  };
}

/**
 * Persistent `agy --input-format stream-json --output-format stream-json -p=` process.
 * Pre-warming until the `init` event eliminates cold-start latency (~5s) and preserves
 * backend prompt caching across turns (~3-6s per turn instead of ~20s).
 */
export class AgyStreamSession {
  constructor({
    agyBin = "agy",
    args = [],
    cwd = process.cwd(),
    env,
    initTimeoutMs = 30000,
    onConversationId = null,
    permissionMode = "",
    model = "",
    isolationMode = "",
    agyVersion = "",
    helpText = "",
    brainDirs = DEFAULT_BRAIN_DIRS,
    spawnFn = spawn,
  } = {}) {
    this.agyBin = agyBin;
    this.permissionMode = String(permissionMode || "").trim();
    const permArgs = this.permissionMode ? buildAgyPermissionArgs(this.permissionMode, args) : args;
    this._isolation = resolveAgyIsolationArgs({ agyBin: this.agyBin, args: permArgs, isolationMode, agyVersion, helpText });
    this.isolationMode = this._isolation.effectiveMode;
    this.args = this._isolation.args;
    this._isResumed =
      Array.isArray(this.args) &&
      this.args.some((a) => a === "--resume" || String(a || "").startsWith("--resume="));
    this.model = String(model || "").trim() || extractModelFromArgs(this.args);
    this.brainDirs = Array.isArray(brainDirs) && brainDirs.length > 0 ? brainDirs : DEFAULT_BRAIN_DIRS;
    this.cwd = cwd;
    this.env = env;
    this.initTimeoutMs = initTimeoutMs;
    this._onConversationId = typeof onConversationId === "function" ? onConversationId : null;
    this._spawnFn = typeof spawnFn === "function" ? spawnFn : spawn;

    this.child = null;
    this.alive = false;
    this.ready = false;
    this.conversationId = "";
    this.turnCount = 0;
    this.used = false;
    this._buf = "";
    this._stdoutDecoder = new StringDecoder("utf8");
    this._stderrDecoder = new StringDecoder("utf8");
    this._stderr = "";
    this._pendingTurn = null;
    this._startingTurn = 0;
    this._closedByCaller = false;
    this._closing = false;
    this._killTimer = null;
    this._forceTimer = null;
    this._transcriptReader = {
      conversationId: "",
      filePath: "",
      ino: 0,
      mtimeMs: 0,
      byteOffset: 0,
      remainder: "",
      decoder: new StringDecoder("utf8"),
      entries: new Map(),
      responseEntries: new Map(),
    };
    this._transcriptUsageReader = {
      conversationId: "",
      filePath: "",
      ino: 0,
      mtimeMs: 0,
      byteOffset: 0,
      remainder: "",
      decoder: new StringDecoder("utf8"),
      entries: new Map(),
    };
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
    const fullArgs = [
      ...this.args,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "-p=",
    ];

    const effectiveCwd = this.cwd || process.cwd();
    try {
      this.child = this._spawnFn(this.agyBin, fullArgs, {
        cwd: effectiveCwd,
        env: { ...process.env, ...(this.env || {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.alive = false;
      this._exitResolve?.();
      return Promise.reject(buildAgySpawnError(this.agyBin, effectiveCwd, err, { action: "spawn" }));
    }
    this.alive = true;

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(initTimer);
        if (err) reject(err);
        else resolve(this);
      };

      const initTimer = setTimeout(() => {
        this.close();
        done(new Error(`agy stream-json init timeout after ${this.initTimeoutMs}ms`));
      }, this.initTimeoutMs);
      initTimer.unref?.();

      const handleStdoutLine = (line) => {
        if (!line) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        if (obj.event === "init") {
          this._notifyConversationId(obj.conversation_id);
          if (obj.model) this.model = String(obj.model).trim();
          this.ready = true;
          done(null);
          return;
        }
        if (obj.event === "step_update") {
          const step = obj.step_update || {};
          if (step.model) this.model = String(step.model).trim();
          const stepConvId = step.conversation_id || obj.conversation_id || "";
          if (stepConvId) {
            this._notifyConversationId(stepConvId);
          }
          if (!this._pendingTurn) return;
          const pending = this._pendingTurn;
          pending.resetIdleTimer?.();
          pending.onActivity?.();
          const stepIdx = Number(step.step_index ?? 0);
          const stepType = String(step.step_type || "");
          const stepState = String(step.state || "");

          if (stepType === "user_input") {
            if (pending.minStepIndex === null) pending.minStepIndex = stepIdx;
            return;
          }

          this._recordStepUsage(pending, stepIdx, step);

          let builtToolEntry = null;
          let toolName = "";
          if (stepType === "tool") {
            pending.sawToolSinceLastText = true;
            toolName = String(step.tool_name || step.tool_info?.name || "tool");
            const toolParams = step.tool_info?.parameters || {};
            const toolOutput = step.tool_info?.output || "";
            const extractedSteps = extractPlanStepsFromTool(toolName, toolParams);
            if (extractedSteps && extractedSteps.length > 0) {
              pending.planSteps = extractedSteps;
            }
            if (isAskUserQuestionToolName(toolName)) {
              upsertCapturedAskUserQuestion(pending.askUserQuestions, {
                stepIndex: stepIdx,
                toolName,
                parameters: toolParams,
                output: toolOutput,
                state: stepState,
              });
            }
            builtToolEntry = buildToolWorkLogEntry({
              stepIndex: stepIdx,
              toolName,
              parameters: toolParams,
              output: toolOutput,
              durationSeconds: step.duration_seconds,
              state: stepState,
            });
            this._upsertWorkLogEntry(pending, builtToolEntry);
            if (this.conversationId) {
              this._mergeTranscriptThinking(pending, null, null);
            }
          } else if (stepType === "agent_response" || stepType === "thinking") {
            const extractedDelta = extractAgyStepTextDelta(step);
            if (extractedDelta.textDelta) {
              if (pending.sawToolSinceLastText) {
                pending.deltaAcc.markBlockBoundary("\n\n");
                pending.sawToolSinceLastText = false;
              }
              pending.deltaAcc.appendTextDelta(extractedDelta.textDelta);
            } else if (extractedDelta.snapshotText) {
              if (pending.sawToolSinceLastText) {
                pending.deltaAcc.markBlockBoundary("\n\n");
                pending.sawToolSinceLastText = false;
              }
              pending.deltaAcc.setSnapshotText(extractedDelta.snapshotText, { blockId: `step_${stepIdx}` });
            } else if (stepType === "agent_response" && this.conversationId) {
              this._mergeTranscriptResponse(pending, stepIdx);
            }

            if (extractedDelta.thinkingDelta) {
              const hasExplicitThinkingDelta = Boolean(
                step.thinking_delta ||
                  step.thinkingDelta ||
                  step.thought_delta ||
                  step.thoughtDelta ||
                  (step.delta && typeof step.delta === "object" && (step.delta.thinking || step.delta.thought)),
              );
              if (hasExplicitThinkingDelta) {
                pending.deltaAcc.appendThinkingDelta(extractedDelta.thinkingDelta);
              } else {
                pending.deltaAcc.setSnapshotThinking(extractedDelta.thinkingDelta);
              }
            }

            const directThink = String(step.thinking_delta || step.thinking || step.thought || "");
            if (directThink) {
              let existing = null;
              for (let i = pending.workLog.length - 1; i >= 0; i--) {
                const w = pending.workLog[i];
                if (w.kind === "thinking" && w.stepIndex === stepIdx) {
                  existing = w;
                  break;
                }
              }
              if (existing) {
                existing.text = `${existing.text}${directThink}`.slice(0, 3500);
                existing.state = stepState === "DONE" ? "done" : "running";
                if (step.duration_seconds) existing.durationMs = Math.round(Number(step.duration_seconds) * 1000);
              } else {
                this._upsertWorkLogEntry(pending, {
                  id: `think_${stepIdx}`,
                  kind: "thinking",
                  stepIndex: stepIdx,
                  state: stepState === "DONE" ? "done" : "running",
                  text: directThink.slice(0, 3500),
                  durationMs: step.duration_seconds ? Math.round(Number(step.duration_seconds) * 1000) : 0,
                  thinkingTokens: Number(step.usage?.thinking_tokens || 0),
                });
              }
            } else if (this.conversationId) {
              this._mergeTranscriptThinking(
                pending,
                stepState === "DONE" ? stepIdx : null,
                stepState === "DONE" ? step : null,
              );
            }
          } else if (this.conversationId) {
            this._mergeTranscriptThinking(pending, null, null);
          }

          if (stepState === "DONE" || stepType === "agent_response") {
            this._mergeTranscriptUsage(pending);
          }

          if (pending.onProgress) {
            let summary = "";
            if (builtToolEntry) {
              const prefix = stepState === "DONE" ? "完成" : "执行";
              const detail = builtToolEntry.target && builtToolEntry.target !== toolName ? `: ${builtToolEntry.target}` : "";
              summary = `${prefix} ${toolName}${detail}`;
            } else if (stepType === "agent_response") {
              summary = stepState === "DONE" ? "已完成阶段思考" : "正在思考与生成回复...";
            }
            const hasPlanSteps = Array.isArray(pending.planSteps) && pending.planSteps.length > 0;
            const liveUsage = this._computePendingUsage(pending, null);
            const hasUsage = hasEffectiveUsageTokens(liveUsage);
            const hasStreamDelta = pending.deltaAcc.hasPendingDelta();
            if (summary || pending.workLog.length > 0 || hasPlanSteps || hasUsage || hasStreamDelta) {
              const isFinalText = Boolean(
                stepType === "agent_response" && stepState === "DONE" && pending.deltaAcc.accumulatedText,
              );
              const payload = pending.deltaAcc.nextProgressPayload({
                summary,
                stepType,
                state: stepState,
                toolName: toolName || step.tool_name || step.tool_info?.name || "",
                stepIndex: stepIdx,
                conversationId: this.conversationId || "",
                workLog: pending.workLog.map((w) => ({ ...w })),
                planSteps: hasPlanSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
                usage: hasUsage ? liveUsage : null,
                isFinalText,
              });
              try {
                pending.onProgress(payload);
              } catch {
                // Ignore progress listener error
              }
            }
          }
          return;
        }
        if (obj.event === "result" && this._pendingTurn) {
          const pending = this._pendingTurn;
          this._pendingTurn = null;
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          const result = obj.result || {};
          if (result.model || obj.model) {
            this.model = String(result.model || obj.model).trim();
          }
          if (result.conversation_id || obj.conversation_id) {
            this._notifyConversationId(result.conversation_id || obj.conversation_id);
          }
          this._mergeTranscriptThinking(pending, null, null);
          this._mergeTranscriptUsage(pending);
          const finalUsage = this._computePendingUsage(pending, result);
          const finalWorkLog = pending.workLog
            .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
            .slice(-MAX_WORKLOG_ENTRIES);
          const finalPlanSteps = Array.isArray(pending.planSteps)
            ? pending.planSteps.map((s) => ({ ...s }))
            : [];
          const finalPendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
          const { status: resultStatus, stopReason, timedOut } = extractAgyResultMeta(result);
          if ((result.status && result.status !== "SUCCESS") || result.error || timedOut) {
            const err = new Error(
              result.error ||
                (timedOut
                  ? `agy stream-json turn timed out${stopReason ? ` (${stopReason})` : ""}`
                  : `agy stream-json turn failed (status=${result.status})`),
            );
            err.workLog = finalWorkLog;
            err.planSteps = finalPlanSteps;
            err.pendingAskUserQuestions = finalPendingAskUserQuestions;
            err.usage = finalUsage;
            if (this.conversationId) err.conversationId = this.conversationId;
            err.timedOut = timedOut;
            err.streamError = true;
            err.resultStatus = resultStatus;
            err.stopReason = stopReason;
            pending.reject(err);
          } else {
            this.turnCount++;
            let recoveredResponse = "";
            if (!String(result.response ?? result.text ?? "").trim() && this.conversationId) {
              recoveredResponse = readTranscriptFinalResponse(this.conversationId, {
                minStepIndex: pending.minStepIndex ?? 0,
                brainDirs: this.brainDirs,
              });
            }
            pending.deltaAcc.markFinal(String(result.response ?? result.text ?? recoveredResponse ?? ""));
            pending.resolve({
              ...result,
              ...(recoveredResponse ? { response: recoveredResponse, recoveredFromTranscript: true } : {}),
              workLog: finalWorkLog,
              planSteps: finalPlanSteps,
              pendingAskUserQuestions: finalPendingAskUserQuestions,
              usage: finalUsage,
              _meta: {
                status: resultStatus,
                stopReason,
                timedOut,
                stepCount: finalWorkLog.length,
                stderrTail: this._stderr.trim().slice(-400),
              },
            });
          }
        }
      };

      this.child.stderr.on("data", (chunk) => {
        const decoded = this._stderrDecoder.write(chunk);
        if (decoded) {
          this._stderr = (this._stderr + decoded).slice(-2000);
        }
      });

      this.child.stdout.on("data", (chunk) => {
        const decoded = this._stdoutDecoder.write(chunk);
        if (!decoded) return;
        this._buf = this._buf ? this._buf + decoded : decoded;
        let start = 0;
        let idx;
        while ((idx = this._buf.indexOf("\n", start)) >= 0) {
          const line = this._buf.slice(start, idx).trim();
          start = idx + 1;
          if (line) handleStdoutLine(line);
        }
        if (start > 0) {
          this._buf = start < this._buf.length ? this._buf.slice(start) : "";
        }
      });

      this.child.stdout.on("end", () => {
        const tailDecoded = this._stdoutDecoder.end();
        const remaining = (this._buf + tailDecoded).trim();
        this._buf = "";
        if (remaining) {
          for (const line of remaining.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (trimmed) handleStdoutLine(trimmed);
          }
        }
      });

      this.child.on("error", (err) => {
        this._clearCloseTimers();
        this.alive = false;
        this._exitResolve?.();
        const wrapped = buildAgySpawnError(this.agyBin, effectiveCwd, err, { action: "spawn" });
        done(wrapped);
        if (this._pendingTurn) {
          const pending = this._pendingTurn;
          this._pendingTurn = null;
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          wrapped.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
          wrapped.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
          wrapped.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
          pending.reject(wrapped);
        }
      });

      this.child.on("close", (code) => {
        this._clearCloseTimers();
        const stderrTail = this._stderrDecoder.end();
        if (stderrTail) this._stderr = (this._stderr + stderrTail).slice(-2000);
        this.alive = false;
        this._exitResolve?.();
        const msg = this._closedByCaller
          ? "agy stream-json session closed"
          : `agy stream-json exited unexpectedly (code=${code})${this._stderr ? `: ${this._stderr.trim()}` : ""}`;
        const err = new Error(msg);
        if (!this._closedByCaller) {
          err.streamError = true;
          err.exitCode = code;
        }
        done(err);
        if (this._pendingTurn) {
          const pending = this._pendingTurn;
          this._pendingTurn = null;
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
          err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
          err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
          if (this.conversationId) err.conversationId = this.conversationId;
          pending.reject(err);
        }
      });
    });
  }

  async sendTurn(
    content,
    timeoutMs = 120000,
    { onProgress = null, onConversationId = null, onActivity = null, idleTimeoutMs = 0 } = {},
  ) {
    this._startingTurn += 1;
    let startReleased = false;
    const releaseStart = () => { if (!startReleased) { startReleased = true; this._startingTurn = Math.max(0, this._startingTurn - 1); } };
    try {
    await this.readyPromise;
    if (!this.alive || !this.child?.stdin?.writable) throw new Error("agy stream-json session is not alive");
    if (this._pendingTurn) throw new Error("agy stream-json session already has an in-flight turn");
    this.used = true;
    const convListener = typeof onConversationId === "function" ? onConversationId : null;
    if (convListener && this.conversationId) {
      try { convListener(this.conversationId); } catch {}
    }

    let preTurnMaxStepIndex = -1;
    if (this.conversationId) {
      const existingTranscriptSteps = readTranscriptUsageByStep(this.conversationId, {
        minStepIndex: 0,
        brainDirs: this.brainDirs,
        readerState: this._transcriptUsageReader,
      });
      for (const idx of existingTranscriptSteps.keys()) {
        if (idx > preTurnMaxStepIndex) preTurnMaxStepIndex = idx;
      }
    }

    return new Promise((resolve, reject) => {
      const pending = {
        resolve,
        reject,
        timer: null,
        idleTimer: null,
        resetIdleTimer: null,
        onProgress,
        onConversationId: convListener,
        onActivity: typeof onActivity === "function" ? onActivity : null,
        workLog: [],
        planSteps: null,
        askUserQuestions: [],
        deltaAcc: new StreamDeltaAccumulator(),
        sawToolSinceLastText: false,
        stepUsageMap: new Map(),
        fallbackContextStep: null,
        startedAt: Date.now(),
        minStepIndex: null,
        preTurnMaxStepIndex,
      };

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this._pendingTurn === pending) {
            this._pendingTurn = null;
            if (pending.idleTimer) clearTimeout(pending.idleTimer);
            this.close({ immediate: true });
            const err = new Error(`agy stream-json turn timed out after ${timeoutMs}ms`);
            err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
            err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
            err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
            if (this.conversationId) err.conversationId = this.conversationId;
            err.timedOut = true;
            reject(err);
          }
        }, timeoutMs);
        pending.timer.unref?.();
      }

      if (idleTimeoutMs > 0) {
        pending.resetIdleTimer = () => {
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          pending.idleTimer = setTimeout(() => {
            if (this._pendingTurn === pending) {
              this._pendingTurn = null;
              if (pending.timer) clearTimeout(pending.timer);
              this.close({ immediate: true });
              const mins = Math.round(idleTimeoutMs / 60000);
              const err = new Error(
                `agy stream-json 连续 ${mins > 0 ? `${mins} 分钟` : `${idleTimeoutMs}ms`} 无任何步骤进展，已自动超时断开`,
              );
              err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
              err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
              err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
              if (this.conversationId) err.conversationId = this.conversationId;
              err.timedOut = true;
              reject(err);
            }
          }, idleTimeoutMs);
          pending.idleTimer.unref?.();
        };
        pending.resetIdleTimer();
      }

      this._pendingTurn = pending;
      releaseStart();
      const payload = JSON.stringify({ event: "user", message: { content: String(content) } }) + "\n";
      this.child.stdin.write(payload, (err) => {
        if (err && this._pendingTurn === pending) {
          this._pendingTurn = null;
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          this.close({ immediate: true });
          reject(new Error(`Failed to write to agy stdin: ${err.message}`));
        }
      });
    });
    } finally { releaseStart(); }
  }

  async abortTurn(reason = "Turn aborted by caller") {
    const pending = this._pendingTurn;
    if (pending) {
      this._pendingTurn = null;
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.idleTimer) clearTimeout(pending.idleTimer);
      const err = new Error(reason);
      err.code = "TURN_ABORTED";
      err.aborted = true;
      err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
      err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
      err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
      pending.reject(err);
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
    const child = this.child;
    this.alive = false;
    if (!child) {
      this._clearCloseTimers();
      this._exitResolve?.();
      return;
    }
    const sendTerm = () => {
      this._killTimer = null;
      if (child.exitCode !== null) {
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
            if (child.exitCode === null) child.kill("SIGKILL");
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
    if (child.exitCode !== null) {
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
    this.close({ immediate });
    await Promise.race([
      this._exitPromise,
      new Promise((resolve) => {
        const t = setTimeout(resolve, waitMs);
        t.unref?.();
      }),
    ]);
  }

  _upsertWorkLogEntry(pending, entry) {
    const wl = pending.workLog;
    let idx = -1;
    for (let i = wl.length - 1; i >= 0; i--) {
      const w = wl[i];
      if (w.id === entry.id || (w.kind === entry.kind && w.stepIndex === entry.stepIndex)) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      const prev = wl[idx];
      const merged = { ...prev, ...entry };
      if (entry.kind === "tool" || prev.kind === "tool") {
        if (!merged.rawPath && prev.rawPath) merged.rawPath = prev.rawPath;
        if (!merged.rawCommand && prev.rawCommand) merged.rawCommand = prev.rawCommand;
        if (!merged.fullOutput && prev.fullOutput) merged.fullOutput = prev.fullOutput;
      }
      wl[idx] = merged;
    } else {
      const last = wl.length > 0 ? wl[wl.length - 1] : null;
      const lastStep = last ? Number(last.stepIndex ?? 0) : -Infinity;
      const entryStep = Number(entry.stepIndex ?? 0);
      wl.push(entry);
      const needsSort =
        entryStep < lastStep ||
        (entryStep === lastStep && entry.kind === "thinking" && last?.kind !== "thinking");
      if (needsSort) {
        wl.sort((a, b) => {
          const diff = Number(a.stepIndex ?? 0) - Number(b.stepIndex ?? 0);
          if (diff !== 0) return diff;
          return (a.kind === "thinking" ? 0 : 1) - (b.kind === "thinking" ? 0 : 1);
        });
      }
      if (wl.length > MAX_WORKLOG_ENTRIES) {
        wl.splice(0, wl.length - MAX_WORKLOG_ENTRIES);
      }
    }
  }

  _recordStepUsage(pending, stepIdx, stepObj) {
    if (!pending || !stepObj || typeof stepObj !== "object") return;
    const slice = extractRawUsageSlice(stepObj);
    if (!slice || (!slice.hasAnyToken && !slice.durationMs && !slice.model)) return;
    const key = Number.isFinite(stepIdx) && stepIdx >= 0 ? stepIdx : `anon_${pending.stepUsageMap.size}`;
    const existing = pending.stepUsageMap.get(key);
    const normalizedStepIdx = Number.isFinite(stepIdx) ? stepIdx : stepObj.step_index;
    const merged = existing
      ? mergeStepUsageRecords(existing, stepObj, normalizedStepIdx)
      : mergeStepUsageRecords(null, stepObj, normalizedStepIdx);
    if (merged) {
      pending.stepUsageMap.set(key, merged);
      if (extractRawUsageSlice(merged)?.hasContextMetrics) {
        pending.fallbackContextStep = null;
      }
    }
  }

  _hasCurrentTurnContextStep(pending) {
    if (!pending?.stepUsageMap) return false;
    for (const rec of pending.stepUsageMap.values()) {
      const s = extractRawUsageSlice(rec);
      if (s && s.hasContextMetrics && s.contextTokens > 0) return true;
    }
    return false;
  }

  _mergeTranscriptUsage(pending) {
    if (!this.conversationId || !pending) return;
    const minIdx =
      pending.minStepIndex !== null
        ? pending.minStepIndex
        : pending.preTurnMaxStepIndex >= 0
          ? pending.preTurnMaxStepIndex + 1
          : 0;
    const map = readTranscriptUsageByStep(this.conversationId, {
      minStepIndex: minIdx,
      brainDirs: this.brainDirs,
      readerState: this._transcriptUsageReader,
    });
    for (const [idx, rec] of map) {
      if (rec.model && !this.model) this.model = String(rec.model).trim();
      const existing = pending.stepUsageMap.get(idx);
      const merged = mergeStepUsageRecords(existing, rec, idx);
      if (merged) {
        pending.stepUsageMap.set(idx, merged);
      }
    }

    if (this._hasCurrentTurnContextStep(pending)) {
      pending.fallbackContextStep = null;
      return;
    }

    // Fallback when minStepIndex was missing/shifted or no current-turn PLANNER_RESPONSE matched:
    // inspect the latest PLANNER_RESPONSE across the conversation transcript.
    const latest = readTranscriptLatestUsage(this.conversationId, {
      brainDirs: this.brainDirs,
      readerState: this._transcriptUsageReader,
    });
    if (!latest) return;
    if (latest.model && !this.model) this.model = String(latest.model).trim();
    const latestIdx = Number(latest.step_index ?? -1);
    const isFreshForTurn =
      pending.preTurnMaxStepIndex < 0 ||
      latestIdx > pending.preTurnMaxStepIndex ||
      (pending.minStepIndex !== null && latestIdx >= pending.minStepIndex);
    if (isFreshForTurn && latestIdx >= 0) {
      const existing = pending.stepUsageMap.get(latestIdx);
      const merged = mergeStepUsageRecords(existing, latest, latestIdx);
      if (merged) {
        pending.stepUsageMap.set(latestIdx, merged);
        pending.fallbackContextStep = null;
      }
    } else {
      // Latest transcript row predates this turn (e.g. transcript not yet flushed or non-planner turn):
      // keep it as a bounded fallback context snapshot without marking it reliable for auto-compact.
      pending.fallbackContextStep = latest;
    }
  }

  _computePendingUsage(pending, resultObj = null) {
    const steps = pending?.stepUsageMap
      ? [...pending.stepUsageMap.values()].sort((a, b) => {
          const ai = Number(a?.step_index);
          const bi = Number(b?.step_index);
          const aFinite = Number.isFinite(ai);
          const bFinite = Number.isFinite(bi);
          if (aFinite && bFinite) return ai - bi;
          if (aFinite) return -1;
          if (bFinite) return 1;
          return 0;
        })
      : [];
    const hasToolCalls = Boolean(pending?.workLog?.some((w) => w && w.kind === "tool"));
    const resultIsCumulative = Boolean(resultObj && (this.turnCount > 0 || this._isResumed || hasToolCalls));
    const usage = extractTurnUsage(resultObj, steps, this.model, {
      resultIsCumulative,
      fallbackContextStep: resultObj ? pending?.fallbackContextStep || null : null,
    });
    if (!usage.durationMs && pending?.startedAt) {
      usage.durationMs = Math.max(0, Date.now() - pending.startedAt);
    }
    return usage;
  }

  _mergeTranscriptResponse(pending, stepIdx) {
    if (!this.conversationId || !pending?.deltaAcc) return;
    const minIdx = pending.minStepIndex ?? 0;
    const preMax = Number.isFinite(pending.preTurnMaxStepIndex) ? pending.preTurnMaxStepIndex : -1;
    try {
      readTranscriptThinkingByStep(this.conversationId, {
        minStepIndex: minIdx,
        brainDirs: this.brainDirs,
        readerState: this._transcriptReader,
      });
    } catch {
      return;
    }
    const transcriptPath =
      this._transcriptReader.conversationId === this.conversationId && this._transcriptReader.filePath
        ? this._transcriptReader.filePath
        : findTranscriptPath(this.conversationId, this.brainDirs);
    const respMap = this._transcriptReader.responseEntries;
    const hasExplicitStep = Number.isFinite(stepIdx) && stepIdx >= minIdx && stepIdx > preMax;

    let bestRec = null;
    if (hasExplicitStep) {
      if (respMap instanceof Map && respMap.has(stepIdx)) {
        bestRec = respMap.get(stepIdx);
      } else {
        const explicitFullRec = readFullTranscriptResponseByStep(transcriptPath, stepIdx);
        if (explicitFullRec) {
          bestRec = explicitFullRec;
        }
      }
    }
    if (!bestRec && respMap instanceof Map && respMap.size > 0) {
      let maxIdx = -Infinity;
      for (const [idx, rec] of respMap) {
        if (idx >= minIdx && idx > preMax && idx >= maxIdx) {
          maxIdx = idx;
          bestRec = rec;
        }
      }
    }

    let resolvedContent =
      bestRec && !bestRec.truncated && bestRec.content && !isTranscriptContentTruncated(null, bestRec.content)
        ? bestRec.content
        : "";
    let resolvedStepIdx = bestRec ? bestRec.stepIndex : -1;

    if (!resolvedContent && bestRec && bestRec.stepIndex >= 0) {
      const fullRec = readFullTranscriptResponseByStep(transcriptPath, bestRec.stepIndex);
      if (fullRec) {
        resolvedContent = fullRec.content;
        resolvedStepIdx = fullRec.stepIndex;
      }
    }

    if (resolvedContent) {
      if (pending.sawToolSinceLastText) {
        pending.deltaAcc.markBlockBoundary("\n\n");
        pending.sawToolSinceLastText = false;
      }
      pending.deltaAcc.setSnapshotText(resolvedContent, { blockId: `step_${resolvedStepIdx}` });
    }
  }

  _mergeTranscriptThinking(pending, stepIdx, stepObj) {
    if (!this.conversationId) return;
    const minIdx = pending.minStepIndex ?? 0;
    const map = readTranscriptThinkingByStep(this.conversationId, {
      minStepIndex: minIdx,
      brainDirs: this.brainDirs,
      readerState: this._transcriptReader,
    });
    for (const [idx, rec] of map) {
      let existing = null;
      for (let i = pending.workLog.length - 1; i >= 0; i--) {
        const w = pending.workLog[i];
        if (w.kind === "thinking" && w.stepIndex === idx) {
          existing = w;
          break;
        }
      }
      const durMs =
        stepIdx === idx && stepObj?.duration_seconds
          ? Math.round(Number(stepObj.duration_seconds) * 1000)
          : existing?.durationMs || 0;
      const thinkTok =
        stepIdx === idx && stepObj?.usage?.thinking_tokens
          ? Number(stepObj.usage.thinking_tokens)
          : existing?.thinkingTokens || 0;
      const slicedText = rec.thinking.slice(0, 3500);
      if (
        existing &&
        existing.state === "done" &&
        existing.text === slicedText &&
        existing.durationMs === durMs &&
        existing.thinkingTokens === thinkTok
      ) {
        continue;
      }
      this._upsertWorkLogEntry(pending, {
        id: `think_${idx}`,
        kind: "thinking",
        stepIndex: idx,
        state: "done",
        text: slicedText,
        durationMs: durMs,
        thinkingTokens: thinkTok,
      });
    }
    // If model reported thinking_tokens > 0 on this step but transcript hasn't written a summary yet, record duration/tokens
    if (stepIdx !== null && stepObj?.usage?.thinking_tokens > 0 && !map.has(stepIdx)) {
      let existing = null;
      for (let i = pending.workLog.length - 1; i >= 0; i--) {
        const w = pending.workLog[i];
        if (w.kind === "thinking" && w.stepIndex === stepIdx) {
          existing = w;
          break;
        }
      }
      if (!existing) {
        this._upsertWorkLogEntry(pending, {
          id: `think_${stepIdx}`,
          kind: "thinking",
          stepIndex: stepIdx,
          state: "done",
          text: "",
          durationMs: stepObj.duration_seconds ? Math.round(Number(stepObj.duration_seconds) * 1000) : 0,
          thinkingTokens: Number(stepObj.usage.thinking_tokens || 0),
        });
      }
    }
  }
}

/**
 * Manages warm persistent `agy` stream-json processes:
 * - Warm LRU map keyed by conversationId for zero-cold-start multi-turn reuse
 * - Background pre-warmed standby process for zero-cold-start new conversations
 * - Persistent lightweight router process (rotated every N turns & auto-cleaned)
 */
export class AgySessionPool {
  constructor(options = {}) {
    this.agyBin = options.agyBin || "agy";
    this.cwd = options.cwd || process.cwd();
    this.permissionMode = String(options.permissionMode || "").trim();
    this.mainBaseArgs = Array.isArray(options.mainBaseArgs) ? options.mainBaseArgs : [];
    this.routerBaseArgs = Array.isArray(options.routerBaseArgs) ? options.routerBaseArgs : [];
    this.triageBaseArgs = Array.isArray(options.triageBaseArgs) ? options.triageBaseArgs : [];
    this.mrTriageBaseArgs = Array.isArray(options.mrTriageBaseArgs) ? options.mrTriageBaseArgs : [];
    this.botTriageBaseArgs = Array.isArray(options.botTriageBaseArgs) ? options.botTriageBaseArgs : [];
    this.routerCwd = options.routerCwd || os.tmpdir();
    this.maxWarmSessions = Math.max(1, Number(options.maxWarmSessions ?? 4));
    this.warmIdleTtlMs = Number(options.warmIdleTtlMs ?? 15 * 60 * 1000);
    this.enableStandby = options.enableStandby ?? true;
    this.routerMaxTurns = Math.max(1, Number(options.routerMaxTurns ?? 15));
    this.triageMaxTurns = Math.max(1, Number(options.triageMaxTurns ?? 15));
    this.mrTriageMaxTurns = Math.max(1, Number(options.mrTriageMaxTurns ?? 15));
    this.botTriageMaxTurns = Math.max(1, Number(options.botTriageMaxTurns ?? 15));
    this.cleanupConversation = options.cleanupConversation || null;
    this.logger = options.logger || console;
    this.isolationMode = String(options.isolationMode || "").trim();
    this.agyVersion = String(options.agyVersion || "").trim();
    this.helpText = String(options.helpText || "").trim();
    this.leaseGuard = options.leaseGuard || new ConversationLeaseGuard();
    this.leaseWaitTimeoutMs = Number.isFinite(Number(options.leaseWaitTimeoutMs)) ? Math.max(0, Number(options.leaseWaitTimeoutMs)) : 30_000;
    this.failOnLeaseConflict = Boolean(options.failOnLeaseConflict);
    this._leaseWaiters = new Map();

    this.warmSessions = new Map(); // conversationId -> { session, lastUsedAt }
    this.standby = null;
    this._profileStandbys = new Map(); // profileKey -> { session, permissionMode, createdAt }
    this._standbyRetryTimer = null;
    this._standbyCrashCount = 0;
    this.routerSession = null;
    this.routerLastUsedAt = 0;
    this._routerChain = Promise.resolve();
    this.triageSession = null;
    this.triageLastUsedAt = 0;
    this._triageChain = Promise.resolve();
    this.mrTriageSession = null;
    this.mrTriageLastUsedAt = 0;
    this._mrTriageChain = Promise.resolve();
    this.botTriageSession = null;
    this.botTriageLastUsedAt = 0;
    this._botTriageChain = Promise.resolve();
    this._closed = false;

    this._sweepTimer = setInterval(() => this._sweepIdle(), 60 * 1000);
    this._sweepTimer.unref?.();
  }

  _buildStandbyProfileKey({ permissionMode = "", model = "", effort = "", cwd = "" } = {}) {
    return JSON.stringify({
      pm: String(permissionMode || this.permissionMode || "").trim().toLowerCase(),
      m: String(model || "").trim(),
      e: String(effort || "").trim().toLowerCase(),
      c: String(cwd || this.cwd || "").trim(),
    });
  }

  hintStandbyProfile({ permissionMode = "", model = "", effort = "", cwd = "", extraArgs = [] } = {}) {
    if (this._closed || !this.enableStandby) return null;
    const effectivePermMode = String(permissionMode || this.permissionMode || "").trim();
    const effectiveCwd = String(cwd || this.cwd || process.cwd()).trim() || this.cwd;
    const key = this._buildStandbyProfileKey({
      permissionMode: effectivePermMode,
      model,
      effort,
      cwd: effectiveCwd,
    });
    const existing = this._profileStandbys.get(key);
    if (existing && existing.session?.alive && !existing.session.hasPendingTurn) {
      return existing.session;
    }
    const args = [...this.mainBaseArgs];
    if (model) args.push("--model", String(model).trim());
    if (effort) args.push("--effort", String(effort).trim());
    if (Array.isArray(extraArgs) && extraArgs.length > 0) {
      args.push(...extraArgs.map((a) => String(a)));
    }
    const sb = new AgyStreamSession({
      agyBin: this.agyBin,
      args,
      cwd: effectiveCwd,
      ...(effectivePermMode ? { permissionMode: effectivePermMode } : {}),
      ...(model ? { model: String(model).trim() } : {}),
      ...(this.isolationMode ? { isolationMode: this.isolationMode } : {}),
      ...(this.agyVersion ? { agyVersion: this.agyVersion } : {}),
      ...(this.helpText ? { helpText: this.helpText } : {}),
    });
    this._profileStandbys.set(key, { session: sb, permissionMode: effectivePermMode, createdAt: Date.now() });
    sb._exitPromise.then(() => {
      const cur = this._profileStandbys.get(key);
      if (cur && cur.session === sb) {
        this._profileStandbys.delete(key);
        if (!sb.used && sb.conversationId && this.cleanupConversation) {
          this.cleanupConversation(sb.conversationId);
        }
      }
    });
    return sb;
  }

  prewarmStandby(profileHint = null) {
    if (profileHint && typeof profileHint === "object") {
      this.hintStandbyProfile(profileHint);
      return;
    }
    if (this._closed || !this.enableStandby) return;
    if (this.standby && this.standby.alive) return;
    if (this._standbyRetryTimer) {
      clearTimeout(this._standbyRetryTimer);
      this._standbyRetryTimer = null;
    }
    const sb = new AgyStreamSession({
      agyBin: this.agyBin,
      args: this.mainBaseArgs,
      cwd: this.cwd,
      ...(this.permissionMode ? { permissionMode: this.permissionMode } : {}),
      ...(this.isolationMode ? { isolationMode: this.isolationMode } : {}),
      ...(this.agyVersion ? { agyVersion: this.agyVersion } : {}),
      ...(this.helpText ? { helpText: this.helpText } : {}),
    });
    this.standby = sb;
    let becameReady = false;
    sb.readyPromise
      .then(() => {
        becameReady = true;
        this._standbyCrashCount = 0;
      })
      .catch(() => {});
    sb._exitPromise.then(() => {
      if (this._closed || !this.enableStandby) return;
      if (this.standby !== sb || sb.used || sb._closedByCaller) return;
      this.standby = null;
      if (sb.conversationId && this.cleanupConversation) {
        this.cleanupConversation(sb.conversationId);
      }
      // Auto-replenish only if the binary was healthy (previously became ready) to avoid tight crash loops on broken bins
      if (!becameReady) return;
      this._standbyCrashCount = Math.min(this._standbyCrashCount + 1, 5);
      const delayMs = Math.min(30000, 1000 * 2 ** (this._standbyCrashCount - 1));
      this._standbyRetryTimer = setTimeout(() => {
        this._standbyRetryTimer = null;
        this.prewarmStandby();
      }, delayMs);
      this._standbyRetryTimer.unref?.();
    });
  }

  _evictOverflow() {
    while (this.warmSessions.size > this.maxWarmSessions) {
      let oldestId = null;
      let oldestTime = Infinity;
      for (const [cid, entry] of this.warmSessions) {
        if (entry.session?.hasPendingTurn) continue;
        if (entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestId = cid;
        }
      }
      if (!oldestId) break;
      const entry = this.warmSessions.get(oldestId);
      this.warmSessions.delete(oldestId);
      entry?.session?.close();
    }
  }

  _sweepSingletonSlot(sessionProp, lastUsedProp, now) {
    const sess = this[sessionProp];
    if (!sess) return;
    if (sess.hasPendingTurn) return;
    if (!sess.alive || now - this[lastUsedProp] > this.warmIdleTtlMs) {
      this[sessionProp] = null;
      sess.close();
      if (sess.conversationId && this.cleanupConversation) {
        this.cleanupConversation(sess.conversationId);
      }
    }
  }

  _sweepIdle() {
    const now = Date.now();
    if (this.enableStandby && !this._closed && this.standby && !this.standby.alive && !this.standby.used) {
      const deadSb = this.standby;
      this.standby = null;
      if (deadSb.conversationId && this.cleanupConversation) {
        this.cleanupConversation(deadSb.conversationId);
      }
      if (deadSb.ready) {
        this.prewarmStandby();
      }
    }
    if (this.warmIdleTtlMs > 0) {
      for (const [pKey, entry] of this._profileStandbys) {
        if (entry.session?.hasPendingTurn) continue;
        if (!entry.session?.alive || now - entry.createdAt > this.warmIdleTtlMs) {
          this._profileStandbys.delete(pKey);
          entry.session?.close();
          if (!entry.session?.used && entry.session?.conversationId && this.cleanupConversation) {
            this.cleanupConversation(entry.session.conversationId);
          }
        }
      }
      for (const [cid, entry] of this.warmSessions) {
        if (entry.session.hasPendingTurn) continue;
        if (!entry.session.alive || now - entry.lastUsedAt > this.warmIdleTtlMs) {
          this.warmSessions.delete(cid);
          entry.session.close();
        }
      }
      this._sweepSingletonSlot("routerSession", "routerLastUsedAt", now);
      this._sweepSingletonSlot("triageSession", "triageLastUsedAt", now);
      this._sweepSingletonSlot("mrTriageSession", "mrTriageLastUsedAt", now);
      this._sweepSingletonSlot("botTriageSession", "botTriageLastUsedAt", now);
    }
  }

  _notifyLeaseReleased(cid) {
    const waiters = this._leaseWaiters.get(cid);
    if (!waiters || waiters.length === 0) return;
    this._leaseWaiters.delete(cid);
    for (const wake of waiters) wake();
  }

  async _acquireConversationLease(cid, ownerId) {
    const waitMs = this.failOnLeaseConflict ? 0 : this.leaseWaitTimeoutMs;
    const deadline = Date.now() + waitMs;
    while (true) {
      if (this._closed) throw new Error("AgySessionPool is closed");
      try {
        return this.leaseGuard.acquire(cid, { ownerId, role: "agy-pool" });
      } catch (err) {
        if (!(err instanceof ConversationLeaseError) || waitMs <= 0 || Date.now() >= deadline) throw err;
        await new Promise((resolve) => {
          const remaining = Math.max(1, Math.min(50, deadline - Date.now()));
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
          const t = setTimeout(finish, remaining);
          t.unref?.();
          const list = this._leaseWaiters.get(cid) || [];
          list.push(finish);
          this._leaseWaiters.set(cid, list);
        });
      }
    }
  }

  async runMainTurn({
    prompt,
    resumeConversationId,
    timeoutMs = 0,
    idleTimeoutMs = 0,
    onProgress = null,
    permissionMode = "",
  }) {
    if (this._closed) throw new Error("AgySessionPool is closed");

    const cleanResumeId = String(resumeConversationId || "").trim();
    const cachedBeforeLease = cleanResumeId ? this.warmSessions.get(cleanResumeId) : null;
    // Only guard duplicate cold-start/idle resume takeovers; do not block an existing in-flight warm entry1
    const bypassLeaseForInFlightWarm = Boolean(
      !this.failOnLeaseConflict &&
      cachedBeforeLease &&
      cachedBeforeLease.session?.alive &&
      cachedBeforeLease.session?.hasPendingTurn,
    );
    const lease = cleanResumeId && !bypassLeaseForInFlightWarm
      ? await this._acquireConversationLease(cleanResumeId, `agy-pool:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`)
      : null;

    const effectivePermMode = String(permissionMode || this.permissionMode || "").trim();
    let session = null;
    let warmHit = false;

    try {
    if (this._closed) throw new Error("AgySessionPool is closed");
    if (resumeConversationId) {
      const cached = this.warmSessions.get(resumeConversationId);
      if (
        cached &&
        cached.session.alive &&
        !cached.session.hasPendingTurn &&
        (!permissionMode || cached.session.permissionMode === effectivePermMode)
      ) {
        session = cached.session;
        cached.lastUsedAt = Date.now();
        warmHit = true;
      } else {
        if (cached && (!cached.session.alive || (permissionMode && cached.session.permissionMode !== effectivePermMode))) {
          this.warmSessions.delete(resumeConversationId);
          cached.session.close();
        }
        session = new AgyStreamSession({
          agyBin: this.agyBin,
          args: [...this.mainBaseArgs, "--resume", resumeConversationId],
          cwd: this.cwd,
          ...(effectivePermMode ? { permissionMode: effectivePermMode } : {}),
          ...(this.isolationMode ? { isolationMode: this.isolationMode } : {}),
          ...(this.agyVersion ? { agyVersion: this.agyVersion } : {}),
          ...(this.helpText ? { helpText: this.helpText } : {}),
        });
      }
    } else {
      const standbyKey = this._buildStandbyProfileKey({ permissionMode: effectivePermMode, cwd: this.cwd });
      const profileEntry = this._profileStandbys.get(standbyKey);
      if (
        this.standby &&
        this.standby.alive &&
        !this.standby.hasPendingTurn &&
        (!permissionMode || this.standby.permissionMode === effectivePermMode)
      ) {
        session = this.standby;
        warmHit = session.ready;
        this.standby = null;
        this.prewarmStandby();
      } else if (profileEntry?.session?.alive && !profileEntry.session.hasPendingTurn) {
        session = profileEntry.session;
        warmHit = session.ready;
        this._profileStandbys.delete(standbyKey);
        this.hintStandbyProfile({ permissionMode: effectivePermMode, cwd: this.cwd });
      } else {
        session = new AgyStreamSession({
          agyBin: this.agyBin,
          args: this.mainBaseArgs,
          cwd: this.cwd,
          ...(effectivePermMode ? { permissionMode: effectivePermMode } : {}),
          ...(this.isolationMode ? { isolationMode: this.isolationMode } : {}),
          ...(this.agyVersion ? { agyVersion: this.agyVersion } : {}),
          ...(this.helpText ? { helpText: this.helpText } : {}),
        });
        this.prewarmStandby();
      }
    }

    const onActivity = () => {
      const activeCid = resumeConversationId || session.conversationId;
      if (!activeCid) return;
      const cur = this.warmSessions.get(activeCid);
      if (cur && cur.session === session) {
        cur.lastUsedAt = Date.now();
      }
    };

    try {
      const result = await session.sendTurn(prompt, timeoutMs, { onProgress, onActivity, idleTimeoutMs });
      const cid = String(result.conversation_id || session.conversationId || resumeConversationId || "");
      if (cid && session.alive) {
        const prev = this.warmSessions.get(cid);
        if (prev && prev.session !== session && !prev.session.hasPendingTurn) {
          prev.session.close();
        }
        if (!prev || prev.session === session || !prev.session.hasPendingTurn) {
          this.warmSessions.set(cid, { session, lastUsedAt: Date.now() });
          this._evictOverflow();
        } else {
          // Existing warm session for this cid is still in-flight; close this extra session so it never leaks
          session.close();
        }
      } else if (session.alive) {
        session.close();
      }
      return { result, warmHit };
    } catch (err) {
      if (resumeConversationId) {
        const cur = this.warmSessions.get(resumeConversationId);
        if (cur && cur.session === session) {
          this.warmSessions.delete(resumeConversationId);
        }
      }
      session?.close();
      throw err;
    }
    } finally {
      if (lease) {
        lease.release();
        this._notifyLeaseReleased(cleanResumeId);
      }
    }
  }

  async _runSingletonTurn(
    { chainProp, sessionProp, lastUsedProp, baseArgsProp, maxTurnsProp },
    prompt,
    timeoutMs = 30000,
  ) {
    if (this._closed) throw new Error("AgySessionPool is closed");
    const task = this[chainProp].catch(() => {}).then(async () => {
      if (this._closed) throw new Error("AgySessionPool is closed");
      const maxTurns = this[maxTurnsProp];
      const existing = this[sessionProp];
      if (existing && (!existing.alive || existing.turnCount >= maxTurns)) {
        this[sessionProp] = null;
        existing.close();
        if (existing.conversationId && this.cleanupConversation) {
          this.cleanupConversation(existing.conversationId);
        }
      }

      if (!this[sessionProp]) {
        this[sessionProp] = new AgyStreamSession({
          agyBin: this.agyBin,
          args: this[baseArgsProp],
          cwd: this.routerCwd,
        });
      }

      const session = this[sessionProp];
      const warmHit = session.ready;
      this[lastUsedProp] = Date.now();

      try {
        const result = await session.sendTurn(prompt, timeoutMs);
        this[lastUsedProp] = Date.now();

        // Proactive background rotation once maxTurns is reached so the next caller hits a pre-warmed session (0ms cold start)
        if (!this._closed && this[sessionProp] === session && session.turnCount >= maxTurns) {
          this[sessionProp] = new AgyStreamSession({
            agyBin: this.agyBin,
            args: this[baseArgsProp],
            cwd: this.routerCwd,
          });
          this[lastUsedProp] = Date.now();
          session.close();
          if (session.conversationId && this.cleanupConversation) {
            this.cleanupConversation(session.conversationId);
          }
        }
        return { result, warmHit };
      } catch (err) {
        if (this[sessionProp] === session) {
          this[sessionProp] = null;
        }
        session.close();
        if (session.conversationId && this.cleanupConversation) {
          this.cleanupConversation(session.conversationId);
        }
        throw err;
      }
    });
    this[chainProp] = task.catch(() => {});
    return task;
  }

  runRouterTurn(prompt, timeoutMs = 30000) {
    return this._runSingletonTurn(
      {
        chainProp: "_routerChain",
        sessionProp: "routerSession",
        lastUsedProp: "routerLastUsedAt",
        baseArgsProp: "routerBaseArgs",
        maxTurnsProp: "routerMaxTurns",
      },
      prompt,
      timeoutMs,
    );
  }

  runTriageTurn(prompt, timeoutMs = 30000) {
    return this._runSingletonTurn(
      {
        chainProp: "_triageChain",
        sessionProp: "triageSession",
        lastUsedProp: "triageLastUsedAt",
        baseArgsProp: "triageBaseArgs",
        maxTurnsProp: "triageMaxTurns",
      },
      prompt,
      timeoutMs,
    );
  }

  runMrTriageTurn(prompt, timeoutMs = 30000) {
    return this._runSingletonTurn(
      {
        chainProp: "_mrTriageChain",
        sessionProp: "mrTriageSession",
        lastUsedProp: "mrTriageLastUsedAt",
        baseArgsProp: "mrTriageBaseArgs",
        maxTurnsProp: "mrTriageMaxTurns",
      },
      prompt,
      timeoutMs,
    );
  }

  runBotTriageTurn(prompt, timeoutMs = 30000) {
    return this._runSingletonTurn(
      {
        chainProp: "_botTriageChain",
        sessionProp: "botTriageSession",
        lastUsedProp: "botTriageLastUsedAt",
        baseArgsProp: "botTriageBaseArgs",
        maxTurnsProp: "botTriageMaxTurns",
      },
      prompt,
      timeoutMs,
    );
  }

  dropWarmSession(conversationId) {
    if (!conversationId) return;
    const cached = this.warmSessions.get(conversationId);
    if (cached) {
      this.warmSessions.delete(conversationId);
      cached.session.close();
    }
  }

  getStatus() {
    const warmConversations = [];
    for (const [cid, entry] of this.warmSessions) {
      warmConversations.push({
        conversationId: cid,
        alive: Boolean(entry.session?.alive),
        ready: Boolean(entry.session?.ready),
        turnCount: entry.session?.turnCount || 0,
        lastUsedAt: entry.lastUsedAt || 0,
      });
    }
    return {
      enabled: !this._closed,
      enableStandby: this.enableStandby,
      standbyAlive: Boolean(this.standby?.alive),
      standbyReady: Boolean(this.standby?.ready),
      standbyConversationId: this.standby?.conversationId || "",
      profileStandbyCount: this._profileStandbys.size,
      warmCount: warmConversations.length,
      maxWarmSessions: this.maxWarmSessions,
      warmConversations,
      routerAlive: Boolean(this.routerSession?.alive),
      routerReady: Boolean(this.routerSession?.ready),
      routerTurns: this.routerSession?.turnCount || 0,
      triageAlive: Boolean(this.triageSession?.alive),
      triageReady: Boolean(this.triageSession?.ready),
      triageTurns: this.triageSession?.turnCount || 0,
      mrTriageAlive: Boolean(this.mrTriageSession?.alive),
      mrTriageReady: Boolean(this.mrTriageSession?.ready),
      mrTriageTurns: this.mrTriageSession?.turnCount || 0,
      botTriageAlive: Boolean(this.botTriageSession?.alive),
      botTriageReady: Boolean(this.botTriageSession?.ready),
      botTriageTurns: this.botTriageSession?.turnCount || 0,
    };
  }

  closeAll() {
    this._closed = true;
    for (const cid of Array.from(this._leaseWaiters.keys())) this._notifyLeaseReleased(cid);
    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    if (this._standbyRetryTimer) {
      clearTimeout(this._standbyRetryTimer);
      this._standbyRetryTimer = null;
    }
    for (const [, entry] of this.warmSessions) {
      entry.session.close();
    }
    this.warmSessions.clear();

    if (this.standby) {
      const sb = this.standby;
      this.standby = null;
      sb.close();
      if (!sb.used && sb.conversationId && this.cleanupConversation) {
        this.cleanupConversation(sb.conversationId);
      }
    }

    for (const [, entry] of this._profileStandbys) {
      const sb = entry?.session;
      if (!sb) continue;
      sb.close();
      if (!sb.used && sb.conversationId && this.cleanupConversation) {
        this.cleanupConversation(sb.conversationId);
      }
    }
    this._profileStandbys.clear();

    if (this.routerSession) {
      const rs = this.routerSession;
      this.routerSession = null;
      rs.close();
      if (rs.conversationId && this.cleanupConversation) {
        this.cleanupConversation(rs.conversationId);
      }
    }

    if (this.triageSession) {
      const ts = this.triageSession;
      this.triageSession = null;
      ts.close();
      if (ts.conversationId && this.cleanupConversation) {
        this.cleanupConversation(ts.conversationId);
      }
    }

    if (this.mrTriageSession) {
      const mts = this.mrTriageSession;
      this.mrTriageSession = null;
      mts.close();
      if (mts.conversationId && this.cleanupConversation) {
        this.cleanupConversation(mts.conversationId);
      }
    }

    if (this.botTriageSession) {
      const bts = this.botTriageSession;
      this.botTriageSession = null;
      bts.close();
      if (bts.conversationId && this.cleanupConversation) {
        this.cleanupConversation(bts.conversationId);
      }
    }
  }
}
