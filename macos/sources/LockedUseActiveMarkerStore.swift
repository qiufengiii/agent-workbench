import CoreFoundation
import Darwin
import Foundation

internal struct LockedUseActiveMarker: Equatable {
    let v: Int
    let active: Bool
    let source: String
    let leaseId: String
    let reason: String
    let sessionUuid: String
    let pid: Int
    let ticketConsumed: Bool
    let unlockedAt: Int64?
    let updatedAt: Int64
}

internal enum LockedUseStartupRecoveryDecision: Equatable {
    case ignore
    case clearLockedMarker
    case clearDifferentSessionMarker
    case relockCurrentSession
}

internal enum LockedUseActiveMarkerStore {
    static let fileName = "locked-use-active.json"

    static func markerPath(stateDir: String) -> String {
        (stateDir as NSString).appendingPathComponent(fileName)
    }

    static func matchesCurrentSession(marker: LockedUseActiveMarker, currentSessionUuid: String?) -> Bool {
        guard marker.active else { return false }
        let markerUuid = marker.sessionUuid.trimmingCharacters(in: .whitespacesAndNewlines)
        let currentUuid = (currentSessionUuid ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if markerUuid.isEmpty || currentUuid.isEmpty {
            return true
        }
        return markerUuid == currentUuid
    }

    static func evaluateStartupRecovery(
        marker: LockedUseActiveMarker?,
        isScreenLocked: Bool?,
        currentSessionUuid: String?
    ) -> LockedUseStartupRecoveryDecision {
        guard let marker = marker else {
            return .ignore
        }
        if isScreenLocked == true {
            return .clearLockedMarker
        }
        guard marker.active else {
            return .clearLockedMarker
        }
        if matchesCurrentSession(marker: marker, currentSessionUuid: currentSessionUuid) {
            return .relockCurrentSession
        }
        return .clearDifferentSessionMarker
    }

    @discardableResult
    static func writeAtomic(_ marker: LockedUseActiveMarker, to path: String) -> Bool {
        let fm = FileManager.default
        let parentDir = (path as NSString).deletingLastPathComponent
        do {
            if !fm.fileExists(atPath: parentDir) {
                try fm.createDirectory(atPath: parentDir, withIntermediateDirectories: true, attributes: nil)
            }
        } catch {
            return false
        }

        let payload: [String: Any] = [
            "v": marker.v,
            "active": marker.active,
            "source": marker.source,
            "leaseId": marker.leaseId,
            "reason": marker.reason,
            "sessionUuid": marker.sessionUuid,
            "pid": marker.pid,
            "ticketConsumed": marker.ticketConsumed,
            "unlockedAt": marker.unlockedAt.map { NSNumber(value: $0) } ?? NSNull(),
            "updatedAt": marker.updatedAt,
        ]
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
            return false
        }

        let tmpPath = (parentDir as NSString).appendingPathComponent(".\(fileName).tmp.\(getpid()).\(UUID().uuidString)")
        let fd = Darwin.open(tmpPath, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0o600)
        guard fd >= 0 else { return false }

        let wroteAll: Bool = data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return false }
            var written = 0
            let total = rawBuf.count
            while written < total {
                let n = Darwin.write(fd, base.advanced(by: written), total - written)
                if n > 0 {
                    written += n
                } else if n < 0 && errno == EINTR {
                    continue
                } else {
                    return false
                }
            }
            return true
        }
        let closeRc = Darwin.close(fd)
        guard wroteAll, closeRc == 0 else {
            Darwin.unlink(tmpPath)
            return false
        }
        guard Darwin.rename(tmpPath, path) == 0 else {
            Darwin.unlink(tmpPath)
            return false
        }
        return true
    }

    static func read(at path: String) -> LockedUseActiveMarker? {
        guard let data = FileManager.default.contents(atPath: path),
              let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
            return nil
        }
        guard let version = strictInt(obj["v"]), version == 1,
              let active = strictBool(obj["active"]) else {
            return nil
        }
        let source = (obj["source"] as? String) ?? ""
        let leaseId = (obj["leaseId"] as? String) ?? ""
        let reason = (obj["reason"] as? String) ?? ""
        let sessionUuid = (obj["sessionUuid"] as? String) ?? ""
        let pid = strictInt(obj["pid"]) ?? 0
        let ticketConsumed = strictBool(obj["ticketConsumed"]) ?? false
        let unlockedAt = strictInt64(obj["unlockedAt"])
        let updatedAt = strictInt64(obj["updatedAt"]) ?? 0

        return LockedUseActiveMarker(
            v: version,
            active: active,
            source: source,
            leaseId: leaseId,
            reason: reason,
            sessionUuid: sessionUuid,
            pid: pid,
            ticketConsumed: ticketConsumed,
            unlockedAt: unlockedAt,
            updatedAt: updatedAt
        )
    }

    @discardableResult
    static func remove(at path: String) -> Bool {
        if Darwin.unlink(path) == 0 {
            return true
        }
        return errno == ENOENT
    }

    private static func strictBool(_ any: Any?) -> Bool? {
        guard let num = any as? NSNumber else { return nil }
        guard CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
        return num.boolValue
    }

    private static func strictInt(_ any: Any?) -> Int? {
        guard let num = any as? NSNumber else { return nil }
        guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
        return num.intValue
    }

    private static func strictInt64(_ any: Any?) -> Int64? {
        guard let any = any, !(any is NSNull), let num = any as? NSNumber else { return nil }
        guard CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
        return num.int64Value
    }
}
