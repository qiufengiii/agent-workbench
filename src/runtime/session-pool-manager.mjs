import path from "node:path";
import { performance } from "node:perf_hooks";
import { ConversationLeaseError, ConversationLeaseGuard } from "./agy-isolation.mjs";

const DEFAULT_COLD_START_ESTIMATE_MS = Object.freeze({
  agy: 4500,
  claude: 3500,
  codex: 3000,
});

function normalizeProvider(provider) {
  return String(provider || "agy").trim().toLowerCase() || "agy";
}

function normalizeDirPath(rawPath) {
  const clean = String(rawPath || "").trim();
  if (!clean) return "";
  return path.resolve(clean);
}

/**
 * Build a deterministic, collision-free canonical key for a session runtime profile.
 * Normalizes cwd/addDirs paths, sorts addDirs, and lowercases provider/effort/permissionMode.
 */
export function buildProfileKey({
  provider = "agy",
  cwd = "",
  model = "",
  effort = "",
  permissionMode = "",
  permissionProfile = "",
  addDirs = [],
  bin = "",
  extraArgs = [],
} = {}) {
  const p = normalizeProvider(provider);
  const c = normalizeDirPath(cwd);
  const m = String(model || "").trim();
  const e = String(effort || "").trim().toLowerCase();
  const pm = String(permissionMode || "").trim().toLowerCase();
  const pp = String(permissionProfile || "").trim().toLowerCase();
  const b = String(bin || "").trim();

  const dirSet = new Set();
  for (const rawDir of Array.isArray(addDirs) ? addDirs : []) {
    const normalized = normalizeDirPath(rawDir);
    if (normalized) dirSet.add(normalized);
  }
  const d = [...dirSet].sort();
  const payload = { p, c, m, e, pm, d, b, ...(pp ? { pp } : {}), ...(Array.isArray(extraArgs) && extraArgs.length > 0 ? { x: extraArgs.map(String) } : {}) };
  return JSON.stringify(payload);
}

function buildWarmKey(provider, conversationId, profileKey) {
  return `${normalizeProvider(provider)}\0${String(conversationId || "").trim()}\0${String(profileKey || "")}`;
}

function isSessionHealthy(session) {
  if (!session || typeof session !== "object") return false;
  if (session.alive === false) return false;
  if (session._closedByCaller === true) return false;
  if (session.hasPendingTurn === true) return false;
  return true;
}

function safeCloseSession(session, { immediate = false } = {}) {
  if (!session || typeof session !== "object") return;
  try {
    if (typeof session.close === "function") {
      session.close({ immediate });
    }
  } catch {
    // Ignore close errors
  }
}

async function safeCloseSessionAndWait(session, { immediate = true, waitMs = 2000 } = {}) {
  if (!session || typeof session !== "object") return;
  try {
    if (typeof session.closeAndWait === "function") {
      await session.closeAndWait({ immediate, waitMs });
      return;
    }
    if (typeof session.close === "function") {
      session.close({ immediate });
    }
  } catch {
    // Ignore close errors
  }
}

/**
 * Unified multi-engine (agy / claude / codex) persistent session pool manager.
 *
 * Manages:
 *  - Profile-Keyed Standby prewarm pool (hintWarmProfile + prewarmBurst)
 *  - Warm LRU session reuse pool indexed by (provider, conversationId, profileKey)
 *  - Idle TTL eviction, maxTotalProcesses memory protection, zombie cleanup, and stats
 */
export class SessionPoolManager {
  constructor({
    maxWarmSessions = 8,
    maxStandbyPerProfile = 2,
    maxTotalProcesses = 12,
    maxBurstStandby = null,
    warmIdleTtlMs = 15 * 60 * 1000,
    standbyIdleTtlMs = 10 * 60 * 1000,
    sweepIntervalMs = 30 * 1000,
    autoReplenish = false,
    factories = null,
    defaultFactory = null,
    coldStartEstimateMs = null,
    leaseGuard = null,
    leaseWaitTimeoutMs = 30_000,
    failOnLeaseConflict = false,
    nowFn = () => Date.now(),
  } = {}) {
    this.maxWarmSessions = Math.max(1, Number(maxWarmSessions) || 8);
    this.maxStandbyPerProfile = Math.max(0, Number(maxStandbyPerProfile ?? 2));
    this.maxTotalProcesses = Math.max(1, Number(maxTotalProcesses) || 12);
    this.maxBurstStandby =
      maxBurstStandby !== null && maxBurstStandby !== undefined
        ? Math.max(0, Number(maxBurstStandby) || 0)
        : this.maxTotalProcesses;
    this.warmIdleTtlMs = Math.max(0, Number(warmIdleTtlMs ?? 15 * 60 * 1000));
    this.standbyIdleTtlMs = Math.max(0, Number(standbyIdleTtlMs ?? 10 * 60 * 1000));
    this.sweepIntervalMs = Math.max(0, Number(sweepIntervalMs ?? 30 * 1000));
    this.autoReplenish = Boolean(autoReplenish);
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now();

    this._coldStartEstimates = {
      ...DEFAULT_COLD_START_ESTIMATE_MS,
      ...(coldStartEstimateMs && typeof coldStartEstimateMs === "object" ? coldStartEstimateMs : {}),
    };

    this._factories = new Map();
    if (factories && typeof factories === "object") {
      for (const [k, fn] of Object.entries(factories)) {
        if (typeof fn === "function") {
          this._factories.set(normalizeProvider(k), fn);
        }
      }
    }
    this._defaultFactory = typeof defaultFactory === "function" ? defaultFactory : null;

    // Warm LRU pool: Map<warmKey, { session, provider, conversationId, profileKey, lastUsedAt, createdAt }>
    // Map insertion order maintains LRU (first = oldest / least recently used, last = MRU)
    this._warmPool = new Map();
    // Profile-Keyed Standby pool: Map<profileKey, Array<{ session, provider, profileKey, createdAt }>>
    this._standbyPool = new Map();
    // Checked-out active sessions currently running turns
    this._checkedOut = new Set();
    // Metadata tracked per live session instance
    this._sessionMeta = new WeakMap();
    // Hinted profile specs for optional auto-replenishment
    this._profileConfigs = new Map();
    // In-flight prewarm reservations to prevent concurrent burst overshoots
    this._inFlightPrewarmByKey = new Map();
    this._inFlightTotalSpawns = 0;
    this._replenishTimers = new Set();
    this._leaseGuard = leaseGuard || new ConversationLeaseGuard({ now: this._now });
    this._leaseWaitTimeoutMs = Number.isFinite(Number(leaseWaitTimeoutMs)) ? Math.max(0, Number(leaseWaitTimeoutMs)) : 30_000;
    this._failOnLeaseConflict = Boolean(failOnLeaseConflict);
    this._sessionLeases = new WeakMap();
    this._leaseWaiters = new Map();
    this._closed = false;

    this._stats = {
      warmHits: 0,
      standbyHits: 0,
      coldSpawns: 0,
      savedColdStartMs: 0,
      lruEvictions: 0,
      ttlEvictions: 0,
      zombieCleanups: 0,
      capacityEvictions: 0,
      byProvider: new Map(),
    };

    this._sweepTimer = null;
    if (this.sweepIntervalMs > 0) {
      this._sweepTimer = setInterval(() => this.sweep(), this.sweepIntervalMs);
      this._sweepTimer.unref?.();
    }
  }

  registerFactory(provider, factoryFn) {
    if (typeof factoryFn !== "function") {
      throw new TypeError("sessionFactory must be a function");
    }
    this._factories.set(normalizeProvider(provider), factoryFn);
  }

  _getProviderStats(provider) {
    const p = normalizeProvider(provider);
    let rec = this._stats.byProvider.get(p);
    if (!rec) {
      rec = { warmHits: 0, standbyHits: 0, coldSpawns: 0, savedColdStartMs: 0 };
      this._stats.byProvider.set(p, rec);
    }
    return rec;
  }

  _getColdStartEstimateMs(provider, factor = 1) {
    const p = normalizeProvider(provider);
    const base = Number(this._coldStartEstimates[p] ?? 3000);
    return Math.max(0, Math.round(base * factor));
  }

  _resolveFactory(provider, explicitFactory = null) {
    if (typeof explicitFactory === "function") return explicitFactory;
    const p = normalizeProvider(provider);
    return this._factories.get(p) || this._defaultFactory || null;
  }

  _getTotalStandbyCount() {
    let total = 0;
    for (const list of this._standbyPool.values()) {
      total += list.length;
    }
    return total;
  }

  getTotalProcessCount() {
    return this._warmPool.size + this._getTotalStandbyCount() + this._checkedOut.size;
  }

  _getEffectiveProcessCount() {
    return this.getTotalProcessCount() + this._inFlightTotalSpawns;
  }

  _watchSessionExit(session) {
    if (!session || typeof session !== "object") return;
    if (session.readyPromise && typeof session.readyPromise.catch === "function") {
      session.readyPromise.catch(() => {});
    }
    const exitPromise = session._exitPromise;
    if (!exitPromise || typeof exitPromise.then !== "function") return;
    const meta = this._sessionMeta.get(session);
    if (meta?.exitWatched) return;
    if (meta) meta.exitWatched = true;

    exitPromise.then(() => {
      this._handleSessionExited(session);
    });
  }

  _handleSessionExited(session) {
    let removedAsZombie = false;
    const meta = this._sessionMeta.get(session);

    // 1. Remove from standby pool if present
    if (meta?.profileKey && this._standbyPool.has(meta.profileKey)) {
      const list = this._standbyPool.get(meta.profileKey);
      const idx = list.findIndex((item) => item.session === session);
      if (idx >= 0) {
        list.splice(idx, 1);
        if (list.length === 0) this._standbyPool.delete(meta.profileKey);
        if (!session._closedByCaller) removedAsZombie = true;
      }
    }

    // 2. Remove from warm pool if present
    if (meta?.warmKey && this._warmPool.has(meta.warmKey)) {
      const entry = this._warmPool.get(meta.warmKey);
      if (entry?.session === session) {
        this._warmPool.delete(meta.warmKey);
        if (!session._closedByCaller) removedAsZombie = true;
      }
    }

    // 3. Remove from checkedOut if no pending turn remains
    if (this._checkedOut.has(session) && !session.hasPendingTurn) {
      this._checkedOut.delete(session);
      if (!session._closedByCaller) removedAsZombie = true;
    }

    this._releaseSessionLease(session);

    if (removedAsZombie) {
      this._stats.zombieCleanups += 1;
    }
  }

  _notifyLeaseReleased(leaseKey) {
    const waiters = this._leaseWaiters.get(leaseKey);
    if (!waiters || waiters.length === 0) return;
    this._leaseWaiters.delete(leaseKey);
    for (const wake of waiters) wake();
  }

  _releaseSessionLease(session) {
    const entry = this._sessionLeases.get(session);
    if (!entry) return;
    this._sessionLeases.delete(session);
    entry.lease.release();
    this._notifyLeaseReleased(entry.leaseKey);
  }

  async _acquireConversationLease(leaseKey, ownerId) {
    const waitMs = this._failOnLeaseConflict ? 0 : this._leaseWaitTimeoutMs;
    const deadline = Date.now() + waitMs;
    while (true) {
      if (this._closed) throw new Error("SessionPoolManager is shut down");
      try {
        return this._leaseGuard.acquire(leaseKey, { ownerId, role: "session-pool" });
      } catch (err) {
        if (!(err instanceof ConversationLeaseError) || waitMs <= 0 || Date.now() >= deadline) throw err;
        await new Promise((resolve) => {
          const remaining = Math.max(1, Math.min(50, deadline - Date.now()));
          let done = false;
          const finish = () => { if (done) return; done = true; clearTimeout(t); resolve(); };
          const t = setTimeout(finish, remaining);
          t.unref?.();
          const list = this._leaseWaiters.get(leaseKey) || [];
          list.push(finish);
          this._leaseWaiters.set(leaseKey, list);
        });
      }
    }
  }

  _evictOneIdleStandby(excludeProfileKey = "") {
    let candidateKey = null;
    let candidateIdx = -1;
    let oldestTime = Infinity;

    for (const [pKey, list] of this._standbyPool) {
      if (excludeProfileKey && pKey === excludeProfileKey) continue;
      for (let i = 0; i < list.length; i++) {
        if (list[i].createdAt < oldestTime) {
          oldestTime = list[i].createdAt;
          candidateKey = pKey;
          candidateIdx = i;
        }
      }
    }

    // If none found in other profiles and caller did not disallow same profile, check all
    if (candidateKey === null && !excludeProfileKey) {
      return false;
    }
    if (candidateKey === null) return false;

    const list = this._standbyPool.get(candidateKey);
    const [removed] = list.splice(candidateIdx, 1);
    if (list.length === 0) this._standbyPool.delete(candidateKey);
    safeCloseSession(removed.session);
    this._stats.capacityEvictions += 1;
    return true;
  }

  _evictOneLruWarm() {
    for (const [warmKey, entry] of this._warmPool) {
      if (entry.session?.hasPendingTurn) continue;
      this._warmPool.delete(warmKey);
      safeCloseSession(entry.session);
      this._stats.lruEvictions += 1;
      return true;
    }
    return false;
  }

  _enforceLimits({ preferKeepProfileKey = "" } = {}) {
    // 1. Enforce maxWarmSessions via LRU
    while (this._warmPool.size > this.maxWarmSessions) {
      if (!this._evictOneLruWarm()) break;
    }

    // 2. Enforce maxTotalProcesses: evict excess standbys (other profiles first), then LRU warm, then same-profile standbys
    while (this._getEffectiveProcessCount() > this.maxTotalProcesses) {
      if (this._evictOneIdleStandby(preferKeepProfileKey)) continue;
      if (this._evictOneLruWarm()) continue;
      if (preferKeepProfileKey && this._evictOneIdleStandby("")) continue;
      break;
    }
  }

  _cleanStandbyList(profileKey) {
    const list = this._standbyPool.get(profileKey);
    if (!list) return [];
    let writeIdx = 0;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (isSessionHealthy(item.session)) {
        list[writeIdx++] = item;
      } else {
        safeCloseSession(item.session);
        this._stats.zombieCleanups += 1;
      }
    }
    list.length = writeIdx;
    if (list.length === 0) {
      this._standbyPool.delete(profileKey);
    }
    return list;
  }

  async _spawnStandbyBatch(profile, targetCount, { sessionFactory = null, waitForReady = false, isBurst = false } = {}) {
    if (this._closed) {
      return { profileKey: "", spawned: 0, existing: 0, totalStandby: 0, readyPromise: Promise.resolve() };
    }

    const provider = normalizeProvider(profile?.provider);
    const fullProfile = { ...(profile && typeof profile === "object" ? profile : {}), provider };
    const profileKey = fullProfile.profileKey || buildProfileKey(fullProfile);
    const factory = this._resolveFactory(provider, sessionFactory);
    if (!factory) {
      throw new Error(`No sessionFactory available to prewarm provider '${provider}'`);
    }

    const aliveList = this._cleanStandbyList(profileKey);
    const existing = aliveList.length;
    const inFlightForKey = this._inFlightPrewarmByKey.get(profileKey) || 0;
    const hardCap = isBurst ? this.maxBurstStandby : this.maxStandbyPerProfile;
    const boundedTarget = Math.min(Math.max(0, Math.floor(targetCount)), hardCap);
    let toSpawn = Math.max(0, boundedTarget - (existing + inFlightForKey));

    if (toSpawn <= 0) {
      return {
        profileKey,
        spawned: 0,
        existing,
        totalStandby: existing,
        readyPromise: Promise.resolve(),
      };
    }

    // Free capacity from other profiles' idle standbys if burst needs headroom
    if (isBurst) {
      while (this._getEffectiveProcessCount() + toSpawn > this.maxTotalProcesses) {
        if (!this._evictOneIdleStandby(profileKey)) break;
      }
    }

    const availableBudget = Math.max(0, this.maxTotalProcesses - this._getEffectiveProcessCount());
    toSpawn = Math.min(toSpawn, availableBudget);
    if (toSpawn <= 0) {
      return {
        profileKey,
        spawned: 0,
        existing,
        totalStandby: existing,
        readyPromise: Promise.resolve(),
      };
    }

    // Reserve slots synchronously before any async factory invocation
    this._inFlightPrewarmByKey.set(profileKey, inFlightForKey + toSpawn);
    this._inFlightTotalSpawns += toSpawn;

    const spawnedSessions = [];
    const tasks = [];
    for (let i = 0; i < toSpawn; i++) {
      tasks.push(
        (async () => {
          try {
            const session = await factory({
              ...fullProfile,
              provider,
              profileKey,
              resumeConversationId: "",
              isStandby: true,
            });
            if (!session) return;
            if (this._closed) {
              safeCloseSession(session, { immediate: true });
              return;
            }
            if (!isSessionHealthy(session)) {
              safeCloseSession(session);
              return;
            }
            const meta = {
              provider,
              profileKey,
              conversationId: String(session.conversationId || ""),
              warmKey: "",
              createdAt: this._now(),
              exitWatched: false,
            };
            this._sessionMeta.set(session, meta);
            this._watchSessionExit(session);

            let list = this._standbyPool.get(profileKey);
            if (!list) {
              list = [];
              this._standbyPool.set(profileKey, list);
            }
            list.push({ session, provider, profileKey, createdAt: meta.createdAt });
            spawnedSessions.push(session);
          } catch {
            // Swallow background prewarm spawn failure cleanly
          } finally {
            this._inFlightTotalSpawns = Math.max(0, this._inFlightTotalSpawns - 1);
            const cur = (this._inFlightPrewarmByKey.get(profileKey) || 1) - 1;
            if (cur <= 0) this._inFlightPrewarmByKey.delete(profileKey);
            else this._inFlightPrewarmByKey.set(profileKey, cur);
          }
        })(),
      );
    }

    await Promise.all(tasks);

    const readyPromise = Promise.allSettled(
      spawnedSessions
        .filter((s) => s.readyPromise && typeof s.readyPromise.then === "function")
        .map((s) => s.readyPromise),
    ).then(() => {});

    if (waitForReady) {
      await readyPromise;
    }

    const totalStandby = this._cleanStandbyList(profileKey).length;
    return {
      profileKey,
      spawned: spawnedSessions.length,
      existing,
      totalStandby,
      readyPromise,
    };
  }

  /**
   * Hint the pool to background-prewarm standby session(s) for a workspace/profile
   * (e.g. when opening a workspace or creating a new chat).
   */
  hintWarmProfile(profile, { count = 1, sessionFactory = null, waitForReady = false, replenish = null } = {}) {
    if (this._closed) {
      return Promise.resolve({ profileKey: "", spawned: 0, existing: 0, totalStandby: 0, readyPromise: Promise.resolve() });
    }
    const provider = normalizeProvider(profile?.provider);
    const fullProfile = { ...(profile && typeof profile === "object" ? profile : {}), provider };
    const profileKey = fullProfile.profileKey || buildProfileKey(fullProfile);
    const factory = this._resolveFactory(provider, sessionFactory);
    const desiredCount = Math.min(Math.max(0, Math.floor(count)), this.maxStandbyPerProfile);

    this._profileConfigs.set(profileKey, {
      profile: fullProfile,
      factory,
      desiredStandbyCount: desiredCount,
      replenish: replenish === null ? this.autoReplenish : Boolean(replenish),
    });

    return this._spawnStandbyBatch(fullProfile, desiredCount, {
      sessionFactory: factory,
      waitForReady,
      isBurst: false,
    });
  }

  /**
   * Prewarm N standby processes in parallel for burst multi-worker allocation (e.g. allocate_roles).
   */
  prewarmBurst(profile, count, { sessionFactory = null, waitForReady = false } = {}) {
    if (this._closed) {
      return Promise.resolve({ profileKey: "", spawned: 0, existing: 0, totalStandby: 0, readyPromise: Promise.resolve() });
    }
    const numericCount = Math.max(0, Math.floor(Number(count) || 0));
    return this._spawnStandbyBatch(profile, numericCount, {
      sessionFactory,
      waitForReady,
      isBurst: true,
    });
  }

  _scheduleReplenish(profileKey) {
    if (this._closed) return;
    const cfg = this._profileConfigs.get(profileKey);
    if (!cfg || !cfg.replenish || cfg.desiredStandbyCount <= 0 || !cfg.factory) return;
    const timer = setTimeout(() => {
      this._replenishTimers.delete(timer);
      if (this._closed) return;
      this._spawnStandbyBatch(cfg.profile, cfg.desiredStandbyCount, {
        sessionFactory: cfg.factory,
        waitForReady: false,
        isBurst: false,
      }).catch(() => {});
    }, 0);
    timer.unref?.();
    this._replenishTimers.add(timer);
  }

  /**
   * Acquire a session for the given provider & profile:
   *  1. 'warm' hit: exact (provider, resumeConversationId, profileKey) LRU session
   *  2. 'standby' hit: pre-warmed profile-matched standby process (prefers already ready)
   *  3. 'cold' spawn: invokes sessionFactory after enforcing capacity limits
   */
  async acquire({ provider = "", profile = {}, resumeConversationId = "", sessionFactory = null } = {}) {
    if (this._closed) {
      throw new Error("SessionPoolManager is shut down");
    }

    const t0 = performance.now();
    const resolvedProvider = normalizeProvider(provider || profile?.provider || "agy");
    const fullProfile = { ...(profile && typeof profile === "object" ? profile : {}), provider: resolvedProvider };
    const profileKey = fullProfile.profileKey || buildProfileKey(fullProfile);
    const cleanResumeId = String(resumeConversationId || "").trim();
    const pStats = this._getProviderStats(resolvedProvider);
    const leaseKey = cleanResumeId ? `${resolvedProvider}:${cleanResumeId}` : "";
    const lease = leaseKey
      ? await this._acquireConversationLease(leaseKey, `pool:${this._now()}:${Math.random().toString(36).slice(2, 8)}`)
      : null;

    try {
      if (this._closed) throw new Error("SessionPoolManager is shut down");

      // 1. Warm LRU hit for resumed conversation
      if (cleanResumeId) {
        const warmKey = buildWarmKey(resolvedProvider, cleanResumeId, profileKey);
        const cached = this._warmPool.get(warmKey);
        if (cached) {
          this._warmPool.delete(warmKey);
          if (isSessionHealthy(cached.session)) {
            const meta = this._sessionMeta.get(cached.session);
            if (meta) meta.warmKey = "";
            this._checkedOut.add(cached.session);
            if (lease) this._sessionLeases.set(cached.session, { lease, leaseKey });
            const savedMs = this._getColdStartEstimateMs(resolvedProvider, 1);
            this._stats.warmHits += 1;
            this._stats.savedColdStartMs += savedMs;
            pStats.warmHits += 1;
            pStats.savedColdStartMs += savedMs;
            const acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;
            return { session: cached.session, hitType: "warm", acquireMs, profileKey };
          }
          safeCloseSession(cached.session);
          this._stats.zombieCleanups += 1;
        }
      }

      // 2. Profile-Keyed Standby hit for new conversation (no resumeConversationId)
      if (!cleanResumeId) {
        const standbyList = this._cleanStandbyList(profileKey);
        if (standbyList.length > 0) {
          // Prefer an already-ready standby; otherwise take the oldest warming standby
          let pickIdx = standbyList.findIndex((item) => item.session.ready === true);
          if (pickIdx < 0) pickIdx = 0;
          const [picked] = standbyList.splice(pickIdx, 1);
          if (standbyList.length === 0) {
            this._standbyPool.delete(profileKey);
          }
          this._checkedOut.add(picked.session);
          const savedMs = this._getColdStartEstimateMs(resolvedProvider, picked.session.ready ? 1 : 0.5);
          this._stats.standbyHits += 1;
          this._stats.savedColdStartMs += savedMs;
          pStats.standbyHits += 1;
          pStats.savedColdStartMs += savedMs;
          this._scheduleReplenish(profileKey);
          const acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;
          return { session: picked.session, hitType: "standby", acquireMs, profileKey };
        }
      }

      // 3. Cold spawn
      const factory = this._resolveFactory(resolvedProvider, sessionFactory);
      if (!factory) {
        throw new Error(`No sessionFactory provided for provider '${resolvedProvider}'`);
      }

      // Make room under maxTotalProcesses by evicting idle standbys/warm sessions before spawning
      while (this._getEffectiveProcessCount() >= this.maxTotalProcesses) {
        if (this._evictOneIdleStandby(profileKey)) continue;
        if (this._evictOneLruWarm()) continue;
        if (this._evictOneIdleStandby("")) continue;
        break;
      }

      const session = await factory({
        ...fullProfile,
        provider: resolvedProvider,
        profileKey,
        resumeConversationId: cleanResumeId,
        isStandby: false,
      });

      if (this._closed) {
        safeCloseSession(session, { immediate: true });
        throw new Error("SessionPoolManager shut down during cold acquire");
      }

      const meta = {
        provider: resolvedProvider,
        profileKey,
        conversationId: cleanResumeId || String(session?.conversationId || ""),
        warmKey: "",
        createdAt: this._now(),
        exitWatched: false,
      };
      this._sessionMeta.set(session, meta);
      this._watchSessionExit(session);
      this._checkedOut.add(session);
      if (lease) this._sessionLeases.set(session, { lease, leaseKey });

      this._stats.coldSpawns += 1;
      pStats.coldSpawns += 1;
      const acquireMs = Math.round((performance.now() - t0) * 1000) / 1000;
      return { session, hitType: "cold", acquireMs, profileKey };
    } catch (err) {
      if (lease) {
        lease.release();
        this._notifyLeaseReleased(leaseKey);
      }
      throw err;
    }
  }

  /**
   * Return a checked-out session to the pool (warm LRU or standby) or close it if non-reusable.
   */
  release(session, { conversationId = "", profileKey = "", reusable = true } = {}) {
    if (!session || typeof session !== "object") {
      return { pooled: false, reason: "invalid_session" };
    }
    const finalize = (result) => {
      this._releaseSessionLease(session);
      return result;
    };

    this._checkedOut.delete(session);
    const meta = this._sessionMeta.get(session);
    const resolvedProvider = normalizeProvider(meta?.provider || session.provider || "agy");
    const resolvedProfileKey = String(profileKey || meta?.profileKey || "");
    const resolvedConvId = String(conversationId || session.conversationId || meta?.conversationId || "").trim();

    if (this._closed) {
      safeCloseSession(session, { immediate: true });
      return finalize({ pooled: false, reason: "pool_closed" });
    }

    const canReuse =
      reusable !== false &&
      isSessionHealthy(session) &&
      session.supportsPersistent !== false;

    if (!canReuse) {
      safeCloseSession(session);
      return finalize({ pooled: false, reason: reusable === false ? "not_reusable" : "unhealthy_or_non_persistent" });
    }

    // If unused and no conversationId yet, return to standby pool if room permits
    if (!resolvedConvId && !session.used && resolvedProfileKey) {
      const list = this._cleanStandbyList(resolvedProfileKey);
      if (list.length < this.maxStandbyPerProfile && this._getEffectiveProcessCount() < this.maxTotalProcesses) {
        const createdAt = meta?.createdAt || this._now();
        const nextMeta = meta || {
          provider: resolvedProvider,
          profileKey: resolvedProfileKey,
          conversationId: "",
          warmKey: "",
          createdAt,
          exitWatched: false,
        };
        nextMeta.profileKey = resolvedProfileKey;
        nextMeta.warmKey = "";
        this._sessionMeta.set(session, nextMeta);
        this._watchSessionExit(session);
        list.push({ session, provider: resolvedProvider, profileKey: resolvedProfileKey, createdAt });
        this._standbyPool.set(resolvedProfileKey, list);
        return finalize({ pooled: true, pool: "standby", profileKey: resolvedProfileKey });
      }
      safeCloseSession(session);
      return finalize({ pooled: false, reason: "standby_full" });
    }

    if (!resolvedConvId || !resolvedProfileKey) {
      safeCloseSession(session);
      return finalize({ pooled: false, reason: "missing_index_key" });
    }

    const warmKey = buildWarmKey(resolvedProvider, resolvedConvId, resolvedProfileKey);
    const existing = this._warmPool.get(warmKey);
    if (existing && existing.session !== session) {
      if (!existing.session?.hasPendingTurn) {
        safeCloseSession(existing.session);
      }
    }
    // Delete first so Map re-insertion places this entry at MRU tail
    this._warmPool.delete(warmKey);

    const now = this._now();
    const nextMeta = meta || {
      provider: resolvedProvider,
      profileKey: resolvedProfileKey,
      conversationId: resolvedConvId,
      warmKey,
      createdAt: now,
      exitWatched: false,
    };
    nextMeta.provider = resolvedProvider;
    nextMeta.profileKey = resolvedProfileKey;
    nextMeta.conversationId = resolvedConvId;
    nextMeta.warmKey = warmKey;
    this._sessionMeta.set(session, nextMeta);
    this._watchSessionExit(session);

    this._warmPool.set(warmKey, {
      session,
      provider: resolvedProvider,
      conversationId: resolvedConvId,
      profileKey: resolvedProfileKey,
      lastUsedAt: now,
      createdAt: nextMeta.createdAt || now,
    });

    this._enforceLimits({ preferKeepProfileKey: resolvedProfileKey });
    return finalize({ pooled: true, pool: "warm", warmKey });
  }

  /**
   * Drop and close warm session(s) for a given conversationId (optionally scoped to provider/profileKey).
   */
  dropWarmSession(conversationId, { provider = "", profileKey = "", immediate = false, onDropped = null } = {}) {
    const cleanConv = String(conversationId || "").trim();
    if (!cleanConv) return 0;
    const normProvider = provider ? normalizeProvider(provider) : "";
    let dropped = 0;
    for (const [warmKey, entry] of this._warmPool) {
      if (entry.conversationId !== cleanConv || (normProvider && entry.provider !== normProvider) || (profileKey && entry.profileKey !== profileKey)) continue;
      this._warmPool.delete(warmKey);
      safeCloseSession(entry.session, { immediate });
      if (typeof onDropped === "function") onDropped(entry.session);
      dropped += 1;
    }
    return dropped;
  }

  /**
   * Evict TTL-expired warm & standby sessions and clean up dead/zombie sessions.
   */
  sweep() {
    const now = this._now();
    let ttlEvictions = 0;
    let zombieCleanups = 0;

    // 1. Warm pool sweep
    for (const [warmKey, entry] of this._warmPool) {
      if (entry.session?.hasPendingTurn) continue;
      if (!isSessionHealthy(entry.session)) {
        this._warmPool.delete(warmKey);
        safeCloseSession(entry.session);
        zombieCleanups += 1;
        continue;
      }
      if (this.warmIdleTtlMs > 0 && now - entry.lastUsedAt > this.warmIdleTtlMs) {
        this._warmPool.delete(warmKey);
        safeCloseSession(entry.session);
        ttlEvictions += 1;
      }
    }

    // 2. Standby pool sweep
    for (const [profileKey, list] of this._standbyPool) {
      const kept = [];
      for (const item of list) {
        if (!isSessionHealthy(item.session)) {
          safeCloseSession(item.session);
          zombieCleanups += 1;
          continue;
        }
        if (this.standbyIdleTtlMs > 0 && now - item.createdAt > this.standbyIdleTtlMs) {
          safeCloseSession(item.session);
          ttlEvictions += 1;
          continue;
        }
        kept.push(item);
      }
      if (kept.length === 0) this._standbyPool.delete(profileKey);
      else this._standbyPool.set(profileKey, kept);
    }

    // 3. Checked-out zombie sweep
    for (const session of this._checkedOut) {
      if (session.alive === false && !session.hasPendingTurn) {
        this._checkedOut.delete(session);
        zombieCleanups += 1;
      }
    }

    this._stats.ttlEvictions += ttlEvictions;
    this._stats.zombieCleanups += zombieCleanups;

    return {
      ttlEvictions,
      zombieCleanups,
      warmCount: this._warmPool.size,
      standbyCount: this._getTotalStandbyCount(),
      checkedOutCount: this._checkedOut.size,
    };
  }

  /**
   * Return pool hit telemetry, process counts, eviction metrics, and per-provider breakdown.
   */
  getStats() {
    const warmHits = this._stats.warmHits;
    const standbyHits = this._stats.standbyHits;
    const coldSpawns = this._stats.coldSpawns;
    const totalAcquires = warmHits + standbyHits + coldSpawns;
    const hitRate = totalAcquires > 0 ? Number(((warmHits + standbyHits) / totalAcquires).toFixed(4)) : 0;
    const warmCount = this._warmPool.size;
    const standbyCount = this._getTotalStandbyCount();
    const checkedOutCount = this._checkedOut.size;

    const byProvider = {};
    for (const [p, rec] of this._stats.byProvider) {
      const total = rec.warmHits + rec.standbyHits + rec.coldSpawns;
      byProvider[p] = {
        ...rec,
        totalAcquires: total,
        hitRate: total > 0 ? Number(((rec.warmHits + rec.standbyHits) / total).toFixed(4)) : 0,
      };
    }

    return {
      warmHits,
      standbyHits,
      coldSpawns,
      totalAcquires,
      hitRate,
      savedColdStartMs: this._stats.savedColdStartMs,
      warmCount,
      standbyCount,
      checkedOutCount,
      totalProcesses: warmCount + standbyCount + checkedOutCount,
      inFlightSpawns: this._inFlightTotalSpawns,
      maxWarmSessions: this.maxWarmSessions,
      maxStandbyPerProfile: this.maxStandbyPerProfile,
      maxTotalProcesses: this.maxTotalProcesses,
      lruEvictions: this._stats.lruEvictions,
      ttlEvictions: this._stats.ttlEvictions,
      zombieCleanups: this._stats.zombieCleanups,
      capacityEvictions: this._stats.capacityEvictions,
      byProvider,
      closed: this._closed,
    };
  }

  /**
   * Gracefully shut down the pool and close all warm, standby, and tracked sessions.
   */
  async shutdown({ immediate = true, waitMs = 2000 } = {}) {
    this._closed = true;

    if (this._sweepTimer) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
    for (const t of this._replenishTimers) {
      clearTimeout(t);
    }
    this._replenishTimers.clear();

    const toClose = new Set();
    for (const entry of this._warmPool.values()) {
      if (entry?.session) toClose.add(entry.session);
    }
    this._warmPool.clear();

    for (const list of this._standbyPool.values()) {
      for (const item of list) {
        if (item?.session) toClose.add(item.session);
      }
    }
    this._standbyPool.clear();

    for (const session of this._checkedOut) {
      toClose.add(session);
    }
    this._checkedOut.clear();
    this._profileConfigs.clear();

    for (const session of toClose) {
      this._releaseSessionLease(session);
    }
    for (const key of Array.from(this._leaseWaiters.keys())) {
      this._notifyLeaseReleased(key);
    }

    await Promise.allSettled(
      [...toClose].map((session) => safeCloseSessionAndWait(session, { immediate, waitMs })),
    );

    return { closedCount: toClose.size };
  }
}
