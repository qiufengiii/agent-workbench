/**
 * Antigravity CLI native interactive ACP runtime session (`agy acp`).
 * Replaces headless stream-json for safe_auto/readonly turns so tool approval
 * pauses on `session/request_permission` until the host resolves or aborts it.
 */
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import {
  buildAgySpawnError, buildToolWorkLogEntry, extractPlanStepsFromTool, extractTurnUsage,
  finalizePendingAskUserQuestions, hasEffectiveUsageTokens, isAskUserQuestionToolName,
  upsertCapturedAskUserQuestion,
} from "../agy-pool.mjs";
import { StreamDeltaAccumulator } from "./stream-delta-parser.mjs";
import {
  applyAcpUsageOverrides, buildAgyAcpArgs, buildAcpPermissionOutcome, createAcpTurnTimers,
  isFullAutoPermissionMode, makeAcpRpcError, mapPermissionModeToAcpMode, mergeAcpToolCallState,
  mergeAcpUsageSources, parseAcpPermissionRequest, parseAcpSessionUpdate, summarizeApprovalTarget,
} from "./agy-acp-protocol.mjs";

const MAX_WORKLOG_ENTRIES = 48;

export class AgyAcpSession {
  constructor({
    agyBin = "agy", cwd = process.cwd(), env, model = "", effort = "", mode = "", permissionMode = "", permissionProfile = "",
    addDirs = [], extraArgs = [], resumeId = "", initTimeoutMs = 30000, rpcTimeoutMs = 30000,
    sandbox = false, processPerSession = false, onConversationId = null, onPermissionRequest = null,
    spawnFn = spawn,
  } = {}) {
    this.provider = "agy";
    this.transport = "acp";
    this.agyBin = String(agyBin || "agy").trim() || "agy";
    this.cwd = cwd; this.env = env;
    this.model = String(model || "").trim();
    this.effort = String(effort || "").trim().toLowerCase();
    this._modeOverride = String(mode || "").trim();
    this.permissionMode = String(permissionMode || "").trim(); this.permissionProfile = String(permissionProfile || "").trim().toLowerCase();
    this._resumeId = String(resumeId || "").trim();
    this.args = buildAgyAcpArgs({ addDirs, extraArgs, permissionMode: this.permissionMode, sandbox, processPerSession });
    this.initTimeoutMs = initTimeoutMs; this.rpcTimeoutMs = rpcTimeoutMs;
    this._onConversationId = typeof onConversationId === "function" ? onConversationId : null;
    this._onPermissionRequest = typeof onPermissionRequest === "function" ? onPermissionRequest : null;
    this._spawnFn = typeof spawnFn === "function" ? spawnFn : spawn;

    this.child = null; this.alive = false; this.ready = false; this.used = false;
    this.conversationId = ""; this.turnCount = 0; this.waitingForApproval = false;
    this._closedByCaller = false; this._closing = false;
    this._startingTurn = false; this._startingAbort = null; this._pendingTurn = null;
    this._nextRpcId = 1; this._pendingRpc = new Map();
    this._buf = ""; this._stderr = "";
    this._stdoutDecoder = new StringDecoder("utf8");
    this._stderrDecoder = new StringDecoder("utf8");
    this._killTimer = null; this._forceTimer = null;
    this._exitResolve = null;
    this._exitPromise = new Promise((resolve) => { this._exitResolve = resolve; });
    this.readyPromise = this._start();
    this.readyPromise.catch(() => {});
  }

  get hasPendingTurn() { return Boolean(this._pendingTurn || this._startingTurn); }

  _notifyConversationId(rawId) {
    const next = String(rawId || "").trim();
    if (!next || next === this.conversationId) return;
    this.conversationId = next;
    if (this._onConversationId) try { this._onConversationId(next); } catch {}
    if (this._pendingTurn?.onConversationId) try { this._pendingTurn.onConversationId(next); } catch {}
  }

  _attachPendingMeta(err, pending, { includeConv = true } = {}) {
    err.workLog = pending.workLog.slice(-MAX_WORKLOG_ENTRIES);
    err.planSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
    err.pendingAskUserQuestions = finalizePendingAskUserQuestions(pending.askUserQuestions);
    if (pending.lastUsageUpdate || pending.startedAt) err.usage = this._computePendingUsage(pending, null);
    if (includeConv && this.conversationId) err.conversationId = this.conversationId;
    return err;
  }

  _writeRpcMessage(msg) {
    if (!this.child?.stdin?.writable) throw new Error("agy acp stdin is not writable");
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  _sendRpcNotification(method, params) {
    if (!this.child?.stdin?.writable) return false;
    try { this._writeRpcMessage({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }); return true; }
    catch { return false; }
  }

  _sendRpcRequest(method, params, timeoutMs = this.rpcTimeoutMs) {
    const id = this._nextRpcId++;
    const promise = new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this._pendingRpc.delete(id)) return;
          reject(Object.assign(new Error(`agy acp RPC '${method}' timed out after ${timeoutMs}ms`), { timedOut: true, rpcMethod: method }));
        }, timeoutMs);
        timer.unref?.();
      }
      this._pendingRpc.set(id, { resolve, reject, timer, method });
      try { this._writeRpcMessage({ jsonrpc: "2.0", id, method, params }); }
      catch (err) { if (timer) clearTimeout(timer); this._pendingRpc.delete(id); reject(err); }
    });
    return { id, promise };
  }

  _rejectAllPendingRpc(err) {
    for (const [id, entry] of this._pendingRpc) {
      if (entry.timer) clearTimeout(entry.timer);
      this._pendingRpc.delete(id);
      entry.reject(err);
    }
  }

  _abortActiveApprovals(pending, reason, { sendCancelled = false } = {}) {
    if (!pending?.activeApprovals?.size) return;
    for (const [rpcId, entry] of pending.activeApprovals) {
      entry.cancelledExternally = true;
      entry.abortController.abort(reason);
      if (sendCancelled && this.child?.stdin?.writable) {
        try { this._writeRpcMessage({ jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "cancelled" } } }); } catch {}
      }
    }
    pending.activeApprovals.clear();
  }

  _failPendingTurn(err, { includeConv = true } = {}) {
    if (!this._pendingTurn) return;
    const pending = this._pendingTurn;
    this._pendingTurn = null;
    pending.clearTimers?.();
    this._abortActiveApprovals(pending, err.message);
    pending.reject(this._attachPendingMeta(err, pending, { includeConv }));
  }

  _upsertWorkLogEntry(pending, entry) {
    const wl = pending.workLog;
    const idx = wl.findLastIndex((w) => w.id === entry.id || (w.kind === entry.kind && w.stepIndex === entry.stepIndex));
    if (idx < 0) {
      wl.push(entry);
      if (wl.length > MAX_WORKLOG_ENTRIES) wl.splice(0, wl.length - MAX_WORKLOG_ENTRIES);
      return;
    }
    const prev = wl[idx];
    const merged = { ...prev, ...entry };
    if (entry.kind === "tool" || prev.kind === "tool") {
      if (!merged.rawPath && prev.rawPath) merged.rawPath = prev.rawPath;
      if (!merged.rawCommand && prev.rawCommand) merged.rawCommand = prev.rawCommand;
      if (!merged.fullOutput && prev.fullOutput) merged.fullOutput = prev.fullOutput;
    }
    wl[idx] = merged;
  }

  _computePendingUsage(pending, promptResult = null) {
    const { mergedObj, lastSize, lastUsed } = mergeAcpUsageSources(pending?.lastUsageUpdate, promptResult);
    const usage = extractTurnUsage(
      mergedObj ? { usage: mergedObj, ...(promptResult?.model ? { model: promptResult.model } : {}) } : null,
      [], this.model, lastSize > 0 ? { contextWindowMax: lastSize } : null,
    );
    return applyAcpUsageOverrides(usage, { lastSize, lastUsed, startedAt: pending?.startedAt });
  }

  _emitProgress(pending, fields = {}) {
    if (!pending?.onProgress) return;
    const hasPlanSteps = Array.isArray(pending.planSteps) && pending.planSteps.length > 0;
    const liveUsage = this._computePendingUsage(pending, null);
    const payload = pending.deltaAcc.nextProgressPayload({
      conversationId: this.conversationId || "",
      workLog: pending.workLog.map((w) => ({ ...w })),
      planSteps: hasPlanSteps ? pending.planSteps.map((s) => ({ ...s })) : null,
      usage: hasEffectiveUsageTokens(liveUsage) ? liveUsage : null,
      waitingForApproval: this.waitingForApproval,
      ...fields,
    });
    try { pending.onProgress(payload); } catch {}
  }

  _handleNotification(msg) {
    if (msg.method !== "session/update") return;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};
    if (params.sessionId) this._notifyConversationId(params.sessionId);
    const pending = this._pendingTurn;
    if (!pending) return;
    const parsed = parseAcpSessionUpdate(params);
    if (!this.waitingForApproval) pending.resetIdleTimer?.();
    pending.onActivity?.();
    let summary = ""; let stepType = parsed.type; let state = ""; let toolName = ""; let stepIndex = 0;

    if (parsed.type === "agent_message_chunk" && parsed.textDelta) {
      if (pending.sawToolSinceLastText) { pending.deltaAcc.markBlockBoundary("\n\n"); pending.sawToolSinceLastText = false; }
      pending.deltaAcc.appendTextDelta(parsed.textDelta);
      stepType = "agent_response"; summary = "正在思考与生成回复...";
    } else if (parsed.type === "agent_thought_chunk" && parsed.thinkingDelta) {
      pending.deltaAcc.appendThinkingDelta(parsed.thinkingDelta);
      stepType = "thinking";
      const last = pending.workLog[pending.workLog.length - 1];
      if (last?.kind === "thinking") { last.text = `${last.text}${parsed.thinkingDelta}`.slice(0, 3500); stepIndex = last.stepIndex; }
      else {
        stepIndex = pending.nextStepIndex++;
        this._upsertWorkLogEntry(pending, { id: `think_${stepIndex}`, kind: "thinking", stepIndex, state: "running", text: parsed.thinkingDelta.slice(0, 3500), durationMs: 0, thinkingTokens: 0 });
      }
    } else if (parsed.type === "tool_call" || parsed.type === "tool_call_update") {
      pending.sawToolSinceLastText = true;
      const tc = parsed.toolCall;
      const callId = tc.toolCallId || `call_${pending.nextStepIndex}`;
      const merged = mergeAcpToolCallState(pending.toolCallsById.get(callId), tc);
      stepIndex = pending.toolStepIndexById.get(callId) ?? pending.nextStepIndex++;
      pending.toolStepIndexById.set(callId, stepIndex);
      pending.toolCallsById.set(callId, merged);
      const extractedSteps = extractPlanStepsFromTool(merged.toolName, merged.parameters);
      if (extractedSteps?.length) pending.planSteps = extractedSteps;
      if (isAskUserQuestionToolName(merged.toolName)) upsertCapturedAskUserQuestion(pending.askUserQuestions, { stepIndex, ...merged });
      const entry = buildToolWorkLogEntry({ stepIndex, ...merged });
      this._upsertWorkLogEntry(pending, entry);
      stepType = "tool"; toolName = merged.toolName; state = merged.state;
      summary = `${state === "DONE" ? "完成" : state === "ERROR" ? "失败" : "执行"} ${toolName}${entry.target && entry.target !== toolName ? `: ${entry.target}` : ""}`;
    } else if (parsed.type === "plan" && parsed.planSteps) {
      pending.planSteps = parsed.planSteps;
      summary = `更新计划 (${parsed.planSteps.filter((s) => s.status === "done" || s.status === "skipped").length}/${parsed.planSteps.length})`;
    } else if (parsed.type === "usage_update" && parsed.usage) {
      const prev = pending.lastUsageUpdate || { used: 0, size: 0, raw: null };
      pending.lastUsageUpdate = {
        used: parsed.usage.used > 0 ? parsed.usage.used : prev.used,
        size: parsed.usage.size > 0 ? parsed.usage.size : prev.size,
        raw: parsed.usage.raw ? { ...(prev.raw || {}), ...parsed.usage.raw } : prev.raw,
      };
    }
    if (summary || parsed.planSteps || parsed.usage || pending.deltaAcc.hasPendingDelta()) {
      this._emitProgress(pending, { summary, stepType, state, toolName, stepIndex });
    }
  }

  async _handlePermissionRequest(msg) {
    const { id, params } = msg;
    const req = parseAcpPermissionRequest(params);
    const pending = this._pendingTurn;
    const abortController = new AbortController();
    const entry = { abortController, req, cancelledExternally: false };
    if (pending) {
      if (pending.activeApprovals.size === 0) {
        this.waitingForApproval = true;
        pending.pauseTimers?.();
        pending.onActivity?.();
        this._emitProgress(pending, {
          summary: `等待权限审批: ${summarizeApprovalTarget(req)}`, stepType: "permission",
          state: "WAITING_APPROVAL", toolName: req.toolName, permissionRequest: req, waitingForApproval: true,
        });
      }
      pending.activeApprovals.set(id, entry);
    }

    const handler = pending?.onPermissionRequest || this._onPermissionRequest;
    const isFullAuto = isFullAutoPermissionMode(this.permissionMode);
    let decisionResult;
    try {
      decisionResult = typeof handler === "function"
        ? await handler({ ...req, signal: abortController.signal })
        : { allowed: isFullAuto, decision: isFullAuto ? "allow_once" : "reject_once" };
    } catch {
      decisionResult = abortController.signal.aborted ? { cancelled: true } : { allowed: false, decision: "reject_once" };
    }
    const outcome = abortController.signal.aborted || entry.cancelledExternally
      ? { outcome: { outcome: "cancelled" } } : buildAcpPermissionOutcome(decisionResult, req.options);
    if (!entry.cancelledExternally && this.child?.stdin?.writable) {
      try { this._writeRpcMessage({ jsonrpc: "2.0", id, result: outcome }); } catch {}
    }
    if (pending) {
      pending.activeApprovals.delete(id);
      if (this._pendingTurn === pending && pending.activeApprovals.size === 0) {
        this.waitingForApproval = false;
        pending.resumeTimers?.();
        pending.onActivity?.();
        const isCancelled = outcome.outcome?.outcome === "cancelled";
        const label = isCancelled ? "已取消" : decisionResult?.allowed === true || String(decisionResult?.decision || "").startsWith("allow") ? "已允许" : "已拒绝";
        this._emitProgress(pending, {
          summary: `权限审批${label}: ${summarizeApprovalTarget(req)}`, stepType: "permission",
          state: "ACTIVE", toolName: req.toolName, waitingForApproval: false,
        });
      }
    }
  }

  _handleStdoutLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method === "string") {
      if (msg.method === "session/request_permission") void this._handlePermissionRequest(msg);
      else if (this.child?.stdin?.writable) {
        try { this._writeRpcMessage({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } }); } catch {}
      }
    } else if (!hasId && typeof msg.method === "string") {
      this._handleNotification(msg);
    } else if (hasId && this._pendingRpc.has(msg.id)) {
      const entry = this._pendingRpc.get(msg.id);
      this._pendingRpc.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) entry.reject(makeAcpRpcError(msg.error, entry.method));
      else entry.resolve(msg.result);
    }
  }

  _start() {
    const effectiveCwd = this.cwd || process.cwd();
    try {
      this.child = this._spawnFn(this.agyBin, this.args, {
        cwd: effectiveCwd, env: { ...process.env, ...(this.env || {}) }, stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      this.alive = false;
      this._exitResolve?.();
      return Promise.reject(buildAgySpawnError(this.agyBin, effectiveCwd, err, { action: "spawn" }));
    }
    this.alive = true;

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => { if (settled) return; settled = true; clearTimeout(initTimer); err ? reject(err) : resolve(this); };
      const initTimer = setTimeout(() => { this.close({ immediate: true }); done(new Error(`agy acp init timeout after ${this.initTimeoutMs}ms`)); }, this.initTimeoutMs);
      initTimer.unref?.();

      this.child.stderr?.on("data", (chunk) => { const d = this._stderrDecoder.write(chunk); if (d) this._stderr = (this._stderr + d).slice(-2000); });
      this.child.stdout?.on("data", (chunk) => {
        const d = this._stdoutDecoder.write(chunk);
        if (!d) return;
        this._buf = this._buf ? this._buf + d : d;
        let start = 0; let idx;
        while ((idx = this._buf.indexOf("\n", start)) >= 0) { const line = this._buf.slice(start, idx).trim(); start = idx + 1; if (line) this._handleStdoutLine(line); }
        if (start > 0) this._buf = start < this._buf.length ? this._buf.slice(start) : "";
      });
      this.child.stdout?.on("end", () => {
        const tail = (this._buf + this._stdoutDecoder.end()).trim(); this._buf = "";
        if (tail) for (const line of tail.split(/\r?\n/)) { const t = line.trim(); if (t) this._handleStdoutLine(t); }
      });
      const finishChild = (err, includeConv) => { this._clearCloseTimers(); this.alive = false; this.waitingForApproval = false; this._exitResolve?.(); this._rejectAllPendingRpc(err); done(err); this._failPendingTurn(err, { includeConv }); };
      this.child.on("error", (err) => finishChild(buildAgySpawnError(this.agyBin, effectiveCwd, err, { action: "spawn" }), false));
      this.child.on("close", (code) => {
        const stderrTail = this._stderrDecoder.end();
        if (stderrTail) this._stderr = (this._stderr + stderrTail).slice(-2000);
        const msg = this._closedByCaller ? "agy acp session closed" : `agy acp exited unexpectedly (code=${code})${this._stderr ? `: ${this._stderr.trim()}` : ""}`;
        finishChild(Object.assign(new Error(msg), this._closedByCaller ? {} : { streamError: true, exitCode: code }), true);
      });
      this._runHandshake(effectiveCwd).then(() => { this.ready = true; done(null); }, (err) => { this.close({ immediate: true }); done(err); });
    });
  }

  async _runHandshake(effectiveCwd) {
    await this._sendRpcRequest("initialize", { protocolVersion: 1, clientCapabilities: {} }).promise;
    const sessionRes = this._resumeId
      ? await this._sendRpcRequest("session/resume", { sessionId: this._resumeId, cwd: effectiveCwd, mcpServers: [] }).promise
      : await this._sendRpcRequest("session/new", { cwd: effectiveCwd, mcpServers: [] }).promise;
    const sessionId = String(sessionRes?.sessionId || sessionRes?.session_id || this._resumeId || "").trim();
    if (!sessionId) throw new Error("agy acp session handshake returned empty sessionId");
    if (this.model) {
      try { await this._sendRpcRequest("session/set_model", { sessionId, modelId: this.model }).promise; }
      catch (err) {
        if (err?.rpcCode !== -32601 && err?.rpcCode !== -32602) throw err;
        const currentModelId = String(sessionRes?.models?.currentModelId || "").trim();
        if (currentModelId) this.model = currentModelId;
      }
    }
    if (this.effort && this.effort !== "none") {
      const cfgOpts = Array.isArray(sessionRes?.configOptions) ? sessionRes.configOptions : null;
      const thoughtOpt = cfgOpts ? cfgOpts.find((o) => o?.id === "thought_level" || o?.category === "thought_level") : null;
      if (!cfgOpts || thoughtOpt) {
        try { await this._sendRpcRequest("session/set_config_option", { sessionId, configId: thoughtOpt?.id || "thought_level", value: this.effort }).promise; }
        catch (err) { if (err?.rpcCode !== -32601 && err?.rpcCode !== -32602) throw err; }
      }
    }
    const targetMode = mapPermissionModeToAcpMode(this.permissionMode, this._modeOverride, this.permissionProfile);
    if (targetMode) {
      try { await this._sendRpcRequest("session/set_mode", { sessionId, modeId: targetMode }).promise; }
      catch (err) { if (err?.rpcCode !== -32601) throw err; }
    }
    this._notifyConversationId(sessionId);
  }

  async sendTurn(content, timeoutMs = 120000, { onProgress = null, onConversationId = null, onActivity = null, idleTimeoutMs = 0, onPermissionRequest = null } = {}) {
    if (this._pendingTurn || this._startingTurn) throw new Error("agy acp session already has an in-flight turn");
    this._startingTurn = true;
    this._startingAbort = null;
    const convListener = typeof onConversationId === "function" ? onConversationId : null;
    try {
      await this.readyPromise;
      if (this._startingAbort !== null) throw Object.assign(new Error(this._startingAbort), { code: "TURN_ABORTED", aborted: true });
      if (!this.alive || !this.child?.stdin?.writable) throw new Error("agy acp session is not alive");
      if (this._pendingTurn) throw new Error("agy acp session already has an in-flight turn");
      this.used = true;
      if (convListener && this.conversationId) try { convListener(this.conversationId); } catch {}
    } catch (err) {
      const abortReason = this._startingAbort;
      this._startingTurn = false; this._startingAbort = null;
      if (abortReason !== null && !err?.aborted && err?.code !== "TURN_ABORTED") throw Object.assign(new Error(abortReason), { code: "TURN_ABORTED", aborted: true });
      throw err;
    }

    return new Promise((resolve, reject) => {
      const pending = {
        resolve, reject, activeApprovals: new Map(), onProgress, onConversationId: convListener,
        onActivity: typeof onActivity === "function" ? onActivity : null,
        onPermissionRequest: typeof onPermissionRequest === "function" ? onPermissionRequest : null,
        workLog: [], toolCallsById: new Map(), toolStepIndexById: new Map(), nextStepIndex: 1,
        planSteps: null, askUserQuestions: [], deltaAcc: new StreamDeltaAccumulator(),
        sawToolSinceLastText: false, lastUsageUpdate: null, startedAt: Date.now(),
      };
      const expireTurn = (msg, reason) => {
        if (this._pendingTurn !== pending) return;
        this._pendingTurn = null; timers.clearTimers(); this.waitingForApproval = false;
        this._abortActiveApprovals(pending, reason, { sendCancelled: true }); this.close({ immediate: true });
        reject(this._attachPendingMeta(Object.assign(new Error(msg), { timedOut: true }), pending));
      };
      const mins = Math.round(idleTimeoutMs / 60000);
      const timers = createAcpTurnTimers({
        timeoutMs, idleTimeoutMs, isPaused: () => this.waitingForApproval,
        onTurnTimeout: () => expireTurn(`agy acp turn timed out after ${timeoutMs}ms`, "turn timeout"),
        onIdleTimeout: () => expireTurn(`agy acp 连续 ${mins > 0 ? `${mins} 分钟` : `${idleTimeoutMs}ms`} 无任何步骤进展，已自动超时断开`, "idle timeout"),
      });
      Object.assign(pending, timers);
      timers.armTurnTimer(timeoutMs); timers.resetIdleTimer();
      this._startingTurn = false; this._startingAbort = null; this._pendingTurn = pending;

      const { promise: promptPromise } = this._sendRpcRequest("session/prompt", { sessionId: this.conversationId, prompt: [{ type: "text", text: String(content) }] }, 0);
      promptPromise.then((result) => {
        if (this._pendingTurn !== pending) return;
        this._pendingTurn = null; pending.clearTimers(); this.waitingForApproval = false;
        this._abortActiveApprovals(pending, "turn completed");
        const finalUsage = this._computePendingUsage(pending, result);
        const finalWorkLog = pending.workLog.map((w) => ({ ...w, state: w.state === "running" ? "done" : w.state })).slice(-MAX_WORKLOG_ENTRIES);
        const finalPlanSteps = Array.isArray(pending.planSteps) ? pending.planSteps.map((s) => ({ ...s })) : [];
        const finalAsk = finalizePendingAskUserQuestions(pending.askUserQuestions);
        const stopReason = String(result?.stopReason || result?.stop_reason || "").trim();
        if (result?.error) {
          reject(Object.assign(new Error(String(result.error)), { workLog: finalWorkLog, planSteps: finalPlanSteps, pendingAskUserQuestions: finalAsk, usage: finalUsage, streamError: true, stopReason, ...(this.conversationId ? { conversationId: this.conversationId } : {}) }));
          return;
        }
        this.turnCount++;
        const finalResponse = pending.deltaAcc.accumulatedText || String(result?.response ?? result?.text ?? "");
        pending.deltaAcc.markFinal(finalResponse);
        resolve({
          conversation_id: this.conversationId, response: finalResponse, stopReason,
          workLog: finalWorkLog, planSteps: finalPlanSteps, pendingAskUserQuestions: finalAsk, usage: finalUsage,
          _meta: { status: stopReason === "cancelled" ? "CANCELLED" : "SUCCESS", stopReason, timedOut: false, transport: "acp", stepCount: finalWorkLog.length, stderrTail: this._stderr.trim().slice(-400) },
        });
      }, (err) => {
        if (this._pendingTurn !== pending) return;
        err.streamError = true;
        this._failPendingTurn(err);
      });
    });
  }

  async abortTurn(reason = "Turn aborted by caller") {
    const pending = this._pendingTurn;
    if (pending) {
      this._pendingTurn = null; pending.clearTimers?.(); this.waitingForApproval = false;
      this._abortActiveApprovals(pending, reason, { sendCancelled: true });
      if (this.conversationId) this._sendRpcNotification("session/cancel", { sessionId: this.conversationId });
      pending.reject(this._attachPendingMeta(Object.assign(new Error(reason), { code: "TURN_ABORTED", aborted: true }), pending, { includeConv: false }));
      await this.closeAndWait({ immediate: false, waitMs: 2500 });
      return;
    }
    if (this._startingTurn && this._startingAbort === null) this._startingAbort = reason || "Turn aborted by caller";
    await this.closeAndWait({ immediate: true });
  }

  _clearCloseTimers() {
    if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; }
    if (this._forceTimer) { clearTimeout(this._forceTimer); this._forceTimer = null; }
  }
  close({ immediate = false } = {}) {
    this._closedByCaller = true; const child = this.child;
    this.alive = false; this.waitingForApproval = false;
    if (!child) { this._clearCloseTimers(); this._exitResolve?.(); return; }
    const sendTerm = () => {
      this._killTimer = null;
      if (child.exitCode !== null) { this._clearCloseTimers(); return; }
      try { child.kill("SIGTERM"); } catch {}
      if (!this._forceTimer) {
        this._forceTimer = setTimeout(() => { this._forceTimer = null; try { if (child.exitCode === null) child.kill("SIGKILL"); } catch {} }, 1500);
        this._forceTimer.unref?.();
      }
    };
    if (this._closing) { if (immediate && this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; sendTerm(); } return; }
    this._closing = true;
    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch {}
    if (child.exitCode !== null) { this._clearCloseTimers(); return; }
    if (immediate) sendTerm();
    else { this._killTimer = setTimeout(sendTerm, 500); this._killTimer.unref?.(); }
  }

  async closeAndWait({ immediate = true, waitMs = 2500 } = {}) {
    this.close({ immediate });
    await Promise.race([this._exitPromise, new Promise((resolve) => { const t = setTimeout(resolve, waitMs); t.unref?.(); })]);
  }
}
