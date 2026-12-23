import Darwin
import Foundation

internal enum LockedUseRelockPolicy {
    struct HumanTakeoverCooldownSnapshot: Equatable {
        let active: Bool
        let untilMs: Int64?
        let remainingMs: Int64
        let reason: String?
    }

    enum HumanTakeoverCooldownGateDecision: Equatable {
        case allow
        case allowAndClearCooldown
        case deny(remainingMs: Int64, remainingSeconds: Int, reason: String?)
    }

    static let relockVerifyDelaysSeconds: [TimeInterval] = [0.25, 0.75, 1.50, 2.50]
    static let lateConsumedTicketGraceSeconds: TimeInterval = 15.0
    static let wsDisconnectRelockGraceSeconds: TimeInterval = 15.0
    static let terminationRelockTimeoutSeconds: TimeInterval = 1.2
    static let defaultHumanTakeoverCooldownSeconds: Int = 60
    static let maxHumanTakeoverCooldownSeconds: Int = 600

    static func clampHumanTakeoverCooldownSeconds(_ raw: Int?) -> Int {
        guard let value = raw else { return defaultHumanTakeoverCooldownSeconds }
        return min(max(value, 0), maxHumanTakeoverCooldownSeconds)
    }

    static func isHumanTakeoverRelockReason(_ reason: String) -> Bool {
        let normalized = reason.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized.hasPrefix("physical_") {
            return true
        }
        switch normalized {
        case "manual_relock", "lock_mac", "remote_soft_lock_command", "remote_locked_use_relock":
            return true
        default:
            return false
        }
    }

    static func isManualUnlockOverride(source: String, allowDuringCooldown: Bool) -> Bool {
        if allowDuringCooldown {
            return true
        }
        return source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "manual"
    }

    static func remainingCooldownSeconds(remainingMs: Int64) -> Int {
        guard remainingMs > 0 else { return 0 }
        return max(1, Int((remainingMs + 999) / 1000))
    }

    static func evaluateHumanTakeoverCooldown(
        untilMs: Int64?,
        reason: String?,
        nowMs: Int64
    ) -> HumanTakeoverCooldownSnapshot {
        guard let until = untilMs, until > nowMs else {
            return HumanTakeoverCooldownSnapshot(active: false, untilMs: nil, remainingMs: 0, reason: nil)
        }
        let cleanedReason = reason?.trimmingCharacters(in: .whitespacesAndNewlines)
        return HumanTakeoverCooldownSnapshot(
            active: true,
            untilMs: until,
            remainingMs: until - nowMs,
            reason: (cleanedReason?.isEmpty == false) ? cleanedReason : nil
        )
    }

    static func evaluateUnlockCooldownGate(
        untilMs: Int64?,
        cooldownReason: String?,
        nowMs: Int64,
        source: String,
        allowDuringCooldown: Bool
    ) -> HumanTakeoverCooldownGateDecision {
        let snapshot = evaluateHumanTakeoverCooldown(
            untilMs: untilMs,
            reason: cooldownReason,
            nowMs: nowMs
        )
        guard snapshot.active else {
            return .allow
        }
        if isManualUnlockOverride(source: source, allowDuringCooldown: allowDuringCooldown) {
            return .allowAndClearCooldown
        }
        return .deny(
            remainingMs: snapshot.remainingMs,
            remainingSeconds: remainingCooldownSeconds(remainingMs: snapshot.remainingMs),
            reason: snapshot.reason
        )
    }

    static func shouldClearCooldownOnScreenUnlocked(
        stateRaw: String,
        shouldForceLateUnlockRelock: Bool
    ) -> Bool {
        guard stateRaw != "unlocking", stateRaw != "relocking", stateRaw != "active" else {
            return false
        }
        return !shouldForceLateUnlockRelock
    }

    static func shouldRejectUnlockWhileUnlocked(
        stateRaw: String,
        hasLockedUseCurtain: Bool,
        hasActiveMarker: Bool,
        hasUnreconciledConsumedTicket: Bool,
        lastRelockFailed: Bool
    ) -> Bool {
        if stateRaw == "active" {
            return false
        }
        return hasLockedUseCurtain
            || hasActiveMarker
            || hasUnreconciledConsumedTicket
            || (stateRaw == "error" && lastRelockFailed)
    }

    static func shouldForceRelockOnFailUnlock(
        brokerConsumed: Bool,
        hookConsumed: Bool,
        markerConsumed: Bool,
        isScreenLocked: Bool?
    ) -> Bool {
        brokerConsumed || hookConsumed || markerConsumed || isScreenLocked != true
    }

    static func shouldForceRelockOnLateUnlock(
        stateRaw: String,
        lastConsumedAtUptime: TimeInterval?,
        brokerRecentlyConsumed: Bool,
        markerConsumedForCurrentSession: Bool,
        nowUptime: TimeInterval
    ) -> Bool {
        guard stateRaw == "idle" || stateRaw == "error" else {
            return false
        }
        let consumedWithinGrace: Bool
        if let consumedAt = lastConsumedAtUptime {
            consumedWithinGrace = (nowUptime - consumedAt) <= lateConsumedTicketGraceSeconds
        } else {
            consumedWithinGrace = false
        }
        return consumedWithinGrace || brokerRecentlyConsumed || markerConsumedForCurrentSession
    }

    static func performBlockingEmergencyRelock(
        timeoutSeconds: TimeInterval = terminationRelockTimeoutSeconds,
        pollIntervalSeconds: TimeInterval = 0.05,
        now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        sleep: (TimeInterval) -> Void = { duration in
            let micros = useconds_t(max(0, duration) * 1_000_000.0)
            if micros > 0 {
                Darwin.usleep(micros)
            }
        },
        isScreenLocked: () -> Bool?,
        invokePrimaryLock: () -> Bool,
        invokeFallbackSleep: () -> Void
    ) -> Bool {
        if isScreenLocked() == true {
            return true
        }
        let start = now()
        let deadline = start + max(0.0, timeoutSeconds)

        if !invokePrimaryLock() {
            invokeFallbackSleep()
        }

        var didRetryPrimary = false
        var didInvokeMidFallback = false
        var didInvokeFinalFallback = false

        while true {
            if isScreenLocked() == true {
                return true
            }
            let current = now()
            let elapsed = current - start
            if current >= deadline {
                break
            }
            if !didRetryPrimary && elapsed >= 0.30 {
                didRetryPrimary = true
                if !invokePrimaryLock() {
                    invokeFallbackSleep()
                }
            }
            if !didInvokeMidFallback && elapsed >= 0.70 {
                didInvokeMidFallback = true
                _ = invokePrimaryLock()
                invokeFallbackSleep()
            }
            if !didInvokeFinalFallback && elapsed >= 1.05 {
                didInvokeFinalFallback = true
                invokeFallbackSleep()
            }
            let remaining = deadline - now()
            if remaining <= 0 {
                break
            }
            sleep(min(pollIntervalSeconds, remaining))
        }

        return isScreenLocked() == true
    }
}
