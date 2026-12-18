/**
 * Unified incremental text/thinking delta parser and accumulator for
 * agy, claude, and codex streaming engines.
 *
 * Zero external dependencies — safe to import from any runtime or adapter layer.
 */

function joinTextParts(parts) {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  const out = [];
  for (const part of parts) {
    if (typeof part === "string") {
      if (part) out.push(part);
    } else if (part && typeof part === "object") {
      if (typeof part.text === "string" && part.text) {
        out.push(part.text);
      } else if (typeof part.content === "string" && part.content) {
        out.push(part.content);
      }
    }
  }
  return out.join("\n");
}

function joinThinkingParts(parts) {
  if (typeof parts === "string") return parts;
  if (!Array.isArray(parts)) return "";
  const out = [];
  for (const part of parts) {
    if (typeof part === "string") {
      if (part) out.push(part);
    } else if (part && typeof part === "object") {
      const text =
        typeof part.thinking === "string"
          ? part.thinking
          : typeof part.text === "string"
            ? part.text
            : typeof part.summary === "string"
              ? part.summary
              : "";
      if (text) out.push(text);
    }
  }
  return out.join("\n");
}

function longestCommonPrefixLength(a, b) {
  const maxLen = Math.min(a.length, b.length);
  let i = 0;
  while (i < maxLen && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return i;
}

function computeSeparatorPrefix(existing, next, separator) {
  if (!existing || !next || !separator) return "";
  if (existing.endsWith("\n") || next.startsWith("\n")) return "";
  return separator;
}

/**
 * Stateful per-turn incremental text & thinking accumulator.
 * Converts mixed delta chunks and full/partial text snapshots into deduplicated
 * incremental deltas plus standardized onProgress payloads.
 */
export class StreamDeltaAccumulator {
  constructor({ defaultBlockSeparator = "\n\n" } = {}) {
    this.defaultBlockSeparator = typeof defaultBlockSeparator === "string" ? defaultBlockSeparator : "\n\n";
    this.reset();
  }

  reset() {
    this.accumulatedText = "";
    this.accumulatedThinking = "";
    this.streamSeq = 0;
    this._pendingTextDelta = "";
    this._pendingThinkingDelta = "";
    this._lastSnapshotText = "";
    this._lastSnapshotThinking = "";
    this._blockTexts = new Map();
    this._pendingBlockSeparator = "";
    this._finalMarked = false;
  }

  /**
   * Mark a logical boundary (e.g. after a tool call) so the next assistant text
   * chunk inserts a clean separator instead of gluing directly onto prior text.
   */
  markBlockBoundary(separator = this.defaultBlockSeparator) {
    if (this.accumulatedText) {
      this._pendingBlockSeparator = typeof separator === "string" ? separator : this.defaultBlockSeparator;
    }
  }

  /**
   * Append an explicit incremental text chunk.
   * Returns the exact delta appended (including any pending block separator).
   */
  appendTextDelta(chunk) {
    if (typeof chunk !== "string" || !chunk) return "";
    let prefix = "";
    if (this._pendingBlockSeparator) {
      prefix = computeSeparatorPrefix(this.accumulatedText, chunk, this._pendingBlockSeparator);
      this._pendingBlockSeparator = "";
    }
    const effective = prefix ? `${prefix}${chunk}` : chunk;
    this.accumulatedText += effective;
    this._pendingTextDelta += effective;
    return effective;
  }

  /**
   * Reconcile a full or per-block snapshot against already accumulated text,
   * returning ONLY the genuinely new incremental delta (empty string if duplicate).
   */
  setSnapshotText(fullText, { blockId = "", separator = this.defaultBlockSeparator, replace = false } = {}) {
    if (typeof fullText !== "string" || !fullText) return "";

    const cleanBlockId = blockId ? String(blockId) : "";

    // Explicit replace mode: replace accumulatedText and emit only the new suffix after LCP
    if (replace) {
      if (fullText === this.accumulatedText) {
        this._lastSnapshotText = fullText;
        return "";
      }
      const lcp = longestCommonPrefixLength(this.accumulatedText, fullText);
      const delta = fullText.slice(lcp);
      this.accumulatedText = fullText;
      this._lastSnapshotText = fullText;
      this._pendingBlockSeparator = "";
      if (cleanBlockId) this._blockTexts.set(cleanBlockId, fullText);
      if (delta) this._pendingTextDelta += delta;
      return delta;
    }

    // Tracked per-block snapshot mode (e.g. Codex itemId or Claude messageId)
    if (cleanBlockId) {
      if (this._blockTexts.has(cleanBlockId)) {
        const prevBlock = this._blockTexts.get(cleanBlockId) || "";
        if (fullText === prevBlock || prevBlock.startsWith(fullText)) {
          return "";
        }
        if (fullText.startsWith(prevBlock)) {
          const delta = fullText.slice(prevBlock.length);
          this._blockTexts.set(cleanBlockId, fullText);
          this._lastSnapshotText = fullText;
          if (delta) {
            this.accumulatedText += delta;
            this._pendingTextDelta += delta;
          }
          return delta;
        }
        // Snapshot for same block diverged slightly — compute LCP against previous block snapshot
        const lcp = longestCommonPrefixLength(prevBlock, fullText);
        const delta = fullText.slice(lcp);
        if (this.accumulatedText.endsWith(prevBlock)) {
          this.accumulatedText =
            this.accumulatedText.slice(0, this.accumulatedText.length - prevBlock.length) + fullText;
        } else if (delta) {
          this.accumulatedText += delta;
        }
        this._blockTexts.set(cleanBlockId, fullText);
        this._lastSnapshotText = fullText;
        if (delta) this._pendingTextDelta += delta;
        return delta;
      }

      // First snapshot seen for this blockId — check if deltas already streamed it
      if (!this.accumulatedText) {
        this._blockTexts.set(cleanBlockId, fullText);
        this._lastSnapshotText = fullText;
        this._pendingBlockSeparator = "";
        this.accumulatedText = fullText;
        this._pendingTextDelta += fullText;
        return fullText;
      }

      if (fullText === this.accumulatedText) {
        this._blockTexts.set(cleanBlockId, fullText);
        this._lastSnapshotText = fullText;
        return "";
      }

      if (fullText.startsWith(this.accumulatedText)) {
        const delta = fullText.slice(this.accumulatedText.length);
        this._blockTexts.set(cleanBlockId, fullText);
        this._lastSnapshotText = fullText;
        this._pendingBlockSeparator = "";
        this.accumulatedText = fullText;
        if (delta) this._pendingTextDelta += delta;
        return delta;
      }

      const trimmedFull = fullText.trim();
      if (
        this.accumulatedText.endsWith(fullText) ||
        (trimmedFull && this.accumulatedText.trimEnd().endsWith(trimmedFull))
      ) {
        this._blockTexts.set(cleanBlockId, fullText);
        this._lastSnapshotText = fullText;
        return "";
      }

      // Genuinely new block not yet present in accumulatedText
      const sep = this._pendingBlockSeparator || separator;
      this._pendingBlockSeparator = "";
      const prefix = computeSeparatorPrefix(this.accumulatedText, fullText, sep);
      const effective = prefix ? `${prefix}${fullText}` : fullText;
      this._blockTexts.set(cleanBlockId, fullText);
      this._lastSnapshotText = fullText;
      this.accumulatedText += effective;
      this._pendingTextDelta += effective;
      return effective;
    }

    // Default single-stream snapshot mode (no blockId)
    if (!this.accumulatedText) {
      this.accumulatedText = fullText;
      this._lastSnapshotText = fullText;
      this._pendingBlockSeparator = "";
      this._pendingTextDelta += fullText;
      return fullText;
    }

    if (fullText === this.accumulatedText || fullText === this._lastSnapshotText) {
      return "";
    }

    if (fullText.startsWith(this.accumulatedText)) {
      const delta = fullText.slice(this.accumulatedText.length);
      this.accumulatedText = fullText;
      this._lastSnapshotText = fullText;
      this._pendingBlockSeparator = "";
      if (delta) this._pendingTextDelta += delta;
      return delta;
    }

    if (
      this._lastSnapshotText &&
      fullText.startsWith(this._lastSnapshotText) &&
      this.accumulatedText.endsWith(this._lastSnapshotText)
    ) {
      const delta = fullText.slice(this._lastSnapshotText.length);
      this.accumulatedText += delta;
      this._lastSnapshotText = fullText;
      if (delta) this._pendingTextDelta += delta;
      return delta;
    }

    // Already emitted as prefix, suffix, or whitespace-trimmed equivalent (e.g. final result / assistant message)
    const trimmedFull = fullText.trim();
    const trimmedAcc = this.accumulatedText.trim();
    if (
      this.accumulatedText.startsWith(fullText) ||
      this.accumulatedText.endsWith(fullText) ||
      (trimmedFull && (trimmedAcc === trimmedFull || this.accumulatedText.trimEnd().endsWith(trimmedFull)))
    ) {
      this._lastSnapshotText = fullText;
      return "";
    }

    // Multi-block continuation without prior deltas (e.g. assistant message #2 after tool use)
    const sep = this._pendingBlockSeparator || separator;
    this._pendingBlockSeparator = "";
    const prefix = computeSeparatorPrefix(this.accumulatedText, fullText, sep);
    const effective = prefix ? `${prefix}${fullText}` : fullText;
    this.accumulatedText += effective;
    this._lastSnapshotText = fullText;
    this._pendingTextDelta += effective;
    return effective;
  }

  /**
   * Append an explicit incremental thinking/reasoning delta.
   */
  appendThinkingDelta(chunk) {
    if (typeof chunk !== "string" || !chunk) return "";
    this.accumulatedThinking += chunk;
    this._pendingThinkingDelta += chunk;
    return chunk;
  }

  /**
   * Reconcile a thinking/reasoning snapshot and return only the new incremental delta.
   */
  setSnapshotThinking(fullThinking) {
    if (typeof fullThinking !== "string" || !fullThinking) return "";
    if (!this.accumulatedThinking) {
      this.accumulatedThinking = fullThinking;
      this._lastSnapshotThinking = fullThinking;
      this._pendingThinkingDelta += fullThinking;
      return fullThinking;
    }
    if (fullThinking === this.accumulatedThinking || fullThinking === this._lastSnapshotThinking) {
      return "";
    }
    if (fullThinking.startsWith(this.accumulatedThinking)) {
      const delta = fullThinking.slice(this.accumulatedThinking.length);
      this.accumulatedThinking = fullThinking;
      this._lastSnapshotThinking = fullThinking;
      if (delta) this._pendingThinkingDelta += delta;
      return delta;
    }
    if (
      this._lastSnapshotThinking &&
      fullThinking.startsWith(this._lastSnapshotThinking) &&
      this.accumulatedThinking.endsWith(this._lastSnapshotThinking)
    ) {
      const delta = fullThinking.slice(this._lastSnapshotThinking.length);
      this.accumulatedThinking += delta;
      this._lastSnapshotThinking = fullThinking;
      if (delta) this._pendingThinkingDelta += delta;
      return delta;
    }
    if (
      this.accumulatedThinking.startsWith(fullThinking) ||
      this.accumulatedThinking.endsWith(fullThinking)
    ) {
      this._lastSnapshotThinking = fullThinking;
      return "";
    }
    const prefix = computeSeparatorPrefix(this.accumulatedThinking, fullThinking, "\n");
    const effective = prefix ? `${prefix}${fullThinking}` : fullThinking;
    this.accumulatedThinking += effective;
    this._lastSnapshotThinking = fullThinking;
    this._pendingThinkingDelta += effective;
    return effective;
  }

  /**
   * Convenience helper to apply the result of extract*Delta().
   * Explicit textDelta takes precedence over snapshotText to avoid double-counting.
   */
  applyExtracted(extracted, { blockId = "", thinkingIsSnapshot = false } = {}) {
    if (!extracted || typeof extracted !== "object") {
      return { textDelta: "", thinkingDelta: "" };
    }
    let textDelta = "";
    if (typeof extracted.textDelta === "string" && extracted.textDelta) {
      textDelta = this.appendTextDelta(extracted.textDelta);
    } else if (typeof extracted.snapshotText === "string" && extracted.snapshotText) {
      textDelta = this.setSnapshotText(extracted.snapshotText, { blockId });
    }

    let thinkingDelta = "";
    if (typeof extracted.thinkingDelta === "string" && extracted.thinkingDelta) {
      thinkingDelta = thinkingIsSnapshot
        ? this.setSnapshotThinking(extracted.thinkingDelta)
        : this.appendThinkingDelta(extracted.thinkingDelta);
    }
    return { textDelta, thinkingDelta };
  }

  markFinal(finalText = "") {
    if (typeof finalText === "string" && finalText) {
      this.setSnapshotText(finalText);
    }
    this._finalMarked = true;
  }

  hasPendingDelta() {
    return Boolean(this._pendingTextDelta || this._pendingThinkingDelta);
  }

  /**
   * Produce the next onProgress payload compatible with existing progress consumers,
   * flushing pending textDelta/thinkingDelta and bumping streamSeq monotonically.
   */
  nextProgressPayload(baseFields = {}) {
    const base = baseFields && typeof baseFields === "object" ? baseFields : {};
    this.streamSeq += 1;
    const textDelta = this._pendingTextDelta;
    const thinkingDelta = this._pendingThinkingDelta;
    this._pendingTextDelta = "";
    this._pendingThinkingDelta = "";
    const isFinalText = Boolean(base.isFinalText || this._finalMarked);
    return {
      ...base,
      textDelta,
      accumulatedText: this.accumulatedText,
      thinkingDelta,
      streamSeq: this.streamSeq,
      isFinalText,
    };
  }
}

/**
 * Pure parser for agy stream-json step_update / result objects.
 * Supports text_delta, response_delta, content_delta, text, response, thinking_delta, etc.
 */
export function extractAgyStepTextDelta(input) {
  if (!input || typeof input !== "object") {
    return { textDelta: "", snapshotText: "", thinkingDelta: "" };
  }

  const step =
    input.step_update && typeof input.step_update === "object"
      ? input.step_update
      : input.event === "result" && input.result && typeof input.result === "object"
        ? input.result
        : input;

  const stepType = String(step.step_type || step.stepType || "").trim().toLowerCase();

  let textDelta = "";
  for (const key of ["text_delta", "response_delta", "content_delta", "textDelta", "responseDelta", "contentDelta"]) {
    if (typeof step[key] === "string" && step[key]) {
      textDelta = step[key];
      break;
    }
  }
  if (!textDelta) {
    if (typeof step.delta === "string" && step.delta && stepType !== "thinking") {
      textDelta = step.delta;
    } else if (step.delta && typeof step.delta === "object") {
      if (typeof step.delta.text === "string" && step.delta.text) textDelta = step.delta.text;
      else if (typeof step.delta.response === "string" && step.delta.response) textDelta = step.delta.response;
      else if (typeof step.delta.content === "string" && step.delta.content) textDelta = step.delta.content;
    }
  }

  let snapshotText = "";
  if (stepType !== "tool" && stepType !== "user_input") {
    for (const key of ["response", "text", "content", "output_text", "outputText"]) {
      if (typeof step[key] === "string" && step[key]) {
        snapshotText = step[key];
        break;
      }
      if (key === "content" && Array.isArray(step[key])) {
        const joined = joinTextParts(step[key]);
        if (joined) {
          snapshotText = joined;
          break;
        }
      }
    }
  }

  let thinkingDelta = "";
  for (const key of ["thinking_delta", "thinkingDelta", "thought_delta", "thoughtDelta"]) {
    if (typeof step[key] === "string" && step[key]) {
      thinkingDelta = step[key];
      break;
    }
  }
  if (!thinkingDelta && step.delta && typeof step.delta === "object") {
    if (typeof step.delta.thinking === "string" && step.delta.thinking) {
      thinkingDelta = step.delta.thinking;
    } else if (typeof step.delta.thought === "string" && step.delta.thought) {
      thinkingDelta = step.delta.thought;
    }
  }
  if (!thinkingDelta && stepType === "thinking" && typeof step.delta === "string" && step.delta) {
    thinkingDelta = step.delta;
  }
  if (!thinkingDelta) {
    for (const key of ["thinking", "thought"]) {
      if (typeof step[key] === "string" && step[key]) {
        thinkingDelta = step[key];
        break;
      }
    }
  }

  if (stepType === "thinking" && !thinkingDelta && snapshotText) {
    thinkingDelta = snapshotText;
    snapshotText = "";
  }

  return { textDelta, snapshotText, thinkingDelta };
}

/**
 * Pure parser for Claude Code CLI stream-json events
 * (supports --output-format stream-json --include-partial-messages).
 *
 * Returns incremental textDelta/thinkingDelta on stream_event/content_block_delta,
 * and snapshotText (with empty textDelta) on assistant/result so StreamDeltaAccumulator
 * prevents duplication when final messages arrive.
 */
export function extractClaudeStreamDelta(obj) {
  if (!obj || typeof obj !== "object") {
    return { textDelta: "", snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId: "" };
  }

  const sessionId = String(obj.session_id || obj.sessionId || obj.conversation_id || "").trim();
  const type = String(obj.type || "").trim();
  const isSubagent = Boolean(obj.parent_tool_use_id);

  // Ignore subagent stream events so subagent output never pollutes main assistant text stream
  if (isSubagent) {
    return { textDelta: "", snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
  }

  // Wrapped or direct Anthropic Messages SSE streaming events
  const sseEvent =
    type === "stream_event" && obj.event && typeof obj.event === "object"
      ? obj.event
      : type === "content_block_delta" || type === "content_block_start" || type === "message_delta"
        ? obj
        : null;

  if (sseEvent) {
    const evType = String(sseEvent.type || "").trim();
    if (evType === "content_block_delta") {
      const delta = sseEvent.delta && typeof sseEvent.delta === "object" ? sseEvent.delta : {};
      const deltaType = String(delta.type || "").trim();
      if (deltaType === "text_delta" && typeof delta.text === "string") {
        return { textDelta: delta.text, snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
      }
      if (deltaType === "thinking_delta" && typeof delta.thinking === "string") {
        return { textDelta: "", snapshotText: "", thinkingDelta: delta.thinking, isFinalAssistant: false, sessionId };
      }
      return { textDelta: "", snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
    }

    if (evType === "content_block_start") {
      const block = sseEvent.content_block && typeof sseEvent.content_block === "object" ? sseEvent.content_block : {};
      if (block.type === "text" && typeof block.text === "string" && block.text) {
        return { textDelta: block.text, snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
      }
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
        return { textDelta: "", snapshotText: "", thinkingDelta: block.thinking, isFinalAssistant: false, sessionId };
      }
      return { textDelta: "", snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
    }

    return { textDelta: "", snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
  }

  // Complete assistant message snapshot (arrives after content_block_delta events, or alone without partial messages)
  if (type === "assistant") {
    const msg = obj.message && typeof obj.message === "object" ? obj.message : obj;
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    const textParts = [];
    let hasToolUse = false;
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text) {
        textParts.push(block.text);
      } else if (block.type === "tool_use") {
        hasToolUse = true;
      }
    }
    const snapshotText =
      textParts.length > 0
        ? textParts.join("\n")
        : typeof msg.content === "string"
          ? msg.content
          : "";
    const stopReason = String(msg.stop_reason || obj.stop_reason || "").trim();
    const isFinalAssistant = !hasToolUse && stopReason !== "tool_use";
    return {
      textDelta: "",
      snapshotText,
      thinkingDelta: "",
      isFinalAssistant,
      sessionId,
    };
  }

  // Final turn result object
  if (type === "result") {
    const snapshotText = typeof obj.result === "string" ? obj.result : "";
    return {
      textDelta: "",
      snapshotText,
      thinkingDelta: "",
      isFinalAssistant: true,
      sessionId,
    };
  }

  return { textDelta: "", snapshotText: "", thinkingDelta: "", isFinalAssistant: false, sessionId };
}

function extractCodexItemText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  if (Array.isArray(item.content)) {
    const joined = joinTextParts(item.content);
    if (joined) return joined;
  } else if (typeof item.content === "string" && item.content) {
    return item.content;
  }
  return "";
}

function extractCodexReasoningText(item) {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text) return item.text;
  const fromContent = joinThinkingParts(item.content);
  if (fromContent) return fromContent;
  const fromSummary = joinThinkingParts(item.summary);
  if (fromSummary) return fromSummary;
  return "";
}

/**
 * Pure parser for Codex streaming events.
 * Supports BOTH:
 *   1. `codex app-server` JSON-RPC notifications/responses
 *      (item/agentMessage/delta, item/reasoning/textDelta, item/reasoning/summaryTextDelta,
 *       item/started, item/completed, thread/started, turn/completed, etc.)
 *   2. `codex exec --json` NDJSON events
 *      (thread.started, item.started, item.updated, item.completed, turn.completed, turn.failed)
 */
export function extractCodexStreamDelta(obj) {
  if (!obj || typeof obj !== "object") {
    return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId: "", turnCompleted: false };
  }

  const params = obj.params && typeof obj.params === "object" ? obj.params : null;
  const method = typeof obj.method === "string" ? obj.method.trim() : "";
  const type = typeof obj.type === "string" ? obj.type.trim() : "";

  const threadId = String(
    obj.thread_id ||
      obj.threadId ||
      obj.session_id ||
      params?.threadId ||
      params?.thread_id ||
      params?.thread?.id ||
      obj.result?.thread?.id ||
      obj.result?.threadId ||
      "",
  ).trim();

  // ---- Path 1: codex app-server JSON-RPC notifications ----
  if (method) {
    if (
      method === "item/agentMessage/delta" ||
      method === "thread/sample/textDelta" ||
      method === "agentMessage/delta" ||
      method === "codex/event/agent_message_delta"
    ) {
      const delta = typeof params?.delta === "string" ? params.delta : "";
      return { textDelta: delta, snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
    }

    if (
      method === "item/reasoning/textDelta" ||
      method === "item/reasoning/summaryTextDelta" ||
      method === "codex/event/reasoning_delta"
    ) {
      const delta = typeof params?.delta === "string" ? params.delta : "";
      return { textDelta: "", snapshotText: "", thinkingDelta: delta, threadId, turnCompleted: false };
    }

    if (method === "item/started" || method === "item/updated" || method === "item/completed") {
      const item = params?.item && typeof params.item === "object" ? params.item : {};
      const itemType = String(item.type || "").trim();
      const phase = String(item.phase || "").trim().toLowerCase();

      if (itemType === "agentMessage" || itemType === "agent_message" || itemType === "message") {
        if (phase === "commentary") {
          const delta = typeof item.delta === "string" ? item.delta : "";
          return { textDelta: "", snapshotText: "", thinkingDelta: delta, threadId, turnCompleted: false };
        }
        const delta = typeof item.delta === "string" ? item.delta : "";
        const snapshotText = extractCodexItemText(item);
        return { textDelta: delta, snapshotText, thinkingDelta: "", threadId, turnCompleted: false };
      }

      if (itemType === "reasoning") {
        const delta = typeof item.delta === "string" ? item.delta : "";
        const reasoningText = delta || (method === "item/completed" ? extractCodexReasoningText(item) : "");
        return { textDelta: "", snapshotText: "", thinkingDelta: reasoningText, threadId, turnCompleted: false };
      }

      return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
    }

    if (method === "turn/completed") {
      let snapshotText = "";
      const items = Array.isArray(params?.turn?.items) ? params.turn.items : [];
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (!it || typeof it !== "object") continue;
        const itType = String(it.type || "").trim();
        const phase = String(it.phase || "").trim().toLowerCase();
        if ((itType === "agentMessage" || itType === "agent_message" || itType === "message") && phase !== "commentary") {
          const txt = extractCodexItemText(it);
          if (txt) {
            snapshotText = txt;
            break;
          }
        }
      }
      return { textDelta: "", snapshotText, thinkingDelta: "", threadId, turnCompleted: true };
    }

    if (method === "thread/started" || method === "turn/started") {
      return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
    }

    return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
  }

  // ---- Path 2: codex exec --json NDJSON events ----
  if (type === "thread.started") {
    return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
  }

  if (type === "item.started" || type === "item.updated" || type === "item.completed") {
    const item = obj.item && typeof obj.item === "object" ? obj.item : {};
    const itemType = String(item.type || "").trim();
    const phase = String(item.phase || "").trim().toLowerCase();

    if (itemType === "agent_message" || itemType === "agentMessage" || itemType === "message") {
      if (phase === "commentary") {
        const delta = typeof item.delta === "string" ? item.delta : "";
        return { textDelta: "", snapshotText: "", thinkingDelta: delta, threadId, turnCompleted: false };
      }
      const textDelta = typeof item.delta === "string" ? item.delta : "";
      const snapshotText = extractCodexItemText(item);
      return { textDelta, snapshotText, thinkingDelta: "", threadId, turnCompleted: false };
    }

    if (itemType === "reasoning") {
      const thinkingDelta =
        typeof item.delta === "string" && item.delta
          ? item.delta
          : extractCodexReasoningText(item);
      return { textDelta: "", snapshotText: "", thinkingDelta, threadId, turnCompleted: false };
    }

    return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
  }

  if (type === "turn.completed" || type === "turn.failed") {
    return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: true };
  }

  return { textDelta: "", snapshotText: "", thinkingDelta: "", threadId, turnCompleted: false };
}
