/**
 * Pure protocol helpers for Antigravity CLI native interactive ACP transport (`agy acp`).
 * Zero circular dependency on src/agy-pool.mjs.
 */
import os from "node:os";
import path from "node:path";
import { normalizePlanSteps } from "../member-progress.mjs";

const TOP_LEVEL_VALUE_FLAGS = new Set([
  "--input-format", "--output-format", "--print-timeout", "--mode", "--model",
  "--effort", "--resume", "-p", "--prompt", "--permission-mode", "--conversation", "--conversation-id",
]);
const TOP_LEVEL_BOOL_FLAGS = new Set([
  "--no-server", "--server", "--print", "--continue", "-c", "--include-partial-messages", "--verbose",
]);
const FULL_AUTO_MODES = new Set(["full_auto", "bypass", "bypasspermissions"]);
const READONLY_MODES = new Set(["readonly", "plan"]);
const SAFE_AUTO_MODES = new Set(["safe_auto", "accept-edits", "acceptedits"]);

const toNonNegInt = (val) => {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const normalizeFlagToken = (tok) => {
  const eqIdx = tok.indexOf("=");
  return eqIdx >= 0 ? { flag: tok.slice(0, eqIdx), hasEq: true, value: tok.slice(eqIdx + 1) } : { flag: tok, hasEq: false, value: "" };
};

const normalizeDirKey = (dir) => {
  const cleaned = String(dir || "").trim();
  return !cleaned ? "" : cleaned === "/" ? "/" : cleaned.replace(/[\\/]+$/, "") || cleaned;
};

function parseJsonObjectIfString(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return { ...raw };
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(extractTextFromContent).filter(Boolean).join("");
  if (!content || typeof content !== "object") return "";
  if (content.type === "text" && typeof content.text === "string") return content.text;
  if (content.type === "content" && content.content) return extractTextFromContent(content.content);
  return typeof content.text === "string" ? content.text : typeof content.content === "string" ? content.content : "";
}

function extractToolOutputAndDiff(update) {
  let diff = null;
  const contentParts = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "diff") {
        diff = {
          path: String(item.path ?? "").trim(),
          oldText: typeof item.oldText === "string" ? item.oldText : typeof item.old_text === "string" ? item.old_text : "",
          newText: typeof item.newText === "string" ? item.newText : typeof item.new_text === "string" ? item.new_text : "",
        };
      } else {
        const txt = extractTextFromContent(item);
        if (txt) contentParts.push(txt);
      }
    }
  }
  const hasOutput = "rawOutput" in update || "raw_output" in update || "output" in update || contentParts.length > 0;
  let output = "";
  const rawOut = update.rawOutput ?? update.raw_output ?? update.output;
  if (typeof rawOut === "string") output = rawOut;
  else if (rawOut && typeof rawOut === "object") {
    if (typeof rawOut.output === "string") output = rawOut.output;
    else if (typeof rawOut.text === "string") output = rawOut.text;
    else if (typeof rawOut.content === "string") output = rawOut.content;
    else if (Array.isArray(rawOut.content)) output = extractTextFromContent(rawOut.content);
    else { try { output = JSON.stringify(rawOut); } catch { output = ""; } }
  } else if (contentParts.length > 0) {
    output = contentParts.join("\n");
  }
  return { hasOutput, output, diff };
}

function normalizeAcpToolStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (!s) return "";
  if (["pending", "in_progress", "in-progress", "running", "active"].includes(s)) return "ACTIVE";
  if (["completed", "complete", "done", "success", "succeeded"].includes(s)) return "DONE";
  if (["failed", "fail", "error"].includes(s)) return "ERROR";
  if (s === "cancelled" || s === "canceled") return "CANCELLED";
  return s.toUpperCase();
}

export function isFullAutoPermissionMode(permissionMode = "") {
  return FULL_AUTO_MODES.has(String(permissionMode || "").trim().toLowerCase());
}

const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|sh|py)$/;
const STUB_NAME_RE = /(?:stub|mock|fake|dummy)/;

export function isCustomAgyStubBinary(agyBin) {
  const raw = String(agyBin || "").trim();
  if (!raw) return true;
  if (path.isAbsolute(raw)) {
    const norm = path.resolve(raw);
    const tmp = path.resolve(os.tmpdir());
    if (norm.startsWith(tmp + path.sep) || norm.startsWith("/tmp/") || norm.startsWith("/private/tmp/")) return true;
  }
  const base = path.basename(raw).toLowerCase();
  if (SCRIPT_EXT_RE.test(base) || STUB_NAME_RE.test(base)) return true;
  const baseNoExt = base.replace(/\.(?:exe|cmd)$/, "");
  return !baseNoExt.startsWith("agy");
}

export function mapPermissionModeToAcpMode(permissionMode = "", modeOverride = "", permissionProfile = "") {
  const perm = String(permissionMode || "").trim().toLowerCase();
  const override = String(modeOverride || "").trim().toLowerCase();
  const prof = String(permissionProfile || "").trim().toLowerCase();
  if (READONLY_MODES.has(perm)) return prof === "peer_review" ? "default" : "plan";
  if (SAFE_AUTO_MODES.has(perm)) return override === "plan" ? "plan" : "accept-edits";
  if (FULL_AUTO_MODES.has(perm) || perm === "auto") return "auto";
  if (READONLY_MODES.has(override)) return "plan";
  if (SAFE_AUTO_MODES.has(override)) return "accept-edits";
  if (FULL_AUTO_MODES.has(override) || override === "auto") return "auto";
  return override === "default" ? "default" : "";
}

export function buildAgyAcpArgs({
  addDirs = [], extraArgs = [], permissionMode = "", sandbox = false, processPerSession = false,
} = {}) {
  const perm = String(permissionMode || "").trim().toLowerCase();
  const isFullAuto = FULL_AUTO_MODES.has(perm);
  const restrictPermissions = READONLY_MODES.has(perm) || SAFE_AUTO_MODES.has(perm);
  const rawExtra = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a ?? "")) : [];
  const filtered = [];
  const seenDirs = new Set();
  const dedupedDirs = [];
  const pushDir = (dir) => {
    const key = normalizeDirKey(dir);
    if (key && !seenDirs.has(key)) { seenDirs.add(key); dedupedDirs.push(key); }
  };
  for (const dir of Array.isArray(addDirs) ? addDirs : []) pushDir(dir);

  let hasSandbox = false;
  let hasProcessPerSession = false;
  let hasSkipPermissions = false;
  for (let i = 0; i < rawExtra.length; i++) {
    const tok = rawExtra[i];
    if (!tok || (i === 0 && tok === "acp")) continue;
    const { flag, hasEq, value } = normalizeFlagToken(tok);
    if (flag === "--add-dir") {
      if (hasEq) pushDir(value);
      else if (i + 1 < rawExtra.length) pushDir(rawExtra[++i]);
      continue;
    }
    if (TOP_LEVEL_BOOL_FLAGS.has(flag)) continue;
    if (TOP_LEVEL_VALUE_FLAGS.has(flag)) {
      if (!hasEq && i + 1 < rawExtra.length && !rawExtra[i + 1].startsWith("-")) i++;
      continue;
    }
    if (flag === "--dangerously-skip-permissions") {
      if (restrictPermissions || hasSkipPermissions) continue;
      hasSkipPermissions = true;
    } else if (flag === "--sandbox") {
      if (hasSandbox) continue;
      hasSandbox = true;
    } else if (flag === "--process-per-session") {
      if (hasProcessPerSession) continue;
      hasProcessPerSession = true;
    }
    filtered.push(tok);
  }

  const out = ["acp"];
  for (const dir of dedupedDirs) out.push("--add-dir", dir);
  if (sandbox && !hasSandbox) out.push("--sandbox");
  if (processPerSession && !hasProcessPerSession) out.push("--process-per-session");
  if (isFullAuto && !hasSkipPermissions) out.push("--dangerously-skip-permissions");
  out.push(...filtered);
  return out;
}

export function shouldUseAgyAcpTransport({
  permissionMode = "", hasPermissionHandler = false, transport = "", agyBin = "agy",
} = {}) {
  const rawTransport = String(transport || "").trim().toLowerCase();
  if (rawTransport === "acp") return true;
  if (rawTransport === "stream-json" || rawTransport === "stream_json" || rawTransport === "streamjson") return false;
  if (hasPermissionHandler !== true) return false;
  if (FULL_AUTO_MODES.has(String(permissionMode || "").trim().toLowerCase())) return false;
  return !isCustomAgyStubBinary(agyBin);
}

function normalizePermissionOption(opt) {
  if (!opt || typeof opt !== "object") return null;
  const optionId = String(opt.optionId ?? opt.option_id ?? opt.id ?? "").trim();
  const name = String(opt.name ?? opt.label ?? opt.title ?? "").trim();
  const kind = String(opt.kind ?? "").trim();
  if (!optionId && !name && !kind) return null;
  return { optionId, name, kind, ...(opt._meta && typeof opt._meta === "object" ? { _meta: opt._meta } : {}) };
}

function extractAutoReviewReason(params, toolCall) {
  const autoReview = params?._meta?.antigravity?.autoReview ?? toolCall?._meta?.antigravity?.autoReview ?? null;
  if (typeof autoReview === "string" && autoReview.trim()) return autoReview.trim();
  if (autoReview && typeof autoReview === "object") {
    const val = autoReview.reason ?? autoReview.message ?? autoReview.summary ?? autoReview.explanation ?? autoReview.description ?? "";
    if (String(val).trim()) return String(val).trim();
  }
  return String(params?.reason ?? params?.message ?? toolCall?.description ?? "").trim();
}

export function parseAcpPermissionRequest(params = {}) {
  const p = params && typeof params === "object" ? params : {};
  const toolCall = (p.toolCall && typeof p.toolCall === "object" && p.toolCall) || (p.tool_call && typeof p.tool_call === "object" && p.tool_call) || {};
  const args = parseJsonObjectIfString(
    toolCall.args ?? toolCall.rawInput ?? toolCall.raw_input ?? toolCall.parameters ?? toolCall.input ?? p.args ?? p.rawInput,
  ) || {};
  const kind = String(toolCall.kind ?? p.kind ?? "").trim();
  const title = String(toolCall.title ?? p.title ?? "").trim();
  const toolName = String(
    toolCall.name ?? toolCall.toolName ?? toolCall.tool_name ?? toolCall._meta?.antigravity?.toolName ??
    toolCall._meta?.toolName ?? p._meta?.antigravity?.autoReview?.toolName ?? p.toolName ?? p.tool_name ?? kind ?? "tool",
  ).trim() || "tool";
  const rawCmd = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd ?? toolCall.command ?? "";
  const command = Array.isArray(rawCmd) ? rawCmd.map((x) => String(x ?? "")).join(" ").trim() : String(rawCmd ?? "").trim();
  const directPath = args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.file_path ?? args.filePath ?? args.path ?? args.DirectoryPath ?? args.SearchPath ?? "";
  const targetPath = String(directPath ?? "").trim() || String((Array.isArray(toolCall.locations) ? toolCall.locations[0]?.path : "") ?? "").trim();
  const options = Array.isArray(p.options) ? p.options.map(normalizePermissionOption).filter(Boolean) : [];
  const rawMeta = p._meta && typeof p._meta === "object" ? p._meta : toolCall._meta && typeof toolCall._meta === "object" ? toolCall._meta : null;

  return {
    provider: "agy",
    sessionId: String(p.sessionId ?? p.session_id ?? "").trim(),
    toolCallId: String(toolCall.toolCallId ?? toolCall.tool_call_id ?? toolCall.id ?? "").trim(),
    toolName, command, targetPath, args, title, kind,
    reason: extractAutoReviewReason(p, toolCall),
    options, rawMeta,
  };
}

export function buildAcpPermissionOutcome(decisionResult = {}, options = []) {
  const optList = Array.isArray(options) ? options.map(normalizePermissionOption).filter(Boolean) : [];
  if (decisionResult === null || decisionResult === undefined) return { outcome: { outcome: "cancelled" } };
  const res = typeof decisionResult === "boolean" ? { allowed: decisionResult } : typeof decisionResult === "object" ? decisionResult : {};
  const rawDecision = String(res.decision ?? "").trim().toLowerCase();
  if (res.cancelled === true || rawDecision === "cancelled" || rawDecision === "canceled") {
    return { outcome: { outcome: "cancelled" } };
  }
  const explicitOptionId = String(res.optionId ?? res.option_id ?? "").trim();
  if (explicitOptionId && (optList.length === 0 || optList.some((o) => o.optionId === explicitOptionId))) {
    return { outcome: { outcome: "selected", optionId: explicitOptionId } };
  }
  const allowed = res.allowed === true || (res.allowed !== false && ["allow", "allow_once", "allow_always", "accept", "approve"].includes(rawDecision));
  let kindPrefs;
  let idPrefs;
  if (rawDecision === "allow_always") {
    kindPrefs = ["allow_always", "allow_once"];
    idPrefs = ["allow_always", "allow-always", "allow", "allow_once", "allow-once", "approve"];
  } else if (rawDecision === "reject_always" || rawDecision === "deny_always") {
    kindPrefs = ["reject_always", "reject_once"];
    idPrefs = ["reject_always", "reject-always", "deny_always", "deny", "reject_once", "reject-once", "reject"];
  } else if (allowed) {
    kindPrefs = ["allow_once", "allow_always"];
    idPrefs = ["allow_once", "allow-once", "allow", "approve", "accept", "allow_always"];
  } else {
    kindPrefs = ["reject_once", "reject_always"];
    idPrefs = ["reject_once", "reject-once", "deny", "reject", "reject_always"];
  }
  if (optList.length === 0) return { outcome: { outcome: "selected", optionId: allowed ? "allow" : "deny" } };
  for (const k of kindPrefs) {
    const match = optList.find((o) => o.optionId && o.kind.toLowerCase() === k);
    if (match) return { outcome: { outcome: "selected", optionId: match.optionId } };
  }
  for (const id of idPrefs) {
    const match = optList.find((o) => o.optionId && o.optionId.toLowerCase() === id);
    if (match) return { outcome: { outcome: "selected", optionId: match.optionId } };
  }
  const fallback = optList.find((o) => o.optionId && (allowed ? o.kind.toLowerCase().startsWith("allow") : /^(reject|deny)/.test(o.kind.toLowerCase())));
  return fallback ? { outcome: { outcome: "selected", optionId: fallback.optionId } } : { outcome: { outcome: "cancelled" } };
}

export function normalizeAcpUsageObject(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const out = { ...rawUsage };
  const aliases = [
    ["cachedReadTokens", "cache_read_tokens"], ["cachedWriteTokens", "cache_creation_tokens"],
    ["thoughtTokens", "thinking_tokens"], ["inputTokens", "input_tokens"],
    ["outputTokens", "output_tokens"], ["totalTokens", "total_tokens"], ["size", "context_window_max"],
  ];
  for (const [src, dst] of aliases) {
    if (out[src] != null && out[dst] == null) out[dst] = out[src];
  }
  return out;
}

export function hasUsableUsageFields(obj) {
  return Boolean(obj && typeof obj === "object" && Object.values(obj).some((v) => typeof v === "number" && v > 0));
}

export function summarizeApprovalTarget(req) {
  if (req?.command) return req.command.replace(/\s+/g, " ").slice(0, 120);
  if (req?.targetPath) return req.targetPath.slice(0, 120);
  return req?.title || req?.toolName || "tool";
}

export function makeAcpRpcError(rpcErr, method) {
  const code = Number(rpcErr?.code);
  const message = String(rpcErr?.message || `RPC '${method}' failed`).trim();
  const err = new Error(`agy acp RPC '${method}' failed${Number.isFinite(code) ? ` (${code})` : ""}: ${message}`);
  if (Number.isFinite(code)) { err.code = code; err.rpcCode = code; }
  err.rpcMethod = method;
  if (rpcErr?.data !== undefined) err.rpcData = rpcErr.data;
  if (code === -32002 || /session not found/i.test(message)) err.sessionNotFound = true;
  return err;
}

export function mergeAcpUsageSources(lastUsageUpdate, promptResult = null) {
  const turnMeta = normalizeAcpUsageObject(promptResult?._meta?.antigravity?.turnUsage);
  const resultUsage = normalizeAcpUsageObject(promptResult?.usage);
  const updateRaw = normalizeAcpUsageObject(lastUsageUpdate?.raw);
  const mergedObj = hasUsableUsageFields(turnMeta) || hasUsableUsageFields(resultUsage)
    ? { ...(updateRaw || {}), ...(resultUsage || {}), ...(turnMeta || {}) } : updateRaw;
  return { mergedObj, lastSize: lastUsageUpdate?.size || 0, lastUsed: lastUsageUpdate?.used || 0 };
}

export function applyAcpUsageOverrides(usage, { lastSize = 0, lastUsed = 0, startedAt = 0 } = {}) {
  if (lastSize > 0) usage.contextWindowMax = lastSize;
  if (lastUsed > 0) { usage.contextTokens = lastUsed; usage.contextUsageReliable = true; }
  usage.contextUsagePct = usage.contextWindowMax > 0 && usage.contextTokens > 0
    ? Math.min(100, Math.max(0, Math.round((usage.contextTokens / usage.contextWindowMax) * 1000) / 10)) : 0;
  if (!usage.durationMs && startedAt) usage.durationMs = Math.max(0, Date.now() - startedAt);
  return usage;
}

export function createAcpTurnTimers({ timeoutMs = 0, idleTimeoutMs = 0, isPaused, onTurnTimeout, onIdleTimeout }) {
  let timer = null;
  let idleTimer = null;
  let turnDeadlineAt = 0;
  let turnRemainingMs = timeoutMs;
  const armTurnTimer = (ms) => {
    if (timer) clearTimeout(timer);
    if (timeoutMs <= 0) return;
    const budget = Math.max(0, ms);
    turnDeadlineAt = Date.now() + budget;
    timer = setTimeout(() => onTurnTimeout?.(), budget);
    timer.unref?.();
  };
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (idleTimeoutMs <= 0 || isPaused?.()) return;
    idleTimer = setTimeout(() => { if (!isPaused?.()) onIdleTimeout?.(); }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const clearTimers = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const pauseTimers = () => {
    if (timer) { turnRemainingMs = Math.max(0, turnDeadlineAt - Date.now()); clearTimeout(timer); timer = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const resumeTimers = () => { if (timeoutMs > 0) armTurnTimer(turnRemainingMs); resetIdleTimer(); };
  return { armTurnTimer, resetIdleTimer, pauseTimers, resumeTimers, clearTimers };
}

export function mergeAcpToolCallState(prev, tc) {
  const toolName = tc.hasExplicitName ? tc.toolName : (prev?.toolName || tc.title || tc.toolName || "tool");
  const parameters = tc.hasInput ? { ...(prev?.parameters || {}), ...tc.parameters } : { ...(prev?.parameters || {}) };
  if (tc.diff) {
    if (!parameters.Path && tc.diff.path) parameters.Path = tc.diff.path;
    if (tc.diff.oldText || tc.diff.newText) {
      if (tc.diff.oldText) { parameters.Target = tc.diff.oldText; parameters.Replacement = tc.diff.newText; }
      else if (!parameters.Content) parameters.Content = tc.diff.newText;
    }
  }
  if (!parameters.Path && !parameters.AbsolutePath && !parameters.TargetFile && tc.locations?.[0]?.path) {
    parameters.Path = String(tc.locations[0].path);
  }
  return {
    toolName,
    parameters,
    output: tc.hasOutput ? tc.output : (prev?.output || ""),
    state: tc.state || prev?.state || "ACTIVE",
    durationSeconds: tc.durationSeconds || prev?.durationSeconds || 0,
  };
}

export function parseAcpSessionUpdate(rawUpdate) {
  const u = rawUpdate && typeof rawUpdate === "object" && rawUpdate.update && typeof rawUpdate.update === "object"
    ? rawUpdate.update
    : rawUpdate && typeof rawUpdate === "object" ? rawUpdate : {};
  const sessionUpdate = String(u.sessionUpdate ?? u.session_update ?? u.type ?? "").trim();

  if (sessionUpdate === "agent_message_chunk") {
    return { type: sessionUpdate, textDelta: extractTextFromContent(u.content ?? u.text ?? u.delta ?? ""), thinkingDelta: "", toolCall: null, planSteps: null, usage: null, raw: u };
  }
  if (sessionUpdate === "agent_thought_chunk") {
    return { type: sessionUpdate, textDelta: "", thinkingDelta: extractTextFromContent(u.content ?? u.thinking ?? u.thought ?? u.text ?? u.delta ?? ""), toolCall: null, planSteps: null, usage: null, raw: u };
  }
  if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
    const explicitName = String(u.name ?? u.toolName ?? u.tool_name ?? u._meta?.antigravity?.toolName ?? u._meta?.toolName ?? "").trim();
    const title = String(u.title ?? "").trim();
    const kind = String(u.kind ?? "").trim();
    const parsedInput = parseJsonObjectIfString(u.args ?? u.rawInput ?? u.raw_input ?? u.parameters ?? u.input);
    const { hasOutput, output, diff } = extractToolOutputAndDiff(u);
    const durationSeconds = u.durationSeconds != null ? Number(u.durationSeconds) || 0 : u.duration_seconds != null ? Number(u.duration_seconds) || 0 : u.durationMs != null ? (Number(u.durationMs) || 0) / 1000 : 0;
    return {
      type: sessionUpdate, textDelta: "", thinkingDelta: "", planSteps: null, usage: null, raw: u,
      toolCall: {
        toolCallId: String(u.toolCallId ?? u.tool_call_id ?? u.id ?? "").trim(),
        toolName: explicitName || (sessionUpdate === "tool_call" ? title || kind || "tool" : ""),
        hasExplicitName: Boolean(explicitName), title, kind,
        hasInput: parsedInput !== null, parameters: parsedInput || {},
        hasOutput, output, diff, state: normalizeAcpToolStatus(u.status ?? u.state),
        rawStatus: String(u.status ?? u.state ?? "").trim(),
        durationSeconds, locations: Array.isArray(u.locations) ? u.locations : [],
      },
    };
  }
  if (sessionUpdate === "plan") {
    const planSteps = normalizePlanSteps(Array.isArray(u.entries) ? u.entries : Array.isArray(u.steps) ? u.steps : []);
    return { type: sessionUpdate, textDelta: "", thinkingDelta: "", toolCall: null, planSteps: planSteps.length > 0 ? planSteps : null, usage: null, raw: u };
  }
  if (sessionUpdate === "usage_update") {
    const rawUsage = normalizeAcpUsageObject(u.usage && typeof u.usage === "object" ? u.usage : u);
    return {
      type: sessionUpdate, textDelta: "", thinkingDelta: "", toolCall: null, planSteps: null, raw: u,
      usage: {
        used: toNonNegInt(u.used ?? u.contextTokens ?? u.context_tokens),
        size: toNonNegInt(u.size ?? u.contextWindowMax ?? u.context_window_max),
        ...(u.cost != null ? { cost: u.cost } : {}),
        ...(rawUsage ? { raw: rawUsage } : {}),
      },
    };
  }
  return {
    type: sessionUpdate || "unknown", textDelta: "", thinkingDelta: "", toolCall: null, planSteps: null, usage: null, raw: u,
    ...(sessionUpdate === "current_mode_update" ? { modeId: String(u.currentModeId ?? u.modeId ?? u.mode ?? "").trim() } : {}),
  };
}
