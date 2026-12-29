import { spawn } from "node:child_process";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  buildToolWorkLogEntry,
  extractPlanStepsFromTool,
  extractTurnUsage,
  finalizePendingAskUserQuestions,
  hasEffectiveUsageTokens,
  isAskUserQuestionToolName,
  upsertCapturedAskUserQuestion,
} from "../agy-pool.mjs";
import { StreamDeltaAccumulator, extractClaudeStreamDelta } from "./stream-delta-parser.mjs";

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

const CLAUDE_DIRTY_ENV_KEYS = new Set(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"]);

const CLAUDE_INCOMPATIBLE_RE =
  /unknown option|unrecognized option|unexpected argument|invalid option|invalid value.*stream-json|--input-format|--include-partial-messages|not supported.*stream-json/i;

function normalizeEffort(effort) {
  const e = String(effort || "").trim().toLowerCase();
  return VALID_EFFORT_SET.has(e) ? e : "";
}

function mapPermissionModeForClaude(permissionMode = "") {
  const norm = String(permissionMode || "").trim().toLowerCase();
  if (!norm) return "";
  if (norm === "readonly" || norm === "plan") return "plan";
  if (norm === "safe_auto" || norm === "acceptedits" || norm === "accept-edits") return "acceptEdits";
  if (norm === "full_auto" || norm === "bypass" || norm === "bypasspermissions") return "bypassPermissions";
  if (norm === "auto" || norm === "manual") return norm;
  if (norm === "dontask") return "dontAsk";
  return "";
}

function sanitizeClaudeSpawnEnv(baseEnv = process.env, overrideEnv = null) {
  const result = { ...(baseEnv && typeof baseEnv === "object" ? baseEnv : {}) };
  for (const key of CLAUDE_DIRTY_ENV_KEYS) {
    delete result[key];
  }
  if (overrideEnv && typeof overrideEnv === "object") {
    for (const [k, v] of Object.entries(overrideEnv)) {
      if (v === undefined) continue;
      result[k] = v;
    }
  }
  return result;
}

function isExistingDir(dirPath) {
  try {
    return Boolean(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function buildClaudeSpawnError(bin, cwd, err) {
  const code = err?.code || "";
  const rawCwd = String(cwd || "").trim();
  const isMissingCwd = code === "ENOENT" && (!rawCwd || !isExistingDir(rawCwd));
  const msg = isMissingCwd
    ? `Failed to spawn ${bin}: working directory does not exist (${rawCwd || "<empty>"})`
    : `Failed to spawn ${bin}: ${err?.message || String(err)}`;
  const wrapped = new Error(msg);
  wrapped.spawnError = true;
  wrapped.causeCode = code;
  wrapped.supportsPersistent = false;
  wrapped.fallbackRequired = true;
  if (isMissingCwd) {
    wrapped.missingCwd = true;
    wrapped.cwd = rawCwd;
  }
  return wrapped;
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

export function isClaudePersistentIncompatibleError(text = "") {
  return CLAUDE_INCOMPATIBLE_RE.test(String(text || ""));
}

/**
 * Build CLI arguments for persistent Claude Code streaming session.
 */
export function buildClaudePersistentArgs({
  model = "",
  effort = "",
  permissionMode = "",
  resumeId = "",
  addDirs = [],
  extraArgs = [],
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
  return args;
}

/**
 * Persistent multi-turn Claude Code CLI session over NDJSON stdio
 * (`claude -p --input-format stream-json --output-format stream-json --include-partial-messages --verbose`).
 *
 * Duck-type aligned with AgyStreamSession for seamless unified pool management.
 */
export class ClaudeStreamSession {
  constructor({
    claudeBin = "",
    bin = "",
    args = null,
    cwd = process.cwd(),
    env = null,
    model = "",
    effort = "",
    permissionMode = "",
    resumeId = "",
    addDirs = [],
    extraArgs = [],
    initTimeoutMs = 30000,
    initReadyDelayMs = 80,
    waitForInit = "auto",
    onConversationId = null,
    spawnFn = spawn,
  } = {}) {
    this.provider = "claude";
    this.claudeBin = String(bin || claudeBin || "claude").trim() || "claude";
    this.cwd = cwd || process.cwd();
    this.env = env;
    this.model = String(model || "").trim();
    this.effort = normalizeEffort(effort);
    this.permissionMode = String(permissionMode || "").trim();
    this._resumeId = String(resumeId || "").trim();
    this.addDirs = Array.isArray(addDirs) ? addDirs.map((d) => String(d || "").trim()).filter(Boolean) : [];
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs.map((a) => String(a)) : [];
    this.args = Array.isArray(args)
      ? args.map((a) => String(a))
      : buildClaudePersistentArgs({
          model: this.model,
          effort: this.effort,
          permissionMode: this.permissionMode,
          resumeId: this._resumeId,
          addDirs: this.addDirs,
          extraArgs: this.extraArgs,
        });
    this.initTimeoutMs = Math.max(100, Number(initTimeoutMs) || 30000);
    this.initReadyDelayMs = Math.max(0, Number(initReadyDelayMs ?? 80));
    this._waitForInit = waitForInit;
    this._onConversationId = typeof onConversationId === "function" ? onConversationId : null;
    this._spawnFn = typeof spawnFn === "function" ? spawnFn : spawn;

    this.child = null;
    this.alive = false;
    this.ready = false;
    this.used = false;
    this.conversationId = this._resumeId;
    this.turnCount = 0;
    this.supportsPersistent = true;
    this.persistentUnsupported = false;

    this._buf = "";
    this._stdoutDecoder = new StringDecoder("utf8");
    this._stderrDecoder = new StringDecoder("utf8");
    this._stderr = "";
    this._pendingTurn = null; this._startingTurn = 0;
    this._closedByCaller = false;
    this._closing = false;
    this._killTimer = null;
    this._forceTimer = null;
    this._autoReadyTimer = null;
    this._spawned = false;
    this._settleInit = null;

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

  _computeTurnUsage(pending, resultObj = null) {
    const resultIsCumulative = Boolean(
      resultObj &&
        (Number(resultObj.num_turns ?? resultObj.numTurns ?? 0) > 1 || pending.toolByUseId.size > 0),
    );
    const usage = extractTurnUsage(resultObj, pending.usageSteps, this.model || "sonnet", {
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

  _handleStdoutObject(obj) {
    if (!obj || typeof obj !== "object") return;

    if (obj.session_id || obj.sessionId) {
      this._notifyConversationId(obj.session_id || obj.sessionId);
    }

    const type = String(obj.type || "").trim();

    if (type === "system") {
      if (obj.model) this.model = String(obj.model).trim();
      this.ready = true;
      this._settleInit?.(null);
      return;
    }

    const pending = this._pendingTurn;
    if (!pending) return;

    pending.resetIdleTimer?.();
    pending.onActivity?.();

    // 1. Real-time partial stream events (--include-partial-messages)
    if (type === "stream_event" || type === "content_block_delta" || type === "content_block_start" || type === "message_delta") {
      if (obj.parent_tool_use_id) return;
      const sse = type === "stream_event" && obj.event && typeof obj.event === "object" ? obj.event : obj;
      const evType = String(sse.type || "").trim();

      if (evType === "message_start" && sse.message && typeof sse.message === "object") {
        if (sse.message.model) this.model = String(sse.message.model).trim();
        if (sse.message.usage && typeof sse.message.usage === "object") {
          const msgId = String(sse.message.id || "").trim();
          const stepIdx = msgId
            ? (pending.usageStepIndexByMsgId.get(msgId) ?? ++pending.stepSeq)
            : ++pending.stepSeq;
          if (msgId) pending.usageStepIndexByMsgId.set(msgId, stepIdx);
          pending.usageSteps.push({
            step_index: stepIdx,
            model: sse.message.model || this.model,
            usage: sse.message.usage,
          });
        }
        return;
      }

      if (evType === "message_delta" && sse.usage && typeof sse.usage === "object") {
        pending.usageSteps.push({
          step_index: pending.stepSeq || ++pending.stepSeq,
          model: this.model,
          usage: sse.usage,
        });
        return;
      }

      const extracted = extractClaudeStreamDelta(obj);
      if (extracted.textDelta) {
        if (pending.sawToolSinceLastText) {
          pending.accumulator.markBlockBoundary("\n\n");
          pending.sawToolSinceLastText = false;
        }
        pending.sawStreamDelta = true;
        pending.accumulator.appendTextDelta(extracted.textDelta);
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

      if (extracted.thinkingDelta) {
        pending.accumulator.appendThinkingDelta(extracted.thinkingDelta);
        const thinkId = `think_stream_${pending.activeThinkingSeq}`;
        let existing = null;
        for (let i = pending.workLog.length - 1; i >= 0; i--) {
          if (pending.workLog[i].id === thinkId) {
            existing = pending.workLog[i];
            break;
          }
        }
        if (existing) {
          existing.text = `${existing.text}${extracted.thinkingDelta}`.slice(0, 3500);
          existing.state = "running";
        } else {
          upsertWorkLog(pending.workLog, {
            id: thinkId,
            kind: "thinking",
            stepIndex: pending.stepSeq,
            state: "running",
            text: extracted.thinkingDelta.slice(0, 3500),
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
      }
      return;
    }

    // 2. Complete assistant message snapshot
    if (type === "assistant") {
      const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
      const isSubagent = Boolean(obj.parent_tool_use_id);
      if (!isSubagent && msg.model) this.model = String(msg.model).trim();
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const stepIndex = ++pending.stepSeq;

      if (!isSubagent && msg.usage && typeof msg.usage === "object") {
        const msgId = typeof msg.id === "string" ? msg.id.trim() : "";
        let usageStepIdx = stepIndex;
        if (msgId) {
          if (pending.usageStepIndexByMsgId.has(msgId)) {
            usageStepIdx = pending.usageStepIndexByMsgId.get(msgId);
          } else {
            pending.usageStepIndexByMsgId.set(msgId, stepIndex);
          }
        }
        pending.usageSteps.push({
          step_index: usageStepIdx,
          model: msg.model || this.model,
          usage: msg.usage,
        });
      }

      let progressSummary = "";
      let lastToolName = "";
      let updatedWorkLog = false;

      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i];
        if (!b || typeof b !== "object") continue;
        if (b.type === "thinking") {
          const thinkText = String(b.thinking ?? b.text ?? "").trim();
          if (thinkText) {
            const streamId = `think_stream_${pending.activeThinkingSeq}`;
            const hasStreamEntry = pending.workLog.some((w) => w.id === streamId);
            upsertWorkLog(pending.workLog, {
              id: hasStreamEntry ? streamId : `think_${stepIndex}_${i}`,
              kind: "thinking",
              stepIndex,
              state: "done",
              text: thinkText.slice(0, 3500),
              durationMs: 0,
            });
            pending.activeThinkingSeq++;
            updatedWorkLog = true;
            if (!progressSummary) progressSummary = "已完成阶段思考";
          }
        } else if (b.type === "tool_use") {
          const mappedName = mapClaudeToolName(b.name);
          const mappedParams = mapClaudeToolParams(b.name, b.input);
          const extractedSteps = extractPlanStepsFromTool(b.name, b.input) || extractPlanStepsFromTool(mappedName, mappedParams);
          if (extractedSteps && extractedSteps.length > 0) {
            pending.planSteps = extractedSteps;
          }
          if (isAskUserQuestionToolName(b.name) || isAskUserQuestionToolName(mappedName)) {
            upsertCapturedAskUserQuestion(pending.askUserQuestions, {
              stepIndex,
              toolName: b.name || mappedName,
              parameters: b.input || mappedParams,
              output: "",
              state: "ACTIVE",
            });
          }
          const entry = buildToolWorkLogEntry({
            stepIndex: stepIndex + i * 0.01,
            toolName: mappedName,
            parameters: mappedParams,
            output: "",
            state: "ACTIVE",
          });
          if (b.id) {
            entry.id = `tool_${b.id}`;
            pending.toolByUseId.set(String(b.id), { entry, mappedName, mappedParams, rawName: b.name });
          }
          upsertWorkLog(pending.workLog, entry);
          lastToolName = mappedName;
          updatedWorkLog = true;
          pending.sawToolSinceLastText = true;
          const detail = entry.target && entry.target !== mappedName ? `: ${entry.target}` : "";
          progressSummary = `执行 ${mappedName}${detail}`;
        }
      }

      const extracted = extractClaudeStreamDelta(obj);
      let addedTextDelta = "";
      if (extracted.snapshotText) {
        pending.textChunks.push(extracted.snapshotText);
        if (pending.sawToolSinceLastText && !lastToolName) {
          pending.accumulator.markBlockBoundary("\n\n");
          pending.sawToolSinceLastText = false;
        }
        addedTextDelta = pending.accumulator.setSnapshotText(extracted.snapshotText);
        if (!progressSummary) {
          progressSummary = extracted.isFinalAssistant ? "已完成回复" : "正在生成回复...";
        }
      }

      const isFinalText = Boolean(extracted.isFinalAssistant && !lastToolName && pending.accumulator.accumulatedText);
      if (isFinalText) {
        pending.emittedFinalText = true;
      }

      const liveUsage = this._computeTurnUsage(pending, null);
      const hasUsage = hasEffectiveUsageTokens(liveUsage);
      if (addedTextDelta || updatedWorkLog || isFinalText || hasUsage || pending.planSteps) {
        this._emitProgress(pending, {
          summary: progressSummary,
          stepType: lastToolName ? "tool" : "agent_response",
          state: lastToolName ? "ACTIVE" : "DONE",
          toolName: lastToolName,
          stepIndex,
          conversationId: this.conversationId || "",
          workLog: pending.workLog.map((w) => ({ ...w })),
          planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
          usage: hasUsage ? liveUsage : null,
          isFinalText,
        });
      }
      return;
    }

    // 3. Tool results returned as user message
    if (type === "user") {
      const blocks = Array.isArray(obj.message?.content) ? obj.message.content : [];
      let lastToolProgress = null;
      for (const b of blocks) {
        if (!b || b.type !== "tool_result") continue;
        const rec = pending.toolByUseId.get(String(b.tool_use_id || ""));
        if (!rec) continue;
        const outText = extractTextContent(b.content);
        if (isAskUserQuestionToolName(rec.rawName || rec.mappedName)) {
          upsertCapturedAskUserQuestion(pending.askUserQuestions, {
            stepIndex: rec.entry.stepIndex,
            toolName: rec.rawName || rec.mappedName,
            parameters: rec.mappedParams,
            output: outText,
            state: b.is_error ? "ERROR" : "DONE",
          });
        }
        const updated = buildToolWorkLogEntry({
          stepIndex: rec.entry.stepIndex,
          toolName: rec.mappedName,
          parameters: rec.mappedParams,
          output: outText,
          state: b.is_error ? "ERROR" : "DONE",
        });
        updated.id = rec.entry.id;
        upsertWorkLog(pending.workLog, updated);
        const detail = updated.target && updated.target !== rec.mappedName ? `: ${updated.target}` : "";
        lastToolProgress = {
          summary: `完成 ${rec.mappedName}${detail}`,
          stepType: "tool",
          state: b.is_error ? "ERROR" : "DONE",
          toolName: rec.mappedName,
          stepIndex: rec.entry.stepIndex,
        };
      }
      if (lastToolProgress) {
        const liveUsage = this._computeTurnUsage(pending, null);
        this._emitProgress(pending, {
          ...lastToolProgress,
          conversationId: this.conversationId || "",
          workLog: pending.workLog.map((w) => ({ ...w })),
          planSteps: pending.planSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
          usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
          isFinalText: false,
        });
      }
      return;
    }

    // 4. Turn completion — resolve current turn while keeping the process alive for Turn N+1!
    if (type === "result") {
      this._pendingTurn = null;
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.idleTimer) clearTimeout(pending.idleTimer);

      const finalWorkLog = pending.workLog
        .map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state }))
        .slice(-MAX_WORKLOG_ENTRIES);
      const finalPlanSteps = Array.isArray(pending.planSteps)
        ? pending.planSteps.map((s) => ({ ...s }))
        : [];
      const finalPendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
      const finalUsage = this._computeTurnUsage(pending, obj);

      if (obj.is_error || String(obj.subtype || "").startsWith("error")) {
        const errMsg = String(obj.error || obj.result || `claude stream-json turn failed (${obj.subtype || "error"})`);
        const err = new Error(errMsg);
        err.workLog = finalWorkLog;
        err.planSteps = finalPlanSteps;
        err.pendingAskUserQuestions = finalPendingAskUserQuestions;
        err.usage = finalUsage;
        err.streamError = true;
        if (this.conversationId) err.conversationId = this.conversationId;
        if (isClaudePersistentIncompatibleError(errMsg)) {
          this.supportsPersistent = false;
          this.persistentUnsupported = true;
          err.supportsPersistent = false;
          err.cliIncompatible = true;
          err.fallbackRequired = true;
        }
        pending.reject(err);
        return;
      }

      this.turnCount++;
      const extracted = extractClaudeStreamDelta(obj);
      const trailingDelta = extracted.snapshotText ? pending.accumulator.setSnapshotText(extracted.snapshotText) : "";
      pending.accumulator.markFinal();

      if (trailingDelta || (!pending.emittedFinalText && pending.accumulator.accumulatedText && pending.onProgress)) {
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

      const response =
        (typeof obj.result === "string" && obj.result.trim()) ||
        pending.accumulator.accumulatedText.trim() ||
        pending.textChunks.join("\n").trim();

      const convId = this.conversationId || this._resumeId || "";
      pending.resolve({
        ...obj,
        provider: "claude",
        conversationId: convId,
        conversation_id: convId,
        response,
        text: response,
        workLog: finalWorkLog,
        planSteps: finalPlanSteps,
        pendingAskUserQuestions: finalPendingAskUserQuestions,
        usage: finalUsage,
        _meta: {
          provider: "claude",
          subtype: String(obj.subtype || "success"),
          numTurns: Number(obj.num_turns ?? obj.numTurns ?? 1),
          streamSeq: pending.accumulator.streamSeq,
          stepCount: finalWorkLog.length,
          stderrTail: this._stderr.trim().slice(-400),
        },
      });
    }
  }

  _start() {
    const effectiveCwd = this.cwd || process.cwd();
    const spawnEnv = sanitizeClaudeSpawnEnv(process.env, this.env);
    try {
      this.child = this._spawnFn(this.claudeBin, this.args, {
        cwd: effectiveCwd,
        env: spawnEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.alive = false;
      this.supportsPersistent = false;
      this._exitResolve?.();
      return Promise.reject(buildClaudeSpawnError(this.claudeBin, effectiveCwd, err));
    }

    this.alive = true;
    this.child.stdin?.on("error", () => {
      // Ignore EPIPE when child exits abruptly; close/error handlers settle turn cleanly
    });

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(initTimer);
        if (this._autoReadyTimer) {
          clearTimeout(this._autoReadyTimer);
          this._autoReadyTimer = null;
        }
        if (err) reject(err);
        else resolve(this);
      };
      this._settleInit = done;

      const initTimer = setTimeout(() => {
        this.supportsPersistent = false;
        this.close({ immediate: true });
        const err = new Error(`claude stream-json init timeout after ${this.initTimeoutMs}ms`);
        err.timedOut = true;
        err.supportsPersistent = false;
        err.fallbackRequired = true;
        done(err);
      }, this.initTimeoutMs);
      initTimer.unref?.();

      this.child.on("spawn", () => {
        this._spawned = true;
        if (this._waitForInit === false) {
          this.ready = true;
          done(null);
        } else if (this._waitForInit === "auto" && !settled) {
          if (this.initReadyDelayMs <= 0) {
            this.ready = true;
            done(null);
          } else {
            this._autoReadyTimer = setTimeout(() => {
              this._autoReadyTimer = null;
              if (!settled && this.alive && !this._closedByCaller) {
                this.ready = true;
                done(null);
              }
            }, this.initReadyDelayMs);
            this._autoReadyTimer.unref?.();
          }
        }
      });

      const handleStdoutLine = (line) => {
        if (!line) return;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        this._handleStdoutObject(obj);
      };

      this.child.stderr?.on("data", (chunk) => {
        const decoded = this._stderrDecoder.write(chunk);
        if (decoded) {
          this._stderr = (this._stderr + decoded).slice(-2500);
          if (this._pendingTurn) {
            this._pendingTurn.resetIdleTimer?.();
          }
        }
      });

      this.child.stdout?.on("data", (chunk) => {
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

      this.child.stdout?.on("end", () => {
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
        this.supportsPersistent = false;
        this._exitResolve?.();
        const wrapped = buildClaudeSpawnError(this.claudeBin, effectiveCwd, err);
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
        if (stderrTail) this._stderr = (this._stderr + stderrTail).slice(-2500);
        const cleanStderr = this._stderr.trim();
        const cliIncompatible = !this._closedByCaller && isClaudePersistentIncompatibleError(cleanStderr);

        this.alive = false;
        if (!this._closedByCaller) {
          this.supportsPersistent = false;
          if (cliIncompatible) this.persistentUnsupported = true;
        }
        this._exitResolve?.();

        const msg = this._closedByCaller
          ? "claude stream-json session closed"
          : cliIncompatible
            ? `claude CLI does not support persistent stream-json input (code=${code}): ${cleanStderr}`
            : `claude stream-json exited unexpectedly (code=${code})${cleanStderr ? `: ${cleanStderr}` : ""}`;
        const err = new Error(msg);
        if (!this._closedByCaller) {
          err.streamError = true;
          err.exitCode = code;
          err.supportsPersistent = false;
          err.fallbackRequired = true;
          err.cliIncompatible = cliIncompatible;
          err.stderr = cleanStderr;
          if (cliIncompatible) err.code = "CLAUDE_PERSISTENT_UNSUPPORTED";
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
          err.usage = this._computeTurnUsage(pending, null);
          if (this.conversationId) err.conversationId = this.conversationId;
          pending.reject(err);
        }
      });
    });
  }

  async sendTurn(
    prompt,
    timeoutMs = 120000,
    { onProgress = null, onConversationId = null, onActivity = null, idleTimeoutMs = 0 } = {},
  ) {
    this._startingTurn += 1;
    let startReleased = false;
    const releaseStart = () => { if (!startReleased) { startReleased = true; this._startingTurn = Math.max(0, this._startingTurn - 1); } };
    try {
    await this.readyPromise;
    if (!this.alive || !this.child?.stdin?.writable) {
      const err = new Error("claude stream-json session is not alive");
      if (!this._closedByCaller) {
        this.supportsPersistent = false; err.supportsPersistent = false; err.fallbackRequired = true;
      }
      throw err;
    }
    if (this._pendingTurn) throw new Error("claude stream-json session already has an in-flight turn");

    this.used = true;
    const convListener = typeof onConversationId === "function" ? onConversationId : null;
    if (convListener && this.conversationId) {
      try { convListener(this.conversationId); } catch {}
    }

    return new Promise((resolve, reject) => {
      const pending = {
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
        askUserQuestions: [],
        toolByUseId: new Map(),
        usageStepIndexByMsgId: new Map(),
        usageSteps: [],
        textChunks: [],
        stepSeq: 0,
        activeThinkingSeq: 1,
        sawStreamDelta: false,
        sawToolSinceLastText: false,
        emittedFinalText: false,
        startedAt: Date.now(),
      };

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (this._pendingTurn === pending) {
            this._pendingTurn = null;
            if (pending.idleTimer) clearTimeout(pending.idleTimer);
            this.close({ immediate: true });
            const err = new Error(`claude stream-json turn timed out after ${timeoutMs}ms`);
            err.timedOut = true;
            err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
            err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
            err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
            err.usage = this._computeTurnUsage(pending, null);
            if (this.conversationId) err.conversationId = this.conversationId;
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
              const err = new Error(`claude stream-json turn idle timeout after ${idleTimeoutMs}ms`);
              err.timedOut = true;
              err.idleTimedOut = true;
              err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
              err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
              err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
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
      releaseStart();
      const payload =
        JSON.stringify({
          type: "user",
          message: { role: "user", content: String(prompt ?? "") },
        }) + "\n";

      this.child.stdin.write(payload, (err) => {
        if (err && this._pendingTurn === pending) {
          this._pendingTurn = null;
          if (pending.timer) clearTimeout(pending.timer);
          if (pending.idleTimer) clearTimeout(pending.idleTimer);
          this.supportsPersistent = false;
          this.close({ immediate: true });
          const writeErr = new Error(`Failed to write to claude stdin: ${err.message}`);
          writeErr.supportsPersistent = false;
          writeErr.fallbackRequired = true;
          writeErr.streamError = true;
          reject(writeErr);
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
      err.usage = this._computeTurnUsage(pending, null);
      if (this.conversationId) err.conversationId = this.conversationId;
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
    if (this._autoReadyTimer) {
      clearTimeout(this._autoReadyTimer);
      this._autoReadyTimer = null;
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
    this.close({ immediate });
    await Promise.race([
      this._exitPromise,
      new Promise((resolve) => {
        const t = setTimeout(resolve, waitMs);
        t.unref?.();
      }),
    ]);
  }
}
