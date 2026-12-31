/**
 * Pure helpers for Zombie Busy Watchdog detection, safe resource cleanup,
 * retry running-state invariants, and orphaned `_draining` lock self-healing.
 */

const ZOMBIE_UNWIND_GRACE_MS = 5_000;

export function isZombieRecoveredTurn(rt, turnSeq) {
  const seq = Number(turnSeq || 0);
  return seq > 0 && Number(rt?.zombieRecoveredTurnSeq || 0) === seq;
}

export function isUnwindingZombieTurn(rt, now = Date.now(), graceMs = 0) {
  const recoveredAt = Number(rt?.zombieRecoveredAt || 0);
  if (recoveredAt <= 0 || !isZombieRecoveredTurn(rt, rt?.turnSeq)) return false;
  return Math.max(0, now - recoveredAt) < Math.max(Number(graceMs) || 0, ZOMBIE_UNWIND_GRACE_MS);
}

export function isOrphanedDrainingLock(rt, isDraining, now = Date.now(), graceMs = 0) {
  if (!isDraining) return false;
  if (rt?.busy || rt?.inTurn || rt?.compacting || rt?.finalizingTurn) return false;
  if (isUnwindingZombieTurn(rt, now, graceMs)) return false;
  return true;
}

export function needsImmediateZombieSweep(rt, isDraining, now = Date.now()) {
  return Boolean((rt?.busy && !isDraining) || isOrphanedDrainingLock(rt, isDraining, now, 0));
}

export function detectZombieBusyReason({
  rt,
  member,
  isDraining,
  session,
  silentMs,
  graceMs,
  now = Date.now(),
}) {
  if (rt?.busy && !isDraining) {
    return {
      reason: "成员处于 busy 状态但底层执行循环已不存在（僵尸运行态）",
      isOrphanedLock: false,
    };
  }
  if (rt?.busy && rt?.inTurn && !rt?.depsWarming && !rt?.preparingTurn && session && session.alive === false && silentMs >= graceMs) {
    return {
      reason: "底层 agy 会话进程已意外退出但轮次未收敛（僵尸运行态）",
      isOrphanedLock: false,
    };
  }
  const initializingSession = Boolean(session && session.alive !== false && session.ready === false);
  const waitingForApproval = Boolean(rt?.waitingForApproval === true);
  if (
    rt?.busy &&
    rt?.inTurn &&
    !rt?.depsWarming &&
    !rt?.preparingTurn &&
    !initializingSession &&
    !waitingForApproval &&
    session &&
    session.hasPendingTurn === false &&
    silentMs >= graceMs
  ) {
    return {
      reason: "底层会话已无活动请求但成员仍滞留运行态（僵尸运行态）",
      isOrphanedLock: false,
    };
  }
  if (!rt?.busy && !isDraining && member?.status === "running") {
    return {
      reason: "成员状态残留为 running 但无活动任务（疑似重启/异常遗留）",
      isOrphanedLock: false,
    };
  }
  if (!waitingForApproval && isOrphanedDrainingLock(rt, isDraining, now, graceMs) && silentMs >= graceMs) {
    return {
      reason: "检测到成员持有排空锁但未处于运行态（状态失同步）",
      isOrphanedLock: true,
    };
  }
  return { reason: "", isOrphanedLock: false };
}

export function ensureTurnRunningState(member, rt, { now = Date.now(), preparingTurn = false } = {}) {
  if (member) member.status = "running";
  if (!rt) return;
  rt.busy = true;
  rt.inTurn = true;
  rt.preparingTurn = Boolean(preparingTurn);
  rt.finalizingTurn = false;
  if (!rt.startedAt) rt.startedAt = now;
  rt.lastProgressAt = now;
}

export function terminateZombieResources({ key, sessions, providerAborts, reason }) {
  const pAbort = providerAborts?.get?.(key) || null;
  if (pAbort) {
    providerAborts.delete(key);
    try {
      pAbort.abort(reason);
    } catch {
      // Ignore abort errors
    }
  }
  const session = sessions?.get?.(key) || null;
  if (session) {
    sessions.delete(key);
    try {
      const maybePromise = session.abortTurn?.(reason);
      if (maybePromise && typeof maybePromise.catch === "function") {
        maybePromise.catch(() => {});
      }
    } catch {
      // Ignore abortTurn errors
    }
    try {
      session.close?.({ immediate: true });
    } catch {
      // Ignore cleanup errors
    }
  }
  return { session, pAbort };
}

export function resetRuntimeForZombieRecovery(
  targetRt,
  { isOrphanedLock = false, abortedProgress = null, verification = null, now = Date.now() } = {},
) {
  targetRt.aborted = true;
  targetRt.zombieRecoveredTurnSeq = Number(targetRt.turnSeq || 0);
  targetRt.zombieRecoveredAt = isOrphanedLock ? 0 : now;
  targetRt.busy = false;
  targetRt.inTurn = false;
  targetRt.preparingTurn = false;
  targetRt.finalizingTurn = false;
  targetRt.startedAt = 0;
  targetRt.lastActivity = "";
  targetRt.liveWorkLog = [];
  targetRt.depsWarming = false;
  targetRt.waitingForApproval = false;
  targetRt.activeBatchId = null;
  targetRt.activeTaskId = "";
  targetRt.lastProgressAt = 0;
  targetRt.progress = abortedProgress;
  targetRt.verification = verification;
}
