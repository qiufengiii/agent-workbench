import os from "node:os";
import { execAgyCli, parseAgyJsonOutput } from "./agent-runner.mjs";
import {
  DEFAULT_MEMORY_CONFIG,
  MEMORY_KINDS,
  MEMORY_ROLES,
  MEMORY_SCOPES,
  normalizeMemoryConfig,
  normalizeRepoKey,
} from "./memory-store.mjs";
import { resolveChatRepoKey, retrieveMemories } from "./memory-retriever.mjs";

const MAX_OPERATIONS_PER_PASS = 4;
const DEFAULT_DISTILL_MAX_CHARS = 12000;

const NOISY_SYSTEM_SENDERS = new Set(["Worktree", "防循环护栏"]);
const NOISY_SYSTEM_PATTERNS = [
  /^已创建协作对话/,
  /拉入「.*」.*加入协作群/,
  /^已将「.*」移出协作群/,
  /^已(?:清空|打断|取消)「.*」.*排队消息/,
  /^已重置「.*」.*会话上下文/,
  /^为「.*」就绪(?:工作目录|他人\s*MR)/,
  /本轮已中止/,
  /^已(?:暂停|恢复)\s+.*(?:自动转发|实时监听)/,
  /自动合并已(?:开启|关闭)/,
  /^(?:正在|开始)(?:准备|连接|重连|同步|轮询|加载|预热|启动|等待|检查)/,
  /^(?:工作目录|Worktree|依赖预热|心跳|状态更新|系统状态|队列状态)/i,
  /^(?:状态|系统状态|进度|队列)[：:]/,
  /^(?:connected|reconnecting|disconnected|heartbeat|ping|pong|syncing|loading|idle|busy)\b/i,
  /连续自动角色接力已达到上限/,
  /^(?:已切换|已更新|已修改)(?:模型|配置|cwd|工作目录|标题)/i,
];

export const MEMORY_DISTILL_JSON_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["operations", "summaryNote"],
  properties: {
    summaryNote: { type: "string" },
    operations: {
      type: "array",
      maxItems: MAX_OPERATIONS_PER_PASS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "confidence", "reason"],
        properties: {
          action: { type: "string", enum: ["create", "update", "supersede", "skip"] },
          targetId: { type: "string" },
          kind: { type: "string", enum: ["workflow", "pitfall", "preference", "repo_knowledge"] },
          scope: { type: "string", enum: ["global", "repo"] },
          repoKey: { type: "string" },
          roles: {
            type: "array",
            items: { type: "string", enum: ["all", "moderator", "dev", "qa", "mr_review", "custom"] },
          },
          title: { type: "string" },
          summary: { type: "string" },
          trigger: { type: "string" },
          content: { type: "string" },
          antiPatterns: { type: "array", items: { type: "string" } },
          tags: { type: "array", items: { type: "string" } },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          reason: { type: "string" },
        },
      },
    },
  },
});

function isNoisyMessage(msg) {
  if (!msg || typeof msg !== "object") return true;
  const isSystem = msg.kind === "system" || msg.sender?.role === "system" || msg.sender?.memberId === "system";
  const text = String(msg.text || "").replace(/\s+/g, " ").trim();
  if (!text) return true;
  if (!isSystem) return false;
  if (msg.transient === true || msg.meta?.transient === true || msg.subtype === "status") return true;
  if (NOISY_SYSTEM_SENDERS.has(String(msg.sender?.label || "").trim())) return true;
  for (const re of NOISY_SYSTEM_PATTERNS) {
    if (re.test(text)) return true;
  }
  return false;
}

function parseJsonObjectLoose(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("Empty distiller response");
  try {
    return JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue
      }
    }
    let depth = 0;
    let start = -1;
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start !== -1) {
          try {
            return JSON.parse(raw.slice(start, i + 1));
          } catch {
            start = -1;
          }
        }
      }
    }
    throw new Error(`Invalid JSON in distiller output: ${raw.slice(0, 240)}`);
  }
}

/**
 * Extract clean incremental messages & resource summaries from a chat after `watermark`.
 */
export function extractChatDeltaForDistill(
  chat,
  { watermark = null, force = false, maxChars = DEFAULT_DISTILL_MAX_CHARS } = {},
) {
  const timeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  if (timeline.length === 0) {
    return {
      deltaText: "",
      meaningfulCount: 0,
      lastMsgId: "",
      messageIds: [],
      hasMilestoneSignal: false,
      skippedReason: "empty_timeline",
    };
  }

  let startIdx = 0;
  const wmId = !force && watermark?.lastDistilledMsgId ? String(watermark.lastDistilledMsgId).trim() : "";
  if (wmId) {
    // Watermark is almost always near the tail of timeline; scan backwards for O(delta)
    for (let i = timeline.length - 1; i >= 0; i--) {
      if (String(timeline[i]?.id || "") === wmId) {
        startIdx = i + 1;
        break;
      }
    }
  }

  const slice = timeline.slice(startIdx);
  const lastMsg = timeline[timeline.length - 1];
  const lastMsgId = String(lastMsg?.id || "").trim();

  if (slice.length === 0) {
    return {
      deltaText: "",
      meaningfulCount: 0,
      lastMsgId,
      messageIds: [],
      hasMilestoneSignal: false,
      skippedReason: "no_new_messages",
    };
  }

  const meaningful = [];
  let hasMilestoneSignal = false;

  for (const msg of slice) {
    if (isNoisyMessage(msg)) continue;
    const kind =
      msg.kind === "owner" || msg.sender?.role === "owner"
        ? "owner"
        : msg.kind === "system" || msg.sender?.role === "system"
          ? "system"
          : "member";
    const author = String(msg.sender?.label || (kind === "owner" ? "主人" : kind === "system" ? "系统" : "成员")).trim();
    const roleTag = String(msg.sender?.role || "").trim();
    const rawText = String(msg.text || "").trim();

    if (
      msg.meta?.eventType === "dispatch_batch_done" ||
      /mr_merged|已确认合并|核准通过|已 \+1 核准|已回发/i.test(rawText)
    ) {
      hasMilestoneSignal = true;
    }

    meaningful.push({
      id: String(msg.id || "").trim(),
      kind,
      author,
      roleTag,
      text: rawText,
      ts: Number(msg.ts || 0),
    });
  }

  const resources = (Array.isArray(chat?.resources) ? chat.resources : [])
    .filter((r) => r && !r.dismissed && (r.kind === "doc" || r.kind === "test" || r.kind === "artifact"))
    .slice(-8);

  if (resources.length > 0) {
    hasMilestoneSignal = true;
  }

  if (meaningful.length === 0) {
    return {
      deltaText: "",
      meaningfulCount: 0,
      lastMsgId,
      messageIds: [],
      hasMilestoneSignal,
      skippedReason: "only_noisy_messages",
    };
  }

  // Budget packing: keep early context (first 4) + high-priority owner messages + tail messages
  const lines = [];
  let usedChars = 0;

  if (resources.length > 0) {
    const resLines = ["【本对话登记的关键产物/测试】"];
    for (const r of resources) {
      const line = `- [${r.kind}${r.status ? `/${r.status}` : ""}] ${String(r.title || "").slice(0, 100)}${r.summary ? `：${String(r.summary).slice(0, 180)}` : ""}`;
      resLines.push(line);
    }
    const block = `${resLines.join("\n")}\n`;
    lines.push(block);
    usedChars += block.length;
  }

  // Select prioritized indices when there are many messages
  const maxMsgs = 36;
  let chosen = meaningful;
  if (meaningful.length > maxMsgs) {
    const idxSet = new Set();
    for (let i = 0; i < Math.min(4, meaningful.length); i++) idxSet.add(i);
    for (let i = Math.max(0, meaningful.length - 18); i < meaningful.length; i++) idxSet.add(i);
    for (let i = 0; i < meaningful.length && idxSet.size < maxMsgs; i++) {
      if (meaningful[i].kind === "owner") idxSet.add(i);
    }
    chosen = [...idxSet].sort((a, b) => a - b).map((i) => meaningful[i]);
  }

  const messageIds = [];
  const perMsgCap = 700;
  for (const m of chosen) {
    const cleaned = m.text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    const snippet = cleaned.length > perMsgCap ? `${cleaned.slice(0, perMsgCap - 1)}…` : cleaned;
    const header = `[${m.author}${m.roleTag && m.roleTag !== "owner" && m.roleTag !== "system" ? `(${m.roleTag})` : ""}]`;
    const entryText = `${header} ${snippet}`;
    if (usedChars + entryText.length + 2 > maxChars && messageIds.length > 0) {
      break;
    }
    lines.push(entryText);
    usedChars += entryText.length + 2;
    if (m.id) messageIds.push(m.id);
  }

  return {
    deltaText: lines.join("\n\n"),
    meaningfulCount: meaningful.length,
    lastMsgId,
    messageIds,
    hasMilestoneSignal,
    skippedReason: "",
  };
}

export function buildDistillPrompt({ chat, repoKey, deltaText, existingMemories = [], triggerReason = "" }) {
  const existingBlock =
    existingMemories.length > 0
      ? existingMemories
          .map(
            (m) =>
              `- id=${m.id} | kind=${m.kind} | scope=${m.scope}${m.repoKey ? `(${m.repoKey})` : ""} | title=${m.title} | trigger=${m.trigger || "无"} | summary=${m.summary}`,
          )
          .join("\n")
      : "（暂无同作用域已有记忆）";

  const rolesPresent = [
    ...new Set((chat?.members || []).map((m) => String(m?.role || "").trim()).filter(Boolean)),
  ].join(", ");

  return [
    "你是资深工程知识提炼器，负责从一段多角色协作对话中提炼「长期可复用的工作流、避坑教训、用户偏好或仓库运行约定」，并同步与已有记忆去重/合并。",
    "",
    "【严格宁缺毋滥原则（防记忆污染）】",
    "1. 只提炼未来其他对话可复用的知识：",
    "   - workflow：可复用多步工作流 / SOP（必须有清晰触发条件 + 具体步骤 + 验收/注意要点）；",
    "   - pitfall：真实踩坑与排障经验（症状 + 根因 + 规避/修复方法）；",
    "   - preference：主人明确表达或反复纠正的长期工程风格/决策口径/沟通偏好；",
    "   - repo_knowledge：某仓库特有的启动命令、测试约定、关键模块边界或隐蔽耦合。",
    "2. 严禁提取以下噪音（遇到这类内容直接返回空 operations 或 skip）：",
    "   - 一次性任务进度、具体某个 MR 编号/某次 typo 修复流水账；",
    "   - 读一次 package.json 或普通文档就能看出来的常识；",
    "   - 任何 API Key、Token、Cookie、密码或个人隐私信息。",
    "3. 去重与演进规则：",
    "   - 若新经验已被「已有记忆」完整覆盖，不要创建重复条目（跳过）；",
    "   - 若新经验是对某条已有记忆的补充细化，使用 action=\"update\" 并填对应 targetId；",
    "   - 若新经验推翻了某条过时的已有记忆，使用 action=\"supersede\" 并填对应 targetId；",
    "   - 单次最多输出 4 条高价值操作，如果没有值得沉淀的长期经验，请返回 operations: []。",
    "4. 作用域选择：仅当经验绑定到具体仓库时设 scope=\"repo\" 且 repoKey 填规范仓库名；跨仓库通用流程或主人通用偏好设 scope=\"global\" 且 repoKey=\"\"。",
    "5. 置信度评分（0~1）：明确经过验证/主人确认的稳定 SOP 或根因给 0.85~0.98；有价值但尚需进一步验证的候选给 0.65~0.84；不确定/一次性信息不要输出。",
    "",
    `【当前对话元信息】`,
    `- 标题：${chat?.title || "协作对话"}`,
    `- 规范仓库标识 (repoKey)：${repoKey || "无（偏向全局）"}`,
    `- 触发原因：${triggerReason || "auto"}`,
    `- 参与角色：${rolesPresent || "moderator"}`,
    "",
    "【同作用域已有活跃记忆（用于去重 / update / supersede）】",
    existingBlock,
    "",
    "【本次对话增量内容】",
    deltaText,
    "",
    "请严格按 JSON Schema 输出结构化 JSON，不要输出任何额外解释文本。",
  ].join("\n");
}

export class MemoryDistiller {
  constructor({
    memoryStore,
    config = {},
    agentConfig = {},
    repoMap = {},
    runDistillLlm = null,
    execAgy = null,
    logger = console,
  } = {}) {
    if (!memoryStore) throw new Error("MemoryDistiller requires memoryStore");
    this.memoryStore = memoryStore;
    this.config = normalizeMemoryConfig(config);
    this.agyBin = String(agentConfig?.agyBin || "agy");
    this.repoMap = repoMap && typeof repoMap === "object" ? { ...repoMap } : {};
    this.execAgy = execAgy || execAgyCli;
    this.runDistillLlm = runDistillLlm || null;
    this.logger = logger || console;

    this._chain = Promise.resolve();
    this._debounceTimers = new Map(); // chatId -> timer
    this._inFlightChatIds = new Set();
    this._listeners = new Set();
    this._idleSweepTimer = null;
    this._idleSweepProvider = null;
    this._closed = false;
  }

  applyConfig(memoryCfg = {}, agentCfg = {}, repoMap = null) {
    this.config = normalizeMemoryConfig(memoryCfg);
    if (agentCfg?.agyBin) this.agyBin = String(agentCfg.agyBin);
    if (repoMap && typeof repoMap === "object") {
      this.repoMap = { ...repoMap };
      this.memoryStore.setRepoMap(this.repoMap);
    }
    this._restartIdleSweepIfNeeded();
  }

  onEvent(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(type, payload = {}) {
    for (const fn of this._listeners) {
      try {
        fn({ type, ...payload });
      } catch (err) {
        this.logger?.warn?.(`[memory-distiller] listener error: ${err.message}`);
      }
    }
  }

  startIdleSweep(getActiveChats) {
    this._idleSweepProvider = typeof getActiveChats === "function" ? getActiveChats : null;
    this._restartIdleSweepIfNeeded();
  }

  _restartIdleSweepIfNeeded() {
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    if (this._closed || !this.config.enabled || !this._idleSweepProvider) return;
    const idleMinutes = Number(this.config.autoDistillOnIdleMinutes || 0);
    if (idleMinutes <= 0) return;

    const sweepIntervalMs = Math.max(60_000, Math.min(15 * 60_000, Math.floor((idleMinutes * 60_000) / 2)));
    this._idleSweepTimer = setInterval(() => {
      if (this._closed || !this.config.enabled) return;
      try {
        const chats = this._idleSweepProvider?.() || [];
        const now = Date.now();
        const idleThresholdMs = idleMinutes * 60_000;
        const idleMinDelta = Math.max(10, this.config.minDeltaMessages);
        for (const chat of chats) {
          if (!chat || chat.status === "archived" || chat.busy) continue;
          const updatedAt = Number(chat.updatedAt || 0);
          if (!updatedAt || now - updatedAt < idleThresholdMs) continue;
          const wm = this.memoryStore.getWatermark(chat.id);
          const delta = extractChatDeltaForDistill(chat, { watermark: wm });
          if (delta.meaningfulCount >= idleMinDelta) {
            this.scheduleDistill(chat, { reason: "idle_sweep", delayMs: 1000 });
          }
        }
      } catch (err) {
        this.logger?.warn?.(`[memory-distiller] idle sweep error: ${err.message}`);
      }
    }, sweepIntervalMs);
    this._idleSweepTimer.unref?.();
  }

  stop() {
    this._closed = true;
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    for (const timer of this._debounceTimers.values()) {
      clearTimeout(timer);
    }
    this._debounceTimers.clear();
  }

  /**
   * Schedule an asynchronous debounced distillation pass for a chat (non-blocking).
   */
  scheduleDistill(chat, { reason = "milestone", delayMs = 10000, force = false } = {}) {
    if (this._closed || !this.config.enabled || !chat?.id) return false;
    const chatId = String(chat.id);

    // Clone minimal snapshot or keep ref; caller may pass live raw chat
    const existingTimer = this._debounceTimers.get(chatId);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      this._debounceTimers.delete(chatId);
      if (this._closed || !this.config.enabled) return;
      void this.distillChat(chat, { reason, force }).catch((err) => {
        this.logger?.warn?.(`[memory-distiller] scheduled distill failed for ${chatId}: ${err.message}`);
      });
    }, Math.max(0, Number(delayMs) || 0));
    timer.unref?.();
    this._debounceTimers.set(chatId, timer);
    return true;
  }

  /**
   * Run a serialized distillation pass for a single chat and return structured outcome.
   */
  async distillChat(chat, { reason = "manual", force = false, bypassMinDelta = false } = {}) {
    if (this._closed) {
      return { ok: false, skipped: true, reason: "distiller_closed" };
    }
    if (!chat || !chat.id) {
      return { ok: false, skipped: true, reason: "invalid_chat" };
    }
    if (!this.config.enabled && reason !== "manual") {
      return { ok: true, skipped: true, reason: "memory_disabled" };
    }

    const runTask = async () => {
      const chatId = String(chat.id);
      const startedAt = Date.now();
      const watermark = this.memoryStore.getWatermark(chatId);
      const delta = extractChatDeltaForDistill(chat, { watermark, force });

      const minRequired =
        bypassMinDelta || reason === "manual"
          ? 2
          : reason === "archive"
            ? Math.min(4, this.config.minDeltaMessages)
            : this.config.minDeltaMessages;

      if (delta.skippedReason || (!delta.hasMilestoneSignal && delta.meaningfulCount < minRequired) || delta.meaningfulCount < 2) {
        const skipWhy = delta.skippedReason || `below_min_delta(${delta.meaningfulCount}<${minRequired})`;
        if (delta.lastMsgId && !delta.skippedReason && delta.meaningfulCount < 2) {
          // Only advance watermark when explicitly zero useful content; keep small deltas accumulated otherwise
          this.memoryStore.setWatermark(chatId, {
            lastDistilledMsgId: delta.lastMsgId,
            lastDistilledAt: Date.now(),
            lastMeaningfulCount: delta.meaningfulCount,
          });
        }
        return {
          ok: true,
          skipped: true,
          reason: skipWhy,
          chatId,
          meaningfulCount: delta.meaningfulCount,
          created: [],
          updated: [],
          superseded: [],
        };
      }

      this._inFlightChatIds.add(chatId);
      this._emit("memory_distill_status", {
        chatId,
        chatTitle: chat.title || "",
        status: "running",
        reason,
        meaningfulCount: delta.meaningfulCount,
      });

      try {
        const repoKey = resolveChatRepoKey(chat, { repoMap: this.repoMap });
        const existingLookup = retrieveMemories(this.memoryStore, {
          query: `${chat.title || ""}\n${delta.deltaText.slice(0, 800)}`,
          repoKey,
          maxItems: 8,
          maxWorkflowIndex: 0,
          includePending: true,
        });

        const prompt = buildDistillPrompt({
          chat,
          repoKey,
          deltaText: delta.deltaText,
          existingMemories: existingLookup.selected,
          triggerReason: reason,
        });

        const llmOut = await this._invokeDistillLlm(prompt);
        const operations = Array.isArray(llmOut?.operations)
          ? llmOut.operations.slice(0, MAX_OPERATIONS_PER_PASS)
          : [];

        const created = [];
        const updated = [];
        const superseded = [];
        let skippedOps = 0;

        const baseEvidence = {
          chatId,
          chatTitle: chat.title || "",
          messageIds: delta.messageIds.slice(0, 12),
          capturedAt: Date.now(),
          reason: `自动提炼 (${reason})`,
        };

        for (const op of operations) {
          if (!op || typeof op !== "object") continue;
          const action = String(op.action || "skip").trim().toLowerCase();
          const confidence = Number(op.confidence ?? 0);

          if (action === "skip" || confidence < this.config.minCandidateConfidence) {
            skippedOps++;
            continue;
          }

          const targetStatus = this._resolveInitialStatus(confidence, { isManual: reason === "manual" });
          const cleanKind = MEMORY_KINDS.includes(String(op.kind || "").trim().toLowerCase())
            ? String(op.kind).trim().toLowerCase()
            : "pitfall";
          const cleanScope = MEMORY_SCOPES.includes(String(op.scope || "").trim().toLowerCase())
            ? String(op.scope).trim().toLowerCase()
            : repoKey
              ? "repo"
              : "global";
          const opRepoKey =
            cleanScope === "repo"
              ? normalizeRepoKey(op.repoKey || repoKey, this.repoMap)
              : "";
          const cleanRoles = Array.isArray(op.roles)
            ? op.roles.filter((r) => MEMORY_ROLES.includes(String(r || "").toLowerCase()))
            : ["all"];

          const payload = {
            kind: cleanKind,
            scope: opRepoKey ? cleanScope : "global",
            repoKey: opRepoKey,
            roles: cleanRoles.length > 0 ? cleanRoles : ["all"],
            title: op.title,
            summary: op.summary,
            trigger: op.trigger,
            content: op.content,
            antiPatterns: Array.isArray(op.antiPatterns) ? op.antiPatterns : [],
            tags: Array.isArray(op.tags) ? op.tags : [],
            confidence,
            status: targetStatus,
          };

          const evidence = {
            ...baseEvidence,
            reason: String(op.reason || baseEvidence.reason).slice(0, 200),
          };

          try {
            if (action === "update" && op.targetId) {
              const existingItem = this.memoryStore.getMemory(op.targetId);
              if (!existingItem) {
                skippedOps++;
                continue;
              }
              // Keep existing active status unless mode forces review_all
              const nextStatus =
                this.config.activationMode === "review_all" && existingItem.status !== "active"
                  ? "pending"
                  : existingItem.status;
              const res = this.memoryStore.updateMemory(
                op.targetId,
                {
                  ...payload,
                  status: nextStatus,
                },
                { appendEvidence: evidence, bumpVersion: true },
              );
              if (res?.memory) updated.push(res.memory);
            } else if (action === "supersede" && op.targetId && this.memoryStore.getMemory(op.targetId)) {
              const res = this.memoryStore.supersedeMemory(op.targetId, payload, {
                sourceType: reason === "manual" ? "manual_distill" : "auto_distill",
                evidence,
              });
              if (res?.memory) superseded.push({ replacement: res.memory, oldId: op.targetId });
            } else if (action === "create") {
              if (!payload.title || (!payload.content && !payload.summary)) {
                skippedOps++;
                continue;
              }
              const res = this.memoryStore.createMemory(payload, {
                sourceType: reason === "manual" ? "manual_distill" : "auto_distill",
                evidence,
              });
              if (res?.memory) created.push(res.memory);
            } else {
              skippedOps++;
            }
          } catch (opErr) {
            this.logger?.warn?.(`[memory-distiller] operation ${action} failed: ${opErr.message}`);
            skippedOps++;
          }
        }

        if (delta.lastMsgId) {
          this.memoryStore.setWatermark(chatId, {
            lastDistilledMsgId: delta.lastMsgId,
            lastDistilledAt: Date.now(),
            lastMeaningfulCount: delta.meaningfulCount,
          });
        }

        const elapsedMs = Date.now() - startedAt;
        const summaryNote = String(llmOut?.summaryNote || "").trim();
        this.memoryStore.appendDistillLog({
          chatId,
          chatTitle: chat.title || "",
          repoKey,
          reason,
          meaningfulCount: delta.meaningfulCount,
          createdCount: created.length,
          updatedCount: updated.length,
          supersededCount: superseded.length,
          skippedOps,
          elapsedMs,
          summaryNote,
          ok: true,
        });

        const outcome = {
          ok: true,
          skipped: false,
          chatId,
          repoKey,
          reason,
          meaningfulCount: delta.meaningfulCount,
          created,
          updated,
          superseded,
          skippedOps,
          summaryNote,
          elapsedMs,
        };

        this._emit("memory_distill_status", {
          chatId,
          chatTitle: chat.title || "",
          status: "done",
          reason,
          createdCount: created.length,
          updatedCount: updated.length,
          supersededCount: superseded.length,
          summaryNote,
          elapsedMs,
        });
        return outcome;
      } catch (err) {
        const elapsedMs = Date.now() - startedAt;
        this.memoryStore.appendDistillLog({
          chatId,
          chatTitle: chat.title || "",
          reason,
          meaningfulCount: delta.meaningfulCount,
          elapsedMs,
          ok: false,
          error: err.message,
        });
        this._emit("memory_distill_status", {
          chatId,
          chatTitle: chat.title || "",
          status: "error",
          reason,
          error: err.message,
        });
        return {
          ok: false,
          skipped: false,
          chatId,
          error: err.message,
          created: [],
          updated: [],
          superseded: [],
        };
      } finally {
        this._inFlightChatIds.delete(chatId);
      }
    };

    const next = this._chain.catch(() => {}).then(runTask);
    this._chain = next.catch(() => {});
    return next;
  }

  _resolveInitialStatus(confidence, { isManual = false } = {}) {
    if (this.config.activationMode === "review_all") {
      return isManual && confidence >= this.config.autoApproveConfidence ? "active" : "pending";
    }
    if (this.config.activationMode === "auto_all") {
      return confidence >= Math.max(0.7, this.config.minCandidateConfidence) ? "active" : "pending";
    }
    // auto_high_confidence (default)
    if (confidence >= this.config.autoApproveConfidence) return "active";
    return "pending";
  }

  async _invokeDistillLlm(prompt) {
    if (typeof this.runDistillLlm === "function") {
      const custom = await this.runDistillLlm(prompt, {
        model: this.config.distillModel,
        schema: MEMORY_DISTILL_JSON_SCHEMA,
      });
      if (typeof custom === "string") return parseJsonObjectLoose(custom);
      return custom;
    }

    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--json-schema",
      MEMORY_DISTILL_JSON_SCHEMA,
      "--print-timeout",
      this.config.distillTimeout || DEFAULT_MEMORY_CONFIG.distillTimeout,
    ];
    if (this.config.distillModel) {
      args.push("--model", this.config.distillModel);
    }

    const res = await this.execAgy(args, {
      agyBin: this.agyBin,
      cwd: os.tmpdir(),
      timeoutMs: this.config.distillProcessTimeoutMs || DEFAULT_MEMORY_CONFIG.distillProcessTimeoutMs,
    });

    const parsedOuter = parseAgyJsonOutput(res.stdout);
    const convId = String(parsedOuter?.conversation_id || "").trim();
    if (convId) {
      this._cleanupConversationAsync(convId);
    }

    if (parsedOuter?.status && parsedOuter.status !== "SUCCESS") {
      throw new Error(parsedOuter.error || `agy distill failed with status=${parsedOuter.status}`);
    }

    const rawText = String(parsedOuter?.response ?? parsedOuter?.text ?? "").trim();
    return parseJsonObjectLoose(rawText);
  }

  _cleanupConversationAsync(conversationId) {
    this.execAgy(["conversations", "clean", "--yes", String(conversationId)], {
      agyBin: this.agyBin,
      cwd: os.tmpdir(),
      timeoutMs: 15000,
    }).catch(() => {});
  }

  getStatus() {
    return {
      enabled: this.config.enabled,
      inFlightChatIds: [...this._inFlightChatIds],
      pendingDebounceChatIds: [...this._debounceTimers.keys()],
      activationMode: this.config.activationMode,
      distillModel: this.config.distillModel,
    };
  }
}
