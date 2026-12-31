/**
 * Asynchronous cleanup manager for underlying `agy` CLI conversation records.
 *
 * Triggered strictly on chat deletion or member removal (never on archive).
 * Enforces provider/engine isolation, pre-delete cold-stub reading, ENOENT vs
 * corrupt/IO-error handling, session exit ordering, cross-chat and shared
 * SessionPoolManager reference protection, single-flight dedup, bounded
 * concurrency, workspace envVars propagation (minus protected keys), and CLI
 * argument safety.
 */

import fs from "node:fs";
import os from "node:os";
import { execAgyCli } from "../agent-runner.mjs";
import { DEFAULT_PROVIDER_ID, resolveCanonicalProviderBin } from "../provider-adapter.mjs";
import { cleanupAgyBrainDir, createBrainCleanupStats, shouldEnableBrainCleanup } from "./agy-brain-cleanup.mjs";

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_EXIT_WAIT_MS = 2_500;
const MAX_CONV_ID_LENGTH = 256;
const MAX_CLEANED_CACHE_SIZE = 512;
const INVALID_CONV_ID_CHARS_RE = /[\s\x00-\x1f\x7f/\\]/;

const normalizeProvider = (raw) => String(raw || "").trim().toLowerCase() || DEFAULT_PROVIDER_ID;

export function normalizeAgyConversationId(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  const clean = String(raw).trim();
  if (!clean || clean.length > MAX_CONV_ID_LENGTH || clean.startsWith("-") || INVALID_CONV_ID_CHARS_RE.test(clean)) return "";
  return clean;
}

export function isAgyProviderMember(member) {
  return Boolean(member && typeof member === "object" && member.engine === "agy" && normalizeProvider(member.provider) === DEFAULT_PROVIDER_ID);
}

function addRaw(target, value) {
  if (value !== undefined && value !== null && String(value).trim() !== "") target.add(String(value));
}

function isLiveAgySession(s, excluded, provOverride = "") {
  if (!s || typeof s !== "object" || excluded?.has(s) || s.alive === false || s._closedByCaller === true) return false;
  const prov = provOverride || s.provider;
  return !prov || normalizeProvider(prov) === DEFAULT_PROVIDER_ID;
}

function extractSafeWorkspaceEnv(manager, chat, isProtectedKey) {
  const envVars = typeof isProtectedKey === "function" ? manager._resolveChatWorkspace?.(chat)?.envVars : null;
  if (!envVars || typeof envVars !== "object") return undefined;
  const out = {};
  for (const [k, v] of Object.entries(envVars)) {
    const key = String(k || "").trim();
    if (key && !isProtectedKey(key) && v !== undefined && v !== null && (key !== "HOME" || String(v).trim())) out[key] = String(v);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function readColdChatFileState(chatStore, id) {
  try {
    const diskChat = chatStore?.readChatFile?.(id) || null;
    if (diskChat) return { status: "ok", chat: diskChat };
  } catch (err) {
    return err?.code === "ENOENT"
      ? { status: "missing", chat: null }
      : { status: "error", chat: null, reason: err?.message || String(err) };
  }
  if (typeof chatStore?.getChatFilePath !== "function") {
    return { status: "error", chat: null, reason: "readChatFile returned null" };
  }
  const candidates = [];
  try {
    const primary = chatStore.getChatFilePath(id);
    if (primary) candidates.push(primary);
    const alt = chatStore._resolveFallbackChatPath?.(id)?.filePath;
    if (alt && !candidates.includes(alt)) candidates.push(alt);
  } catch (err) {
    return { status: "error", chat: null, reason: err?.message || String(err) };
  }
  for (const filePath of candidates) {
    try {
      fs.statSync(filePath);
      return { status: "error", chat: null, reason: "corrupt or invalid chat file" };
    } catch (err) {
      if (err?.code !== "ENOENT") return { status: "error", chat: null, reason: err?.message || String(err) };
    }
  }
  return { status: "missing", chat: null };
}

// Safety asymmetry: reference checks (includeUnmatchedInFlight=true) include untagged orphan
// inFlight entries to prevent false deletion; deletion checks only include unmatched entries
// when explicitly tagged as agy so non-agy ids are never sent to `agy conversations clean`.
function collectChatRawIds(chat, { includeUnmatchedInFlight = false } = {}) {
  const rawIds = new Set();
  if (!chat || typeof chat !== "object") return rawIds;
  const membersById = new Map();
  for (const m of Array.isArray(chat.members) ? chat.members : []) {
    if (!m || typeof m !== "object") continue;
    if (m.id) membersById.set(m.id, m);
    if (isAgyProviderMember(m)) addRaw(rawIds, m.conversationId);
  }
  const inFlight = chat.checkpoint?.inFlight;
  if (inFlight && typeof inFlight === "object" && !Array.isArray(inFlight)) {
    for (const [mid, item] of Object.entries(inFlight)) {
      if (!item || typeof item !== "object") continue;
      const member = membersById.get(item.memberId || mid) || membersById.get(mid) || null;
      if (member) {
        if (!isAgyProviderMember(member)) continue;
      } else if (includeUnmatchedInFlight) {
        if ((item.engine && item.engine !== "agy") || (item.provider && normalizeProvider(item.provider) !== DEFAULT_PROVIDER_ID)) continue;
      } else if (item.engine !== "agy" || (item.provider && normalizeProvider(item.provider) !== DEFAULT_PROVIDER_ID)) {
        continue;
      }
      addRaw(rawIds, item.conversationId);
    }
  }
  return rawIds;
}

export function collectChatAgyConversationIds(chat, opts = {}) {
  const ids = new Set();
  for (const raw of collectChatRawIds(chat, opts)) {
    const clean = normalizeAgyConversationId(raw);
    if (clean) ids.add(clean);
  }
  return ids;
}

function waitWithTimeout(promise, waitMs) {
  const capMs = Math.max(0, Number(waitMs) || 0);
  if (capMs <= 0) return Promise.resolve(promise).catch(() => {});
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, capMs);
    timer.unref?.();
    Promise.resolve(promise).then(finish, finish);
  });
}

export async function waitForSessionExit(session, { immediate = true, waitMs = DEFAULT_EXIT_WAIT_MS } = {}) {
  if (!session || typeof session !== "object") return;
  try {
    if (typeof session.closeAndWait === "function") {
      await waitWithTimeout(session.closeAndWait({ immediate, waitMs }), waitMs + 250);
      return;
    }
  } catch { /* fall through to close + _exitPromise */ }
  if (session.alive !== false && !session._closedByCaller) {
    try { session.close?.({ immediate }); } catch {}
  }
  if (session._exitPromise && typeof session._exitPromise.then === "function") {
    await waitWithTimeout(session._exitPromise, waitMs);
  }
}

export class AgyConversationCleaner {
  constructor({
    enabled = true, execAgy = execAgyCli, resolveBin = () => "agy", resolveEnv = null,
    isConversationReferenced = null, checkInternalReference = null, dropWarmForCid = null,
    concurrency = DEFAULT_CONCURRENCY, timeoutMs = DEFAULT_TIMEOUT_MS,
    exitWaitMs = DEFAULT_EXIT_WAIT_MS, cwd = os.tmpdir(), logger = console,
    agyHomeDir = undefined, cleanupBrainDir = undefined,
  } = {}) {
    this.enabled = enabled !== false;
    this.execAgy = typeof execAgy === "function" ? execAgy : execAgyCli;
    this.agyHomeDir = agyHomeDir;
    this.cleanupBrainDir = shouldEnableBrainCleanup({ cleanupBrainDir, agyHomeDir, isCustomExecAgy: this.execAgy !== execAgyCli });
    this.resolveBin = typeof resolveBin === "function" ? resolveBin : () => "agy";
    this.resolveEnv = typeof resolveEnv === "function" ? resolveEnv : null;
    this.externalIsReferenced = typeof isConversationReferenced === "function" ? isConversationReferenced : null;
    this.checkInternalReference = typeof checkInternalReference === "function" ? checkInternalReference : null;
    this.dropWarmForCid = typeof dropWarmForCid === "function" ? dropWarmForCid : null;
    this.concurrency = Math.max(1, Math.floor(Number(concurrency) || DEFAULT_CONCURRENCY));
    this.timeoutMs = Math.max(1, Math.floor(Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    this.exitWaitMs = Math.max(0, Math.floor(Number(exitWaitMs) || DEFAULT_EXIT_WAIT_MS));
    this.cwd = String(cwd || os.tmpdir());
    this.logger = logger || console;
    this._pending = [];
    this._queuedByCid = new Map();
    this._inFlight = new Set();
    this._cleanedIds = new Set();
    this._activeCount = 0;
    this._idleWaiters = [];
    this._stats = { cleaned: 0, skippedReferenced: 0, skippedInvalid: 0, deduped: 0, failed: 0, ...createBrainCleanupStats() };
  }

  _rememberCleaned(cid) {
    if (this._cleanedIds.has(cid)) return;
    if (this._cleanedIds.size >= MAX_CLEANED_CACHE_SIZE) {
      const oldest = this._cleanedIds.values().next().value;
      if (oldest !== undefined) this._cleanedIds.delete(oldest);
    }
    this._cleanedIds.add(cid);
  }

  _resolveIdleIfDone() {
    if (this._pending.length > 0 || this._activeCount > 0) return;
    for (const resolve of this._idleWaiters.splice(0)) resolve();
  }

  schedule(rawConversationIds, { waitSessions = [], deferredWarmDropIds = null, env = undefined, reason = "" } = {}) {
    if (!this.enabled) return 0;
    const list = Array.isArray(rawConversationIds) || rawConversationIds instanceof Set ? [...rawConversationIds] : [rawConversationIds];
    const validSessions = (Array.isArray(waitSessions) ? waitSessions : [waitSessions]).filter((s) => s && typeof s === "object");
    let queued = 0;
    const seen = new Set();
    for (const raw of list) {
      const cid = normalizeAgyConversationId(raw);
      if (!cid) {
        if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
          this._stats.skippedInvalid += 1;
          this.logger?.warn?.(`[collab] skipped invalid agy conversationId for cleanup: ${String(raw).slice(0, 64)}`);
        }
        continue;
      }
      if (seen.has(cid) || this._cleanedIds.has(cid) || this._inFlight.has(cid)) {
        this._stats.deduped += 1;
        continue;
      }
      seen.add(cid);
      const deferWarm = Boolean(deferredWarmDropIds?.has?.(cid));
      const existing = this._queuedByCid.get(cid);
      if (existing) {
        for (const s of validSessions) existing.waitSessions.add(s);
        if (deferWarm) existing.deferredWarmDrop = true;
        if (!existing.env && env) existing.env = env;
        this._stats.deduped += 1;
        continue;
      }
      const item = { cid, waitSessions: new Set(validSessions), deferredWarmDrop: deferWarm, env, reason: String(reason || "") };
      this._pending.push(item);
      this._queuedByCid.set(cid, item);
      queued += 1;
    }
    this._pump();
    return queued;
  }

  _pump() {
    while (this._activeCount < this.concurrency && this._pending.length > 0) {
      const item = this._pending.shift();
      this._queuedByCid.delete(item.cid);
      this._activeCount += 1;
      this._inFlight.add(item.cid);
      void this._runItem(item);
    }
    this._resolveIdleIfDone();
  }

  async _isReferenced(cid, excludedSessions, { includeWarm = true } = {}) {
    if (this.checkInternalReference && (await this.checkInternalReference(cid, excludedSessions, { includeWarm }))) return true;
    if (!this.externalIsReferenced) return false;
    try {
      if (await this.externalIsReferenced(cid)) return true;
    } catch (err) {
      this.logger?.warn?.(`[collab] isConversationReferenced failed for ${cid}; skipping cleanup: ${err?.message || err}`);
      return true;
    }
    return Boolean(this.checkInternalReference && this.checkInternalReference(cid, excludedSessions, { includeWarm }));
  }

  async _runItem({ cid, waitSessions, deferredWarmDrop, env }) {
    try {
      if (waitSessions.size > 0) {
        await Promise.allSettled([...waitSessions].map((s) => waitForSessionExit(s, { immediate: true, waitMs: this.exitWaitMs })));
      }
      const needsWarmDrop = Boolean(deferredWarmDrop && this.dropWarmForCid);
      if (await this._isReferenced(cid, waitSessions, { includeWarm: !needsWarmDrop })) {
        this._stats.skippedReferenced += 1;
        return;
      }
      if (needsWarmDrop) {
        const dropped = this.dropWarmForCid(cid) || [];
        if (dropped.length > 0) {
          await Promise.allSettled(dropped.map((s) => waitForSessionExit(s, { immediate: true, waitMs: this.exitWaitMs })));
          if (this.checkInternalReference?.(cid, waitSessions, { includeWarm: true })) return void (this._stats.skippedReferenced += 1);
        }
      }
      const effectiveEnv = env || (this.resolveEnv ? this.resolveEnv() : undefined);
      const result = await this.execAgy(["conversations", "clean", "--yes", cid], {
        agyBin: this.resolveBin(effectiveEnv) || "agy",
        cwd: this.cwd,
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
        timeoutMs: this.timeoutMs,
      });
      if (result?.code !== 0 || result?.signal) {
        this._stats.failed += 1;
        const detail = String(result?.stderr || result?.stdout || "").trim().slice(0, 240);
        this.logger?.warn?.(`[collab] agy conversations clean failed for ${cid} (code=${result?.code ?? "unknown"}${result?.signal ? `, signal=${result.signal}` : ""})${detail ? `: ${detail}` : ""}`);
        return;
      }
      const brainRes = await cleanupAgyBrainDir({
        cid, enabled: this.cleanupBrainDir, agyHomeDir: this.agyHomeDir, env: effectiveEnv,
        isReferenced: () => this._isReferenced(cid, waitSessions, { includeWarm: true }), logger: this.logger,
      });
      if (brainRes.statKey) this._stats[brainRes.statKey] += 1;
      if (!["skipped_pb_exists", "skipped_referenced", "failed"].includes(brainRes.status)) this._rememberCleaned(cid);
      this._stats.cleaned += 1;
    } catch (err) {
      this._stats.failed += 1;
      this.logger?.warn?.(`[collab] agy conversations clean error for ${cid}: ${err?.message || err}`);
    } finally {
      this._inFlight.delete(cid);
      this._activeCount = Math.max(0, this._activeCount - 1);
      this._pump();
    }
  }

  flush() {
    if (this._pending.length === 0 && this._activeCount === 0) return Promise.resolve();
    return new Promise((resolve) => this._idleWaiters.push(resolve));
  }

  waitForIdle() { return this.flush(); }

  getStats() {
    return { enabled: this.enabled, pending: this._pending.length, inFlight: this._inFlight.size, active: this._activeCount, concurrency: this.concurrency, ...this._stats };
  }
}

export function createAgyConversationCleaner(manager, options = {}) {
  const hasCustomExecAgy = typeof options.execAgy === "function";
  const enabled =
    options.cleanupAgyConversations === false ? false
      : options.cleanupAgyConversations === true ? true
        : hasCustomExecAgy || typeof options.sessionFactory !== "function";
  const isProtectedEnvKey = typeof options.isProtectedEnvKey === "function" ? options.isProtectedEnvKey : null;
  const coldChatCache = new Map(); // chatId -> { sig, ids: Set<string> }

  const getColdChatIds = (chat) => {
    const id = String(chat?.id || "").trim();
    if (!id) return new Set();
    const sig = `${chat.updatedAt ?? ""}:${chat.fileName ?? ""}`;
    const cached = coldChatCache.get(id);
    if (cached && cached.sig === sig) return cached.ids;
    const fileState = readColdChatFileState(manager.chatStore, id);
    if (fileState.status === "ok") {
      const ids = collectChatAgyConversationIds(fileState.chat, { includeUnmatchedInFlight: true });
      coldChatCache.set(id, { sig, ids });
      return ids;
    }
    if (fileState.status === "missing") {
      const empty = new Set();
      coldChatCache.set(id, { sig, ids: empty });
      manager.logger?.warn?.(`[collab] cold chat ${id} file missing during agy reference check; treating as empty`);
      return empty;
    }
    manager.logger?.warn?.(`[collab] failed to inspect cold chat ${id} for agy reference check; skipping cleanup: ${fileState.reason}`);
    return null;
  };

  const checkInternalReference = (cid, excluded, { includeWarm = true } = {}) => {
    const liveColdIds = new Set();
    for (const c of Array.isArray(manager.state?.chats) ? manager.state.chats : []) {
      if (!c) continue;
      if (c._lazyStub || !Array.isArray(c.members)) {
        if (c.id) liveColdIds.add(c.id);
        const coldIds = getColdChatIds(c);
        if (coldIds === null || coldIds.has(cid)) return true; // Fail closed on corrupt/IO error
        continue;
      }
      if (collectChatAgyConversationIds(c, { includeUnmatchedInFlight: true }).has(cid)) return true;
    }
    for (const cachedId of coldChatCache.keys()) if (!liveColdIds.has(cachedId)) coldChatCache.delete(cachedId);
    for (const s of manager._sessions?.values?.() || []) {
      if (isLiveAgySession(s, excluded) && normalizeAgyConversationId(s.conversationId) === cid) return true;
    }
    const pool = manager.sessionPoolManager;
    if (!pool) return false;
    for (const s of pool._checkedOut || []) {
      const meta = pool._sessionMeta?.get?.(s);
      if (isLiveAgySession(s, excluded, meta?.provider) &&
          (normalizeAgyConversationId(s.conversationId) === cid || normalizeAgyConversationId(meta?.conversationId) === cid)) return true;
    }
    if (includeWarm) {
      for (const e of pool._warmPool?.values?.() || []) {
        if (isLiveAgySession(e?.session, excluded, e?.provider) &&
            normalizeAgyConversationId(e.conversationId || e.session.conversationId) === cid) return true;
      }
    }
    return false;
  };

  const dropWarmForCid = (cid, onDropped = null) => {
    const pool = manager.sessionPoolManager;
    if (!cid || typeof pool?.dropWarmSession !== "function") return [];
    const dropped = [];
    try {
      pool.dropWarmSession(cid, {
        provider: DEFAULT_PROVIDER_ID, immediate: true,
        onDropped: (ws) => { if (ws) { dropped.push(ws); onDropped?.(ws); } },
      });
    } catch {}
    return dropped;
  };

  const cleaner = new AgyConversationCleaner({
    enabled,
    execAgy: hasCustomExecAgy ? options.execAgy : execAgyCli,
    resolveBin: (env) => {
      const rawAgyBin = manager._resolveProviderRuntimeOverrides?.(DEFAULT_PROVIDER_ID)?.bin || manager._config?.agyBin || "agy";
      return resolveCanonicalProviderBin(DEFAULT_PROVIDER_ID, { bin: rawAgyBin, ...(env ? { env } : {}) });
    },
    isConversationReferenced: options.isConversationReferenced || null,
    checkInternalReference,
    dropWarmForCid, agyHomeDir: options.agyHomeDir, cleanupBrainDir: options.cleanupBrainDir,
    logger: manager.logger,
    cwd: os.tmpdir(),
  });

  const dropUnreferencedWarmSessions = (snapshot) => {
    const deferredWarmDropIds = new Set();
    const exclude = new Set(snapshot.waitSessions);
    const seen = new Set();
    for (const raw of snapshot.rawIds) {
      const cid = normalizeAgyConversationId(raw);
      if (!cid || seen.has(cid)) continue;
      seen.add(cid);
      if (checkInternalReference(cid, exclude, { includeWarm: false })) continue;
      if (cleaner.externalIsReferenced) { deferredWarmDropIds.add(cid); continue; }
      dropWarmForCid(cid, (ws) => {
        if (!snapshot.waitSessions.includes(ws)) snapshot.waitSessions.push(ws);
        if (!snapshot.agySessionRefs.includes(ws)) snapshot.agySessionRefs.push(ws);
        exclude.add(ws);
      });
    }
    return deferredWarmDropIds;
  };

  cleaner.snapshotChatForDelete = (chat) => {
    const rawIds = new Set(), waitSessions = [], agySessionRefs = [];
    if (!chat || typeof chat !== "object") return { rawIds, waitSessions, agySessionRefs, env: undefined };
    const isCold = chat._lazyStub || !Array.isArray(chat.members);
    const sourceChat = isCold ? (readColdChatFileState(manager.chatStore, chat.id).chat || chat) : chat;
    const env = extractSafeWorkspaceEnv(manager, sourceChat, isProtectedEnvKey);
    for (const raw of collectChatRawIds(sourceChat)) rawIds.add(raw);
    for (const list of [sourceChat?.members, chat.members]) {
      for (const m of Array.isArray(list) ? list : []) {
        const isAgy = isAgyProviderMember(m);
        if (isAgy) addRaw(rawIds, m.conversationId);
        const s = m?.id ? manager._sessions?.get?.(manager._runtimeKey(chat.id, m.id)) : null;
        if (s && !waitSessions.includes(s)) waitSessions.push(s);
        if (s && isAgy && !agySessionRefs.includes(s)) { agySessionRefs.push(s); addRaw(rawIds, s.conversationId); }
      }
    }
    return { rawIds, waitSessions, agySessionRefs, env };
  };

  cleaner.snapshotMemberForRemove = (chat, member, session = null) => {
    const rawIds = new Set(), waitSessions = session ? [session] : [], isAgy = isAgyProviderMember(member);
    const agySessionRefs = session && isAgy ? [session] : [], env = extractSafeWorkspaceEnv(manager, chat, isProtectedEnvKey);
    if (isAgy) {
      addRaw(rawIds, member.conversationId);
      addRaw(rawIds, member.id ? chat?.checkpoint?.inFlight?.[member.id]?.conversationId : "");
      addRaw(rawIds, session?.conversationId);
    }
    return { rawIds, waitSessions, agySessionRefs, isAgy, env };
  };

  cleaner.finalizeDelete = (snapshot, chat) => {
    if (!snapshot) return 0;
    if (chat) for (const raw of collectChatRawIds(chat)) snapshot.rawIds.add(raw);
    for (const ws of snapshot.agySessionRefs) addRaw(snapshot.rawIds, ws?.conversationId);
    const deferredWarmDropIds = dropUnreferencedWarmSessions(snapshot);
    return cleaner.schedule(snapshot.rawIds, { waitSessions: snapshot.waitSessions, deferredWarmDropIds, env: snapshot.env, reason: "delete_chat" });
  };

  cleaner.finalizeRemove = (snapshot, chat, member) => {
    if (!snapshot) return 0;
    if (member && (snapshot.isAgy || isAgyProviderMember(member))) {
      addRaw(snapshot.rawIds, member.conversationId);
      addRaw(snapshot.rawIds, member.id ? chat?.checkpoint?.inFlight?.[member.id]?.conversationId : "");
      for (const ws of snapshot.agySessionRefs) addRaw(snapshot.rawIds, ws?.conversationId);
    }
    const deferredWarmDropIds = snapshot.isAgy ? dropUnreferencedWarmSessions(snapshot) : new Set();
    return cleaner.schedule(snapshot.rawIds, { waitSessions: snapshot.waitSessions, deferredWarmDropIds, env: snapshot.env, reason: "remove_member" });
  };

  cleaner.scheduleLate = (member, rawIds = [], { waitSessions = [], chat = null, env = undefined, reason = "late_conv_id" } = {}) =>
    cleaner.enabled && isAgyProviderMember(member) ? cleaner.schedule(rawIds, { waitSessions, env: env || (chat ? extractSafeWorkspaceEnv(manager, chat, isProtectedEnvKey) : undefined), reason }) : 0;

  cleaner.checkTurnExit = (chat, member, activeSession, lateTurnConvId, key) => {
    const memberLive = Boolean(manager._isChatLive(chat) && chat.members?.some((m) => m?.id === member.id));
    if (!memberLive) {
      if (activeSession && manager._sessions.get(key) === activeSession) manager._sessions.delete(key);
      cleaner.scheduleLate(member, [lateTurnConvId, activeSession?.conversationId, member.conversationId], { waitSessions: activeSession ? [activeSession] : [], chat, reason: "late_turn_finally" });
    }
    return memberLive;
  };

  return cleaner;
}
