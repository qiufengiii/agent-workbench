import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { AgySessionPool, AgyStreamSession, buildAgySpawnError, extractAgyResultMeta } from "./agy-pool.mjs";
import { resolveCanonicalProviderBin } from "./provider-adapter.mjs";
import { retrieveMemories } from "./memory-retriever.mjs";
import {
  buildConversationStateSnapshot,
  getBucketSessionTitle,
  hasBucketConversationHistory,
  setBucketSessionTitle,
} from "./autoreply-state.mjs";

const DEFAULT_FAST_MODEL = "gemini-2.5-flash";

function resolveReviewerId(reviewer) {
  if (!reviewer || typeof reviewer !== "object") return "";
  for (const key of ["userId", "id", "accountId"]) {
    if (reviewer[key] !== undefined && reviewer[key] !== null && String(reviewer[key]).trim() !== "") {
      return String(reviewer[key]).trim();
    }
  }
  for (const [key, val] of Object.entries(reviewer)) {
    if (/userid$/i.test(key) && val !== undefined && val !== null && String(val).trim() !== "") {
      return String(val).trim();
    }
  }
  return "";
}

function getTriageProviders(pluginHost) {
  if (!pluginHost || typeof pluginHost.getTriageProviders !== "function") return [];
  try {
    return pluginHost.getTriageProviders() || [];
  } catch {
    return [];
  }
}

// "0s" matches `agy --print-timeout` default ("0 waits until the turn completes"),
// consistent with CollabChatManager so long auto-reply turns are not cut off with an empty result.
const DEFAULT_PRINT_TIMEOUT = "0s";
const DEFAULT_PROCESS_TIMEOUT_MS = 0;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

function parseNonNegativeMs(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "string" && raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const EXPLICIT_NEW_RE = /^(?:\/(?:new|reset)\b|(?:新开对话|开启新对话|新对话|重新开始)\s*[:：]?)/i;

// High-confidence follow-up / anaphora cues in Chinese and English
const FOLLOWUP_CUE_RE =
  /(?:^|\b)(?:it|this|that|they|them|above|continue|more|why|how about|what about)\b|(?:它|这个|那个|这些|那些|上面|刚才|刚刚|前面|上一个|继续|展开|详细|再说|再帮|还有|那如果|那么|所以|为什么|怎么改|怎么解决|怎么处理|还是报错|还是不行|换一个|换种|改成|不对|不是这个|具体|举例|举个例子|底层|原理|步骤|对比|区别|好的|可以|行吧|明白了|收到|然后呢|呢[？?]?$)/i;

const STOP_WORDS = new Set([
  "的", "了", "吗", "呢", "吧", "啊", "哦", "嗯", "呀", "是", "在", "有", "和", "与", "或",
  "我", "你", "他", "她", "我们", "你们", "一下", "一个", "一道", "一句", "句话", "一句话",
  "两句", "帮我", "请问", "请", "可以", "能否", "怎么", "什么", "为什么", "如何", "哪个",
  "哪些", "推荐", "解释", "说明", "介绍", "告诉", "简单", "顺便", "问题", "方式", "方法",
  "意思", "情况", "时候", "东西", "内容", "一下", "给我", "看看", "看下", "写一", "一段",
  "the", "is", "are", "to", "of", "and", "in", "for", "on", "a", "an", "please", "help", "me",
]);

export const ROUTER_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    action: { type: "string", enum: ["reuse", "new"] },
    conversationId: { type: "string" },
    topicSummary: { type: "string" },
    reason: { type: "string" },
  },
  required: ["action", "reason"],
  additionalProperties: false,
});

export const TRIAGE_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    shouldReply: { type: "boolean" },
    reason: { type: "string" },
  },
  required: ["shouldReply", "reason"],
  additionalProperties: false,
});

export const BOT_TRIAGE_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    shouldAccept: { type: "boolean" },
    collabAction: { type: "string", enum: ["new", "reuse", "none"] },
    targetChatId: { type: "string" },
    title: { type: "string" },
    taskSummary: { type: "string" },
    repoName: { type: "string" },
    reason: { type: "string" },
  },
  required: ["shouldAccept", "collabAction", "reason"],
  additionalProperties: false,
});

export const MR_TRIAGE_KINDS = new Set([
  "mr_dispatch",
  "precheck_block",
  "deploy_notice",
  "author_followup",
  "offline_rejection",
  "ack_only",
  "review_feedback",
  "approved",
  "unrelated",
]);

export const MR_TRIAGE_JSON_SCHEMA = JSON.stringify({
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [
        "mr_dispatch",
        "precheck_block",
        "deploy_notice",
        "author_followup",
        "offline_rejection",
        "ack_only",
        "review_feedback",
        "approved",
        "unrelated",
      ],
    },
    mrId: { type: "string" },
    repoId: { type: "string" },
    repoName: { type: "string" },
    assignedReviewerName: { type: "string" },
    authorName: { type: "string" },
    reason: { type: "string" },
  },
  required: ["kind", "reason"],
  additionalProperties: false,
});

export function parseExplicitNewCommand(text) {
  const trimmed = String(text ?? "").trim();
  const match = trimmed.match(EXPLICIT_NEW_RE);
  if (!match) return { isExplicitNew: false, remainder: trimmed };
  const remainder = trimmed.slice(match[0].length).trim();
  return { isExplicitNew: true, remainder };
}

const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9_.-]{1,}/g;
const HAN_RUN_RE = /[\u4e00-\u9fff]{2,}/g;
const MR_ENTITY_TOKEN_RE = /(?:^|[^\w])([!#]\d{2,})\b/g;
const STRONG_TOKEN_RE = /^(?:[!#]\d{2,}|[a-z0-9_.-]{2,})$/;
const _candidateTokenCache = new WeakMap();

export function extractSemanticTokens(text) {
  const tokens = new Set();
  const lower = String(text ?? "").toLowerCase();

  // 1. Explicit MR/ticket entity refs (e.g. !512, #1234)
  MR_ENTITY_TOKEN_RE.lastIndex = 0;
  let mrMatch;
  while ((mrMatch = MR_ENTITY_TOKEN_RE.exec(lower)) !== null) {
    tokens.add(mrMatch[1]);
  }

  // 2. English / alphanumeric / identifier tokens (length >= 2)
  const latinMatches = lower.match(LATIN_TOKEN_RE) || [];
  for (const w of latinMatches) {
    if (!STOP_WORDS.has(w)) tokens.add(w);
  }

  // 3. Chinese character bigrams over contiguous Han runs (excluding stop bigrams)
  const hanRuns = lower.match(HAN_RUN_RE) || [];
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP_WORDS.has(bg)) tokens.add(bg);
    }
  }
  return tokens;
}

function getCandidateSemanticTokens(candidate) {
  const turns = candidate.recentTurns || [];
  const startIdx = Math.max(0, turns.length - 4);
  let candidateText = candidate.topicSummary || "";
  for (let i = startIdx; i < turns.length; i++) {
    const t = turns[i]?.text;
    if (t) candidateText = candidateText ? `${candidateText} ${t}` : t;
  }
  const cached = _candidateTokenCache.get(candidate);
  if (cached && cached.text === candidateText) {
    return cached.tokens;
  }
  const tokens = extractSemanticTokens(candidateText);
  _candidateTokenCache.set(candidate, { text: candidateText, tokens });
  return tokens;
}

function findLastUserTurn(turns) {
  if (!Array.isArray(turns)) return undefined;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i]?.role === "user") return turns[i];
  }
  return undefined;
}

/**
 * Zero-latency L2 heuristic router for high-confidence cases:
 * - Returns `{ action: "reuse" | "new", ... }` when confidence is high (0ms!)
 * - Returns `null` for ambiguous / multi-candidate cases so L3 LLM router decides.
 */
export function fastHeuristicRoute(message, candidates, { now = Date.now(), followupWindowMs = 5 * 60 * 1000 } = {}) {
  if (!candidates || candidates.length === 0) return null;
  const text = String(message.cleanText || message.text || "").trim();
  if (!text) return null;

  const hasCue = FOLLOWUP_CUE_RE.test(text);
  const msgTokens = extractSemanticTokens(text);

  // Score keyword overlap against each candidate (cached candidate token sets)
  const scored = candidates.map((c) => {
    const cTokens = getCandidateSemanticTokens(c);
    let overlap = 0;
    let strongLatinOverlap = 0;
    for (const tok of msgTokens) {
      if (cTokens.has(tok)) {
        overlap++;
        if (STRONG_TOKEN_RE.test(tok)) strongLatinOverlap++;
      }
    }
    return { candidate: c, overlap, strongLatinOverlap };
  });

  scored.sort((a, b) => b.overlap - a.overlap || (b.candidate.lastActiveAt || 0) - (a.candidate.lastActiveAt || 0));
  const best = scored[0];
  const second = scored[1];
  const latest = candidates[0];
  const latestAgeMs = Math.max(0, now - (latest.lastActiveAt || 0));
  const lastUserTurn = findLastUserTurn(latest.recentTurns);
  const sameSenderAsLatest =
    !lastUserTurn?.sender || !message.senderName || lastUserTurn.sender === message.senderName;

  // Case 1: Clear unique keyword/entity overlap with one candidate
  if (
    (best.strongLatinOverlap >= 1 || best.overlap >= 2) &&
    (!second || best.overlap > second.overlap)
  ) {
    return {
      action: "reuse",
      conversationId: best.candidate.conversationId,
      reason: `fast_heuristic:keyword_overlap(${best.overlap})`,
      topicSummary: best.candidate.topicSummary || "",
    };
  }

  // Case 2: Clear anaphora / follow-up cue by the same sender within recent window
  // (e.g., "它底层是怎么通信的？", "继续", "展开讲讲", "还是不行")
  if (
    (hasCue || text.length <= 4) &&
    sameSenderAsLatest &&
    latestAgeMs <= followupWindowMs &&
    (candidates.length === 1 || latestAgeMs <= 2 * 60 * 1000)
  ) {
    return {
      action: "reuse",
      conversationId: latest.conversationId,
      reason: hasCue ? "fast_heuristic:followup_cue" : "fast_heuristic:short_followup",
      topicSummary: latest.topicSummary || "",
    };
  }

  // Case 3: Self-contained new request with zero overlap and zero follow-up cues
  // (e.g., "推荐一道简单晚饭" right after discussing CDP)
  if (!hasCue && text.length >= 5 && msgTokens.size >= 2 && best.overlap === 0) {
    return {
      action: "new",
      conversationId: null,
      reason: "fast_heuristic:unrelated_topic",
      topicSummary: text.replace(/\s+/g, " ").slice(0, 40),
    };
  }

  // Ambiguous -> delegate to L3 LLM semantic router
  return null;
}

export function parseJsonFromLlmText(text) {
  if (text && typeof text === "object") return text;
  const raw = String(text ?? "").trim();
  if (!raw) throw new Error("empty router response");

  try {
    return JSON.parse(raw);
  } catch {
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // continue to balanced brace extraction
      }
    }
    // Extract the first balanced JSON object (handles trailing text or duplicate JSON lines)
    let start = -1;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inStr = false;
        continue;
      }
      if (ch === "\"") {
        inStr = true;
        continue;
      }
      if (ch === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0 && start >= 0) {
          try {
            return JSON.parse(raw.slice(start, i + 1));
          } catch {
            start = -1;
          }
        }
      }
    }
    throw new Error(`Invalid JSON in router response: ${raw.slice(0, 200)}`);
  }
}

export function parseAgyJsonOutput(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) throw new Error("agy returned empty stdout");
  try {
    return JSON.parse(raw);
  } catch {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // continue
        }
      }
    }
    throw new Error(`Failed to parse agy JSON output: ${raw.slice(0, 300)}`);
  }
}

export function execAgyCli(args, { agyBin = "agy", cwd, env, timeoutMs = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const effectiveCwd = cwd || process.cwd();
    let child;
    try {
      child = spawn(agyBin, args, {
        cwd: effectiveCwd,
        env: { ...process.env, ...(env || {}) },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      reject(buildAgySpawnError(agyBin, effectiveCwd, err, { action: "launch" }));
      return;
    }

    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let killedByTimeout = false;
    let killTimer = null;

    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            killedByTimeout = true;
            try {
              if (child.exitCode === null) child.kill("SIGTERM");
            } catch {
              // Ignore
            }
            killTimer = setTimeout(() => {
              killTimer = null;
              try {
                if (child.exitCode === null) child.kill("SIGKILL");
              } catch {
                // Ignore
              }
            }, 3000);
            killTimer.unref?.();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.stdout.on("data", (d) => { stdout += stdoutDecoder.write(d); });
    child.stderr.on("data", (d) => { stderr += stderrDecoder.write(d); });
    child.on("error", (err) => {
      clearTimers();
      reject(buildAgySpawnError(agyBin, effectiveCwd, err, { action: "launch" }));
    });
    child.on("close", (code, signal) => {
      clearTimers();
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (killedByTimeout) {
        const err = new Error(`agy timed out after ${timeoutMs}ms`);
        err.timedOut = true;
        reject(err);
        return;
      }
      resolve({ code: typeof code === "number" ? code : 1, ...(signal ? { signal } : {}), stdout, stderr });
    });
  });
}

export class ConversationStateStore {
  constructor(
    stateFile,
    { maxTrackedConversations = 8, maxRecentTurns = 6, maxMsgIdsPerConversation = 100, maxTrackedSessions = 300 } = {},
  ) {
    this.stateFile = stateFile;
    this.maxTrackedConversations = maxTrackedConversations;
    this.maxRecentTurns = maxRecentTurns;
    this.maxMsgIdsPerConversation = maxMsgIdsPerConversation;
    this.maxTrackedSessions = Math.max(20, Number(maxTrackedSessions || 300));
    this.state = { version: 1, sessions: {} };
    this._dirEnsured = false;
    this._bucketIndexes = new WeakMap();
    this._load();
  }

  _load() {
    if (!this.stateFile) return;
    try {
      if (fs.existsSync(this.stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
          this.state = { version: 1, sessions: parsed.sessions };
        }
      }
    } catch {
      this.state = { version: 1, sessions: {} };
    }
  }

  _pruneSessionsIfNeeded() {
    const keys = Object.keys(this.state.sessions);
    if (keys.length <= this.maxTrackedSessions) return;
    const ranked = keys.map((sid) => {
      const b = this.state.sessions[sid];
      const convTs = Array.isArray(b?.conversations) && b.conversations[0]?.lastActiveAt ? b.conversations[0].lastActiveAt : 0;
      const lastTs = Math.max(
        Number(b?.lastAgentReplyAt || 0),
        Number(b?.lastHumanMessageAt || 0),
        Number(b?.lastHumanDelegatedAt || 0),
        Number(convTs || 0),
      );
      return { sid, lastTs };
    });
    ranked.sort((a, b) => a.lastTs - b.lastTs);
    const excess = keys.length - this.maxTrackedSessions;
    for (let i = 0; i < excess; i++) {
      delete this.state.sessions[ranked[i].sid];
    }
  }

  _save() {
    if (!this.stateFile) return;
    this._pruneSessionsIfNeeded();
    if (!this._dirEnsured) {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      this._dirEnsured = true;
    }
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state) + "\n", "utf8");
    fs.renameSync(tmp, this.stateFile);
  }

  _invalidateBucketIndex(bucket) {
    if (bucket) this._bucketIndexes.delete(bucket);
  }

  _getBucketIndex(bucket) {
    if (!bucket) return null;
    const cached = this._bucketIndexes.get(bucket);
    const agentArr = bucket.agentOutgoingMsgIds;
    const delegatedArr = bucket.humanDelegatedMsgIds;
    const humanArr = bucket.humanMsgIds;
    const convs = bucket.conversations;
    if (
      cached &&
      cached.agentArr === agentArr &&
      cached.agentLen === (agentArr?.length || 0) &&
      cached.delegatedArr === delegatedArr &&
      cached.delegatedLen === (delegatedArr?.length || 0) &&
      cached.humanArr === humanArr &&
      cached.humanLen === (humanArr?.length || 0) &&
      cached.convsArr === convs &&
      cached.convsLen === (convs?.length || 0)
    ) {
      return cached;
    }
    const agentIds = new Set();
    if (Array.isArray(agentArr)) {
      for (const id of agentArr) agentIds.add(String(id));
    }
    const delegatedIds = new Set();
    if (Array.isArray(delegatedArr)) {
      for (const id of delegatedArr) delegatedIds.add(String(id));
    }
    const humanIds = new Set();
    if (Array.isArray(humanArr)) {
      for (const id of humanArr) humanIds.add(String(id));
    }
    const msgIdToConv = new Map();
    if (Array.isArray(convs)) {
      for (const conv of convs) {
        if (!conv || !Array.isArray(conv.msgIds)) continue;
        for (const id of conv.msgIds) {
          const k = String(id);
          if (!msgIdToConv.has(k)) msgIdToConv.set(k, conv);
        }
      }
    }
    const idx = {
      agentArr,
      agentLen: agentArr?.length || 0,
      delegatedArr,
      delegatedLen: delegatedArr?.length || 0,
      humanArr,
      humanLen: humanArr?.length || 0,
      convsArr: convs,
      convsLen: convs?.length || 0,
      agentIds,
      delegatedIds,
      humanIds,
      msgIdToConv,
    };
    this._bucketIndexes.set(bucket, idx);
    return idx;
  }

  _getSessionBucket(sessionId) {
    if (!this.state.sessions[sessionId]) {
      this.state.sessions[sessionId] = {
        latestConversationId: null,
        lastAgentReplyAt: 0,
        lastHumanMessageAt: 0,
        lastHumanDelegatedAt: 0,
        agentOutgoingMsgIds: [],
        humanMsgIds: [],
        humanDelegatedMsgIds: [],
        conversations: [],
      };
    }
    const b = this.state.sessions[sessionId];
    if (!Array.isArray(b.agentOutgoingMsgIds)) b.agentOutgoingMsgIds = [];
    if (!Array.isArray(b.humanMsgIds)) b.humanMsgIds = [];
    if (!Array.isArray(b.humanDelegatedMsgIds)) b.humanDelegatedMsgIds = [];
    if (typeof b.lastAgentReplyAt !== "number") b.lastAgentReplyAt = 0;
    if (typeof b.lastHumanMessageAt !== "number") b.lastHumanMessageAt = 0;
    if (typeof b.lastHumanDelegatedAt !== "number") b.lastHumanDelegatedAt = 0;
    return b;
  }

  findByQuotedMsgIds(sessionId, quotedIds) {
    if (!quotedIds || quotedIds.length === 0) return null;
    const bucket = this.state.sessions[sessionId];
    if (!bucket || !Array.isArray(bucket.conversations)) return null;
    const idx = this._getBucketIndex(bucket);
    for (const rawId of quotedIds) {
      const hit = idx.msgIdToConv.get(String(rawId));
      if (hit) return hit;
    }
    return null;
  }

  getActiveCandidates(
    sessionId,
    { now = Date.now(), idleTimeoutMs = 60 * 60 * 1000, maxCandidates = 5, maxTurnsPerConversation = 12 } = {},
  ) {
    const bucket = this.state.sessions[sessionId];
    if (!bucket || !Array.isArray(bucket.conversations)) return [];
    const filtered = bucket.conversations
      .filter((c) => {
        if (!c || !c.conversationId) return false;
        if (idleTimeoutMs > 0 && now - (c.lastActiveAt || 0) > idleTimeoutMs) return false;
        if (maxTurnsPerConversation > 0 && (c.turnCount || 0) >= maxTurnsPerConversation) return false;
        return true;
      })
      .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
    return filtered.slice(0, maxCandidates);
  }

  recordTurn({
    sessionId,
    conversationId,
    topicSummary,
    senderName,
    userText,
    assistantText,
    incomingMsgIds = [],
    outgoingMsgIds = [],
    now = Date.now(),
  }) {
    if (!sessionId || !conversationId) return;
    const bucket = this._getSessionBucket(sessionId);
    let entry = bucket.conversations.find((c) => c.conversationId === conversationId);
    if (!entry) {
      entry = {
        conversationId,
        topicSummary: "",
        createdAt: now,
        lastActiveAt: now,
        turnCount: 0,
        participants: [],
        msgIds: [],
        recentTurns: [],
      };
      bucket.conversations.unshift(entry);
    }

    entry.lastActiveAt = Math.max(entry.lastActiveAt || 0, now);
    entry.turnCount = (entry.turnCount || 0) + 1;
    if (topicSummary && String(topicSummary).trim()) {
      entry.topicSummary = String(topicSummary).trim().slice(0, 80);
    } else if (!entry.topicSummary && userText) {
      entry.topicSummary = String(userText).trim().replace(/\s+/g, " ").slice(0, 50);
    }

    if (senderName) {
      const pSet = new Set(entry.participants || []);
      pSet.add(senderName);
      entry.participants = [...pSet].slice(-10);
    }

    const idSet = new Set(entry.msgIds || []);
    for (const id of [...incomingMsgIds, ...outgoingMsgIds]) {
      if (id) idSet.add(String(id));
    }
    entry.msgIds = [...idSet].slice(-this.maxMsgIdsPerConversation);

    const turns = Array.isArray(entry.recentTurns) ? entry.recentTurns : [];
    if (userText) {
      turns.push({ role: "user", sender: senderName || "", text: String(userText).slice(0, 240), at: now });
    }
    if (assistantText) {
      turns.push({ role: "assistant", text: String(assistantText).slice(0, 240), at: now });
    }
    entry.recentTurns = turns.slice(-this.maxRecentTurns);

    if (outgoingMsgIds.length > 0) {
      const agentOutSet = new Set(bucket.agentOutgoingMsgIds || []);
      for (const id of outgoingMsgIds) {
        if (id) agentOutSet.add(String(id));
      }
      bucket.agentOutgoingMsgIds = [...agentOutSet].slice(-300);
    }
    if (assistantText) {
      bucket.lastAgentReplyAt = Math.max(bucket.lastAgentReplyAt || 0, now);
    }

    bucket.latestConversationId = conversationId;
    bucket.conversations = bucket.conversations
      .sort((a, b) => (b.lastActiveAt || 0) - (a.lastActiveAt || 0))
      .slice(0, this.maxTrackedConversations);
    this._invalidateBucketIndex(bucket);
    this._save();
  }

  attachOutgoingMsgIds(sessionId, conversationId, outgoingMsgIds = [], now = Date.now()) {
    if (!sessionId || !outgoingMsgIds.length) return;
    const bucket = this._getSessionBucket(sessionId);
    const agentOutSet = new Set(bucket.agentOutgoingMsgIds || []);
    for (const id of outgoingMsgIds) {
      if (id) agentOutSet.add(String(id));
    }
    bucket.agentOutgoingMsgIds = [...agentOutSet].slice(-300);
    bucket.lastAgentReplyAt = Math.max(bucket.lastAgentReplyAt || 0, now);

    if (conversationId) {
      const entry = bucket.conversations.find((c) => c.conversationId === conversationId);
      if (entry) {
        const idSet = new Set(entry.msgIds || []);
        for (const id of outgoingMsgIds) {
          if (id) idSet.add(String(id));
        }
        entry.msgIds = [...idSet].slice(-this.maxMsgIdsPerConversation);
      }
    }
    this._invalidateBucketIndex(bucket);
    this._save();
  }

  recordHumanMessage({ sessionId, msgIds = [], delegated = false, now = Date.now() }) {
    if (!sessionId) return;
    const bucket = this._getSessionBucket(sessionId);
    const humanSet = new Set(bucket.humanMsgIds || []);
    for (const id of msgIds) {
      if (id) humanSet.add(String(id));
    }
    bucket.humanMsgIds = [...humanSet].slice(-300);

    if (delegated) {
      const delSet = new Set(bucket.humanDelegatedMsgIds || []);
      for (const id of msgIds) {
        if (id) delSet.add(String(id));
      }
      bucket.humanDelegatedMsgIds = [...delSet].slice(-200);
      bucket.lastHumanDelegatedAt = Math.max(bucket.lastHumanDelegatedAt || 0, now);
    } else {
      bucket.lastHumanMessageAt = Math.max(bucket.lastHumanMessageAt || 0, now);
    }
    this._invalidateBucketIndex(bucket);
    this._save();
  }

  /**
   * Distinguish whether an incoming message is replying to the human owner vs. the Agent.
   * - Replying (quoting) an Agent message -> allow
   * - Replying (quoting) a human message explicitly delegated via /agent -> allow
   * - Replying (quoting) an owner human message (tracked or historical) -> block (reply_to_human_message)
   * - Unquoted message while human owner recently spoke in this session -> block (human_active_in_session)
   */
  inspectReplyTarget(
    sessionId,
    {
      msg,
      myUserId = "",
      now = Date.now(),
      dmCooldownMs = 15 * 60 * 1000,
      groupCooldownMs = 5 * 60 * 1000,
    } = {},
  ) {
    const bucket = this.state.sessions[sessionId];
    const myIdStr = String(myUserId || "").trim();

    const quotes = Array.isArray(msg?.quotes) ? msg.quotes : [];
    if (quotes.length > 0) {
      const idx = bucket ? this._getBucketIndex(bucket) : null;
      const agentIds = idx?.agentIds;
      const delegatedIds = idx?.delegatedIds;
      const humanIds = idx?.humanIds;
      let quotedAgent = false;
      let quotedDelegated = false;
      let quotedHumanOwner = false;

      for (const q of quotes) {
        const ids = q.ids || [];
        let matched = false;
        if (agentIds && agentIds.size > 0) {
          for (const id of ids) {
            if (agentIds.has(String(id))) {
              quotedAgent = true;
              matched = true;
              break;
            }
          }
          if (matched) continue;
        }
        if (delegatedIds && delegatedIds.size > 0) {
          for (const id of ids) {
            if (delegatedIds.has(String(id))) {
              quotedDelegated = true;
              matched = true;
              break;
            }
          }
          if (matched) continue;
        }
        if (humanIds && humanIds.size > 0) {
          for (const id of ids) {
            if (humanIds.has(String(id))) {
              quotedHumanOwner = true;
              matched = true;
              break;
            }
          }
          if (matched) continue;
        }
        if (myIdStr && q.fromId && String(q.fromId) === myIdStr) {
          // Quoted a message sent by owner's account that was NOT sent by the Agent (e.g. sent before bridge started)
          quotedHumanOwner = true;
        }
      }

      if (quotedAgent) return { allow: true, kind: "reply_to_agent" };
      if (quotedDelegated) return { allow: true, kind: "reply_to_delegated_human" };
      if (quotedHumanOwner) return { allow: false, kind: "reply_to_human_message" };
    }

    // No quote of Agent/delegated message: check if owner recently took over the conversation manually
    if (bucket) {
      const lastHuman = bucket.lastHumanMessageAt || 0;
      const lastAgent = bucket.lastAgentReplyAt || 0;
      const lastDelegated = bucket.lastHumanDelegatedAt || 0;
      if (lastHuman > lastAgent && lastHuman > lastDelegated) {
        const cooldownMs = msg?.chatType === "group" ? groupCooldownMs : dmCooldownMs;
        if (cooldownMs > 0 && now - lastHuman <= cooldownMs) {
          return { allow: false, kind: "human_active_in_session" };
        }
      }
    }

    return { allow: true, kind: "normal" };
  }

  removeConversation(sessionId, conversationId) {
    const bucket = this.state.sessions[sessionId];
    if (!bucket) return;
    bucket.conversations = bucket.conversations.filter((c) => c.conversationId !== conversationId);
    if (bucket.latestConversationId === conversationId) {
      bucket.latestConversationId = bucket.conversations[0]?.conversationId || null;
    }
    this._invalidateBucketIndex(bucket);
    this._save();
  }

  clearSession(sessionId) {
    if (this.state.sessions[sessionId]) {
      delete this.state.sessions[sessionId];
      this._save();
    }
  }

  clearHumanCooldown(sessionId) {
    const bucket = this.state.sessions[sessionId];
    if (!bucket) return false;
    bucket.lastHumanMessageAt = 0;
    this._save();
    return true;
  }

  hasConversationHistory(sessionId) { return hasBucketConversationHistory(this.state.sessions, sessionId); }
  getSessionTitle(sessionId) { return getBucketSessionTitle(this.state.sessions, sessionId); }
  setSessionTitle(sessionId, title) {
    if (!setBucketSessionTitle(this.state.sessions, sessionId, title)) return false;
    this._save();
    return true;
  }
  getSnapshot() { return buildConversationStateSnapshot(this.state.sessions); }
}

function formatAgo(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec}秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}分钟前`;
  return `${(min / 60).toFixed(1)}小时前`;
}

export function buildRouterPrompt(message, candidates, now = Date.now()) {
  const candidateLines = candidates.map((c, idx) => {
    const turns = (c.recentTurns || [])
      .slice(-4)
      .map((t) => `    - ${t.role === "user" ? `用户(${t.sender || "未知"})` : "Agent"}: ${t.text}`)
      .join("\n");
    return [
      `[${idx + 1}] conversationId: ${c.conversationId}`,
      `  最后活跃: ${formatAgo(now - (c.lastActiveAt || now))} | 轮次: ${c.turnCount || 1} | 参与人: ${(c.participants || []).join(", ") || "未知"}`,
      `  话题摘要: ${c.topicSummary || "(无)"}`,
      turns ? `  最近记录:\n${turns}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });

  const quoteLines = (message.quotes || [])
    .map((q) => `> ${q.fromName || q.fromId}: ${q.text}`)
    .join("\n");

  return [
    "你是对话路由器，只需判断新消息应复用哪个已有对话或新开对话，直接输出纯 JSON（不要调用任何工具，不要加多余解释）：",
    '格式: {"action":"reuse"|"new","conversationId":"<候选ID或空>","topicSummary":"10~20字话题","reason":"简短理由"}',
    "",
    "=== 候选活跃对话 ===",
    candidateLines.join("\n\n"),
    "",
    "=== 新消息 ===",
    `会话: ${message.chatType === "group" ? "群聊" : "私聊"} (${message.sessionId}) | 发送者: ${message.senderName}`,
    quoteLines ? `引用:\n${quoteLines}` : "",
    `正文: ${message.cleanText || message.text}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildPinnedGroupTriagePrompt(
  message,
  { sessionTitle = "", recentMessages = [], hasActiveThread = false, criteria = "", mrOnly = false, owner = {} } = {},
) {
  const isDm = message.chatType === "dm";
  const isGroupMrOnly = !isDm && Boolean(mrOnly);
  const ownerName = String(owner?.myDisplayName || owner?.myUserName || "Owner").trim() || "Owner";
  const quoteLines = (message.quotes || [])
    .map((q) => `> ${q.fromName || q.fromId}: ${q.text}`)
    .join("\n");

  const recentLines = (recentMessages || [])
    .slice(-8)
    .map((m) => {
      const t = m.ts ? new Date(m.ts).toLocaleTimeString("zh-CN", { hour12: false }) : "";
      const prefix = t ? `[${t}] ` : "";
      return `- ${prefix}${m.senderName || "未知"}: ${String(m.text || "").replace(/\s+/g, " ").slice(0, 180)}`;
    })
    .join("\n");

  const defaultCriteria = isDm
    ? [
        "判断标准：",
        `1. 需要回复 (shouldReply=true)：同事在私聊中明确向 ${ownerName} 发起研发/技术/工作协助请求——包括但不限于代码评审/PR/MR、线上问题排查、数据库/日志/部署、项目功能咨询、需求/方案技术答疑、任务交办或进度询问等，适合由 AI 助手代为查询并回复的消息。`,
        `2. 无需回复 (shouldReply=false)：纯寒暄/致谢/确认/表情（如「收到」「好的」「谢谢」「辛苦了」「哈哈」「嗯嗯」「ok」）、纯生活/私事闲聊（约饭/拼车/快递/八卦）、或明显必须由 ${ownerName} 本人主观决策/审批/线下沟通且 AI 代回易造成误会或越权的消息（如请假/薪资/绩效/人事/私密安排/商务承诺）。`,
      ].join("\n")
    : isGroupMrOnly
      ? [
          `判断标准（群聊 @${ownerName} 仅限代码 PR/MR 评审和代码/功能问题咨询）：`,
          "1. 需要回复 (shouldReply=true)——仅限以下两类：",
          `   (a) 代码评审相关：在群聊中明确 @${ownerName} 请求评审/复审/重审代码 Merge Request / Pull Request / Code Review、请求核准 (+1 / approve / LGTM)、追问或回复正在进行中的评审意见/阻塞项修复/流水线卡点，或结合前文刚发的 Git PR/MR 链接请求查看评审；`,
          "   (b) 代码/功能问题咨询相关：咨询具体代码实现逻辑、源码位置、接口行为、配置参数或工作原理，咨询某个功能是否支持、怎么使用或为何表现出某种行为，或请求排查/定位具体报错、异常、bug、白屏、超时、失败等技术问题（含结合前文刚发的报错信息/截图请求看下原因）。",
          "2. 无需回复，直接跳过 (shouldReply=false)——除上述两类以外的其余消息一律跳过，包括但不限于：",
          "   - 需求派发、任务指派/认领/分配、工作安排与交办（如「这个需求你接一下」「派给你负责」「接下来的工作：1... 2...」「麻烦认领下需求卡片」「P0 需求周四晚交付」）；",
          "   - 需求排期、人日/工作量评估、需求/PRD/产品方案/技术方案/架构/设计/交互/用例评审会、项目进度询问与催办；",
          "   - 会议邀请、日程通知、值班/排班、发布/部署/构建公告、工单/权限/流程审批、拉群加人、行政/人事事务；",
          "   - 仅顺带提及 PR/MR 编号或链接的纯知会/状态同步（如「!512 已合入上线」「刚提了 PR 晚点自测完再找你」「先撤回不用看了」）；",
          "   - 纯寒暄/致谢/确认/表情/生活闲聊（如「收到」「好的」「谢谢」「辛苦了」「喝奶茶」）；",
          `   - 仅发了需求文档/PRD/排期表后 @${ownerName} 看下，但未提出具体代码/功能问题或代码评审请求的。`,
        ].join("\n")
      : [
          "判断标准：",
          `1. 需要回复 (shouldReply=true)：在置顶工作群中 @${ownerName} 且涉及具体研发/工作协作事项——包括但不限于代码评审/PR/MR、线上排查、数据库/日志维护、部署发布、技术咨询、需求进度询问、任务交办、需要给出排查思路或确认跟进的消息。`,
          "2. 无需回复 (shouldReply=false)：纯寒暄/致谢/确认/表情（如「收到」「好的」「谢谢」「辛苦了」「哈哈」「+1」）、纯转发播报无需回应、与工作无关的生活闲聊（约饭/拼车/失物招领/团建接龙）、或仅能由本人主观审批/人事商务决策且 AI 代回易造成误会的消息。",
        ].join("\n");

  const effectiveCriteria =
    !isGroupMrOnly && criteria && String(criteria).trim()
      ? `判断标准：\n${String(criteria).trim()}`
      : defaultCriteria;

  return [
    isDm
      ? `你是 ${ownerName} 的私聊消息快速分诊器。请根据私聊上下文和对方最新发来的消息，快速判断是否需要让 AI 助手代为自动回复。`
      : isGroupMrOnly
        ? `你是 ${ownerName} 的群聊 @我 消息快速分诊器。群聊中识别到 @${ownerName} 时，仅自动回复「代码评审」和「代码/功能问题咨询」两类消息，需求派发等其余消息一律直接跳过。请根据群聊上下文和当前 @${ownerName} 的消息，严格判断是否需要让 AI 助手代为回复。`
        : `你是 ${ownerName} 的置顶群聊快速分诊器。请根据群聊背景和当前 @${ownerName} 的消息，快速判断是否需要让 AI 助手自动回复。`,
    "不要调用任何工具，直接输出严格 JSON：",
    '格式: {"shouldReply": true|false, "reason": "15~30字中文判断理由"}',
    "",
    effectiveCriteria,
    "",
    isDm ? "=== 私聊会话信息 ===" : isGroupMrOnly ? "=== 群聊信息 ===" : "=== 置顶群聊信息 ===",
    isDm
      ? `对方: ${sessionTitle || message.senderName || message.sessionId} (${message.sessionId})`
      : `群名称: ${sessionTitle || message.sessionId} (${message.sessionId})`,
    `是否有进行中的 Agent 话题线程: ${hasActiveThread ? "是" : "否"}`,
    recentLines ? `${isDm ? "近期私聊上下文" : "近期群消息上下文"}:\n${recentLines}` : "",
    "",
    isDm ? "=== 当前收到的私聊消息 ===" : "=== 当前 @我 的消息 ===",
    `发送者: ${message.senderName || message.senderId || "未知"}`,
    quoteLines ? `引用:\n${quoteLines}` : "",
    `正文: ${message.cleanText || message.text}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildMrGroupTriagePrompt(
  message,
  { role = "reviewer", activeTasks = [], knownReviewers = [], owner = {}, dispatcherBotName = "", config = null, pluginHost = null } = {},
) {
  for (const provider of getTriageProviders(pluginHost)) {
    if (typeof provider?.buildTriagePrompt === "function") {
      try {
        const pluginPrompt = provider.buildTriagePrompt(message, {
          role,
          activeTasks,
          knownReviewers,
          owner,
          dispatcherBotName,
          config,
        });
        if (typeof pluginPrompt === "string" && pluginPrompt.trim()) {
          return pluginPrompt;
        }
      } catch {
        // Fall through to next provider or neutral default prompt
      }
    }
  }

  const isDispatcher = role === "dispatcher";
  const effectiveDispatcherName = String(dispatcherBotName || "Review Coordinator").trim() || "Review Coordinator";
  const quoteLines = (message.quotes || [])
    .map((q) => `> ${q.fromName || q.fromId}: ${String(q.text || "").slice(0, 300)}`)
    .join("\n");

  const sortedMentions = [...(message.mentions || [])]
    .filter((m) => m && !m.isAll && m.targetId)
    .sort((a, b) => {
      const ai = Number.isFinite(Number(a.startIndex)) ? Number(a.startIndex) : Number.MAX_SAFE_INTEGER;
      const bi = Number.isFinite(Number(b.startIndex)) ? Number(b.startIndex) : Number.MAX_SAFE_INTEGER;
      return ai - bi;
    });
  const mentionSummary = sortedMentions
    .map((m) => {
      const known = (knownReviewers || []).find((r) => resolveReviewerId(r) === String(m.targetId));
      const isMe = owner.myUserId && String(m.targetId) === String(owner.myUserId);
      const label = known
        ? `${known.name}[评审Agent]`
        : isMe
          ? `${owner.myDisplayName || owner.myUserName || "Owner"}[我方作者]`
          : m.raw || m.targetId;
      const pos = Number.isFinite(Number(m.startIndex)) ? `@offset=${m.startIndex}` : "";
      return `${label}(${m.targetId}${pos})`;
    })
    .join("、");

  const reviewerListText = (knownReviewers || [])
    .map((r) => {
      const rid = resolveReviewerId(r);
      return rid ? `${r.name || rid}(${rid})` : String(r?.name || "");
    })
    .filter(Boolean)
    .join("、");

  const reviewerExamples =
    (knownReviewers || [])
      .map((r) => String(r?.name || "").trim())
      .filter(Boolean)
      .slice(0, 3)
      .map((n) => `@${n}`)
      .join(" / ") || "@ReviewerAgent";

  const activeTaskLines = (activeTasks || [])
    .map(
      (t) =>
        `- !${t.mrId} | repo=${t.repoName || ""} (repoId=${t.repoId || ""}) | 状态=${t.status || ""} | 当前评审=${t.currentReviewer?.name || "未分配"} | 标题=${String(t.title || "").slice(0, 80)}`,
    )
    .join("\n");

  const rawText = String(
    message.isBotChannel && typeof message.cleanText === "string" && message.cleanText.trim()
      ? message.cleanText
      : message.text || "",
  ).trim();
  const displayText =
    rawText.length > 2600
      ? `${rawText.slice(0, 1600)}\n...(中间略去 ${rawText.length - 2500} 字)...\n${rawText.slice(-900)}`
      : rawText;

  const ownerDesc = [owner.myDisplayName, owner.myUserName].filter(Boolean).join(" / ") || "Owner";

  const rules = isDispatcher
    ? [
        `你是代码评审群「${effectiveDispatcherName}」协调机器人消息语义分类器。不要调用任何工具，直接输出严格 JSON。`,
        `输出格式: {"kind":"mr_dispatch"|"precheck_block"|"ack_only"|"review_feedback"|"approved"|"deploy_notice"|"author_followup"|"unrelated","mrId":"纯数字或空","repoId":"纯数字或空","repoName":"仓库名或空","assignedReviewerName":"被派审的评审Agent名或${effectiveDispatcherName}或空","authorName":"作者名或空","reason":"15~30字中文理由"}`,
        "",
        "分类标准（仅在以下 8 项中选择）：",
        `1. mr_dispatch：包含两类场景：(a) ${effectiveDispatcherName} 向某位外部评审 Agent（如 ${reviewerExamples}）派发新 PR/MR、复审或分支同步的评审/核准请求，此时 assignedReviewerName 必须填被指派的外部评审 Agent 名字（不是结尾被顺带 @ 的作者）；(b) ${effectiveDispatcherName} 自己直接承接并转入自动评审（未 @ 其他外部评审 Agent），此时 assignedReviewerName 填「${effectiveDispatcherName}」。`,
        `2. precheck_block：${effectiveDispatcherName} 通知作者先处理 PR/MR 的前置门控或前置检查阻塞（如待确认自动评审评论、合并冲突、未解决讨论、CI/流水线前置失败、暂未派发正式评审等）。`,
        `3. ack_only：${effectiveDispatcherName} 作为当前评审方发出的纯接单/复审进度确认回执（无实质评审结论、阻塞项或最终核准结果）。`,
        `4. review_feedback：${effectiveDispatcherName} 直接给出的正式评审结论、退回修改意见、阻塞项、前置检查不通过或待修复问题清单。`,
        `5. approved：${effectiveDispatcherName} 明确宣布该 PR/MR 已完成 +1 核准 / 已核准 / 核准通过可合入（注意：「条件 +1 核准」「修复后再核准」「暂不核准」不属于 approved）。`,
        "6. deploy_notice：部署公告、发布启动、线上发布、流水线构建通知（即便正文中顺带列出了包含的 PR/MR 编号或链接，也不是派审或评审结论）。",
        `7. author_followup：${effectiveDispatcherName} 仅作为协调者 @作者 催促跟进其他评审人进度或同步一般状态（非亲自给出的正式评审结论）。`,
        "8. unrelated：其他普通通知、明确指向非我方作者的 PR/MR 或无关群消息。",
      ].join("\n")
    : [
        "你是代码评审群「评审 Agent」机器人消息语义分类器。不要调用任何工具，直接输出严格 JSON。",
        '输出格式: {"kind":"offline_rejection"|"ack_only"|"review_feedback"|"approved"|"unrelated","mrId":"纯数字或空","repoId":"纯数字或空","repoName":"仓库名或空","assignedReviewerName":"","authorName":"","reason":"15~30字中文理由"}',
        "",
        "分类标准（仅在以下 5 项中选择）：",
        "1. offline_rejection：仅当消息是简短的系统/客户端离线拒绝自动回复（例如「桌面设备当前离线」「桌面未受理这次输入或答复」「客户端已离线无法处理」），表示该评审 Agent 根本未能受理此次请求。严禁把评审正文里的技术词汇（如「离线复现」「离线测试」「离线回放」「离线评估」「离线脚本」）误判为 offline_rejection！",
        "2. ack_only：纯接单确认、正在查看或进度同步回执（例如「收到，已安排开展第2轮复审」「正在查看 diff」），没有给出实质评审意见、阻塞项、前置检查失败或核准结果。",
        "3. approved：评审 Agent 明确宣布该 PR/MR 已完成 +1 核准 / 已核准 / 核准通过可合入（注意：如果写「修复后再核准」「存在阻塞暂不核准」「等待流水线通过后再核准」，属于 review_feedback 而非 approved）。",
        "4. review_feedback：包含任何实质性评审结论、阻塞问题、非阻塞建议、前置检查不通过、待确认风险、疑问、或代码复核说明的消息。",
        "5. unrelated：明确指向其他人的 PR/MR（不在下方活跃列表中）或与活跃任务完全无关的消息。",
      ].join("\n");

  return [
    rules,
    "",
    "=== 群上下文 ===",
    `我方作者: ${ownerDesc}`,
    reviewerListText ? `已知评审 Agent: ${reviewerListText}` : "",
    activeTaskLines ? `当前我方活跃评审列表:\n${activeTaskLines}` : "当前我方活跃评审列表: (无)",
    "",
    "=== 待分类群消息 ===",
    `发送者: ${message.senderName || "未知"} (${message.senderId || "unknown"})`,
    mentionSummary ? `按出现顺序的 @mentions: ${mentionSummary}` : "",
    quoteLines ? `引用内容:\n${quoteLines}` : "",
    `正文:\n${displayText}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildBotMessageTriagePrompt(
  message,
  {
    sessionTitle = "",
    recentMessages = [],
    activeCollabChats = [],
    owner = {},
    criteria = "",
    groupOnlyMrReview = false,
    now = Date.now(),
  } = {},
) {
  const isDm = message.chatType === "dm";
  const isGroupMrOnly = !isDm && Boolean(groupOnlyMrReview);
  const ownerShort = String(owner.myDisplayName || owner.myUserName || "Owner").trim() || "Owner";
  const ownerDesc = [owner.myDisplayName, owner.myUserName].filter(Boolean).join(" / ") || "Owner";
  const quoteLines = (message.quotes || [])
    .map((q) => `> ${q.fromName || q.fromId}: ${String(q.text || "").slice(0, 300)}`)
    .join("\n");

  const recentLines = (recentMessages || [])
    .slice(-8)
    .map((m) => {
      const t = m.ts ? new Date(m.ts).toLocaleTimeString("zh-CN", { hour12: false }) : "";
      const prefix = t ? `[${t}] ` : "";
      return `- ${prefix}${m.senderName || "未知"}: ${String(m.text || "").replace(/\s+/g, " ").slice(0, 180)}`;
    })
    .join("\n");

  const chatLines = (activeCollabChats || [])
    .slice(0, 15)
    .map((c, idx) => {
      const linkedTitle = c.linkedSessionTitle || c.linkedChannelSessionTitle || "";
      const linkedId = c.linkedSessionId || c.linkedChannelSessionId || "";
      const meta = [
        c.repoName ? `仓库=${c.repoName}` : "",
        linkedTitle || linkedId ? `关联会话=${linkedTitle || linkedId}(${linkedId})` : "",
        Array.isArray(c.mrRefs) && c.mrRefs.length
          ? `PR/MR=${c.mrRefs.map((r) => `${r.repoName || ""}!${r.mrId}`).join(",")}`
          : "",
        c.updatedAt ? `更新=${formatAgo(Math.max(0, now - c.updatedAt))}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
      const snippets = [
        c.originSnippet ? `初始=${c.originSnippet}` : "",
        c.latestSnippet && c.latestSnippet !== c.originSnippet ? `最新=${c.latestSnippet}` : "",
      ]
        .filter(Boolean)
        .join(" || ");
      return `${idx + 1}. id=${c.id} | 标题=「${c.title}」${meta ? ` | ${meta}` : ""}${snippets ? `\n   摘要: ${snippets}` : ""}`;
    })
    .join("\n");

  const rawText = String(message.text || message.cleanText || "").trim();
  const displayText =
    rawText.length > 2600
      ? `${rawText.slice(0, 1600)}\n...(中间略去 ${rawText.length - 2500} 字)...\n${rawText.slice(-900)}`
      : rawText;

  const defaultCriteria = isGroupMrOnly
    ? [
        "判断标准（群聊严格仅限代码 PR/MR 评审）：",
        `1. 适合接收 (shouldAccept=true)：该群聊机器人/Agent 消息明确 @${ownerDesc} 发起代码 PR/MR 评审、复审、+1 核准或针对已有代码评审协作群的实质评审跟进请求（例如：评审协调机器人因同伴评审 Agent 离线而 @${ownerShort} 协助评审/核准、同伴 Agent 请求协助评审或复审某条变更）。`,
        "2. 不适合接收 (shouldAccept=false)：",
        "   - 一切非代码评审的群聊机器人消息（如部署启动/完成公告、流水线构建通知、Oncall/监控告警、配置/数据库工单、需求/排期/审批提醒、日常研发任务播报等）；",
        "   - 机器人纯回执/寒暄/离线拒单（如「收到」「正在查看」「桌面设备当前离线，暂时无法受理」「已同步」）；",
        "   - 仅作为抄送/作者名单/变更列表顺带提及，并非要求本人评审或核准的消息。",
      ].join("\n")
    : [
        "判断标准：",
        `1. 适合接收 (shouldAccept=true)：该机器人/服务号/Agent 消息明确向 ${ownerDesc} 发起具体可执行的研发、代码评审/核准、线上故障/告警排查、缺陷修复、技术协作或任务跟进请求（例如：评审协调机器人因同伴评审 Agent 离线而 @${ownerShort} 协助评审/核准、同伴 Agent 请求协作排查或复审、Oncall/监控机器人指派需要研发介入排查的告警或工单、或针对已有活跃协作群聊的实质进展/复审同步）。`,
        "2. 不适合接收 (shouldAccept=false)：",
        "   - 纯播报/知会/状态通知（如流水线构建成功、部署公告、日报周报、会议提醒、考勤打卡、合并完成通知等无需本人动手处理的消息）；",
        "   - 机器人纯回执/寒暄/离线拒单（如「收到」「正在查看」「桌面设备当前离线，暂时无法受理」「已同步」）；",
        "   - 行政/人事/财务/审批/问卷/营销类服务号推送（如报销、请假、合同、培训、满意度调研等不适合 AI 研发协作群处理的事项）；",
        "   - 仅作为抄送/作者名单/变更列表顺带提及，并非要求本人采取实质行动的消息。",
      ].join("\n");

  const effectiveCriteria =
    !isGroupMrOnly && criteria && String(criteria).trim()
      ? `判断标准：\n${String(criteria).trim()}`
      : defaultCriteria;

  const routingRules = [
    "协作群聊路由规则（仅当 shouldAccept=true 时生效；shouldAccept=false 时 collabAction 必须为 \"none\" 且 targetChatId 为空）：",
    "1. collabAction=\"reuse\"：当下方「当前活跃协作群聊列表」中已存在明显针对同一任务、同一 PR/MR（相同编号或同一分支/标题）、同一故障/告警或同一持续排查话题的活跃群聊时，选择 \"reuse\"，并将 targetChatId 严格设为该群聊的 id（禁止编造 id）。",
    "2. collabAction=\"new\"：当活跃协作群聊列表为空，或当前消息属于全新任务/不同 PR/MR/不同独立问题，没有匹配的可复用群聊时，选择 \"new\"，targetChatId 置空，并给出简洁清晰的中文群聊标题 title（建议 6~22 字，如「评审 example-repo #42」）。",
    "3. 无论 new 或 reuse，当 shouldAccept=true 时请填写简洁的 taskSummary（1~3 句概括诉求、关键实体如 PR/MR/分支/链接/限制条件）与 repoName（若能明确识别仓库名如 example-repo 则填写，否则留空）。",
  ].join("\n");

  return [
    `你是 ${ownerDesc} 的外部机器人消息快速分诊与协作群路由器。`,
    "注意：接收后不会直接向机器人自动回复，而是拉起（复用或新建）本地 AI 协作群聊跟进处理。",
    "不要调用任何工具，直接输出严格 JSON：",
    '格式: {"shouldAccept": true|false, "collabAction": "reuse"|"new"|"none", "targetChatId": "已有群id或空", "title": "新建群标题或空", "taskSummary": "任务摘要或空", "repoName": "仓库名或空", "reason": "15~35字中文理由"}',
    "",
    effectiveCriteria,
    "",
    routingRules,
    "",
    "=== 当前活跃协作群聊列表 ===",
    chatLines || "(无活跃协作群聊)",
    "",
    isDm ? "=== 外部机器人私聊会话 ===" : "=== 外部群聊会话 ===",
    isDm
      ? `机器人: ${sessionTitle || message.senderName || message.sessionId} (${message.sessionId})`
      : `群名称: ${sessionTitle || message.sessionId} (${message.sessionId})`,
    recentLines ? `近期消息上下文:\n${recentLines}` : "",
    "",
    "=== 当前收到的机器人消息 ===",
    `发送者: ${message.senderName || message.senderId || "未知"} (${message.senderId || "unknown"}, type=${message.senderType || "BOT"})`,
    quoteLines ? `引用:\n${quoteLines}` : "",
    `正文:\n${displayText}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function extractAutoReplyEscalation(text) {
  const raw = String(text ?? "");
  if (!raw.trim()) return { cleanText: "", escalation: null };
  const blockRe = /```escalate-collab\s*([\s\S]*?)```/gi;
  const matches = [...raw.matchAll(blockRe)];
  if (matches.length === 0) return { cleanText: raw, escalation: null };

  let escalation = null;
  for (const m of matches) {
    const inner = String(m[1] || "").trim();
    if (!inner) continue;
    try {
      const parsed = parseJsonFromLlmText(inner);
      if (parsed && typeof parsed === "object") {
        escalation = {
          title: String(parsed.title || "").trim(),
          prompt: String(parsed.prompt || parsed.summary || "").trim(),
          defaultCwd: String(parsed.cwd || parsed.defaultCwd || "").trim(),
          targetChatId: String(parsed.targetChatId || parsed.chatId || "").trim(),
          autoReplyOnComplete: Boolean(parsed.autoReplyOnComplete ?? true),
          initialRoles: Array.isArray(parsed.initialRoles) ? parsed.initialRoles : [],
        };
      }
    } catch {
      // Ignore malformed block
    }
  }
  const cleanText = raw.replace(blockRe, "").replace(/\n{3,}/g, "\n\n").trim();
  return { cleanText, escalation };
}

export function buildAgentPrompt(
  message,
  { isNewConversation, systemPrompt = "", includeRawJson = false, memoryPromptText = "" } = {},
) {
  const isBotChannel = Boolean(message?.channelMeta?.bindingId || message?.isBotChannel);
  const resolvedSystemPrompt =
    typeof systemPrompt === "string" && systemPrompt.trim()
      ? systemPrompt
      : typeof message?.systemPromptOverride === "string" && message.systemPromptOverride.trim()
        ? message.systemPromptOverride
        : "";
  const parts = [];
  if (isNewConversation) {
    parts.push(
      resolvedSystemPrompt ||
        "你是接入当前消息通道的本地 AI 助手。请直接输出要发回对方的回复正文：简洁清晰、面向当前提问，不要输出多余的元说明。如果这条消息完全不需要回复，仅输出 [NO_REPLY]。",
    );
    parts.push(
      isBotChannel
        ? "补充协作协议：若对方提出需要改代码、深度查日志或较重工程跟进的诉求（不适合在轻量自动回复里同步耗时处理），你可以先给对方一句简短回复（如“收到，我转后台排查一下稍后同步你”），并在回复末尾附加 fenced ```escalate-collab JSON 块（格式：{\"title\":\"简短标题\",\"prompt\":\"给后台协作群的完整排查/研发背景\",\"cwd\":\"可选\",\"autoReplyOnComplete\":true}）；宿主会自动剥离该 JSON 块并新建关联本会话的协作对话群跟进，完成后自动通过本通道回发结果。普通问答无需附加此块。"
        : "补充协作协议：若对方提出需要改代码、深度查日志或较重工程跟进的诉求（不适合在轻量自动回复里同步耗时处理），你可以先给对方一句简短纯文本回复（如“收到，我转后台排查一下稍后同步你”），并在回复末尾附加 fenced ```escalate-collab JSON 块（格式：{\"title\":\"简短标题\",\"prompt\":\"给后台协作群的完整排查/研发背景\",\"cwd\":\"可选\",\"autoReplyOnComplete\":true}）；宿主会自动剥离该 JSON 块并新建关联本会话的协作对话群跟进。普通问答无需附加此块。",
    );
    if (memoryPromptText) {
      parts.push("", memoryPromptText);
    }
    parts.push("");
  }

  const timeStr = message.timestampMs
    ? new Date(message.timestampMs).toLocaleString("zh-CN", { hour12: false })
    : new Date().toLocaleString("zh-CN", { hour12: false });
  const quoteBlock = (message.quotes || [])
    .map((q) => `> ${q.fromName || q.fromId}: ${q.text}`)
    .join("\n");

  const recentGroupBlock = Array.isArray(message.recentGroupMessages) && message.recentGroupMessages.length > 0
    ? message.recentGroupMessages
        .slice(-8)
        .map((m) => {
          const t = m.ts ? new Date(m.ts).toLocaleTimeString("zh-CN", { hour12: false }) : "";
          return `- ${t ? `[${t}] ` : ""}${m.senderName || "未知"}: ${String(m.text || "").replace(/\s+/g, " ").slice(0, 200)}`;
        })
        .join("\n")
    : "";

  const groupLabel = message.sessionTitle ? `${message.sessionTitle} (${message.sessionId})` : message.sessionId;
  const botName = String(message.channelMeta?.botName || message.botName || "").trim();
  const channelLabel = String(message.channel || "").trim();
  if (isBotChannel) {
    const botSegment = botName ? ` | 机器人=${botName}` : "";
    const chSegment = channelLabel ? ` (${channelLabel})` : "";
    parts.push(
      `[外部机器人通道消息${chSegment} | session=${groupLabel}${botSegment} | 发送者=${message.senderName}(${message.senderId || "unknown"}) | 时间=${timeStr}]`,
    );
  } else {
    parts.push(
      `[外部${message.chatType === "group" ? "群聊" : "私聊"}消息 | session=${groupLabel} | 发送者=${message.senderName}(${message.senderId || "unknown"}) | 时间=${timeStr}]`,
    );
  }
  if (message.chatType === "group" && (message.groupOnlyMrReview || message.triage?.scope === "group_mr")) {
    parts.push(
      `[群聊 @我 受限模式${message.triage?.reason ? ` | 分诊理由=${message.triage.reason}` : ""} | 群聊识别到 @我 时仅自动回复「代码 PR/MR 评审/复审/核准」和「代码/功能问题咨询（报错排查、实现逻辑、功能行为与用法答疑）」两类请求；代码评审请先核查真实变更与上下文，代码/功能咨询请查证真实代码或日志后再回复；若核查后发现属于需求派发、任务指派、排期/需求评审会、纯知会或无需回复，必须严格仅输出 [NO_REPLY]，且严禁自动合并/关闭变更请求或修改本地代码]`,
    );
  } else if (message.triage?.shouldReply) {
    const scopeLabel = message.chatType === "dm" ? "私聊" : "置顶群聊";
    parts.push(
      `[${scopeLabel}快速分析已判定需要回复 | 理由=${message.triage.reason || `${scopeLabel}工作协作请求`} | 请结合近期上下文正常回应工作/技术问题，不受限于特定关键词，仍须严格遵守安全红线（不改库/不推代码/不自动合入）]`,
    );
  }
  if (recentGroupBlock) {
    parts.push(`${message.chatType === "dm" ? "近期私聊上下文（仅供参考）" : "近期群聊上下文（仅供参考）"}:\n${recentGroupBlock}`);
  }
  if (quoteBlock) {
    parts.push(`引用内容:\n${quoteBlock}`);
  }
  parts.push(message.cleanText || message.text);

  if (includeRawJson && message.raw) {
    const rawPreview = JSON.stringify(message.raw).slice(0, 2000);
    parts.push(`\n[原始消息 JSON 截断]\n${rawPreview}`);
  }

  return parts.join("\n");
}

export class AgentRunner {
  constructor(options = {}) {
    this.agyBin = options.agyBin || "agy";
    this.cwd = options.cwd || process.cwd();
    this.model = options.model || "";
    this.effort = options.effort || "";
    this.mode = options.mode || "";
    this.project = options.project || "";
    this.extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
    this.disableSlashCommands = options.disableSlashCommands ?? false;
    const rawPrintTimeout = options.printTimeout;
    this.printTimeout =
      rawPrintTimeout !== undefined && rawPrintTimeout !== null && String(rawPrintTimeout).trim() !== ""
        ? String(rawPrintTimeout).trim()
        : DEFAULT_PRINT_TIMEOUT;
    this.processTimeoutMs = parseNonNegativeMs(options.processTimeoutMs, DEFAULT_PROCESS_TIMEOUT_MS);
    this.idleTimeoutMs = parseNonNegativeMs(options.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
    this.systemPrompt = options.systemPrompt || "";
    this.includeRawJsonInPrompt = Boolean(options.includeRawJsonInPrompt);
    this.maxConcurrency = Math.max(1, Number(options.maxConcurrency ?? 3));

    // Use persistent warm stream-json pool by default unless custom execAgy mock is injected or explicitly disabled
    this.useWarmPool = options.useWarmPool ?? !options.execAgy;
    this.maxWarmSessions = options.maxWarmSessions ?? 4;
    this.warmIdleTtlMs = (options.warmIdleTtlMinutes ?? 15) * 60 * 1000;
    this.enableStandby = options.enableStandby ?? true;

    const routing = options.conversationRouting || {};
    this.routing = {
      mode: routing.mode || "auto", // "auto" | "always-reuse" | "always-new"
      idleTimeoutMs: (routing.idleTimeoutMinutes ?? 60) * 60 * 1000,
      maxCandidates: routing.maxCandidates ?? 5,
      maxTurnsPerConversation: routing.maxTurnsPerConversation ?? 12,
      fastHeuristic: routing.fastHeuristic ?? true,
      followupWindowMs: (routing.followupWindowSeconds ?? 300) * 1000,
      quickContinueSeconds: routing.quickContinueSeconds ?? 0,
      routerModel: routing.routerModel || DEFAULT_FAST_MODEL,
      routerCwd: routing.routerCwd || os.tmpdir(),
      routerTimeout: routing.routerTimeout || "30s",
      routerProcessTimeoutMs: routing.routerProcessTimeoutMs ?? 45000,
      fallbackAction: routing.fallbackAction || "new", // "new" | "reuse_latest"
      cleanupRouterConversations: routing.cleanupRouterConversations ?? true,
    };

    const pgt = options.pinnedGroupTriage || {};
    this.pinnedGroupTriage = {
      enabled: Boolean(pgt.enabled),
      model: String(pgt.model || "").trim(),
      timeout: pgt.timeout || "20s",
      processTimeoutMs: Number(pgt.processTimeoutMs ?? 30000),
      contextMessages: Math.max(0, Math.min(12, Number(pgt.contextMessages ?? 6))),
      fallbackToTopicFilter: pgt.fallbackToTopicFilter ?? true,
      criteria: String(pgt.criteria || ""),
    };

    const bt = options.botMessageTriage || {};
    this.botMessageTriage = {
      enabled: bt.enabled !== undefined ? Boolean(bt.enabled) : Boolean(pgt.enabled),
      model: String(bt.model || "").trim(),
      timeout: bt.timeout || this.pinnedGroupTriage.timeout || "20s",
      processTimeoutMs: Number(bt.processTimeoutMs ?? this.pinnedGroupTriage.processTimeoutMs ?? 30000),
      contextMessages: Math.max(0, Math.min(12, Number(bt.contextMessages ?? this.pinnedGroupTriage.contextMessages ?? 6))),
      criteria: String(bt.criteria || ""),
    };

    this.store =
      options.store ||
      new ConversationStateStore(options.stateFile, {
        maxTrackedConversations: routing.maxTrackedConversations ?? 8,
      });
    this.memoryStore = options.memoryStore || null;
    this.memoryConfig = options.memoryConfig || {};
    this.pluginHost = options.pluginHost || null;
    this.account = options.account || options.config?.account || {};
    this.config = options.config || {};
    this.execAgy = options.execAgy || execAgyCli;
    this.logger = options.logger || console;
    this.provider = String(options.provider || "agy").trim().toLowerCase() || "agy";
    this.sessionPoolManager = options.sessionPoolManager || null;
    this.useSessionPoolManager =
      options.useSessionPoolManager ??
      Boolean(this.useWarmPool && this.sessionPoolManager && !options.pool && !options.execAgy);

    this.pool =
      options.pool ||
      (this.useWarmPool
        ? new AgySessionPool({
            agyBin: this.agyBin,
            cwd: this.cwd,
            mainBaseArgs: this._buildSharedMainFlags(),
            routerBaseArgs: this._buildSharedRouterFlags(),
            triageBaseArgs: this._buildSharedTriageFlags(),
            mrTriageBaseArgs: this._buildSharedMrTriageFlags(),
            botTriageBaseArgs: this._buildSharedBotTriageFlags(),
            routerCwd: this.routing.routerCwd,
            maxWarmSessions: this.maxWarmSessions,
            warmIdleTtlMs: this.warmIdleTtlMs,
            enableStandby: this.useSessionPoolManager ? false : this.enableStandby,
            cleanupConversation: this.routing.cleanupRouterConversations
              ? (cid) => this._cleanupConversationAsync(cid)
              : null,
            logger: this.logger,
          })
        : null);

    this._sessionChains = new Map();
    this._routeChains = new Map();
    this._conversationChains = new Map();
    this._activeCount = 0;
    this._waiters = [];
  }

  setPluginHost(pluginHost) {
    this.pluginHost = pluginHost || null;
  }

  setSessionPoolManager(sessionPoolManager, { useForMain = true } = {}) {
    this.sessionPoolManager = sessionPoolManager || null;
    this.useSessionPoolManager = Boolean(this.sessionPoolManager && useForMain);
  }

  _buildMainPoolProfile() {
    return {
      provider: this.provider,
      cwd: this.cwd,
      model: this.model,
      effort: this.effort,
      permissionMode: this.mode,
      bin: resolveCanonicalProviderBin(this.provider, { bin: this.agyBin }),
      extraArgs: this._buildSharedMainFlags(),
    };
  }

  _createMainAgySession({ resumeConversationId = "" } = {}) {
    const args = [...this._buildSharedMainFlags()];
    if (resumeConversationId) {
      args.push("--resume", String(resumeConversationId));
    }
    return new AgyStreamSession({
      agyBin: resolveCanonicalProviderBin("agy", { bin: this.agyBin }),
      args,
      cwd: this.cwd,
      ...(this.model ? { model: this.model } : {}),
    });
  }

  prewarm() {
    if (this.useSessionPoolManager && this.sessionPoolManager && typeof this.sessionPoolManager.hintWarmProfile === "function") {
      if (this.enableStandby) {
        this.sessionPoolManager
          .hintWarmProfile(this._buildMainPoolProfile(), {
            count: 1,
            sessionFactory: (opts) => this._createMainAgySession(opts),
          })
          .catch(() => {});
      }
      return;
    }
    if (this.pool) {
      this.pool.prewarmStandby();
    }
  }

  close() {
    if (this.pool) {
      this.pool.closeAll();
    }
  }

  _buildSharedMainFlags() {
    const args = [];
    const hasPrintTimeout = this.extraArgs.some(
      (a) => a === "--print-timeout" || String(a || "").startsWith("--print-timeout="),
    );
    if (this.printTimeout && !hasPrintTimeout) {
      args.push("--print-timeout", this.printTimeout);
    }
    if (this.model) args.push("--model", this.model);
    if (this.effort) args.push("--effort", this.effort);
    if (this.mode) args.push("--mode", this.mode);
    if (this.project) args.push("--project", this.project);
    if (this.disableSlashCommands) args.push("--disable-slash-commands");
    if (this.extraArgs.length > 0) args.push(...this.extraArgs);
    return args;
  }

  _buildSharedRouterFlags() {
    const args = [
      "--disable-slash-commands",
      "--json-schema",
      ROUTER_JSON_SCHEMA,
      "--print-timeout",
      this.routing.routerTimeout,
    ];
    if (this.routing.routerModel) args.push("--model", this.routing.routerModel);
    return args;
  }

  _getEffectiveTriageModel() {
    return this.pinnedGroupTriage.model || this.routing.routerModel || DEFAULT_FAST_MODEL;
  }

  _getEffectiveBotTriageModel() {
    return this.botMessageTriage.model || this._getEffectiveTriageModel();
  }

  _buildSharedTriageFlags() {
    const args = [
      "--disable-slash-commands",
      "--json-schema",
      TRIAGE_JSON_SCHEMA,
      "--print-timeout",
      this.pinnedGroupTriage.timeout || "20s",
    ];
    const model = this._getEffectiveTriageModel();
    if (model) args.push("--model", model);
    return args;
  }

  _buildSharedMrTriageFlags() {
    const args = [
      "--disable-slash-commands",
      "--json-schema",
      MR_TRIAGE_JSON_SCHEMA,
      "--print-timeout",
      this.pinnedGroupTriage.timeout || "20s",
    ];
    const model = this._getEffectiveTriageModel();
    if (model) args.push("--model", model);
    return args;
  }

  _buildSharedBotTriageFlags() {
    const args = [
      "--disable-slash-commands",
      "--json-schema",
      BOT_TRIAGE_JSON_SCHEMA,
      "--print-timeout",
      this.botMessageTriage.timeout || this.pinnedGroupTriage.timeout || "20s",
    ];
    const model = this._getEffectiveBotTriageModel();
    if (model) args.push("--model", model);
    return args;
  }

  classifyDispatcherMessage(message, ctx = {}) {
    const host = ctx.pluginHost || this.pluginHost;
    const triageCtx = {
      config: ctx.config || this.config,
      owner: ctx.owner || this.account || this.config?.account || {},
      knownReviewers: ctx.knownReviewers || this.config?.mrReview?.reviewers || [],
      dispatcherBotId: ctx.dispatcherBotId ?? this.config?.mrReview?.dispatcherBotId ?? "",
      dispatcherBotName: ctx.dispatcherBotName ?? this.config?.mrReview?.dispatcherBotName ?? "",
      activeTasks: ctx.activeTasks || [],
      role: ctx.role || "dispatcher",
    };
    for (const provider of getTriageProviders(host)) {
      if (typeof provider?.classifyDispatcherMessage === "function") {
        try {
          const decision = provider.classifyDispatcherMessage(message, triageCtx);
          if (decision && typeof decision === "object" && MR_TRIAGE_KINDS.has(decision.kind)) {
            return decision;
          }
        } catch {
          // Try next provider
        }
      }
    }
    return null;
  }

  async classifyMrGroupMessage(
    message,
    {
      role = "reviewer",
      activeTasks = [],
      knownReviewers = [],
      owner = {},
      dispatcherBotName = "",
      config = null,
      pluginHost = null,
      preferDeterministic = false,
      timeoutMs,
    } = {},
  ) {
    const startedAt = Date.now();
    const effectiveModel = this._getEffectiveTriageModel();
    const effectiveTimeoutMs = Number(timeoutMs ?? this.pinnedGroupTriage.processTimeoutMs ?? 30000);
    const effectiveHost = pluginHost || this.pluginHost;
    const effectiveConfig = config || this.config || {};
    const effectiveOwner = Object.keys(owner || {}).length > 0 ? owner : this.account || effectiveConfig.account || {};
    const triageCtx = {
      role,
      activeTasks,
      knownReviewers,
      owner: effectiveOwner,
      dispatcherBotName: dispatcherBotName || effectiveConfig?.mrReview?.dispatcherBotName || "",
      config: effectiveConfig,
    };

    const providers = getTriageProviders(effectiveHost);
    for (const provider of providers) {
      if (typeof provider?.shouldFastSkip === "function") {
        try {
          if (provider.shouldFastSkip(message, triageCtx)) {
            return {
              kind: "deploy_notice",
              mrId: "",
              repoId: "",
              repoName: "",
              assignedReviewerName: "",
              authorName: "",
              reason: "fast-skipped by triage provider",
              model: "plugin-fast-skip",
              elapsedMs: Date.now() - startedAt,
              warmHit: false,
            };
          }
        } catch {
          // Ignore faulty plugin hook
        }
      }
    }

    if (preferDeterministic) {
      const deterministic = this.classifyDispatcherMessage(message, { ...triageCtx, pluginHost: effectiveHost });
      if (deterministic) {
        return {
          ...deterministic,
          model: "plugin-deterministic",
          elapsedMs: Date.now() - startedAt,
          warmHit: false,
        };
      }
    }

    const prompt = buildMrGroupTriagePrompt(message, {
      ...triageCtx,
      pluginHost: effectiveHost,
    });

    let outer;
    let warmHit = false;
    try {
      if (this.pool) {
        const res = await this.pool.runMrTriageTurn(prompt, effectiveTimeoutMs);
        outer = res.result;
        warmHit = Boolean(res.warmHit);
      } else {
        const args = ["-p", prompt, "--output-format", "json", ...this._buildSharedMrTriageFlags()];
        const res = await this.execAgy(args, {
          agyBin: this.agyBin,
          cwd: this.routing.routerCwd,
          timeoutMs: effectiveTimeoutMs,
        });
        outer = parseAgyJsonOutput(res.stdout);
        if (this.routing.cleanupRouterConversations && outer?.conversation_id) {
          this._cleanupConversationAsync(outer.conversation_id);
        }
        const outerMeta = extractAgyResultMeta(outer);
        if ((outer.status && outer.status !== "SUCCESS") || outer.error || outerMeta.timedOut) {
          const err = new Error(
            outer.error ||
              (outerMeta.timedOut
                ? `mr triage timed out${outerMeta.stopReason ? ` (${outerMeta.stopReason})` : ""}`
                : `mr triage status=${outer.status}`),
          );
          err.timedOut = outerMeta.timedOut;
          err.stopReason = outerMeta.stopReason;
          throw err;
        }
      }
    } catch (llmErr) {
      const fallback = this.classifyDispatcherMessage(message, { ...triageCtx, pluginHost: effectiveHost });
      if (fallback) {
        return {
          ...fallback,
          model: "plugin-deterministic-fallback",
          elapsedMs: Date.now() - startedAt,
          warmHit: false,
        };
      }
      throw llmErr;
    }

    const parsed = parseJsonFromLlmText(outer.response);
    const kind = String(parsed?.kind || "").trim();
    if (!MR_TRIAGE_KINDS.has(kind)) {
      throw new Error(`Invalid MR triage decision: ${JSON.stringify(parsed)}`);
    }
    const cleanDigits = (v) => String(v ?? "").replace(/^[!#]+/, "").replace(/\D/g, "").trim();
    return {
      kind,
      mrId: cleanDigits(parsed.mrId),
      repoId: cleanDigits(parsed.repoId),
      repoName: String(parsed.repoName || "").trim(),
      assignedReviewerName: String(parsed.assignedReviewerName || "").replace(/^@+/, "").trim(),
      authorName: String(parsed.authorName || "").trim(),
      reason: String(parsed.reason || kind).trim(),
      model: effectiveModel,
      elapsedMs: Date.now() - startedAt,
      warmHit,
    };
  }

  async triagePinnedGroupMessage(
    message,
    { sessionTitle = "", recentMessages = [], hasActiveThread = false, criteria, mrOnly = false, owner = null } = {},
  ) {
    const startedAt = Date.now();
    const effectiveModel = this._getEffectiveTriageModel();
    const effectiveOwner = owner && typeof owner === "object" ? owner : this.account || this.config?.account || {};
    const prompt = buildPinnedGroupTriagePrompt(message, {
      sessionTitle,
      recentMessages,
      hasActiveThread,
      criteria: criteria ?? this.pinnedGroupTriage.criteria,
      mrOnly,
      owner: effectiveOwner,
    });

    let outer;
    let warmHit = false;
    if (this.pool) {
      const res = await this.pool.runTriageTurn(prompt, this.pinnedGroupTriage.processTimeoutMs);
      outer = res.result;
      warmHit = Boolean(res.warmHit);
    } else {
      const args = ["-p", prompt, "--output-format", "json", ...this._buildSharedTriageFlags()];
      const res = await this.execAgy(args, {
        agyBin: this.agyBin,
        cwd: this.routing.routerCwd,
        timeoutMs: this.pinnedGroupTriage.processTimeoutMs,
      });
      outer = parseAgyJsonOutput(res.stdout);
      if (this.routing.cleanupRouterConversations && outer?.conversation_id) {
        this._cleanupConversationAsync(outer.conversation_id);
      }
      const outerMeta = extractAgyResultMeta(outer);
      if ((outer.status && outer.status !== "SUCCESS") || outer.error || outerMeta.timedOut) {
        const err = new Error(
          outer.error ||
            (outerMeta.timedOut
              ? `triage timed out${outerMeta.stopReason ? ` (${outerMeta.stopReason})` : ""}`
              : `triage status=${outer.status}`),
        );
        err.timedOut = outerMeta.timedOut;
        err.stopReason = outerMeta.stopReason;
        throw err;
      }
    }

    const parsed = parseJsonFromLlmText(outer.response);
    if (typeof parsed?.shouldReply !== "boolean") {
      throw new Error(`Invalid triage decision: ${JSON.stringify(parsed)}`);
    }
    return {
      scope: message.chatType === "dm" ? "dm" : mrOnly ? "group_mr" : "pinned_group",
      shouldReply: parsed.shouldReply,
      reason: String(parsed.reason || (parsed.shouldReply ? "快速模型判定需回复" : "快速模型判定无需回复")).trim(),
      model: effectiveModel,
      elapsedMs: Date.now() - startedAt,
      warmHit,
    };
  }

  async triageBotMessage(
    message,
    { sessionTitle = "", recentMessages = [], activeCollabChats = [], owner = {}, criteria, groupOnlyMrReview = false, pluginHost = null, timeoutMs } = {},
  ) {
    const startedAt = Date.now();
    const effectiveModel = this._getEffectiveBotTriageModel();
    const effectiveTimeoutMs = Number(timeoutMs ?? this.botMessageTriage.processTimeoutMs ?? 30000);
    const effectiveHost = pluginHost || this.pluginHost;
    const effectiveOwner = Object.keys(owner || {}).length > 0 ? owner : this.account || this.config?.account || {};

    for (const provider of getTriageProviders(effectiveHost)) {
      if (typeof provider?.shouldFastSkip === "function") {
        try {
          if (provider.shouldFastSkip(message, { config: this.config, owner: effectiveOwner, scope: "bot" })) {
            return {
              scope: "bot",
              shouldAccept: false,
              shouldReply: false,
              collabAction: "none",
              targetChatId: "",
              title: "",
              taskSummary: "",
              repoName: "",
              reason: "fast-skipped by triage provider",
              model: "plugin-fast-skip",
              elapsedMs: Date.now() - startedAt,
              warmHit: false,
            };
          }
        } catch {
          // Ignore faulty plugin hook
        }
      }
    }

    const prompt = buildBotMessageTriagePrompt(message, {
      sessionTitle,
      recentMessages,
      activeCollabChats,
      owner: effectiveOwner,
      criteria: criteria ?? this.botMessageTriage.criteria,
      groupOnlyMrReview,
    });

    let outer;
    let warmHit = false;
    if (this.pool) {
      const res = await this.pool.runBotTriageTurn(prompt, effectiveTimeoutMs);
      outer = res.result;
      warmHit = Boolean(res.warmHit);
    } else {
      const args = ["-p", prompt, "--output-format", "json", ...this._buildSharedBotTriageFlags()];
      const res = await this.execAgy(args, {
        agyBin: this.agyBin,
        cwd: this.routing.routerCwd,
        timeoutMs: effectiveTimeoutMs,
      });
      outer = parseAgyJsonOutput(res.stdout);
      if (this.routing.cleanupRouterConversations && outer?.conversation_id) {
        this._cleanupConversationAsync(outer.conversation_id);
      }
      const outerMeta = extractAgyResultMeta(outer);
      if ((outer.status && outer.status !== "SUCCESS") || outer.error || outerMeta.timedOut) {
        const err = new Error(
          outer.error ||
            (outerMeta.timedOut
              ? `bot triage timed out${outerMeta.stopReason ? ` (${outerMeta.stopReason})` : ""}`
              : `bot triage status=${outer.status}`),
        );
        err.timedOut = outerMeta.timedOut;
        err.stopReason = outerMeta.stopReason;
        throw err;
      }
    }

    const parsed = parseJsonFromLlmText(outer.response);
    if (typeof parsed?.shouldAccept !== "boolean") {
      throw new Error(`Invalid bot triage decision: ${JSON.stringify(parsed)}`);
    }

    const activeIdSet = new Set((activeCollabChats || []).map((c) => String(c?.id || "").trim()).filter(Boolean));
    let collabAction = String(parsed.collabAction || "").trim().toLowerCase();
    let targetChatId = String(parsed.targetChatId || "").trim();

    if (!parsed.shouldAccept) {
      collabAction = "none";
      targetChatId = "";
    } else if (collabAction === "reuse" && targetChatId && activeIdSet.has(targetChatId)) {
      collabAction = "reuse";
    } else if (collabAction === "reuse" && targetChatId && !activeIdSet.has(targetChatId)) {
      // Invalid or stale targetChatId -> fall back cleanly to creating a new collab chat
      collabAction = "new";
      targetChatId = "";
    } else {
      collabAction = "new";
      targetChatId = "";
    }

    return {
      scope: "bot",
      shouldAccept: parsed.shouldAccept,
      shouldReply: parsed.shouldAccept,
      collabAction,
      targetChatId,
      title: String(parsed.title || "").trim(),
      taskSummary: String(parsed.taskSummary || "").trim(),
      repoName: String(parsed.repoName || "").trim(),
      reason: String(
        parsed.reason ||
          (parsed.shouldAccept
            ? collabAction === "reuse"
              ? "快速模型判定适合接收并复用已有协作群"
              : "快速模型判定适合接收并新建协作群"
            : "快速模型判定不适合接收"),
      ).trim(),
      model: effectiveModel,
      elapsedMs: Date.now() - startedAt,
      warmHit,
    };
  }

  async _acquireSlot() {
    if (this._activeCount < this.maxConcurrency) {
      this._activeCount++;
      return;
    }
    await new Promise((resolve) => this._waiters.push(resolve));
    // Slot ownership is transferred directly by _releaseSlot() without decrementing _activeCount,
    // preventing a racing newcomer from stealing the slot before this microtask resumes.
  }

  _releaseSlot() {
    if (this._activeCount > 0 && this._activeCount <= this.maxConcurrency && this._waiters.length > 0) {
      const next = this._waiters.shift();
      if (next) {
        next();
        return;
      }
    }
    this._activeCount = Math.max(0, this._activeCount - 1);
  }

  async _runWithSlot(taskFn) {
    await this._acquireSlot();
    try {
      return await taskFn();
    } finally {
      this._releaseSlot();
    }
  }

  _enqueueOnMap(chainMap, key, taskFn) {
    const chainKey = String(key ?? "");
    const prev = chainMap.get(chainKey) || Promise.resolve();
    const run = prev.catch(() => {}).then(() => taskFn());

    const tracked = run.finally(() => {
      if (chainMap.get(chainKey) === tracked) {
        chainMap.delete(chainKey);
      }
    });
    chainMap.set(chainKey, tracked);
    return tracked;
  }

  enqueue(sessionId, taskFn) {
    return this._enqueueOnMap(this._sessionChains, sessionId, () => this._runWithSlot(taskFn));
  }

  async decideConversation(message, now = Date.now()) {
    const { isExplicitNew, remainder } = parseExplicitNewCommand(message.cleanText || message.text);
    if (isExplicitNew) {
      return {
        action: "new",
        conversationId: null,
        reason: "explicit_new_command",
        topicSummary: "",
        effectiveText: remainder,
        resetOnly: !remainder,
      };
    }

    // L1: Exact thread match via quoted message IDs (0ms, bypasses turn cap)
    const quotedIds = (message.quotes || []).flatMap((q) => q.ids || []);
    if (quotedIds.length > 0) {
      const quotedMatch = this.store.findByQuotedMsgIds(message.sessionId, quotedIds);
      if (quotedMatch) {
        return {
          action: "reuse",
          conversationId: quotedMatch.conversationId,
          reason: "quoted_message_match",
          topicSummary: quotedMatch.topicSummary || "",
          effectiveText: message.cleanText || message.text,
          resetOnly: false,
        };
      }
    }

    const candidates = this.store.getActiveCandidates(message.sessionId, {
      now,
      idleTimeoutMs: this.routing.idleTimeoutMs,
      maxCandidates: this.routing.maxCandidates,
      maxTurnsPerConversation: this.routing.maxTurnsPerConversation,
    });

    if (candidates.length === 0) {
      return {
        action: "new",
        conversationId: null,
        reason: "no_active_candidates",
        topicSummary: "",
        effectiveText: message.cleanText || message.text,
        resetOnly: false,
      };
    }

    if (this.routing.mode === "always-new") {
      return {
        action: "new",
        conversationId: null,
        reason: "policy_always_new",
        topicSummary: "",
        effectiveText: message.cleanText || message.text,
        resetOnly: false,
      };
    }

    if (this.routing.mode === "always-reuse") {
      return {
        action: "reuse",
        conversationId: candidates[0].conversationId,
        reason: "policy_always_reuse",
        topicSummary: candidates[0].topicSummary || "",
        effectiveText: message.cleanText || message.text,
        resetOnly: false,
      };
    }

    if (this.routing.quickContinueSeconds > 0) {
      const latest = candidates[0];
      const deltaMs = now - (latest.lastActiveAt || 0);
      const lastUserTurn = findLastUserTurn(latest.recentTurns);
      if (
        deltaMs <= this.routing.quickContinueSeconds * 1000 &&
        (!lastUserTurn || !lastUserTurn.sender || lastUserTurn.sender === message.senderName)
      ) {
        return {
          action: "reuse",
          conversationId: latest.conversationId,
          reason: "quick_continue_window",
          topicSummary: latest.topicSummary || "",
          effectiveText: message.cleanText || message.text,
          resetOnly: false,
        };
      }
    }

    // L2: Zero-latency local semantic heuristic for high-confidence follow-ups & unrelated topics
    if (this.routing.fastHeuristic) {
      const fast = fastHeuristicRoute(message, candidates, {
        now,
        followupWindowMs: this.routing.followupWindowMs,
      });
      if (fast) {
        return {
          ...fast,
          effectiveText: message.cleanText || message.text,
          resetOnly: false,
        };
      }
    }

    // L3: LLM semantic router for genuinely ambiguous / multi-candidate cases
    const routerPrompt = buildRouterPrompt(message, candidates, now);
    try {
      let outer;
      if (this.pool) {
        const { result } = await this.pool.runRouterTurn(routerPrompt, this.routing.routerProcessTimeoutMs);
        outer = result;
      } else {
        const routerArgs = ["-p", routerPrompt, "--output-format", "json", ...this._buildSharedRouterFlags()];
        const res = await this.execAgy(routerArgs, {
          agyBin: this.agyBin,
          cwd: this.routing.routerCwd,
          timeoutMs: this.routing.routerProcessTimeoutMs,
        });
        outer = parseAgyJsonOutput(res.stdout);
        if (this.routing.cleanupRouterConversations && outer?.conversation_id) {
          this._cleanupConversationAsync(outer.conversation_id);
        }
        const outerMeta = extractAgyResultMeta(outer);
        if ((outer.status && outer.status !== "SUCCESS") || outer.error || outerMeta.timedOut) {
          const err = new Error(
            outer.error ||
              (outerMeta.timedOut
                ? `router timed out${outerMeta.stopReason ? ` (${outerMeta.stopReason})` : ""}`
                : `router status=${outer.status}`),
          );
          err.timedOut = outerMeta.timedOut;
          err.stopReason = outerMeta.stopReason;
          throw err;
        }
      }

      const decision = parseJsonFromLlmText(outer.response);
      const validIds = new Set(candidates.map((c) => c.conversationId));
      if (decision?.action === "reuse" && decision.conversationId && validIds.has(decision.conversationId)) {
        return {
          action: "reuse",
          conversationId: decision.conversationId,
          reason: `llm_router:${decision.reason || "related"}`,
          topicSummary: decision.topicSummary || "",
          effectiveText: message.cleanText || message.text,
          resetOnly: false,
        };
      }
      if (decision?.action === "new") {
        return {
          action: "new",
          conversationId: null,
          reason: `llm_router:${decision.reason || "new_topic"}`,
          topicSummary: decision.topicSummary || "",
          effectiveText: message.cleanText || message.text,
          resetOnly: false,
        };
      }
      throw new Error(`Invalid router decision: ${JSON.stringify(decision)}`);
    } catch (err) {
      this.logger.warn?.(`[agent-runner] router failed (${err.message}), fallback=${this.routing.fallbackAction}`);
      if (this.routing.fallbackAction === "reuse_latest") {
        return {
          action: "reuse",
          conversationId: candidates[0].conversationId,
          reason: `router_fallback_reuse:${err.message}`,
          topicSummary: candidates[0].topicSummary || "",
          effectiveText: message.cleanText || message.text,
          resetOnly: false,
        };
      }
      return {
        action: "new",
        conversationId: null,
        reason: `router_fallback_new:${err.message}`,
        topicSummary: "",
        effectiveText: message.cleanText || message.text,
        resetOnly: false,
      };
    }
  }

  _cleanupConversationAsync(conversationId) {
    this.execAgy(["conversations", "clean", "--yes", String(conversationId)], {
      agyBin: this.agyBin,
      cwd: this.cwd,
      timeoutMs: 15000,
    }).catch(() => {});
  }

  async _invokeMainAgy(message, { resumeConversationId, onProgress = null }) {
    let memoryPromptText = "";
    if (!resumeConversationId && this.memoryStore && this.memoryConfig?.enabled && this.memoryConfig?.injectIntoAutoReply) {
      try {
        const retrieved = retrieveMemories(this.memoryStore, {
          query: message.cleanText || message.text || "",
          scopeFilter: "global",
          kinds: ["preference", "workflow"],
          maxItems: 3,
          maxWorkflowIndex: 0,
          maxChars: Number(this.memoryConfig.autoReplyMaxChars || 1000),
          mode: "autoreply",
        });
        if (retrieved.promptText) {
          memoryPromptText = retrieved.promptText;
          this.memoryStore.recordHits(retrieved.injectedIds);
        }
      } catch (err) {
        this.logger?.warn?.(`[agent-runner] memory retrieval failed: ${err.message}`);
      }
    }

    const effectiveSystemPrompt =
      typeof message?.systemPromptOverride === "string" && message.systemPromptOverride.trim()
        ? message.systemPromptOverride
        : this.systemPrompt;

    const prompt = buildAgentPrompt(message, {
      isNewConversation: !resumeConversationId,
      systemPrompt: effectiveSystemPrompt,
      includeRawJson: this.includeRawJsonInPrompt,
      memoryPromptText,
    });

    if (
      this.useSessionPoolManager &&
      this.sessionPoolManager &&
      typeof this.sessionPoolManager.acquire === "function"
    ) {
      const profile = this._buildMainPoolProfile();
      const { session, hitType, acquireMs, profileKey } = await this.sessionPoolManager.acquire({
        provider: this.provider,
        profile,
        resumeConversationId: resumeConversationId || "",
        sessionFactory: (opts) => this._createMainAgySession(opts),
      });
      try {
        const result = await session.sendTurn(prompt, this.processTimeoutMs, {
          onProgress,
          idleTimeoutMs: this.idleTimeoutMs,
        });
        const cid = String(result.conversation_id || session.conversationId || resumeConversationId || "");
        this.sessionPoolManager.release(session, {
          conversationId: cid,
          profileKey,
          reusable: Boolean(cid && session.alive),
        });
        return {
          ...result,
          _warmHit: hitType !== "cold",
          _hitType: hitType,
          _acquireMs: acquireMs,
        };
      } catch (err) {
        this.sessionPoolManager.release(session, {
          conversationId: resumeConversationId || session.conversationId || "",
          profileKey,
          reusable: false,
        });
        throw err;
      }
    }

    if (this.pool) {
      const { result, warmHit } = await this.pool.runMainTurn({
        prompt,
        resumeConversationId,
        timeoutMs: this.processTimeoutMs,
        idleTimeoutMs: this.idleTimeoutMs,
        onProgress,
      });
      return { ...result, _warmHit: warmHit };
    }

    const args = ["-p", prompt, "--output-format", "json", ...this._buildSharedMainFlags()];
    if (resumeConversationId) args.push("--resume", resumeConversationId);
    const res = await this.execAgy(args, {
      agyBin: this.agyBin,
      cwd: this.cwd,
      timeoutMs: this.processTimeoutMs,
    });
    const parsed = parseAgyJsonOutput(res.stdout);
    const parsedMeta = extractAgyResultMeta(parsed);
    if ((parsed.status && parsed.status !== "SUCCESS") || parsed.error || parsedMeta.timedOut) {
      const err = new Error(
        parsed.error ||
          (parsedMeta.timedOut
            ? `agy timed out${parsedMeta.stopReason ? ` (${parsedMeta.stopReason})` : ""}`
            : `agy failed with status=${parsed.status} (code=${res.code})`),
      );
      err.timedOut = parsedMeta.timedOut;
      err.stopReason = parsedMeta.stopReason;
      throw err;
    }
    return { ...parsed, _warmHit: false };
  }

  async handleMessage(message, { onProgress = null } = {}) {
    const totalStart = Date.now();
    const sessionKey = String(message?.sessionId ?? "");

    // Stage 1: Lightweight per-session routing chain (decideConversation + resetOnly).
    // Releases sessionId immediately after routing so independent topics in the same group run in parallel.
    const routed = await this._enqueueOnMap(this._routeChains, sessionKey, async () => {
      const routeStart = Date.now();
      const decision = await this.decideConversation(message, routeStart);
      const routeMs = Date.now() - routeStart;

      if (decision.resetOnly) {
        const existing = this.store.getActiveCandidates(message.sessionId, {
          idleTimeoutMs: 0,
          maxTurnsPerConversation: 0,
        });
        for (const c of existing) {
          if (!this._conversationChains.has(String(c.conversationId))) {
            this.pool?.dropWarmSession(c.conversationId);
            this.sessionPoolManager?.dropWarmSession?.(c.conversationId);
          }
        }
        this.store.clearSession(message.sessionId);
        return {
          resetResult: {
            replyText: "已重置当前会话上下文，下一条消息将开启新对话。",
            conversationId: null,
            decision,
            skipped: false,
            timing: { routeMs, agentMs: 0, totalMs: Date.now() - totalStart, warmHit: false },
          },
        };
      }

      return { decision, routeMs, resetResult: null };
    });

    if (routed.resetResult) {
      return routed.resetResult;
    }

    const { decision, routeMs } = routed;
    const reuseConversationId =
      decision.action === "reuse" && decision.conversationId ? String(decision.conversationId).trim() : "";

    // Stage 2: Execute main turn.
    // - reuse: serialize per conversationId first, then acquire global concurrency slot (prevents concurrent --resume corruption and avoids holding a slot while waiting on the same conversation).
    // - new: acquire global concurrency slot directly and execute in parallel.
    const executeTurn = () =>
      this._runWithSlot(async () => {
        const effectiveMessage = {
          ...message,
          cleanText: decision.effectiveText,
        };

        const agentStart = Date.now();
        let agyResult;
        let usedResumeId = reuseConversationId || null;
        try {
          agyResult = await this._invokeMainAgy(effectiveMessage, {
            resumeConversationId: usedResumeId,
            onProgress,
          });
        } catch (err) {
          if (usedResumeId && !err?.timedOut) {
            this.logger.warn?.(
              `[agent-runner] resume ${usedResumeId} failed (${err.message}), retrying with a fresh conversation`,
            );
            this.pool?.dropWarmSession(usedResumeId);
            this.sessionPoolManager?.dropWarmSession?.(usedResumeId);
            this.store.removeConversation(message.sessionId, usedResumeId);
            usedResumeId = null;
            agyResult = await this._invokeMainAgy(effectiveMessage, {
              resumeConversationId: null,
              onProgress,
            });
            decision.action = "new";
            decision.reason = `${decision.reason}+resume_retry_new`;
          } else {
            if (usedResumeId && err?.timedOut) {
              this.logger.warn?.(
                `[agent-runner] resume ${usedResumeId} timed out (${err.message}), skipping fresh-conversation retry`,
              );
              this.pool?.dropWarmSession(usedResumeId);
              this.sessionPoolManager?.dropWarmSession?.(usedResumeId);
            }
            throw err;
          }
        }
        const agentMs = Date.now() - agentStart;

        const replyText = String(agyResult.response ?? "").trim();
        const conversationId = String(agyResult.conversation_id || usedResumeId || "");
        const skipped = !replyText || replyText === "[NO_REPLY]" || replyText === "NO_REPLY";

        if (conversationId) {
          this.store.recordTurn({
            sessionId: message.sessionId,
            conversationId,
            topicSummary: decision.topicSummary,
            senderName: message.senderName,
            userText: effectiveMessage.cleanText,
            assistantText: skipped ? "" : replyText,
            incomingMsgIds: message.allIds || [],
            now: Date.now(),
          });
        }

        return {
          replyText: skipped ? "" : replyText,
          conversationId,
          decision,
          skipped,
          workLog: Array.isArray(agyResult.workLog) ? agyResult.workLog : [],
          usage: agyResult.usage,
          durationSeconds: agyResult.duration_seconds,
          timing: {
            routeMs,
            agentMs,
            totalMs: Date.now() - totalStart,
            warmHit: Boolean(agyResult._warmHit),
            ...(agyResult._hitType ? { hitType: agyResult._hitType } : {}),
            ...(agyResult._acquireMs !== undefined ? { acquireMs: agyResult._acquireMs } : {}),
          },
        };
      });

    if (reuseConversationId) {
      return this._enqueueOnMap(this._conversationChains, reuseConversationId, executeTurn);
    }

    return executeTurn();
  }

  attachReplyMsgIds(sessionId, conversationId, outgoingMsgIds, now = Date.now()) {
    this.store.attachOutgoingMsgIds(sessionId, conversationId, outgoingMsgIds, now);
  }

  recordHumanMessage(params) {
    this.store.recordHumanMessage(params);
  }

  hasConversationHistory(sessionId) { return this.store.hasConversationHistory(sessionId); }
  getSessionTitle(sessionId) { return this.store.getSessionTitle(sessionId); }
  setSessionTitle(sessionId, title) { return this.store.setSessionTitle(sessionId, title); }

  inspectReplyTarget(sessionId, params) {
    return this.store.inspectReplyTarget(sessionId, params);
  }

  getStatus() {
    return {
      model: this.model || "(agy default)",
      routerModel: this.routing.routerModel,
      routingMode: this.routing.mode,
      fastHeuristic: this.routing.fastHeuristic,
      maxTurnsPerConversation: this.routing.maxTurnsPerConversation,
      activeTurns: this._activeCount,
      maxConcurrency: this.maxConcurrency,
      pool: this.pool
        ? this.pool.getStatus()
        : {
            enabled: false,
            enableStandby: false,
            standbyAlive: false,
            standbyReady: false,
            warmCount: 0,
            maxWarmSessions: 0,
            warmConversations: [],
            routerAlive: false,
            routerReady: false,
            routerTurns: 0,
          },
      sessionPool:
        this.sessionPoolManager && typeof this.sessionPoolManager.getStats === "function"
          ? this.sessionPoolManager.getStats()
          : null,
    };
  }

  getThreadsSnapshot() {
    return this.store.getSnapshot();
  }

  clearHumanCooldown(sessionId) {
    return this.store.clearHumanCooldown(sessionId);
  }

  removeThread(sessionId, conversationId) {
    this.pool?.dropWarmSession(conversationId);
    this.sessionPoolManager?.dropWarmSession?.(conversationId);
    this.store.removeConversation(sessionId, conversationId);
  }

  clearSessionThreads(sessionId) {
    const bucket = this.store.state.sessions?.[sessionId];
    for (const c of bucket?.conversations || []) {
      this.pool?.dropWarmSession(c.conversationId);
      this.sessionPoolManager?.dropWarmSession?.(c.conversationId);
    }
    this.store.clearSession(sessionId);
  }
}
