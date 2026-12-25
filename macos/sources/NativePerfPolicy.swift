import Foundation

/// Pure performance policy helpers for macOS native client polling, App Nap gating,
/// and WKWebView slot pool LRU eviction. Kept Foundation-only for easy static auditing.
internal enum NativePerfPolicy {
    enum AdaptivePollSchedule {
        static let activeStatusInterval: TimeInterval = 3.0
        static let activeApprovalInterval: TimeInterval = 2.5
        static let idleBaseInterval: TimeInterval = 15.0
        static let idleStepInterval: TimeInterval = 5.0
        static let idleMaxInterval: TimeInterval = 30.0
        static let lockedActiveStatusInterval: TimeInterval = 30.0
        static let maxTimerToleranceSeconds: TimeInterval = 5.0
        static let timerToleranceFraction: Double = 0.2

        struct Input: Equatable {
            let isAppActive: Bool
            let isScreenLocked: Bool
            let isDisplayAsleep: Bool
            let hasActiveAgentRuns: Bool
            let hasPendingBrowserCommands: Bool
            let hasActiveNativeBrowserCommands: Bool
            let isRemoteStreamActive: Bool
            let lockedUseActive: Bool
            let isSseHealthy: Bool
            let floatingApprovalEnabled: Bool
            let consecutiveIdlePolls: Int

            var hasActiveWork: Bool {
                hasActiveAgentRuns
                    || hasPendingBrowserCommands
                    || hasActiveNativeBrowserCommands
                    || isRemoteStreamActive
                    || lockedUseActive
            }
        }

        struct Plan: Equatable {
            let statusInterval: TimeInterval?
            let approvalInterval: TimeInterval?
            let shouldRefreshStatusOnTransition: Bool
            let shouldRefreshApprovalOnTransition: Bool
        }

        static func smoothedIdleInterval(
            consecutiveIdlePolls: Int,
            isSseHealthy: Bool
        ) -> TimeInterval {
            let clamped = max(0, consecutiveIdlePolls)
            if !isSseHealthy {
                return idleBaseInterval
            }
            let raw = idleBaseInterval + TimeInterval(clamped) * idleStepInterval
            return min(raw, idleMaxInterval)
        }

        static func tolerance(for interval: TimeInterval) -> TimeInterval {
            guard interval.isFinite, interval > 0 else { return 0 }
            return min(interval * timerToleranceFraction, maxTimerToleranceSeconds)
        }

        static func computePlan(_ input: Input) -> Plan {
            let lockedOrAsleep = input.isScreenLocked || input.isDisplayAsleep
            let hasWork = input.hasActiveWork

            if lockedOrAsleep {
                // Pause non-essential /api/status and all /api/inbox polls while locked/asleep.
                // If an active task is still running, keep a low-frequency 30s status check so
                // idle sleep assertions can be released as soon as the task completes.
                return Plan(
                    statusInterval: hasWork ? lockedActiveStatusInterval : nil,
                    approvalInterval: nil,
                    shouldRefreshStatusOnTransition: false,
                    shouldRefreshApprovalOnTransition: false
                )
            }

            let statusInterval: TimeInterval
            if hasWork || input.isAppActive {
                statusInterval = activeStatusInterval
            } else {
                statusInterval = smoothedIdleInterval(
                    consecutiveIdlePolls: input.consecutiveIdlePolls,
                    isSseHealthy: input.isSseHealthy
                )
            }

            let approvalInterval: TimeInterval?
            if !input.floatingApprovalEnabled || input.isAppActive {
                approvalInterval = nil
            } else if hasWork {
                approvalInterval = activeApprovalInterval
            } else {
                approvalInterval = smoothedIdleInterval(
                    consecutiveIdlePolls: input.consecutiveIdlePolls,
                    isSseHealthy: input.isSseHealthy
                )
            }

            return Plan(
                statusInterval: statusInterval,
                approvalInterval: approvalInterval,
                shouldRefreshStatusOnTransition: true,
                shouldRefreshApprovalOnTransition: approvalInterval != nil
            )
        }

        static func shouldHoldHighPriorityActivity(
            hasActiveAgentRuns: Bool,
            hasPendingBrowserCommands: Bool,
            hasActiveNativeBrowserCommands: Bool,
            isRemoteStreamActive: Bool,
            lockedUseActive: Bool
        ) -> Bool {
            hasActiveAgentRuns
                || hasPendingBrowserCommands
                || hasActiveNativeBrowserCommands
                || isRemoteStreamActive
                || lockedUseActive
        }

        static func nextConsecutiveIdlePolls(current: Int, hasActiveWork: Bool, isAppActive: Bool) -> Int {
            if hasActiveWork || isAppActive {
                return 0
            }
            return min(max(0, current) + 1, 10)
        }
    }

    enum WebViewSlotLRUPolicy {
        static let defaultMaxForegroundSlots: Int = 6
        static let defaultMaxBackgroundSlots: Int = 8

        struct SlotSnapshot: Equatable {
            let key: String
            let lastActiveSeq: UInt64
            let lastActiveAt: TimeInterval
            let isProtected: Bool
        }

        static func isProtected(
            isVisible: Bool,
            isDisplayedSlot: Bool,
            hasActiveCommands: Bool,
            hasPendingNav: Bool,
            hasAgentCursor: Bool,
            isExplicitlyProtected: Bool = false
        ) -> Bool {
            isVisible
                || isDisplayedSlot
                || hasActiveCommands
                || hasPendingNav
                || hasAgentCursor
                || isExplicitlyProtected
        }

        /// Returns keys to evict (oldest unprotected slots first) so total count drops to <= maxSlots.
        static func selectEvictionKeys(
            slots: [SlotSnapshot],
            maxSlots: Int
        ) -> [String] {
            let limit = max(1, maxSlots)
            let overflow = slots.count - limit
            guard overflow > 0 else { return [] }

            let evictable = slots
                .filter { !$0.isProtected }
                .sorted { lhs, rhs in
                    if lhs.lastActiveSeq != rhs.lastActiveSeq {
                        return lhs.lastActiveSeq < rhs.lastActiveSeq
                    }
                    if lhs.lastActiveAt != rhs.lastActiveAt {
                        return lhs.lastActiveAt < rhs.lastActiveAt
                    }
                    return lhs.key < rhs.key
                }

            return evictable.prefix(overflow).map { $0.key }
        }
    }

    /// Bounded LRU memory of evicted foreground slot URLs so switching back recreates the page seamlessly.
    struct EvictedURLCache {
        private let maxEntries: Int
        private var entries: [String: String] = [:]
        private var order: [String] = []

        init(maxEntries: Int = 64) {
            self.maxEntries = max(1, maxEntries)
        }

        mutating func store(key: String, urlString: String) {
            let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty, !trimmed.isEmpty, trimmed.lowercased() != "about:blank" else { return }
            entries[key] = trimmed
            order.removeAll { $0 == key }
            order.append(key)
            while order.count > maxEntries {
                let oldest = order.removeFirst()
                entries.removeValue(forKey: oldest)
            }
        }

        mutating func take(key: String) -> String? {
            guard let url = entries.removeValue(forKey: key) else { return nil }
            order.removeAll { $0 == key }
            return url
        }

        mutating func remove(key: String) {
            entries.removeValue(forKey: key)
            order.removeAll { $0 == key }
        }

        mutating func removeAll() {
            entries.removeAll()
            order.removeAll()
        }
    }
}
