import ApplicationServices
import AVFoundation
import Carbon
import Cocoa
import Darwin
import ImageIO
import IOKit
import IOKit.pwr_mgt
import ObjectiveC
import Security
import Speech
import UserNotifications
import WebKit

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?

    init(_ delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

private final class BackgroundAutomationWebView: WKWebView {
    var isInteractiveVisible: Bool = false
    var passThroughMouseEvents: Bool = false
    var isRemoteControlling: Bool = false
    private var resizeEdgeState = ResizeEdgePassThroughState()
    private var isResizeEdgeActive: Bool {
        !isRemoteControlling && isInteractiveVisible && !isHidden && !passThroughMouseEvents
    }
    private(set) var lastUserInteractionUptime: TimeInterval = 0

    func setResizeEdgePassThrough(left: CGFloat, bottom: CGFloat) {
        resizeEdgeState.update(left: left, bottom: bottom, for: self)
    }

    func resizeEdgeZone(forLocalPoint localPoint: NSPoint) -> ResizeEdgeZone {
        resizeEdgeState.zone(in: self, localPoint: localPoint, isActive: isResizeEdgeActive)
    }

    func recordUserInteraction(at uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard isInteractiveVisible, !isHidden, !passThroughMouseEvents else {
            return
        }
        lastUserInteractionUptime = uptime
    }

    func clearUserInteraction() {
        lastUserInteractionUptime = 0
    }

    func canAcceptUserInitiatedFocus(in targetWindow: NSWindow? = nil) -> Bool {
        if isRemoteControlling {
            return (targetWindow ?? self.window) != nil
        }
        guard isInteractiveVisible, !isHidden, !passThroughMouseEvents else {
            return false
        }
        guard let win = targetWindow ?? self.window else {
            return false
        }
        if let current = win.firstResponder as? NSView,
           current === self || current.isDescendant(of: self) {
            return true
        }
        if let unified = win as? UnifiedTitlebarWindow {
            if isUserMouseDownEventInsideSelf(unified.activeMouseDownEvent, in: win) {
                return true
            }
            if (NSEvent.pressedMouseButtons & 1) != 0,
               isUserMouseDownEventInsideSelf(unified.lastLeftMouseDownEvent, in: win) {
                return true
            }
        }
        if let currentEvt = NSApp.currentEvent,
           isUserMouseDownEventInsideSelf(currentEvt, in: win) {
            let requiredMask: Int = currentEvt.type == .rightMouseDown ? 2 : 1
            if (NSEvent.pressedMouseButtons & requiredMask) != 0 {
                return true
            }
        }
        return false
    }

    private func isUserMouseDownEventInsideSelf(_ event: NSEvent?, in win: NSWindow) -> Bool {
        guard let ev = event, ev.window === win else { return false }
        guard ev.type == .leftMouseDown || ev.type == .rightMouseDown else { return false }
        let localPoint = convert(ev.locationInWindow, from: nil)
        return bounds.contains(localPoint) && resizeEdgeZone(forLocalPoint: localPoint) == .none
    }

    override var acceptsFirstResponder: Bool {
        canAcceptUserInitiatedFocus()
    }

    override var canBecomeKeyView: Bool {
        false
    }

    override func becomeFirstResponder() -> Bool {
        guard canAcceptUserInitiatedFocus() else {
            return false
        }
        return super.becomeFirstResponder()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        if isRemoteControlling {
            return true
        }
        guard isInteractiveVisible, !isHidden, !passThroughMouseEvents else {
            return false
        }
        return true
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        if isRemoteControlling {
            return super.hitTest(point)
        }
        guard isInteractiveVisible, !isHidden, !passThroughMouseEvents else {
            return nil
        }
        if resizeEdgeZone(forSuperviewPoint: point) != .none {
            return nil
        }
        return super.hitTest(point)
    }

    override func cursorUpdate(with event: NSEvent) {
        if !resizeEdgeState.handleCursorUpdate(in: self, event: event) {
            super.cursorUpdate(with: event)
        }
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        resizeEdgeState.registerCursorRects(in: self, isActive: isResizeEdgeActive)
    }

    override func setFrameSize(_ newSize: NSSize) {
        let minW: CGFloat = isInteractiveVisible ? 10 : 1280
        let minH: CGFloat = isInteractiveVisible ? 10 : 800
        let safeW = newSize.width.isFinite ? max(newSize.width, minW) : minW
        let safeH = newSize.height.isFinite ? max(newSize.height, minH) : minH
        super.setFrameSize(NSSize(width: safeW, height: safeH))
    }
}

extension BackgroundAutomationWebView: ResizeEdgePassThroughWebView {}

private final class NativeBrowserSSEClient: NSObject, URLSessionDataDelegate {
    private let url: URL
    private let onEvent: (NativeBrowserSSEClient, String, String) -> Void
    private let onConnectionChange: (NativeBrowserSSEClient, Bool) -> Void
    private let log: (String) -> Void

    private let workQueue = DispatchQueue(label: "local.agent.workbench.nativeBrowserSSE", qos: .userInitiated)
    private lazy var delegateQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "local.agent.workbench.nativeBrowserSSE.delegate"
        q.maxConcurrentOperationCount = 1
        q.underlyingQueue = workQueue
        return q
    }()

    private let requestTimeoutSeconds: TimeInterval = 50.0
    private let staleActivityThreshold: TimeInterval = 40.0
    private let stuckConnectThreshold: TimeInterval = 10.0

    private var session: URLSession?
    private var currentTask: URLSessionDataTask?
    private var reconnectWorkItem: DispatchWorkItem?
    private var isStopped: Bool = false
    private var isConnected: Bool = false
    private var reconnectAttempt: Int = 0
    private var lastActivityUptime: TimeInterval = 0
    private var connectStartedUptime: TimeInterval = 0
    private let backoffDelays: [TimeInterval] = [1.0, 2.0, 5.0]

    private var rawBuffer = Data()
    private var currentEventName: String = ""
    private var currentDataLines: [String] = []
    private var isFirstLineOfStream: Bool = true

    init(
        url: URL,
        onEvent: @escaping (NativeBrowserSSEClient, String, String) -> Void,
        onConnectionChange: @escaping (NativeBrowserSSEClient, Bool) -> Void,
        log: @escaping (String) -> Void
    ) {
        self.url = url
        self.onEvent = onEvent
        self.onConnectionChange = onConnectionChange
        self.log = log
        super.init()
    }

    private func ensureSessionLocked() -> URLSession {
        if let existing = session {
            return existing
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = requestTimeoutSeconds
        cfg.timeoutIntervalForResource = 0
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        cfg.httpAdditionalHeaders = [
            "Accept": "text/event-stream",
            "Cache-Control": "no-cache",
            "X-Workbench-Client": "macos-native",
        ]
        let created = URLSession(configuration: cfg, delegate: self, delegateQueue: delegateQueue)
        session = created
        return created
    }

    func start() {
        workQueue.async { [weak self] in
            guard let self = self, !self.isStopped else { return }
            _ = self.ensureSessionLocked()
            if self.currentTask == nil {
                self.openConnectionLocked()
            }
        }
    }

    func reconnectIfNeeded(force: Bool = false, reason: String = "health-check") {
        workQueue.async { [weak self] in
            guard let self = self, !self.isStopped else { return }
            let now = ProcessInfo.processInfo.systemUptime
            let hasTask = (self.currentTask != nil)
            let isActivityStale = self.isConnected
                && self.lastActivityUptime > 0
                && (now - self.lastActivityUptime >= self.staleActivityThreshold)
            let isConnectStuck = !self.isConnected
                && hasTask
                && self.connectStartedUptime > 0
                && (now - self.connectStartedUptime >= self.stuckConnectThreshold)

            if !force && self.isConnected && hasTask && !isActivityStale {
                return
            }
            if !force && !self.isConnected && hasTask && !isConnectStuck {
                return
            }

            let effectiveReason: String
            if force {
                effectiveReason = "force:\(reason)"
            } else if isActivityStale {
                effectiveReason = "stale-activity(\(Int(now - self.lastActivityUptime))s)"
            } else if isConnectStuck {
                effectiveReason = "stuck-connect(\(Int(now - self.connectStartedUptime))s)"
            } else {
                effectiveReason = reason
            }

            self.reconnectWorkItem?.cancel()
            self.reconnectWorkItem = nil
            self.reconnectAttempt = 0
            if let oldTask = self.currentTask {
                self.currentTask = nil
                oldTask.cancel()
            }
            self.setConnectedLocked(false)
            self.resetParserLocked()

            let logFn = self.log
            DispatchQueue.main.async {
                logFn("native SSE reconnecting (\(effectiveReason))")
            }
            self.openConnectionLocked()
        }
    }

    func stop() {
        workQueue.async { [weak self] in
            guard let self = self else { return }
            self.isStopped = true
            self.reconnectWorkItem?.cancel()
            self.reconnectWorkItem = nil
            let oldTask = self.currentTask
            self.currentTask = nil
            oldTask?.cancel()
            self.session?.invalidateAndCancel()
            self.session = nil
            self.lastActivityUptime = 0
            self.connectStartedUptime = 0
            self.resetParserLocked()
            self.setConnectedLocked(false)
        }
    }

    private func resetParserLocked() {
        rawBuffer.removeAll(keepingCapacity: false)
        currentEventName = ""
        currentDataLines.removeAll(keepingCapacity: false)
        isFirstLineOfStream = true
    }

    private func setConnectedLocked(_ next: Bool) {
        guard isConnected != next else { return }
        isConnected = next
        let cb = onConnectionChange
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            cb(self, next)
        }
    }

    private func openConnectionLocked() {
        guard !isStopped else { return }
        let session = ensureSessionLocked()
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        resetParserLocked()

        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = requestTimeoutSeconds
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        req.setValue("macos-native", forHTTPHeaderField: "X-Workbench-Client")

        connectStartedUptime = ProcessInfo.processInfo.systemUptime
        let task = session.dataTask(with: req)
        currentTask = task
        task.resume()
    }

    private func scheduleReconnectLocked(reason: String) {
        guard !isStopped else { return }
        setConnectedLocked(false)
        currentTask = nil
        connectStartedUptime = 0
        lastActivityUptime = 0
        resetParserLocked()

        let idx = min(reconnectAttempt, backoffDelays.count - 1)
        let delay = backoffDelays[idx]
        reconnectAttempt += 1
        let attemptNum = reconnectAttempt

        let logFn = log
        DispatchQueue.main.async {
            logFn("native SSE disconnected (\(reason)); reconnecting in \(Int(delay))s (attempt=\(attemptNum))")
        }

        reconnectWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, !self.isStopped else { return }
            self.reconnectWorkItem = nil
            self.openConnectionLocked()
        }
        reconnectWorkItem = item
        workQueue.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func processBufferLocked() {
        while !rawBuffer.isEmpty {
            let base = rawBuffer.startIndex
            let count = rawBuffer.count
            var lineEndOffset: Int? = nil
            var consumeCount: Int = 0
            var i = 0
            while i < count {
                let byte = rawBuffer[base + i]
                if byte == 0x0A { // LF
                    lineEndOffset = i
                    consumeCount = i + 1
                    break
                } else if byte == 0x0D { // CR
                    if i + 1 < count {
                        lineEndOffset = i
                        consumeCount = (rawBuffer[base + i + 1] == 0x0A) ? (i + 2) : (i + 1)
                        break
                    } else {
                        // Trailing CR at end of chunk: wait for next byte to distinguish CRLF vs lone CR
                        return
                    }
                }
                i += 1
            }
            guard let endOffset = lineEndOffset else { return }
            let lineData = rawBuffer.subdata(in: base..<(base + endOffset))
            rawBuffer.removeSubrange(base..<(base + consumeCount))

            var line = String(decoding: lineData, as: UTF8.self)
            if isFirstLineOfStream {
                isFirstLineOfStream = false
                if line.hasPrefix("\u{FEFF}") {
                    line.removeFirst()
                }
            }
            processSSELineLocked(line)
        }
    }

    private func processSSELineLocked(_ line: String) {
        if line.isEmpty {
            if !currentDataLines.isEmpty {
                let eventName = currentEventName.isEmpty ? "message" : currentEventName
                let dataPayload = currentDataLines.joined(separator: "\n")
                let cb = onEvent
                DispatchQueue.main.async { [weak self] in
                    guard let self = self else { return }
                    cb(self, eventName, dataPayload)
                }
            }
            currentEventName = ""
            currentDataLines.removeAll(keepingCapacity: true)
            return
        }

        // Ignore comment / heartbeat lines starting with ':'
        if line.hasPrefix(":") {
            return
        }

        let field: String
        let value: String
        if let colonIdx = line.firstIndex(of: ":") {
            field = String(line[..<colonIdx])
            let afterColon = line.index(after: colonIdx)
            var rawVal = String(line[afterColon...])
            if rawVal.hasPrefix(" ") {
                rawVal.removeFirst()
            }
            value = rawVal
        } else {
            field = line
            value = ""
        }

        switch field {
        case "event":
            currentEventName = value
        case "data":
            currentDataLines.append(value)
        default:
            break
        }
    }

    // MARK: - URLSessionDataDelegate

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard !isStopped, dataTask === currentTask else {
            completionHandler(.cancel)
            return
        }
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard statusCode == 200 else {
            completionHandler(.cancel)
            scheduleReconnectLocked(reason: "HTTP \(statusCode)")
            return
        }
        reconnectAttempt = 0
        lastActivityUptime = ProcessInfo.processInfo.systemUptime
        setConnectedLocked(true)
        let logFn = log
        let targetUrl = url.absoluteString
        DispatchQueue.main.async {
            logFn("native SSE connected -> \(targetUrl)")
        }
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !isStopped, dataTask === currentTask, !data.isEmpty else { return }
        lastActivityUptime = ProcessInfo.processInfo.systemUptime
        rawBuffer.append(data)
        processBufferLocked()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !isStopped, task === currentTask else { return }
        let reason: String
        if let err = error {
            let nsErr = err as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            reason = err.localizedDescription
        } else {
            reason = "stream EOF"
        }
        scheduleReconnectLocked(reason: reason)
    }
}

private final class BrowserPopupEntry {
    let id = UUID()
    let window: NSWindow
    let webView: WKWebView
    weak var openerWebView: WKWebView?
    let parentChatId: String
    let isMainAppOpener: Bool
    var titleObservation: NSKeyValueObservation?
    var urlObservation: NSKeyValueObservation?
    var hasCommittedNavigation: Bool = false
    var didTriggerDownload: Bool = false
    var isHiddenDownloadPopup: Bool = false
    var cleanupWorkItem: DispatchWorkItem?
    var isClosing: Bool = false

    init(
        window: NSWindow,
        webView: WKWebView,
        openerWebView: WKWebView?,
        parentChatId: String,
        isMainAppOpener: Bool = false,
        isHiddenDownloadPopup: Bool = false
    ) {
        self.window = window
        self.webView = webView
        self.openerWebView = openerWebView
        self.parentChatId = parentChatId
        self.isMainAppOpener = isMainAppOpener
        self.isHiddenDownloadPopup = isHiddenDownloadPopup
    }
}

internal enum NativeForegroundSlotPolicy {
    struct CandidateSlot: Equatable {
        let tabId: String
        let lastActiveAt: Double
        let activeSeq: UInt64
    }

    static func trailingNumber(in tabId: String) -> Int? {
        let trimmed = tabId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        var digits = ""
        for ch in trimmed.reversed() {
            if ch.isASCII, ch.isNumber {
                digits.append(ch)
            } else {
                break
            }
        }
        guard !digits.isEmpty else { return nil }
        return Int(String(digits.reversed()))
    }

    static func isHigherPriority(_ lhs: CandidateSlot, than rhs: CandidateSlot) -> Bool {
        if lhs.lastActiveAt != rhs.lastActiveAt {
            return lhs.lastActiveAt > rhs.lastActiveAt
        }
        if lhs.activeSeq != rhs.activeSeq {
            return lhs.activeSeq > rhs.activeSeq
        }
        switch (trailingNumber(in: lhs.tabId), trailingNumber(in: rhs.tabId)) {
        case let (lNum?, rNum?) where lNum != rNum:
            return lNum > rNum
        default:
            return lhs.tabId > rhs.tabId
        }
    }

    static func selectBestFallbackTabId(from candidates: [CandidateSlot]) -> String? {
        let nonEmpty = candidates.filter { !$0.tabId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard var best = nonEmpty.first else { return nil }
        for candidate in nonEmpty.dropFirst() {
            if isHigherPriority(candidate, than: best) {
                best = candidate
            }
        }
        return best.tabId
    }

    static func resolveForegroundCommandTabId(
        explicitTabId: String,
        isActiveChat: Bool,
        activeBrowserTabId: String,
        lastDisplayedSlotIsForeground: Bool,
        hasSlotForActiveBrowserTab: Bool,
        rememberedTabId: String,
        hasSlotForRememberedTab: Bool,
        candidates: [CandidateSlot],
        wantsNewTab: Bool = false
    ) -> String {
        let explicit = explicitTabId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !explicit.isEmpty {
            return explicit
        }
        if wantsNewTab {
            return ""
        }
        let activeTab = activeBrowserTabId.trimmingCharacters(in: .whitespacesAndNewlines)
        if isActiveChat && !activeTab.isEmpty && (hasSlotForActiveBrowserTab || lastDisplayedSlotIsForeground) {
            return activeTab
        }
        let remembered = rememberedTabId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !remembered.isEmpty && hasSlotForRememberedTab {
            return remembered
        }
        if let best = selectBestFallbackTabId(from: candidates) {
            return best
        }
        return ""
    }

    static func shouldAdoptOrphanSlot(
        hasOrphanSlot: Bool,
        targetTabId: String,
        hasTargetSlot: Bool
    ) -> Bool {
        let cleanTarget = targetTabId.trimmingCharacters(in: .whitespacesAndNewlines)
        return hasOrphanSlot && !cleanTarget.isEmpty && !hasTargetSlot
    }
}

internal enum NativeBackgroundSilencePolicy {
    static let defaultUserGestureWindowSeconds: TimeInterval = 3.0

    static func shouldStaySilent(
        isInteractiveVisible: Bool,
        isHidden: Bool,
        passThroughMouseEvents: Bool,
        hasInFlightAutomationCommand: Bool,
        lastUserInteractionUptime: TimeInterval,
        nowUptime: TimeInterval,
        gestureWindowSeconds: TimeInterval = defaultUserGestureWindowSeconds
    ) -> Bool {
        if hasInFlightAutomationCommand {
            return true
        }
        guard isInteractiveVisible, !isHidden, !passThroughMouseEvents else {
            return true
        }
        guard lastUserInteractionUptime > 0 else {
            return true
        }
        let elapsed = nowUptime - lastUserInteractionUptime
        return !(elapsed >= 0 && elapsed <= gestureWindowSeconds)
    }
}

internal enum NativeRevealPathPolicy {
    enum Action: Equatable {
        case activateSelecting(URL)
        case selectRootedDirectory(URL)
        case reject
    }

    static func resolveAction(
        rawPath: String,
        allowedRootDirectory: URL,
        fileExists: (String) -> (exists: Bool, isDirectory: Bool) = { path in
            var isDir: ObjCBool = false
            let ok = FileManager.default.fileExists(atPath: path, isDirectory: &isDir)
            return (ok, isDir.boolValue)
        },
        isFilePackage: (String) -> Bool = { NSWorkspace.shared.isFilePackage(atPath: $0) }
    ) -> Action {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .reject }

        let rootURL = allowedRootDirectory.standardizedFileURL.resolvingSymlinksInPath()
        let rootPath = rootURL.path
        let rootPrefix = rootPath.hasSuffix("/") ? rootPath : rootPath + "/"

        func isWithinAllowedRoot(_ candidate: URL) -> Bool {
            let resolved = candidate.standardizedFileURL.resolvingSymlinksInPath().path
            return resolved == rootPath || resolved.hasPrefix(rootPrefix)
        }

        let expanded = (trimmed as NSString).expandingTildeInPath
        let targetURL = URL(fileURLWithPath: expanded).standardizedFileURL
        guard isWithinAllowedRoot(targetURL) else { return .reject }

        let targetState = fileExists(targetURL.path)
        if targetState.exists {
            return .activateSelecting(targetURL)
        }

        let parentURL = targetURL.deletingLastPathComponent().standardizedFileURL
        guard isWithinAllowedRoot(parentURL) else { return .reject }
        let parentState = fileExists(parentURL.path)
        guard parentState.exists, parentState.isDirectory, !isFilePackage(parentURL.path) else {
            return .reject
        }
        return .selectRootedDirectory(parentURL)
    }
}

private struct ActiveDownloadRecord {
    let downloadObject: AnyObject
    weak var sourceWebView: WKWebView?
    let sourceKind: String
    let initialURL: URL?
    var destinationURL: URL?
    var suggestedFilename: String
    var popupId: UUID?
}

internal enum NativeDownloadFilenamePolicy {
    static let maxFilenameUTF8Bytes = 210
    private static let compoundExtensions: [String] = [
        ".tar.gz",
        ".tar.bz2",
        ".tar.xz",
        ".tar.zst",
    ]

    private static func isDisallowedScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        if v < 0x20 || v == 0x7F {
            return true
        }
        if scalar.properties.generalCategory == .control {
            return true
        }
        // Strip Unicode Bidi override / isolate / directional marks and BOM to prevent extension spoofing (e.g. RLO U+202E)
        if v == 0x061C || v == 0x200E || v == 0x200F || v == 0xFEFF
            || (v >= 0x202A && v <= 0x202E)
            || (v >= 0x2066 && v <= 0x2069) {
            return true
        }
        return false
    }

    private static func truncateUTF8PreservingCharacters(_ text: String, maxBytes: Int) -> String {
        guard maxBytes > 0 else { return "" }
        if text.utf8.count <= maxBytes {
            return text
        }
        var out = ""
        var usedBytes = 0
        for ch in text {
            let chBytes = ch.utf8.count
            if usedBytes + chBytes > maxBytes {
                break
            }
            out.append(ch)
            usedBytes += chBytes
        }
        return out
    }

    static func sanitizeFilename(_ raw: String?) -> String {
        guard var value = raw, !value.isEmpty else { return "" }

        // Strip ASCII/Unicode control characters (including NUL, CR, LF, TAB) and Unicode Bidi controls
        value = String(value.unicodeScalars.filter { !isDisallowedScalar($0) })
        value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return "" }

        // Strip leading path traversal segments like ../, ./, ..\, .\
        var normalized = value.replacingOccurrences(of: "\\", with: "/")
        while true {
            let trimmed = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("../") {
                normalized = String(trimmed.dropFirst(3))
            } else if trimmed.hasPrefix("./") {
                normalized = String(trimmed.dropFirst(2))
            } else if trimmed.hasPrefix("/") {
                normalized = String(trimmed.dropFirst(1))
            } else {
                normalized = trimmed
                break
            }
        }

        // Disallow path separators and HFS colon separator
        normalized = normalized
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: ":", with: "_")

        // Eliminate any ".." sequence (path traversal token)
        while normalized.contains("..") {
            normalized = normalized.replacingOccurrences(of: "..", with: "_")
        }

        // Avoid leading/trailing dots or whitespace (prevents hidden dotfiles or empty "." names)
        normalized = normalized.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        guard !normalized.isEmpty else { return "" }

        // Reject names made solely of traversal/separator/dot tokens
        if value.allSatisfy({ $0 == "." || $0 == "/" || $0 == "\\" || $0 == " " || $0 == ":" })
            || normalized.allSatisfy({ $0 == "_" || $0 == "." }) {
            return ""
        }

        if normalized.utf8.count > maxFilenameUTF8Bytes {
            let parts = splitStemAndExtension(normalized)
            let extBytes = parts.ext.utf8.count
            let ext = extBytes < maxFilenameUTF8Bytes - 1 ? parts.ext : ""
            let maxStemBytes = max(1, maxFilenameUTF8Bytes - ext.utf8.count)
            let clippedStem = truncateUTF8PreservingCharacters(parts.stem, maxBytes: maxStemBytes)
                .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
            let finalStem = clippedStem.isEmpty ? "download" : clippedStem
            normalized = finalStem + ext
        }

        return normalized
    }

    static func resolveFilename(suggestedFilename: String?, responseFilename: String?) -> String {
        let primary = sanitizeFilename(suggestedFilename)
        if !primary.isEmpty {
            return primary
        }
        let fallback = sanitizeFilename(responseFilename)
        if !fallback.isEmpty {
            return fallback
        }
        return "download"
    }

    static func splitStemAndExtension(_ filename: String) -> (stem: String, ext: String) {
        let lower = filename.lowercased()
        for compound in compoundExtensions {
            if lower.hasSuffix(compound) && filename.count > compound.count {
                let splitIdx = filename.index(filename.endIndex, offsetBy: -compound.count)
                let stem = String(filename[..<splitIdx])
                let ext = String(filename[splitIdx...])
                if !stem.isEmpty {
                    return (stem, ext)
                }
            }
        }
        if let dotIdx = filename.lastIndex(of: "."), dotIdx > filename.startIndex {
            let ext = String(filename[dotIdx...])
            let stem = String(filename[..<dotIdx])
            if !stem.isEmpty && ext.count > 1 && ext.count <= 16 {
                return (stem, ext)
            }
        }
        return (filename, "")
    }

    static func uniqueDestination(
        in directory: URL,
        filename: String,
        reservedPaths: Set<String> = [],
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> URL {
        let baseDir = directory.standardizedFileURL
        let basePrefix = baseDir.path.hasSuffix("/") ? baseDir.path : baseDir.path + "/"
        let cleanName = resolveFilename(suggestedFilename: filename, responseFilename: nil)
        let (stem, ext) = splitStemAndExtension(cleanName)

        func makeCandidate(_ name: String) -> URL {
            let candidate = baseDir.appendingPathComponent(name, isDirectory: false).standardizedFileURL
            if candidate.path.hasPrefix(basePrefix) {
                return candidate
            }
            return baseDir.appendingPathComponent("download", isDirectory: false).standardizedFileURL
        }

        let first = makeCandidate(cleanName)
        if !fileExists(first.path) && !reservedPaths.contains(first.path) {
            return first
        }

        for index in 1...10_000 {
            let candidate = makeCandidate("\(stem) (\(index))\(ext)")
            if !fileExists(candidate.path) && !reservedPaths.contains(candidate.path) {
                return candidate
            }
        }

        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        return makeCandidate("\(stem) (\(stamp)-\(UUID().uuidString.prefix(6)))\(ext)")
    }
}

private final class UnifiedTitlebarWindow: NSWindow {
    var onLayoutTrafficLights: (() -> Void)?
    private(set) var lastLeftMouseDownEvent: NSEvent?
    private(set) var activeMouseDownEvent: NSEvent?
    private let resizeEdgeCursorCoordinator = ResizeEdgeCursorCoordinator()

    func clearLastLeftMouseDownEvent() {
        lastLeftMouseDownEvent = nil
    }

    @discardableResult
    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        if let view = responder as? NSView {
            var cur: NSView? = view
            while let v = cur {
                if let bgWV = v as? BackgroundAutomationWebView {
                    guard bgWV.canAcceptUserInitiatedFocus(in: self) else {
                        return false
                    }
                    break
                }
                cur = v.superview
            }
        }
        return super.makeFirstResponder(responder)
    }

    override func sendEvent(_ event: NSEvent) {
        let isMouseDown = (event.type == .leftMouseDown || event.type == .rightMouseDown)
        if isMouseDown {
            activeMouseDownEvent = event
        }
        defer {
            if isMouseDown {
                activeMouseDownEvent = nil
            }
        }
        recordBackgroundWebViewUserInteractionIfNeeded(for: event)
        switch event.type {
        case .leftMouseDown:
            lastLeftMouseDownEvent = event
        case .leftMouseUp:
            lastLeftMouseDownEvent = nil
        default:
            break
        }
        super.sendEvent(event)
        if event.type == .mouseMoved {
            resizeEdgeCursorCoordinator.update(in: self, for: event)
        }
    }

    private func recordBackgroundWebViewUserInteractionIfNeeded(for event: NSEvent) {
        switch event.type {
        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp:
            guard let root = contentView else { return }
            for subview in root.subviews {
                guard let bgWV = subview as? BackgroundAutomationWebView,
                      bgWV.isInteractiveVisible,
                      !bgWV.isHidden,
                      !bgWV.passThroughMouseEvents else {
                    continue
                }
                let localPoint = bgWV.convert(event.locationInWindow, from: nil)
                if bgWV.bounds.contains(localPoint) && bgWV.resizeEdgeZone(forLocalPoint: localPoint) == .none {
                    bgWV.recordUserInteraction()
                    break
                }
            }
        case .keyDown:
            guard let responder = firstResponder as? NSView else { return }
            var cur: NSView? = responder
            while let v = cur {
                if let bgWV = v as? BackgroundAutomationWebView {
                    bgWV.recordUserInteraction()
                    break
                }
                cur = v.superview
            }
        default:
            break
        }
    }

    override func layoutIfNeeded() {
        super.layoutIfNeeded()
        onLayoutTrafficLights?()
    }

    override func setFrame(_ frameRect: NSRect, display flag: Bool) {
        super.setFrame(frameRect, display: flag)
        onLayoutTrafficLights?()
    }

    override func setFrame(_ frameRect: NSRect, display displayFlag: Bool, animate animateFlag: Bool) {
        super.setFrame(frameRect, display: displayFlag, animate: animateFlag)
        onLayoutTrafficLights?()
    }
}

private struct QuickEntryHotkeySpec: Equatable {
    let keyCode: UInt32
    let carbonModifiers: UInt32

    static let releaseDefault = QuickEntryHotkeySpec(keyCode: UInt32(kVK_Space), carbonModifiers: UInt32(optionKey))
    static let devDefault = QuickEntryHotkeySpec(keyCode: UInt32(kVK_Space), carbonModifiers: UInt32(optionKey | shiftKey))

    static let presets: [(title: String, spec: QuickEntryHotkeySpec)] = [
        ("⌥ Space（Option + Space）", QuickEntryHotkeySpec(keyCode: UInt32(kVK_Space), carbonModifiers: UInt32(optionKey))),
        ("⌥⇧ Space（Option + Shift + Space）", QuickEntryHotkeySpec(keyCode: UInt32(kVK_Space), carbonModifiers: UInt32(optionKey | shiftKey))),
        ("⌃⌥ Space（Control + Option + Space）", QuickEntryHotkeySpec(keyCode: UInt32(kVK_Space), carbonModifiers: UInt32(controlKey | optionKey))),
        ("⌘⇧ K（Command + Shift + K）", QuickEntryHotkeySpec(keyCode: UInt32(kVK_ANSI_K), carbonModifiers: UInt32(cmdKey | shiftKey))),
    ]

    var displayString: String {
        var parts = ""
        if (carbonModifiers & UInt32(controlKey)) != 0 { parts += "⌃" }
        if (carbonModifiers & UInt32(optionKey)) != 0 { parts += "⌥" }
        if (carbonModifiers & UInt32(shiftKey)) != 0 { parts += "⇧" }
        if (carbonModifiers & UInt32(cmdKey)) != 0 { parts += "⌘" }
        parts += Self.keyName(for: keyCode)
        return parts
    }

    static func carbonModifiers(from flags: NSEvent.ModifierFlags) -> UInt32 {
        var mask: UInt32 = 0
        if flags.contains(.command) { mask |= UInt32(cmdKey) }
        if flags.contains(.option) { mask |= UInt32(optionKey) }
        if flags.contains(.shift) { mask |= UInt32(shiftKey) }
        if flags.contains(.control) { mask |= UInt32(controlKey) }
        return mask
    }

    static func keyName(for keyCode: UInt32) -> String {
        switch Int(keyCode) {
        case kVK_Space: return "Space"
        case kVK_Return: return "Return"
        case kVK_Tab: return "Tab"
        case kVK_ANSI_A: return "A"
        case kVK_ANSI_B: return "B"
        case kVK_ANSI_C: return "C"
        case kVK_ANSI_D: return "D"
        case kVK_ANSI_E: return "E"
        case kVK_ANSI_F: return "F"
        case kVK_ANSI_G: return "G"
        case kVK_ANSI_H: return "H"
        case kVK_ANSI_I: return "I"
        case kVK_ANSI_J: return "J"
        case kVK_ANSI_K: return "K"
        case kVK_ANSI_L: return "L"
        case kVK_ANSI_M: return "M"
        case kVK_ANSI_N: return "N"
        case kVK_ANSI_O: return "O"
        case kVK_ANSI_P: return "P"
        case kVK_ANSI_Q: return "Q"
        case kVK_ANSI_R: return "R"
        case kVK_ANSI_S: return "S"
        case kVK_ANSI_T: return "T"
        case kVK_ANSI_U: return "U"
        case kVK_ANSI_V: return "V"
        case kVK_ANSI_W: return "W"
        case kVK_ANSI_X: return "X"
        case kVK_ANSI_Y: return "Y"
        case kVK_ANSI_Z: return "Z"
        case kVK_ANSI_0: return "0"
        case kVK_ANSI_1: return "1"
        case kVK_ANSI_2: return "2"
        case kVK_ANSI_3: return "3"
        case kVK_ANSI_4: return "4"
        case kVK_ANSI_5: return "5"
        case kVK_ANSI_6: return "6"
        case kVK_ANSI_7: return "7"
        case kVK_ANSI_8: return "8"
        case kVK_ANSI_9: return "9"
        case kVK_ANSI_Slash: return "/"
        case kVK_ANSI_Period: return "."
        case kVK_ANSI_Comma: return ","
        case kVK_ANSI_Semicolon: return ";"
        case kVK_ANSI_Grave: return "`"
        default: return "Key(\(keyCode))"
        }
    }
}

private struct QuickEntryWorkspaceOption {
    let id: String
    let name: String
    let defaultCwd: String
}

private struct QuickEntryAttachment {
    let id: String
    let name: String
    let kind: String
    let rawDict: [String: Any]
}

private final class HotkeyCaptureView: NSView {
    private let label = NSTextField(labelWithString: "请直接按下新的组合快捷键（如 ⌥Space / ⌘⇧K）")
    private(set) var capturedSpec: QuickEntryHotkeySpec?

    override var acceptsFirstResponder: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.separatorColor.cgColor
        layer?.backgroundColor = NSColor.controlBackgroundColor.cgColor

        label.alignment = .center
        label.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 10),
            label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
            label.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.window?.makeFirstResponder(self)
        }
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 {
            super.keyDown(with: event)
            return
        }
        let mods = QuickEntryHotkeySpec.carbonModifiers(from: event.modifierFlags)
        guard mods != 0 else {
            label.stringValue = "请至少包含一个修饰键（⌘ / ⌥ / ⌃ / ⇧）"
            return
        }
        let spec = QuickEntryHotkeySpec(keyCode: UInt32(event.keyCode), carbonModifiers: mods)
        capturedSpec = spec
        label.stringValue = "已录制快捷键：\(spec.displayString)"
    }
}

private final class QuickEntryTextView: NSTextView {
    var onSubmit: (() -> Void)?
    var onEscape: (() -> Void)?
    var onPasteImage: (() -> Void)?

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 {
            onEscape?()
            return
        }
        let isReturn = event.keyCode == 36 || event.keyCode == 76
        if isReturn && !hasMarkedText() {
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if flags.contains(.command) || (!flags.contains(.shift) && !flags.contains(.option)) {
                onSubmit?()
                return
            }
        }
        super.keyDown(with: event)
    }

    override func paste(_ sender: Any?) {
        let pb = NSPasteboard.general
        let hasText = (pb.string(forType: .string)?.isEmpty == false)
        let hasImage = NSImage(pasteboard: pb) != nil
        if hasImage && !hasText {
            onPasteImage?()
            return
        }
        super.paste(sender)
    }
}

private final class QuickEntryPanel: NSPanel {
    var onEscape: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onEscape?()
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 {
            onEscape?()
            return
        }
        super.keyDown(with: event)
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.keyCode == 53 {
            onEscape?()
            return true
        }
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, let chars = event.charactersIgnoringModifiers?.lowercased() {
            switch chars {
            case "c":
                if NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: self) { return true }
            case "v":
                if NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: self) { return true }
            case "x":
                if NSApp.sendAction(#selector(NSText.cut(_:)), to: nil, from: self) { return true }
            case "a":
                if NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: self) { return true }
            case "z":
                if NSApp.sendAction(Selector(("undo:")), to: nil, from: self) { return true }
            case "w":
                onEscape?()
                return true
            default:
                break
            }
        }
        return super.performKeyEquivalent(with: event)
    }
}

private final class QuickEntryWindowController: NSObject, NSTextViewDelegate {
    private let isDevMode: Bool
    private let adminBaseURLProvider: () -> String
    private let onOpenCreatedChat: (String) -> Void
    private let onRequestRegionCapture: (@escaping (QuickEntryAttachment?, String?) -> Void) -> Void
    private let onChatCreatedNotify: (String) -> Void

    private var panel: QuickEntryPanel?
    private var effectView: NSVisualEffectView?
    private var workspacePopup: NSPopUpButton?
    private var textView: QuickEntryTextView?
    private var placeholderLabel: NSTextField?
    private var attachmentsStack: NSStackView?
    private var attachmentsContainer: NSView?
    private var statusRow: NSView?
    private var statusLabel: NSTextField?
    private var jumpChatButton: NSButton?
    private var sendButton: NSButton?
    private var clipboardButton: NSButton?
    private var captureButton: NSButton?
    private var currentTheme: String = "system"

    private var workspaces: [QuickEntryWorkspaceOption] = []
    private var attachments: [QuickEntryAttachment] = []
    private var lastCreatedChatId: String = ""
    private var isSubmitting: Bool = false

    private var selectedWorkspaceDefaultsKey: String {
        "WorkbenchQuickEntryWorkspaceId_\(isDevMode ? "dev" : "release")"
    }

    init(
        isDevMode: Bool,
        initialTheme: String,
        adminBaseURLProvider: @escaping () -> String,
        onOpenCreatedChat: @escaping (String) -> Void,
        onRequestRegionCapture: @escaping (@escaping (QuickEntryAttachment?, String?) -> Void) -> Void,
        onChatCreatedNotify: @escaping (String) -> Void
    ) {
        self.isDevMode = isDevMode
        self.currentTheme = initialTheme
        self.adminBaseURLProvider = adminBaseURLProvider
        self.onOpenCreatedChat = onOpenCreatedChat
        self.onRequestRegionCapture = onRequestRegionCapture
        self.onChatCreatedNotify = onChatCreatedNotify
        super.init()
    }

    var isVisible: Bool {
        panel?.isVisible ?? false
    }

    func applyTheme(_ theme: String) {
        let norm = theme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard norm == "system" || norm == "dark" || norm == "light" else { return }
        currentTheme = norm
        let appearance = norm == "system" ? nil : NSAppearance(named: norm == "dark" ? .darkAqua : .aqua)
        panel?.appearance = appearance; effectView?.appearance = appearance
        let isDark = norm == "system" ? ((effectView?.effectiveAppearance ?? NSApp?.effectiveAppearance)?.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua) : (norm == "dark")
        effectView?.layer?.borderColor = (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.10)).cgColor
        textView?.textColor = NSColor.labelColor
        textView?.insertionPointColor = NSColor.labelColor
    }

    func toggle(prefillText: String? = nil, workspaceId: String? = nil) {
        if isVisible && prefillText == nil && workspaceId == nil {
            hide()
            return
        }
        show(prefillText: prefillText, workspaceId: workspaceId)
    }

    func show(prefillText: String? = nil, workspaceId: String? = nil, resetTransientStatus: Bool = true) {
        let p = ensurePanel()
        positionOnActiveScreen(p)
        applyTheme(currentTheme)

        if resetTransientStatus {
            lastCreatedChatId = ""
            setStatus("")
        }
        if let text = prefillText, !text.isEmpty, let tv = textView {
            tv.string = text
            updatePlaceholderVisibility()
        }
        if let wsId = workspaceId, !wsId.isEmpty {
            UserDefaults.standard.set(wsId, forKey: selectedWorkspaceDefaultsKey)
        }

        fetchWorkspaces()
        p.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        if let tv = textView {
            p.makeFirstResponder(tv)
        }
    }

    func hide() {
        panel?.orderOut(nil)
    }

    private func positionOnActiveScreen(_ p: NSPanel) {
        let mouseLoc = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) })
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let visibleFrame = screen?.visibleFrame else {
            p.center()
            return
        }
        let panelSize = p.frame.size
        let x = round(visibleFrame.midX - panelSize.width / 2.0)
        let y = round(visibleFrame.maxY - panelSize.height - min(140.0, visibleFrame.height * 0.16))
        p.setFrameOrigin(NSPoint(x: x, y: max(visibleFrame.minY + 40.0, y)))
    }

    private func ensurePanel() -> QuickEntryPanel {
        if let existing = panel {
            return existing
        }

        let initialRect = NSRect(x: 0, y: 0, width: 580, height: 268)
        let p = QuickEntryPanel(
            contentRect: initialRect,
            styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.isMovableByWindowBackground = true
        p.hidesOnDeactivate = false
        p.isReleasedWhenClosed = false
        p.onEscape = { [weak self] in
            self?.hide()
        }

        let blur = NSVisualEffectView(frame: initialRect)
        blur.material = .popover
        blur.blendingMode = .behindWindow
        blur.state = .active
        blur.wantsLayer = true
        blur.layer?.cornerRadius = 16
        blur.layer?.masksToBounds = true
        blur.layer?.borderWidth = 1
        blur.translatesAutoresizingMaskIntoConstraints = false

        let rootStack = NSStackView()
        rootStack.orientation = .vertical
        rootStack.spacing = 10
        rootStack.alignment = .leading
        rootStack.edgeInsets = NSEdgeInsets(top: 14, left: 16, bottom: 14, right: 16)
        rootStack.translatesAutoresizingMaskIntoConstraints = false

        // Header row
        let headerRow = NSStackView()
        headerRow.orientation = .horizontal
        headerRow.alignment = .centerY
        headerRow.spacing = 8
        headerRow.translatesAutoresizingMaskIntoConstraints = false

        let iconView = NSImageView()
        if let img = NSImage(systemSymbolName: isDevMode ? "hammer.circle.fill" : "bolt.circle.fill", accessibilityDescription: "Quick Entry") {
            img.isTemplate = true
            iconView.image = img
        }
        iconView.contentTintColor = isDevMode ? .systemOrange : .controlAccentColor
        iconView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 16),
            iconView.heightAnchor.constraint(equalToConstant: 16),
        ])

        let titleLabel = NSTextField(labelWithString: isDevMode ? "快速发起对话 · DEV" : "快速发起对话")
        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        titleLabel.textColor = .labelColor

        let headerSpacer = NSView()
        headerSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let wsPopup = NSPopUpButton(frame: .zero, pullsDown: false)
        wsPopup.controlSize = .small
        wsPopup.font = NSFont.systemFont(ofSize: 12)
        wsPopup.addItem(withTitle: "默认工作区")
        wsPopup.target = self
        wsPopup.action = #selector(workspaceSelectionChanged)
        wsPopup.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        wsPopup.widthAnchor.constraint(lessThanOrEqualToConstant: 200).isActive = true

        let closeBtn = NSButton(title: "Esc", target: self, action: #selector(closeClicked))
        closeBtn.bezelStyle = .inline
        closeBtn.controlSize = .small
        closeBtn.font = NSFont.monospacedSystemFont(ofSize: 10.5, weight: .medium)

        headerRow.addArrangedSubview(iconView)
        headerRow.addArrangedSubview(titleLabel)
        headerRow.addArrangedSubview(headerSpacer)
        headerRow.addArrangedSubview(wsPopup)
        headerRow.addArrangedSubview(closeBtn)

        // Input container
        let inputBox = NSView()
        inputBox.wantsLayer = true
        inputBox.layer?.cornerRadius = 10
        inputBox.layer?.backgroundColor = NSColor.textBackgroundColor.withAlphaComponent(0.55).cgColor
        inputBox.layer?.borderWidth = 1
        inputBox.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.6).cgColor
        inputBox.translatesAutoresizingMaskIntoConstraints = false

        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.drawsBackground = false
        scroll.borderType = .noBorder
        scroll.autohidesScrollers = true
        scroll.translatesAutoresizingMaskIntoConstraints = false

        let tv = QuickEntryTextView(frame: NSRect(x: 0, y: 0, width: 520, height: 106))
        tv.isRichText = false
        tv.importsGraphics = false
        tv.isAutomaticQuoteSubstitutionEnabled = false
        tv.isAutomaticDashSubstitutionEnabled = false
        tv.drawsBackground = false
        tv.font = NSFont.systemFont(ofSize: 14)
        tv.textColor = .labelColor
        tv.insertionPointColor = .labelColor
        tv.textContainerInset = NSSize(width: 8, height: 8)
        tv.isVerticallyResizable = true
        tv.isHorizontallyResizable = false
        tv.autoresizingMask = [.width]
        tv.textContainer?.widthTracksTextView = true
        tv.delegate = self
        tv.onSubmit = { [weak self] in self?.submitNewChat() }
        tv.onEscape = { [weak self] in self?.hide() }
        tv.onPasteImage = { [weak self] in self?.attachClipboardClicked() }
        scroll.documentView = tv

        let placeholder = NSTextField(labelWithString: "输入任务、问题或上下文…  Enter 发送 · Shift+Enter 换行 · Esc 关闭")
        placeholder.font = NSFont.systemFont(ofSize: 13.5)
        placeholder.textColor = .placeholderTextColor
        placeholder.isBezeled = false
        placeholder.drawsBackground = false
        placeholder.isEditable = false
        placeholder.isSelectable = false
        placeholder.translatesAutoresizingMaskIntoConstraints = false

        inputBox.addSubview(scroll)
        inputBox.addSubview(placeholder)
        NSLayoutConstraint.activate([
            scroll.topAnchor.constraint(equalTo: inputBox.topAnchor, constant: 2),
            scroll.bottomAnchor.constraint(equalTo: inputBox.bottomAnchor, constant: -2),
            scroll.leadingAnchor.constraint(equalTo: inputBox.leadingAnchor, constant: 2),
            scroll.trailingAnchor.constraint(equalTo: inputBox.trailingAnchor, constant: -2),
            placeholder.topAnchor.constraint(equalTo: inputBox.topAnchor, constant: 10),
            placeholder.leadingAnchor.constraint(equalTo: inputBox.leadingAnchor, constant: 14),
            placeholder.trailingAnchor.constraint(lessThanOrEqualTo: inputBox.trailingAnchor, constant: -14),
            inputBox.heightAnchor.constraint(equalToConstant: 118),
        ])

        // Attachments chip strip (hidden until populated)
        let attContainer = NSView()
        attContainer.translatesAutoresizingMaskIntoConstraints = false
        attContainer.isHidden = true
        let attStack = NSStackView()
        attStack.orientation = .horizontal
        attStack.spacing = 6
        attStack.alignment = .centerY
        attStack.translatesAutoresizingMaskIntoConstraints = false
        attContainer.addSubview(attStack)
        NSLayoutConstraint.activate([
            attStack.topAnchor.constraint(equalTo: attContainer.topAnchor),
            attStack.bottomAnchor.constraint(equalTo: attContainer.bottomAnchor),
            attStack.leadingAnchor.constraint(equalTo: attContainer.leadingAnchor),
            attStack.trailingAnchor.constraint(lessThanOrEqualTo: attContainer.trailingAnchor),
        ])

        // Status & post-submit quick jump row (hidden until needed)
        let stRow = NSStackView()
        stRow.orientation = .horizontal
        stRow.alignment = .centerY
        stRow.spacing = 8
        stRow.translatesAutoresizingMaskIntoConstraints = false
        stRow.isHidden = true

        let stLabel = NSTextField(labelWithString: "")
        stLabel.font = NSFont.systemFont(ofSize: 12)
        stLabel.textColor = .secondaryLabelColor
        stLabel.lineBreakMode = .byTruncatingTail

        let stSpacer = NSView()
        stSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let jumpBtn = NSButton(title: "唤起主窗跳转", target: self, action: #selector(jumpToCreatedChatClicked))
        jumpBtn.bezelStyle = .rounded
        jumpBtn.controlSize = .small
        jumpBtn.isHidden = true

        stRow.addArrangedSubview(stLabel)
        stRow.addArrangedSubview(stSpacer)
        stRow.addArrangedSubview(jumpBtn)

        // Bottom toolbar
        let footerRow = NSStackView()
        footerRow.orientation = .horizontal
        footerRow.alignment = .centerY
        footerRow.spacing = 8
        footerRow.translatesAutoresizingMaskIntoConstraints = false

        let clipBtn = NSButton(title: "附剪贴板", target: self, action: #selector(attachClipboardClicked))
        clipBtn.bezelStyle = .rounded
        clipBtn.controlSize = .small
        if let img = NSImage(systemSymbolName: "doc.on.clipboard", accessibilityDescription: nil) {
            clipBtn.image = img
            clipBtn.imagePosition = .imageLeading
        }

        let shotBtn = NSButton(title: "区域截屏", target: self, action: #selector(captureRegionClicked))
        shotBtn.bezelStyle = .rounded
        shotBtn.controlSize = .small
        if let img = NSImage(systemSymbolName: "camera.viewfinder", accessibilityDescription: nil) {
            shotBtn.image = img
            shotBtn.imagePosition = .imageLeading
        }

        let footerSpacer = NSView()
        footerSpacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let submitBtn = NSButton(title: "新建对话并发送", target: self, action: #selector(submitButtonClicked))
        submitBtn.bezelStyle = .rounded
        submitBtn.controlSize = .regular
        submitBtn.keyEquivalent = "\r"
        submitBtn.keyEquivalentModifierMask = [.command]

        footerRow.addArrangedSubview(clipBtn)
        footerRow.addArrangedSubview(shotBtn)
        footerRow.addArrangedSubview(footerSpacer)
        footerRow.addArrangedSubview(submitBtn)

        rootStack.addArrangedSubview(headerRow)
        rootStack.addArrangedSubview(inputBox)
        rootStack.addArrangedSubview(attContainer)
        rootStack.addArrangedSubview(stRow)
        rootStack.addArrangedSubview(footerRow)

        blur.addSubview(rootStack)
        p.contentView = blur

        NSLayoutConstraint.activate([
            rootStack.topAnchor.constraint(equalTo: blur.topAnchor),
            rootStack.bottomAnchor.constraint(equalTo: blur.bottomAnchor),
            rootStack.leadingAnchor.constraint(equalTo: blur.leadingAnchor),
            rootStack.trailingAnchor.constraint(equalTo: blur.trailingAnchor),
            headerRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -32),
            inputBox.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -32),
            attContainer.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -32),
            stRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -32),
            footerRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor, constant: -32),
        ])

        self.panel = p
        self.effectView = blur
        self.workspacePopup = wsPopup
        self.textView = tv
        self.placeholderLabel = placeholder
        self.attachmentsStack = attStack
        self.attachmentsContainer = attContainer
        self.statusRow = stRow
        self.statusLabel = stLabel
        self.jumpChatButton = jumpBtn
        self.sendButton = submitBtn
        self.clipboardButton = clipBtn
        self.captureButton = shotBtn

        applyTheme(currentTheme)
        return p
    }

    func textDidChange(_ notification: Notification) {
        updatePlaceholderVisibility()
    }

    private func updatePlaceholderVisibility() {
        let isEmpty = (textView?.string ?? "").isEmpty
        placeholderLabel?.isHidden = !isEmpty
    }

    private func setStatus(_ text: String, isError: Bool = false, showJumpButton: Bool = false) {
        guard let row = statusRow, let lbl = statusLabel, let jumpBtn = jumpChatButton else { return }
        if text.isEmpty && !showJumpButton {
            row.isHidden = true
            jumpBtn.isHidden = true
            return
        }
        row.isHidden = false
        lbl.stringValue = text
        lbl.textColor = isError ? .systemRed : .secondaryLabelColor
        jumpBtn.isHidden = !showJumpButton
        relayoutPanelHeight()
    }

    private func relayoutPanelHeight() {
        guard let p = panel else { return }
        let baseH: CGFloat = 232
        let extraAtt: CGFloat = (attachmentsContainer?.isHidden == false) ? 30 : 0
        let extraSt: CGFloat = (statusRow?.isHidden == false) ? 28 : 0
        let targetH = baseH + extraAtt + extraSt
        var frame = p.frame
        let delta = targetH - frame.height
        if abs(delta) > 1 {
            frame.origin.y -= delta
            frame.size.height = targetH
            p.setFrame(frame, display: true, animate: false)
        }
    }

    private func rebuildAttachmentChips() {
        guard let stack = attachmentsStack, let container = attachmentsContainer else { return }
        for view in stack.arrangedSubviews {
            stack.removeArrangedSubview(view)
            view.removeFromSuperview()
        }
        if attachments.isEmpty {
            container.isHidden = true
            relayoutPanelHeight()
            return
        }
        container.isHidden = false
        for (idx, att) in attachments.prefix(5).enumerated() {
            let prefix = att.kind == "image" ? "🖼 " : att.kind == "folder" ? "📁 " : "📎 "
            let shortName = att.name.count > 22 ? String(att.name.prefix(20)) + "…" : att.name
            let btn = NSButton(title: "\(prefix)\(shortName) ×", target: self, action: #selector(removeAttachmentChip(_:)))
            btn.tag = idx
            btn.bezelStyle = .inline
            btn.controlSize = .small
            btn.font = NSFont.systemFont(ofSize: 11)
            btn.toolTip = "点击移除附件：\(att.name)"
            stack.addArrangedSubview(btn)
        }
        if attachments.count > 5 {
            let more = NSTextField(labelWithString: "+\(attachments.count - 5)")
            more.font = NSFont.systemFont(ofSize: 11)
            more.textColor = .secondaryLabelColor
            stack.addArrangedSubview(more)
        }
        relayoutPanelHeight()
    }

    @objc private func removeAttachmentChip(_ sender: NSButton) {
        let idx = sender.tag
        guard idx >= 0 && idx < attachments.count else { return }
        attachments.remove(at: idx)
        rebuildAttachmentChips()
    }

    @objc private func closeClicked() {
        hide()
    }

    @objc private func workspaceSelectionChanged() {
        guard let popup = workspacePopup else { return }
        let idx = popup.indexOfSelectedItem
        if idx > 0 && idx - 1 < workspaces.count {
            UserDefaults.standard.set(workspaces[idx - 1].id, forKey: selectedWorkspaceDefaultsKey)
        } else {
            UserDefaults.standard.removeObject(forKey: selectedWorkspaceDefaultsKey)
        }
    }

    private func selectedWorkspace() -> QuickEntryWorkspaceOption? {
        guard let popup = workspacePopup else { return nil }
        let idx = popup.indexOfSelectedItem
        guard idx > 0 && idx - 1 < workspaces.count else { return nil }
        return workspaces[idx - 1]
    }

    private func fetchWorkspaces() {
        let base = adminBaseURLProvider()
        guard let url = URL(string: "\(base)/api/workspaces") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 3.0
        URLSession.shared.dataTask(with: req) { [weak self] data, _, err in
            guard let self = self, err == nil, let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let rawList = json["workspaces"] as? [[String: Any]] else {
                return
            }
            let parsed: [QuickEntryWorkspaceOption] = rawList.compactMap { item in
                guard let id = item["id"] as? String, !id.isEmpty else { return nil }
                let name = (item["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
                let folders = item["folders"] as? [String] ?? []
                return QuickEntryWorkspaceOption(id: id, name: name, defaultCwd: folders.first ?? "")
            }
            DispatchQueue.main.async {
                self.workspaces = parsed
                guard let popup = self.workspacePopup else { return }
                let savedId = UserDefaults.standard.string(forKey: self.selectedWorkspaceDefaultsKey) ?? ""
                popup.removeAllItems()
                popup.addItem(withTitle: "默认工作区")
                var selectedIdx = 0
                for (i, ws) in parsed.enumerated() {
                    popup.addItem(withTitle: ws.name)
                    if ws.id == savedId {
                        selectedIdx = i + 1
                    }
                }
                popup.selectItem(at: selectedIdx)
            }
        }.resume()
    }

    @objc private func attachClipboardClicked() {
        let pb = NSPasteboard.general

        // 1. Clipboard file URL
        if let urls = pb.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           let firstFile = urls.first {
            uploadAttachmentPayload(["localPath": firstFile.path], label: firstFile.lastPathComponent)
            return
        }

        // 2. Clipboard image
        if let image = NSImage(pasteboard: pb) {
            var pngData: Data? = nil
            if let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                let rep = NSBitmapImageRep(cgImage: cgImage)
                pngData = rep.representation(using: .png, properties: [:])
            } else if let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff) {
                pngData = rep.representation(using: .png, properties: [:])
            }
            if let data = pngData, !data.isEmpty {
                let filename = "clipboard-\(Int(Date().timeIntervalSince1970)).png"
                uploadAttachmentPayload([
                    "name": filename,
                    "mimeType": "image/png",
                    "dataBase64": data.base64EncodedString(),
                ], label: "剪贴板图片")
                return
            }
        }

        // 3. Clipboard text
        if let text = pb.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let lineCount = text.components(separatedBy: .newlines).count
            let filename = "clipboard-\(lineCount)lines.txt"
            uploadAttachmentPayload([
                "name": filename,
                "mimeType": "text/plain; charset=utf-8",
                "textContent": text,
            ], label: "剪贴板文本")
            return
        }

        setStatus("剪贴板为空，无可附加内容", isError: true)
    }

    @objc private func captureRegionClicked() {
        setStatus("请选择截屏区域（按 Esc 取消）…")
        hide()
        onRequestRegionCapture { [weak self] attachment, errorMsg in
            guard let self = self else { return }
            self.show(resetTransientStatus: false)
            if let att = attachment {
                self.attachments.append(att)
                self.rebuildAttachmentChips()
                self.setStatus("已附加区域截屏：\(att.name)")
            } else if let err = errorMsg, !err.isEmpty {
                self.setStatus(err, isError: err != "已取消截屏")
            } else {
                self.setStatus("")
            }
        }
    }

    private func uploadAttachmentPayload(_ body: [String: Any], label: String) {
        let base = adminBaseURLProvider()
        guard let url = URL(string: "\(base)/api/attachments"),
              let bodyData = try? JSONSerialization.data(withJSONObject: body, options: []) else {
            setStatus("无法构建附件上传请求", isError: true)
            return
        }
        setStatus("正在上传\(label)…")
        clipboardButton?.isEnabled = false
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = bodyData

        URLSession.shared.dataTask(with: req) { [weak self] data, resp, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.clipboardButton?.isEnabled = true
                let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                guard err == nil, statusCode >= 200, statusCode < 300,
                      let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let attDict = json["attachment"] as? [String: Any],
                      let attId = attDict["id"] as? String else {
                    let serverErr = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["error"] as? String
                    self.setStatus("上传失败：\(serverErr ?? err?.localizedDescription ?? "HTTP \(statusCode)")", isError: true)
                    return
                }
                let att = QuickEntryAttachment(
                    id: attId,
                    name: (attDict["name"] as? String) ?? label,
                    kind: (attDict["kind"] as? String) ?? "file",
                    rawDict: attDict
                )
                self.attachments.append(att)
                self.rebuildAttachmentChips()
                self.setStatus("已附加：\(att.name)")
            }
        }.resume()
    }

    @objc private func submitButtonClicked() {
        submitNewChat()
    }

    private func submitNewChat() {
        guard !isSubmitting else { return }
        let promptText = (textView?.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if promptText.isEmpty && attachments.isEmpty {
            if !lastCreatedChatId.isEmpty {
                jumpToCreatedChatClicked()
                return
            }
            setStatus("请先输入内容或附加剪贴板/截屏", isError: true)
            return
        }

        let base = adminBaseURLProvider()
        guard let url = URL(string: "\(base)/api/chats") else {
            setStatus("无效的管理服务地址", isError: true)
            return
        }

        let ws = selectedWorkspace()
        let firstLine = promptText.components(separatedBy: .newlines).first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let derivedTitle: String
        if !firstLine.isEmpty {
            derivedTitle = firstLine.count > 36 ? String(firstLine.prefix(35)) + "…" : firstLine
        } else if let firstAtt = attachments.first {
            derivedTitle = "快捷对话 · \(firstAtt.name)"
        } else {
            derivedTitle = "快捷对话"
        }

        var payload: [String: Any] = [
            "title": derivedTitle,
            "initialPrompt": promptText.isEmpty ? "请查看附件内容并协助处理。" : promptText,
            "initialAttachments": attachments.map { $0.rawDict },
        ]
        if let ws = ws {
            payload["workspaceId"] = ws.id
            if !ws.defaultCwd.isEmpty {
                payload["defaultCwd"] = ws.defaultCwd
            }
        }

        guard let bodyData = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            setStatus("请求参数序列化失败", isError: true)
            return
        }

        isSubmitting = true
        sendButton?.isEnabled = false
        setStatus("正在新建对话并发送…")

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = bodyData

        URLSession.shared.dataTask(with: req) { [weak self] data, resp, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isSubmitting = false
                self.sendButton?.isEnabled = true
                let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                guard err == nil, statusCode >= 200, statusCode < 300,
                      let data = data,
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let chatObj = json["chat"] as? [String: Any],
                      let chatId = chatObj["id"] as? String, !chatId.isEmpty else {
                    let serverErr = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["error"] as? String
                    self.setStatus("创建对话失败：\(serverErr ?? err?.localizedDescription ?? "HTTP \(statusCode)")", isError: true)
                    return
                }

                self.lastCreatedChatId = chatId
                self.textView?.string = ""
                self.updatePlaceholderVisibility()
                self.attachments.removeAll()
                self.rebuildAttachmentChips()
                self.setStatus("已新建对话并发送！按 Enter 或点击右侧按钮跳转主窗", isError: false, showJumpButton: true)
                self.onChatCreatedNotify(chatId)
            }
        }.resume()
    }

    @objc private func jumpToCreatedChatClicked() {
        let chatId = lastCreatedChatId
        guard !chatId.isEmpty else { return }
        hide()
        onOpenCreatedChat(chatId)
    }
}

private final class MainWorkbenchWebView: WKWebView {
    private func viewportPoint(_ event: NSEvent) -> (Double, Double) {
        let pt = convert(event.locationInWindow, from: nil)
        let x = pt.x.isFinite ? Double(pt.x) : 0
        let rawY = isFlipped ? pt.y : (bounds.height - pt.y)
        return (x, rawY.isFinite ? Double(rawY) : 0)
    }
    override func magnify(with event: NSEvent) {
        let phase = event.phase.contains(.began) ? "began" : event.phase.contains(.changed) ? "changed" : event.phase.contains(.ended) ? "ended" : event.phase.contains(.cancelled) ? "cancelled" : ""
        let mag = event.magnification.isFinite ? Double(event.magnification) : 0
        let (x, y) = viewportPoint(event)
        evaluateJavaScript("window.WorkbenchImageLightbox?.handleNativeMagnify?.('\(phase)',\(mag),\(x),\(y))", completionHandler: nil)
        super.magnify(with: event)
    }
    override func smartMagnify(with event: NSEvent) {
        let (x, y) = viewportPoint(event)
        evaluateJavaScript("window.WorkbenchImageLightbox?.handleNativeSmartMagnify?.(\(x),\(y))", completionHandler: nil)
        super.smartMagnify(with: event)
    }
}

final class BridgeAdminAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSToolbarDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private let appMode: String = {
        if let raw = ProcessInfo.processInfo.environment["WORKBENCH_BRIDGE_ENV"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() {
            if raw == "dev" || raw == "development" { return "dev" }
            if raw == "release" || raw == "prod" || raw == "production" { return "release" }
        }
        if let raw = Bundle.main.object(forInfoDictionaryKey: "WorkbenchMode") as? String,
           raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dev" {
            return "dev"
        }
        return "release"
    }()

    private var isDevMode: Bool { appMode == "dev" }
    private var appDisplayName: String { isDevMode ? "Agent Workbench Dev" : "Agent Workbench" }

    private let adminPort: Int = {
        if let raw = ProcessInfo.processInfo.environment["WORKBENCH_ADMIN_PORT"], let p = Int(raw), p > 0 {
            return p
        }
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchAdminPort") as? Int, fromPlist > 0 {
            return fromPlist
        }
        if let fromPlistStr = Bundle.main.object(forInfoDictionaryKey: "WorkbenchAdminPort") as? String,
           let p = Int(fromPlistStr), p > 0 {
            return p
        }
        if let rawEnv = ProcessInfo.processInfo.environment["WORKBENCH_BRIDGE_ENV"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased(),
           rawEnv == "dev" || rawEnv == "development" {
            return 18766
        }
        if let rawMode = Bundle.main.object(forInfoDictionaryKey: "WorkbenchMode") as? String,
           rawMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "dev" {
            return 18766
        }
        return 18765
    }()

    private var autoStartBridge: Bool {
        if let raw = ProcessInfo.processInfo.environment["WORKBENCH_AUTOSTART_BRIDGE"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() {
            if ["1", "true", "yes", "on"].contains(raw) { return true }
            if ["0", "false", "no", "off"].contains(raw) { return false }
        }
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchAutoStartBridge") as? Bool {
            return fromPlist
        }
        return !isDevMode
    }

    private var bundleBuildTime: String {
        (Bundle.main.object(forInfoDictionaryKey: "WorkbenchBuildTime") as? String) ?? ""
    }

    private var adminBaseURL: String { "http://127.0.0.1:\(adminPort)" }

    private var statusItem: NSStatusItem!
    private var statusHeaderItem: NSMenuItem!
    private var modeInfoItem: NSMenuItem!
    private var pauseToggleItem: NSMenuItem!

    private var window: UnifiedTitlebarWindow?
    private var containerView: NSView?
    private var webView: WKWebView?
    private var adminProcess: Process?
    private var pollTimer: Timer?

    // Unified macOS titlebar constants & state (aligned with 48px frontend top bar)
    private let unifiedHeaderHeight: CGFloat = 48.0
    private let trafficLightStartX: CGFloat = 16.0
    private let trafficLightSpacing: CGFloat = 20.0
    private let windowThemeDefaultsKey = "WorkbenchLastWindowTheme"
    private let windowThemeSourceDefaultsKey = "WorkbenchLastWindowThemeSource"
    private var effectiveAppearanceObservation: NSKeyValueObservation?
    private var isFullScreen = false
    private var isAdjustingTrafficLights = false
    private var trafficLightRepositionScheduled = false
    private weak var observedTitlebarView: NSView?
    private var titlebarFrameObserver: NSObjectProtocol?
    private var currentWindowThemeMode: String = {
        let ud = UserDefaults.standard, saved = ud.string(forKey: "WorkbenchLastWindowTheme")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "", src = ud.string(forKey: "WorkbenchLastWindowThemeSource")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if saved == "light" || (saved == "dark" && src == "user") { return saved }
        if saved == "dark" { ud.set("system", forKey: "WorkbenchLastWindowTheme"); if !src.isEmpty { ud.removeObject(forKey: "WorkbenchLastWindowThemeSource") } }
        return "system"
    }()
    private var currentWindowTheme: String = "light"

    // Embedded native child WKWebView pool (per chatId) for the Right Resource Workbench Browser tab
    private let mainBrowserHandlerName = "nativeBrowser"
    private let innerBrowserHandlerName = "nativeBrowserInner"
    private let nativeDesktopHandlerName = "nativeDesktop"

    // Native Desktop: Companion Quick Entry, Carbon Global Hotkey, Notifications & Unread Badge
    private var hotKeyRef: EventHotKeyRef?
    private var hotKeyEventHandlerRef: EventHandlerRef?
    private let hotKeySignature: OSType = 0x41574251 // 'AWBQ'
    private let hotKeyIdValue: UInt32 = 1
    private var quickEntryEnabled: Bool = true
    private var quickEntryHotkey: QuickEntryHotkeySpec = .releaseDefault
    private var quickEntryController: QuickEntryWindowController?
    private var quickEntryMenuItem: NSMenuItem?
    private var quickEntryToggleHotkeyItem: NSMenuItem?
    private var quickEntryHotkeySubmenu: NSMenu?
    private var floatingApprovalEnabled = true
    private var floatingApprovalController: FloatingApprovalController?
    private var floatingApprovalMenuItem: NSMenuItem?
    private var floatingApprovalPollTimer: Timer?
    private var floatingApprovalFetchInFlight = false
    private var floatingApprovalDefaultsKey: String { "WorkbenchFloatingApprovalEnabled_\(isDevMode ? "dev" : "release")" }
    private var voiceDictationController: NativeVoiceDictationController?
    private var unreadBadgeCount: Int = 0
    private var lastStatusSymbolName: String = "bolt.circle"
    private var lastStatusTooltip: String = ""
    private var userNotificationsReady: Bool = false
    private var userNotificationsAuthorized: Bool = false
    private var userNotificationsAuthStatus: String = "unknown"
    private var userNotificationsAlertSetting: String = "unknown"
    private var userNotificationsAlertStyle: String = "unknown"
    private var userNotificationsSoundSetting: String = "unknown"
    private var userNotificationsCenterSetting: String = "unknown"
    private var recentNativeNotificationIds: [String: TimeInterval] = [:]
    private let recentNativeNotificationDedupTTL: TimeInterval = 300.0
    private let recentNativeNotificationMaxEntries: Int = 500
    private var pendingNotificationClickEvent: [String: Any]? = nil
    private let logDateFormatter = ISO8601DateFormatter()
    private let hiddenBrowserMinSize = NSSize(width: 1280, height: 800)
    private let maxBackgroundTabsPerChat: Int = 8
    private let defaultBackgroundTabId: String = "bg-1"
    private var browserSlots: [String: BrowserChatSlot] = [:]
    private var automationSlots: [String: BrowserChatSlot] = [:]
    private var activeBackgroundTabIdByChat: [String: String] = [:]
    private var backgroundTabOrderByChat: [String: [String]] = [:]
    private var displayedBackgroundTabId: String = ""
    private var nativeBgTabSeq: Int = 0
    private var nativeBgPopupSeq: Int = 0
    private var popupWindows: [UUID: BrowserPopupEntry] = [:]
    private var activeDownloads: [ObjectIdentifier: ActiveDownloadRecord] = [:]
    private var reservedDownloadPaths: Set<String> = []
    private var activeChatId: String = "default"
    private var activeBrowserTabId: String = ""
    private var lastBrowserBoundsCSS: (x: Double, y: Double, width: Double, height: Double)?
    private var lastBrowserVisible = false
    private var lastBrowserDevtoolsOpen = false
    private var lastDisplayedSlotSource: BrowserSlotSource = .foreground
    private var isWorkbenchResizing = false
    private var overlayFreezeGen: Int = 0
    private var overlayFreezeTimeoutItem: DispatchWorkItem? = nil

    private var isRunning = false
    private var isPaused = false
    private var isConnected = false
    private var stopServerOnQuit = false
    private var serverVersionOutdated = false

    // Power management (on-demand App Nap & task-scoped idle system sleep prevention)
    private var activeTaskSleepAssertionToken: NSObjectProtocol?
    private var sleepAssertionReleaseWorkItem: DispatchWorkItem?
    private let sleepAssertionGraceInterval: TimeInterval = 60.0
    private var activeNativeBrowserCommandIds: Set<String> = []
    private var activeNativeBrowserCommandWatchdogs: [String: DispatchWorkItem] = [:]
    private var activeNativeBrowserCommandCount: Int { activeNativeBrowserCommandIds.count }
    private var serverActiveAgentRuns: Int = 0
    private var serverPendingBrowserCommands: Int = 0
    private var isRemoteStreamActive: Bool = false
    private var consecutiveIdlePolls: Int = 0
    private var lastStatusPollInterval: TimeInterval?
    private var lastApprovalPollInterval: TimeInterval?
    private var evictedSlotURLs = NativePerfPolicy.EvictedURLCache()

    // Screen lock & display/system sleep awareness
    private var isScreenLocked: Bool = false
    private var isDisplayAsleep: Bool = false
    private var distributedObservers: [NSObjectProtocol] = []
    private var workspaceObservers: [NSObjectProtocol] = []

    // Native direct SSE command stream & direct HTTP transport (bypasses main dashboard WKWebView)
    private var nativeBrowserSSEClient: NativeBrowserSSEClient?
    private var isNativeBrowserSSEConnected: Bool = false
    private var consecutiveZeroNativeSSEPolls: Int = 0
    private var mainWebViewNeedsReload: Bool = false

    // Remote viewport JPEG stream, host control banner, Soft-Lock curtain & Locked Use Guardian
    private var remoteViewportController: RemoteViewportStreamController?
    private var softLockCurtainController: SoftLockCurtainController?
    private var lockScreenGuardian: LockScreenGuardian?
    private var terminationSignalSources: [DispatchSourceSignal] = []
    private let terminationSignalQueue = DispatchQueue(label: "local.agent.workbench.terminationSignal", qos: .userInteractive)
    private var isHandlingTerminationSignal: Bool = false
    private var remoteControlBannerView: RemoteControlBannerView?
    private var lastActiveForegroundTabIdByChat: [String: String] = [:]
    private var foregroundSlotActiveSeq: UInt64 = 0
    private var recentNativeCommandIds: [String: TimeInterval] = [:]
    private let recentNativeCommandDedupTTL: TimeInterval = 300.0
    private let recentNativeCommandMaxEntries: Int = 500
    private let nativeDirectHttpQueue = DispatchQueue(label: "local.agent.workbench.nativeDirectHttp", qos: .userInitiated)
    private var directApiSession: URLSession?

    private static let urlPathSegmentAllowed: CharacterSet = {
        var set = CharacterSet.alphanumerics
        set.insert(charactersIn: "-_.~")
        return set
    }()

    private var codeDir: String {
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchCodeDir") as? String, !fromPlist.isEmpty {
            if fromPlist == "__BUNDLED__" {
                if let resPath = Bundle.main.resourcePath {
                    return (resPath as NSString).appendingPathComponent("app")
                }
            } else {
                return fromPlist
            }
        }
        if let resPath = Bundle.main.resourcePath {
            let bundledApp = (resPath as NSString).appendingPathComponent("app")
            let bundledEntry = (bundledApp as NSString).appendingPathComponent("src/admin-server.mjs")
            if FileManager.default.fileExists(atPath: bundledEntry) {
                return bundledApp
            }
        }
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchRootDir") as? String, !fromPlist.isEmpty {
            return fromPlist
        }
        return (NSHomeDirectory() as NSString).appendingPathComponent("agent-workbench")
    }

    private var dataDir: String {
        if let fromEnv = ProcessInfo.processInfo.environment["WORKBENCH_BRIDGE_DATA_DIR"], !fromEnv.isEmpty {
            return fromEnv
        }
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchDataDir") as? String, !fromPlist.isEmpty {
            return fromPlist
        }
        if isDevMode {
            return (codeDir as NSString).appendingPathComponent(".dev-runtime")
        }
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchRootDir") as? String, !fromPlist.isEmpty {
            return fromPlist
        }
        return (NSHomeDirectory() as NSString).appendingPathComponent("agent-workbench")
    }

    private var stateDir: String {
        (dataDir as NSString).appendingPathComponent("state")
    }

    private var nodePath: String {
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchNodePath") as? String,
           FileManager.default.isExecutableFile(atPath: fromPlist) {
            return fromPlist
        }
        let candidates = [
            "/usr/local/bin/node",
            "/opt/homebrew/bin/node",
        ]
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) {
            return c
        }
        return "/usr/bin/env"
    }

    private var bundledEnvPath: String {
        if let fromPlist = Bundle.main.object(forInfoDictionaryKey: "WorkbenchEnvPath") as? String, !fromPlist.isEmpty {
            return fromPlist
        }
        return "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.regular)
        NSWindow.allowsAutomaticWindowTabbing = false
        setupScreenAndPowerObservers()
        _ = ensureLockScreenGuardian()
        setupTerminationSignalHandlers()
        loadQuickEntryHotkeyPreferences()
        floatingApprovalEnabled = UserDefaults.standard.object(forKey: floatingApprovalDefaultsKey) as? Bool ?? true
        setupMainMenu()
        setupStatusBar()
        setupWindow()
        effectiveAppearanceObservation = NSApp.observe(\.effectiveAppearance, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { guard let self = self, self.currentWindowThemeMode == "system" else { return }; self.applyWindowTheme("system", persist: false) }
        }
        setupNotifications()
        setupQuickEntryHotkey()
        ensureAdminServerThenLoad()
        rescheduleAdaptivePollTimers()
    }

    func applicationDidBecomeActive(_ notification: Notification) { floatingApprovalController?.hide(); handleAppActiveStateChanged(active: true) }
    func applicationDidResignActive(_ notification: Notification) { handleAppActiveStateChanged(active: false) }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        cancelTerminationSignalHandlers()
        effectiveAppearanceObservation?.invalidate(); effectiveAppearanceObservation = nil
        pollTimer?.invalidate()
        pollTimer = nil
        floatingApprovalPollTimer?.invalidate(); floatingApprovalPollTimer = nil
        floatingApprovalController?.hide(); floatingApprovalController = nil
        stopNativeBrowserSSE()
        stopRemoteViewportStream()
        lockScreenGuardian?.shutdown(reason: "app_will_terminate")
        lockScreenGuardian = nil
        if softLockCurtainController?.mode != .lockedUse {
            softLockCurtainController?.exit(notify: false)
        }
        softLockCurtainController = nil
        teardownScreenAndPowerObservers()
        releasePowerAssertions()
        directApiSession?.invalidateAndCancel()
        directApiSession = nil
        unregisterQuickEntryHotkey()
        if let handlerRef = hotKeyEventHandlerRef {
            RemoveEventHandler(handlerRef)
            hotKeyEventHandlerRef = nil
        }
        quickEntryController?.hide()
        quickEntryController = nil
        voiceDictationController?.stopAll()
        voiceDictationController = nil
        if let obs = titlebarFrameObserver {
            NotificationCenter.default.removeObserver(obs)
            titlebarFrameObserver = nil
        }
        observedTitlebarView = nil
        cancelAllActiveDownloads()
        teardownBrowserWebView()
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: mainBrowserHandlerName)
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: nativeDesktopHandlerName)
        if stopServerOnQuit {
            stopAdminServerProcess()
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender !== self.window { return handleNonMainWindowShouldClose(sender) }
        voiceDictationController?.stop(sessionId: nil, emitEnd: true)
        setForegroundBrowsersPassThrough(false)
        sender.orderOut(nil)
        return false
    }

    private func handleNonMainWindowShouldClose(_ sender: NSWindow) -> Bool {
        if let popup = popupEntry(for: sender) {
            closePopupEntry(popup, closeWindow: false)
        }
        return true
    }

    func windowWillClose(_ notification: Notification) {
        if let win = notification.object as? NSWindow,
           let popup = popupEntry(for: win) {
            closePopupEntry(popup, closeWindow: false)
        }
    }

    func windowDidResize(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        repositionTrafficLights()
        if lastBrowserVisible {
            applyBrowserBounds()
        }
        layoutRemoteControlBanner()
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        if lastBrowserVisible {
            applyBrowserBounds()
        }
        layoutRemoteControlBanner()
    }

    func windowDidBecomeKey(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        floatingApprovalController?.hide()
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        reloadMainWebViewIfNeeded(reason: "window-became-key")
    }

    func windowDidResignKey(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        setForegroundBrowsersPassThrough(false)
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
    }

    func windowDidMiniaturize(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        notifyRemoteDisplayStateChanged()
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        if lastBrowserVisible {
            applyBrowserBounds()
        }
        layoutRemoteControlBanner()
        notifyRemoteDisplayStateChanged()
    }

    func windowDidChangeBackingProperties(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        if lastBrowserVisible {
            applyBrowserBounds()
        }
    }

    func windowDidChangeScreen(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        if lastBrowserVisible {
            applyBrowserBounds()
        }
    }

    func windowWillEnterFullScreen(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        isFullScreen = true
        notifyFullScreenChange(true)
    }

    func windowDidEnterFullScreen(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        isFullScreen = true
        notifyFullScreenChange(true)
        if lastBrowserVisible {
            applyBrowserBounds()
        }
        layoutRemoteControlBanner()
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        guard window === self.window else { return }
        isFullScreen = false
        notifyFullScreenChange(false)
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
    }

    func windowWillExitFullScreen(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        isFullScreen = false
        notifyFullScreenChange(false)
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        guard (notification.object as? NSWindow) === self.window else { return }
        isFullScreen = false
        notifyFullScreenChange(false)
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        if lastBrowserVisible {
            applyBrowserBounds()
        }
        layoutRemoteControlBanner()
    }

    func windowDidFailToExitFullScreen(_ window: NSWindow) {
        guard window === self.window else { return }
        isFullScreen = true
        notifyFullScreenChange(true)
    }

    // MARK: - NSToolbarDelegate (empty transparent unified toolbar for 48px integrated titlebar)

    func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        []
    }

    func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        []
    }

    func toolbarSelectableItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] {
        []
    }

    // MARK: - Main Menu (enables Cmd+C / Cmd+V / Cmd+A / Cmd+W / Cmd+R in WKWebView)

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu(title: appDisplayName)
        appMenu.addItem(withTitle: isDevMode ? "打开开发控制台" : "打开管理控制台", action: #selector(showMainWindow), keyEquivalent: "o")
        appMenu.addItem(withTitle: "打开全局快发窗", action: #selector(openQuickEntryFromMenu), keyEquivalent: "n")
        appMenu.addItem(withTitle: "打印...", action: #selector(printCurrentWebViewFromMenu), keyEquivalent: "p")
        appMenu.addItem(withTitle: "刷新界面", action: #selector(reloadWebView), keyEquivalent: "r")
        let restartServerItem = appMenu.addItem(
            withTitle: isDevMode ? "重启 Dev 后端服务（加载最新源码）" : "重启后台管理服务",
            action: #selector(restartAdminServerFromMenu),
            keyEquivalent: "R"
        )
        restartServerItem.keyEquivalentModifierMask = [.command, .shift]
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "进入远程托管遮罩（纯黑）", action: #selector(enterSoftLockBlackFromMenu), keyEquivalent: "")
        appMenu.addItem(withTitle: "进入远程托管遮罩（壁纸）", action: #selector(enterSoftLockWallpaperFromMenu), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "隐藏窗口", action: #selector(hideMainWindow), keyEquivalent: "w")
        appMenu.addItem(NSMenuItem.separator())
        if isDevMode {
            appMenu.addItem(withTitle: "退出开发版并停止 Dev 服务", action: #selector(quitAndStopService), keyEquivalent: "q")
            appMenu.addItem(withTitle: "退出开发版（保持 Dev 服务运行）", action: #selector(quitKeepService), keyEquivalent: "")
        } else {
            appMenu.addItem(withTitle: "退出客户端（保持后台服务运行）", action: #selector(quitKeepService), keyEquivalent: "q")
            appMenu.addItem(withTitle: "退出客户端并停止自动回复", action: #selector(quitAndStopService), keyEquivalent: "")
        }
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu

        NSApp.mainMenu = mainMenu
    }

    // MARK: - Menu Bar Status Item

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusIcon(
            symbolName: isDevMode ? "hammer.circle" : "bolt.circle",
            tooltip: "\(appDisplayName) (:\(adminPort)) — 连接中"
        )

        let menu = NSMenu()

        modeInfoItem = NSMenuItem(
            title: isDevMode ? "模式：开发版 (Dev · :\(adminPort))" : "模式：构建版 (Release · :\(adminPort))",
            action: nil,
            keyEquivalent: ""
        )
        modeInfoItem.isEnabled = false
        menu.addItem(modeInfoItem)

        statusHeaderItem = NSMenuItem(title: "状态：连接中...", action: nil, keyEquivalent: "")
        statusHeaderItem.isEnabled = false
        menu.addItem(statusHeaderItem)
        menu.addItem(NSMenuItem.separator())

        let openItem = NSMenuItem(title: isDevMode ? "打开开发控制台" : "打开管理控制台", action: #selector(showMainWindow), keyEquivalent: "o")
        openItem.target = self
        menu.addItem(openItem)

        let quickItem = NSMenuItem(
            title: "快速发起对话（\(quickEntryHotkey.displayString)）",
            action: #selector(openQuickEntryFromMenu),
            keyEquivalent: ""
        )
        quickItem.target = self
        quickEntryMenuItem = quickItem
        menu.addItem(quickItem)

        let hotkeyParent = NSMenuItem(title: "全局快发快捷键", action: nil, keyEquivalent: "")
        let hotkeyMenu = NSMenu(title: "全局快发快捷键")
        let toggleHotkeyItem = NSMenuItem(
            title: "启用全局快捷键",
            action: #selector(toggleQuickEntryHotkeyFromMenu),
            keyEquivalent: ""
        )
        toggleHotkeyItem.target = self
        quickEntryToggleHotkeyItem = toggleHotkeyItem
        hotkeyMenu.addItem(toggleHotkeyItem)
        hotkeyMenu.addItem(NSMenuItem.separator())

        for (idx, preset) in QuickEntryHotkeySpec.presets.enumerated() {
            let pItem = NSMenuItem(title: preset.title, action: #selector(selectQuickEntryPreset(_:)), keyEquivalent: "")
            pItem.target = self
            pItem.tag = idx
            hotkeyMenu.addItem(pItem)
        }
        hotkeyMenu.addItem(NSMenuItem.separator())

        let customItem = NSMenuItem(title: "自定义快捷键…", action: #selector(rebindQuickEntryHotkeyCustom), keyEquivalent: "")
        customItem.target = self
        hotkeyMenu.addItem(customItem)

        let resetItem = NSMenuItem(
            title: "恢复默认（\(defaultQuickEntryHotkey().displayString)）",
            action: #selector(resetQuickEntryHotkeyDefault),
            keyEquivalent: ""
        )
        resetItem.target = self
        hotkeyMenu.addItem(resetItem)

        hotkeyParent.submenu = hotkeyMenu
        quickEntryHotkeySubmenu = hotkeyMenu
        menu.addItem(hotkeyParent)
        refreshQuickEntryMenuState()

        let floatingItem = NSMenuItem(title: "非抢焦悬浮审批卡", action: #selector(toggleFloatingApprovalFromMenu), keyEquivalent: "")
        floatingItem.target = self
        floatingItem.state = floatingApprovalEnabled ? .on : .off
        floatingApprovalMenuItem = floatingItem
        menu.addItem(floatingItem)

        menu.addItem(NSMenuItem.separator())

        pauseToggleItem = NSMenuItem(title: isDevMode ? "启动桥接服务" : "暂停自动回复", action: #selector(togglePauseFromMenu), keyEquivalent: "p")
        pauseToggleItem.target = self
        menu.addItem(pauseToggleItem)

        let restartItem = NSMenuItem(title: "重启桥接服务", action: #selector(restartBridgeFromMenu), keyEquivalent: "")
        restartItem.target = self
        menu.addItem(restartItem)

        let restartAdminItem = NSMenuItem(
            title: isDevMode ? "重启 Dev 后端服务（加载最新源码）" : "重启后台管理服务",
            action: #selector(restartAdminServerFromMenu),
            keyEquivalent: ""
        )
        restartAdminItem.target = self
        menu.addItem(restartAdminItem)

        menu.addItem(NSMenuItem.separator())

        let softLockBlackItem = NSMenuItem(
            title: "进入远程托管遮罩（纯黑）",
            action: #selector(enterSoftLockBlackFromMenu),
            keyEquivalent: ""
        )
        softLockBlackItem.target = self
        menu.addItem(softLockBlackItem)

        let softLockWallpaperItem = NSMenuItem(
            title: "进入远程托管遮罩（壁纸）",
            action: #selector(enterSoftLockWallpaperFromMenu),
            keyEquivalent: ""
        )
        softLockWallpaperItem.target = self
        menu.addItem(softLockWallpaperItem)

        menu.addItem(NSMenuItem.separator())

        let browserItem = NSMenuItem(title: "在浏览器中打开 (:\(adminPort))", action: #selector(openInBrowser), keyEquivalent: "")
        browserItem.target = self
        menu.addItem(browserItem)

        let logsItem = NSMenuItem(title: isDevMode ? "打开 Dev 数据目录 (.dev-runtime)" : "打开状态与日志目录", action: #selector(openStateFolder), keyEquivalent: "")
        logsItem.target = self
        menu.addItem(logsItem)

        if isDevMode {
            let sourceItem = NSMenuItem(title: "打开源码目录", action: #selector(openCodeFolder), keyEquivalent: "")
            sourceItem.target = self
            menu.addItem(sourceItem)
        }

        menu.addItem(NSMenuItem.separator())

        if isDevMode {
            let quitStopItem = NSMenuItem(title: "退出开发版并停止 Dev 服务", action: #selector(quitAndStopService), keyEquivalent: "")
            quitStopItem.target = self
            menu.addItem(quitStopItem)

            let quitKeepItem = NSMenuItem(title: "退出开发版（保持 Dev 服务运行）", action: #selector(quitKeepService), keyEquivalent: "")
            quitKeepItem.target = self
            menu.addItem(quitKeepItem)
        } else {
            let quitKeepItem = NSMenuItem(title: "退出客户端（保持后台服务运行）", action: #selector(quitKeepService), keyEquivalent: "")
            quitKeepItem.target = self
            menu.addItem(quitKeepItem)

            let quitStopItem = NSMenuItem(title: "退出客户端并停止自动回复", action: #selector(quitAndStopService), keyEquivalent: "")
            quitStopItem.target = self
            menu.addItem(quitStopItem)
        }

        statusItem.menu = menu
    }

    private func updateStatusIcon(symbolName: String, tooltip: String) {
        lastStatusSymbolName = symbolName
        lastStatusTooltip = tooltip
        guard let button = statusItem.button else { return }
        let resolvedSymbol = isDevMode
            ? (symbolName.hasPrefix("exclamationmark") ? "exclamationmark.triangle.fill" : "hammer.circle.fill")
            : symbolName
        let badgeSuffix = unreadBadgeCount > 0 ? " \(unreadBadgeCount > 99 ? "99+" : "\(unreadBadgeCount)")" : ""
        if let img = NSImage(systemSymbolName: resolvedSymbol, accessibilityDescription: appDisplayName) {
            img.isTemplate = true
            button.image = img
            if isDevMode {
                button.imagePosition = .imageLeft
                button.title = " DEV\(badgeSuffix)"
            } else if !badgeSuffix.isEmpty {
                button.imagePosition = .imageLeft
                button.title = badgeSuffix
            } else {
                button.imagePosition = .imageOnly
                button.title = ""
            }
        } else {
            button.title = isDevMode ? "🛠 DEV\(badgeSuffix)" : "⚡\(badgeSuffix)"
        }
        button.toolTip = unreadBadgeCount > 0 ? "\(tooltip) · \(unreadBadgeCount) 项待处理" : tooltip
    }

    // MARK: - Main Window + WKWebView

    private func setupWindow() {
        let contentRect = NSRect(x: 0, y: 0, width: 1180, height: 780)
        let win = UnifiedTitlebarWindow(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.title = isDevMode
            ? "[DEV] Agent Workbench — 开发控制台 (:\(adminPort))"
            : "Agent Workbench — 管理控制台"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.titlebarSeparatorStyle = .none
        win.isMovableByWindowBackground = false
        win.acceptsMouseMovedEvents = true
        win.collectionBehavior.insert(.fullScreenPrimary)

        let toolbar = NSToolbar(identifier: "WorkbenchUnifiedTitlebar")
        toolbar.delegate = self
        toolbar.allowsUserCustomization = false
        toolbar.autosavesConfiguration = false
        toolbar.displayMode = .iconOnly
        win.toolbar = toolbar
        win.toolbarStyle = .unified

        win.minSize = NSSize(width: 900, height: 600)
        win.center()
        if isDevMode {
            let origin = win.frame.origin
            win.setFrameOrigin(NSPoint(x: origin.x + 36, y: max(40, origin.y - 36)))
        }
        win.delegate = self
        win.isReleasedWhenClosed = false
        win.onLayoutTrafficLights = { [weak self] in
            self?.repositionTrafficLights()
        }

        let container = NSView(frame: contentRect)
        container.wantsLayer = true
        container.autoresizingMask = [.width, .height]

        let cfg = WKWebViewConfiguration()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        let nativeFlagScript = WKUserScript(
            source: """
            window.__WORKBENCH_NATIVE_BROWSER__ = true;
            window.__WORKBENCH_NATIVE_DESKTOP__ = true;
            window.__WORKBENCH_NATIVE_VOICE__ = true;
            window.__WORKBENCH_APP_MODE__ = \(isDevMode ? "'dev'" : "'release'");
            window.__WORKBENCH_NATIVE_MAC_TITLEBAR__ = true;
            window.__WORKBENCH_MAC_FULLSCREEN__ = false;
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        cfg.userContentController.addUserScript(nativeFlagScript)
        cfg.userContentController.addUserScript(
            buildPrintBridgeUserScript(handlerName: nativeDesktopHandlerName, forMainFrameOnly: true)
        )
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: mainBrowserHandlerName)
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: nativeDesktopHandlerName)

        let wv = MainWorkbenchWebView(frame: container.bounds, configuration: cfg)
        wv.autoresizingMask = [.width, .height]
        wv.uiDelegate = self
        wv.navigationDelegate = self
        let modeBadgeHtml = isDevMode
            ? "<span style=\"display:inline-block;padding:2px 8px;margin-right:8px;border-radius:4px;background:#f59e0b;color:#111;font-weight:700;font-size:12px;\">DEV</span>"
            : ""
        currentWindowTheme = resolveWindowTheme(for: currentWindowThemeMode); let initialBg = currentWindowTheme == "light" ? "#fcfcfc" : "#0a0a0a"
        let initialFg = currentWindowTheme == "light" ? "#71717b" : "#a1a1aa"
        wv.loadHTMLString(
            """
            <html><body style="font-family:-apple-system;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;color:\(initialFg);background:\(initialBg);">
              <div>\(modeBadgeHtml)正在连接 \(appDisplayName) 本地管理服务 (127.0.0.1:\(adminPort))...</div>
            </body></html>
            """,
            baseURL: nil
        )

        container.addSubview(wv)
        win.contentView = container
        self.window = win
        self.containerView = container
        self.webView = wv

        setupRemoteControlBannerIfNeeded()
        applyWindowTheme(currentWindowThemeMode, persist: false)
        showMainWindow()
    }

    private func installTitlebarObserverIfNeeded(on titlebarView: NSView) {
        if observedTitlebarView === titlebarView { return }
        if let obs = titlebarFrameObserver {
            NotificationCenter.default.removeObserver(obs)
            titlebarFrameObserver = nil
        }
        observedTitlebarView = titlebarView
        titlebarView.postsFrameChangedNotifications = true
        titlebarFrameObserver = NotificationCenter.default.addObserver(
            forName: NSView.frameDidChangeNotification,
            object: titlebarView,
            queue: .main
        ) { [weak self] _ in
            self?.scheduleTrafficLightsReposition()
        }
    }

    private func scheduleTrafficLightsReposition() {
        guard !trafficLightRepositionScheduled else { return }
        trafficLightRepositionScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.trafficLightRepositionScheduled = false
            self.repositionTrafficLights()
        }
    }

    private func repositionTrafficLights() {
        guard !isAdjustingTrafficLights else { return }
        guard let win = window else { return }
        guard !isFullScreen, !win.styleMask.contains(.fullScreen) else { return }

        guard let closeBtn = win.standardWindowButton(.closeButton),
              let minBtn = win.standardWindowButton(.miniaturizeButton),
              let zoomBtn = win.standardWindowButton(.zoomButton),
              let titlebarView = closeBtn.superview,
              minBtn.superview === titlebarView,
              zoomBtn.superview === titlebarView,
              titlebarView.window === win else {
            return
        }

        installTitlebarObserverIfNeeded(on: titlebarView)

        let titlebarHeight = titlebarView.bounds.height
        guard titlebarHeight > 0 else { return }

        isAdjustingTrafficLights = true
        defer { isAdjustingTrafficLights = false }

        let buttons = [closeBtn, minBtn, zoomBtn]
        for (idx, btn) in buttons.enumerated() {
            let btnSize = btn.frame.size
            guard btnSize.height > 0 else { continue }
            let targetX = trafficLightStartX + CGFloat(idx) * trafficLightSpacing
            let rawY = titlebarView.isFlipped
                ? round((unifiedHeaderHeight - btnSize.height) / 2.0)
                : round(titlebarHeight - (unifiedHeaderHeight / 2.0) - (btnSize.height / 2.0))
            let maxY = max(0.0, titlebarHeight - btnSize.height)
            let targetY = min(max(rawY, 0.0), maxY)
            if abs(btn.frame.origin.x - targetX) > 0.5 || abs(btn.frame.origin.y - targetY) > 0.5 {
                btn.setFrameOrigin(NSPoint(x: targetX, y: targetY))
            }
        }
    }

    private func notifyFullScreenChange(_ fullscreen: Bool, forceDispatch: Bool = false) {
        let valueLiteral = fullscreen ? "true" : "false"
        let condition = forceDispatch ? "true" : "prev !== next"
        let js = """
        (function() {
          var next = \(valueLiteral);
          var prev = !!window.__WORKBENCH_MAC_FULLSCREEN__;
          window.__WORKBENCH_MAC_FULLSCREEN__ = next;
          if (\(condition)) {
            window.dispatchEvent(new CustomEvent('workbench-native-fullscreen', { detail: { fullscreen: next } }));
          }
        })();
        """
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func handleWindowStartDrag() {
        guard let win = window else { return }
        guard !isFullScreen, !win.styleMask.contains(.fullScreen) else { return }
        guard (NSEvent.pressedMouseButtons & 1) != 0 else {
            win.clearLastLeftMouseDownEvent()
            return
        }
        let currentEvt = NSApp.currentEvent
        let dragEvent: NSEvent?
        if let evt = currentEvt,
           (evt.type == .leftMouseDown || evt.type == .leftMouseDragged),
           evt.window === win {
            dragEvent = evt
        } else if let fallback = win.lastLeftMouseDownEvent, fallback.window === win {
            dragEvent = fallback
        } else if let evt = currentEvt,
                  (evt.type == .leftMouseDown || evt.type == .leftMouseDragged) {
            dragEvent = evt
        } else {
            dragEvent = nil
        }
        guard let evt = dragEvent else { return }
        if evt.type == .leftMouseDown && evt.clickCount >= 2 {
            return
        }
        win.performDrag(with: evt)
        win.clearLastLeftMouseDownEvent()
    }

    private func handleWindowToggleZoom() {
        guard let win = window else { return }
        guard !isFullScreen, !win.styleMask.contains(.fullScreen) else { return }
        let pref = (UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        switch pref {
        case "minimize":
            win.miniaturize(nil)
        case "none":
            break
        default:
            win.performZoom(nil)
        }
    }

    private func resolvedNSAppearance(for mode: String) -> NSAppearance? { mode == "system" ? nil : NSAppearance(named: mode == "dark" ? .darkAqua : .aqua) }
    private func resolveWindowTheme(for mode: String, hint: String? = nil) -> String {
        if mode == "light" || mode == "dark" { return mode }
        if let match = NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) { return match == .darkAqua ? "dark" : "light" }
        return (hint?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "") == "dark" ? "dark" : "light"
    }
    private func applyWindowTheme(_ rawMode: String, persist: Bool = true, markUserSource: Bool = false, resolvedHint: String? = nil) {
        let mode = rawMode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard mode == "system" || mode == "light" || mode == "dark" else { return }
        let normalized = resolveWindowTheme(for: mode, hint: resolvedHint)
        currentWindowThemeMode = mode; currentWindowTheme = normalized
        if persist {
            let ud = UserDefaults.standard; ud.set(mode, forKey: windowThemeDefaultsKey)
            if markUserSource && (mode == "dark" || mode == "light") { ud.set("user", forKey: windowThemeSourceDefaultsKey) }
            else if mode == "system" { ud.removeObject(forKey: windowThemeSourceDefaultsKey) }
        }
        let isDark = (normalized == "dark"), appearance = resolvedNSAppearance(for: mode)
        let bgColor = isDark ? NSColor(srgbRed: 10.0 / 255.0, green: 10.0 / 255.0, blue: 10.0 / 255.0, alpha: 1.0) : NSColor(srgbRed: 252.0 / 255.0, green: 252.0 / 255.0, blue: 252.0 / 255.0, alpha: 1.0)
        window?.appearance = appearance; window?.backgroundColor = bgColor; containerView?.layer?.backgroundColor = bgColor.cgColor; webView?.underPageBackgroundColor = bgColor
        remoteControlBannerView?.applyTheme(normalized); quickEntryController?.applyTheme(mode); floatingApprovalController?.setAppearance(theme: mode)
        for popup in popupWindows.values { popup.window.appearance = appearance }
    }

    @objc private func showMainWindow() {
        _ = showMainWindowAndReportReload()
    }

    @discardableResult
    private func showMainWindowAndReportReload() -> Bool {
        guard let win = window else { return false }
        if win.isMiniaturized {
            win.deminiaturize(nil)
        }
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        repositionTrafficLights()
        scheduleTrafficLightsReposition()
        return reloadMainWebViewIfNeeded(reason: "show-main-window")
    }

    @objc private func hideMainWindow() {
        if let keyWin = NSApp.keyWindow, popupEntry(for: keyWin) != nil { keyWin.performClose(nil); return }
        voiceDictationController?.stop(sessionId: nil, emitEnd: true)
        window?.orderOut(nil)
    }

    @discardableResult
    private func reloadMainWebViewIfNeeded(reason: String) -> Bool {
        guard mainWebViewNeedsReload else { return false }
        guard !isScreenLocked && !isDisplayAsleep else { return false }
        mainWebViewNeedsReload = false
        logNativeBrowser("auto-reloading main dashboard WKWebView (\(reason))")
        reloadMainDashboardWebView()
        return true
    }

    private func reloadMainDashboardWebView() {
        mainWebViewNeedsReload = false
        voiceDictationController?.stopAll()
        hideBrowserWebView(disableInspect: true)
        if let url = URL(string: adminBaseURL) {
            webView?.load(URLRequest(url: url))
        }
    }

    @objc private func reloadWebView() {
        if let keyWin = NSApp.keyWindow, let popup = popupEntry(for: keyWin) {
            popup.webView.reload()
            return
        }
        reloadMainDashboardWebView()
    }

    @objc private func printCurrentWebViewFromMenu() {
        if let keyWin = NSApp.keyWindow, let popup = popupEntry(for: keyWin) {
            printWebView(popup.webView)
            return
        }
        if let win = window,
           let responderView = win.firstResponder as? NSView {
            var cur: NSView? = responderView
            while let v = cur {
                if let candidate = v as? WKWebView {
                    if let bgWV = candidate as? BackgroundAutomationWebView,
                       let bgSlot = automationSlot(for: candidate),
                       bgSlot.activeAutomationCommandIds.isEmpty,
                       bgWV.isInteractiveVisible,
                       !bgWV.isHidden,
                       !bgWV.passThroughMouseEvents {
                        bgWV.recordUserInteraction()
                    }
                    if !isSilentBackgroundWebView(candidate) {
                        printWebView(candidate)
                        return
                    }
                    break
                }
                cur = v.superview
            }
        }
        printWebView(webView)
    }

    // MARK: - Power Management (App Nap Suppression & Task-Scoped Sleep Prevention) + Screen Lock Observers

    private func releasePowerAssertions() {
        sleepAssertionReleaseWorkItem?.cancel()
        sleepAssertionReleaseWorkItem = nil
        for (_, item) in activeNativeBrowserCommandWatchdogs {
            item.cancel()
        }
        activeNativeBrowserCommandWatchdogs.removeAll()
        activeNativeBrowserCommandIds.removeAll()
        serverActiveAgentRuns = 0
        serverPendingBrowserCommands = 0
        isRemoteStreamActive = false
        if let token = activeTaskSleepAssertionToken {
            ProcessInfo.processInfo.endActivity(token)
            activeTaskSleepAssertionToken = nil
        }
    }

    private var hasActiveWorkbenchTask: Bool {
        NativePerfPolicy.AdaptivePollSchedule.shouldHoldHighPriorityActivity(
            hasActiveAgentRuns: serverActiveAgentRuns > 0,
            hasPendingBrowserCommands: serverPendingBrowserCommands > 0,
            hasActiveNativeBrowserCommands: activeNativeBrowserCommandCount > 0,
            isRemoteStreamActive: isRemoteStreamActive,
            lockedUseActive: lockScreenGuardian?.isLockedUseActive ?? false
        )
    }

    private func handleAppActiveStateChanged(active: Bool) {
        consecutiveIdlePolls = 0
        rescheduleAdaptivePollTimers()
        if active { refreshStatus() } else { pollFloatingApprovalInboxIfNeeded() }
    }

    private func syncPollScheduleOnSystemEvent(wake: Bool) {
        if wake { consecutiveIdlePolls = 0 }
        rescheduleAdaptivePollTimers()
        if wake { refreshStatus(); pollFloatingApprovalInboxIfNeeded() }
    }

    private func advancePollBackoff(hasWork: Bool) {
        consecutiveIdlePolls = NativePerfPolicy.AdaptivePollSchedule.nextConsecutiveIdlePolls(current: consecutiveIdlePolls, hasActiveWork: hasWork, isAppActive: NSApp.isActive)
        rescheduleAdaptivePollTimers()
    }

    private func rescheduleAdaptivePollTimers() {
        if !Thread.isMainThread { DispatchQueue.main.async { [weak self] in self?.rescheduleAdaptivePollTimers() }; return }
        let plan = NativePerfPolicy.AdaptivePollSchedule.computePlan(.init(isAppActive: NSApp.isActive, isScreenLocked: isScreenLocked, isDisplayAsleep: isDisplayAsleep, hasActiveAgentRuns: serverActiveAgentRuns > 0, hasPendingBrowserCommands: serverPendingBrowserCommands > 0, hasActiveNativeBrowserCommands: activeNativeBrowserCommandCount > 0, isRemoteStreamActive: isRemoteStreamActive, lockedUseActive: lockScreenGuardian?.isLockedUseActive ?? false, isSseHealthy: isNativeBrowserSSEConnected, floatingApprovalEnabled: floatingApprovalEnabled, consecutiveIdlePolls: consecutiveIdlePolls))
        if plan.statusInterval != lastStatusPollInterval || (plan.statusInterval != nil && pollTimer == nil) {
            pollTimer?.invalidate(); pollTimer = nil; lastStatusPollInterval = plan.statusInterval
            if let iv = plan.statusInterval { let t = Timer.scheduledTimer(withTimeInterval: iv, repeats: true) { [weak self] _ in self?.refreshStatus() }; t.tolerance = NativePerfPolicy.AdaptivePollSchedule.tolerance(for: iv); pollTimer = t }
        }
        if plan.approvalInterval != lastApprovalPollInterval || (plan.approvalInterval != nil && floatingApprovalPollTimer == nil) {
            floatingApprovalPollTimer?.invalidate(); floatingApprovalPollTimer = nil; lastApprovalPollInterval = plan.approvalInterval
            if let iv = plan.approvalInterval { let t = Timer.scheduledTimer(withTimeInterval: iv, repeats: true) { [weak self] _ in self?.pollFloatingApprovalInboxIfNeeded() }; t.tolerance = NativePerfPolicy.AdaptivePollSchedule.tolerance(for: iv); floatingApprovalPollTimer = t }
        }
    }

    private func beginActiveNativeBrowserCommand(cmdId: String) {
        guard !cmdId.isEmpty else { return }
        let inserted = activeNativeBrowserCommandIds.insert(cmdId).inserted
        if inserted {
            activeNativeBrowserCommandWatchdogs[cmdId]?.cancel()
            let watchdog = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                self.activeNativeBrowserCommandWatchdogs.removeValue(forKey: cmdId)
                if self.activeNativeBrowserCommandIds.remove(cmdId) != nil {
                    self.logNativeBrowser("power watchdog cleared stale native command tracking: \(cmdId)")
                    self.updateDynamicSleepAssertion()
                }
            }
            activeNativeBrowserCommandWatchdogs[cmdId] = watchdog
            DispatchQueue.main.asyncAfter(deadline: .now() + 180.0, execute: watchdog)
            updateDynamicSleepAssertion()
        }
    }

    private func finishActiveNativeBrowserCommand(cmdId: String) {
        guard !cmdId.isEmpty else { return }
        activeNativeBrowserCommandWatchdogs.removeValue(forKey: cmdId)?.cancel()
        if activeNativeBrowserCommandIds.remove(cmdId) != nil {
            updateDynamicSleepAssertion()
        }
    }

    private func updateDynamicSleepAssertion() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.updateDynamicSleepAssertion()
            }
            return
        }
        if hasActiveWorkbenchTask {
            sleepAssertionReleaseWorkItem?.cancel()
            sleepAssertionReleaseWorkItem = nil
            if activeTaskSleepAssertionToken == nil {
                activeTaskSleepAssertionToken = ProcessInfo.processInfo.beginActivity(
                    options: [.idleSystemSleepDisabled, .userInitiated, .latencyCritical],
                    reason: "Active AgentWorkbench browser/agent automation"
                )
                logNativeBrowser("power acquired idleSystemSleepDisabled assertion (nativeCmds=\(activeNativeBrowserCommandCount), agentRuns=\(serverActiveAgentRuns), pendingBrowserCmds=\(serverPendingBrowserCommands))")
            }
        } else {
            guard activeTaskSleepAssertionToken != nil else { return }
            guard sleepAssertionReleaseWorkItem == nil else { return }
            let workItem = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                self.sleepAssertionReleaseWorkItem = nil
                guard !self.hasActiveWorkbenchTask else { return }
                if let token = self.activeTaskSleepAssertionToken {
                    ProcessInfo.processInfo.endActivity(token)
                    self.activeTaskSleepAssertionToken = nil
                    self.logNativeBrowser("power released idleSystemSleepDisabled assertion after \(Int(self.sleepAssertionGraceInterval))s idle grace period")
                }
            }
            sleepAssertionReleaseWorkItem = workItem
            DispatchQueue.main.asyncAfter(deadline: .now() + sleepAssertionGraceInterval, execute: workItem)
        }
    }

    private func setupScreenAndPowerObservers() {
        teardownScreenAndPowerObservers()

        if let sessionDict = CGSessionCopyCurrentDictionary() as? [String: Any],
           let locked = sessionDict["CGSSessionScreenIsLocked"] as? Bool {
            isScreenLocked = locked
        }

        let dnc = DistributedNotificationCenter.default()
        distributedObservers.append(
            dnc.addObserver(
                forName: Notification.Name("com.apple.screenIsLocked"),
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self else { return }
                self.isScreenLocked = true
                self.lockScreenGuardian?.handleScreenLocked()
                self.logNativeBrowser("screen locked (isDisplayAsleep=\(self.isDisplayAsleep), sseConnected=\(self.isNativeBrowserSSEConnected))")
                self.ensureBackgroundAutomationWebViewsHealthy()
                self.notifyRemoteDisplayStateChanged()
                self.syncPollScheduleOnSystemEvent(wake: false)
            }
        )
        distributedObservers.append(
            dnc.addObserver(
                forName: Notification.Name("com.apple.screenIsUnlocked"),
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self else { return }
                self.isScreenLocked = false
                self.lockScreenGuardian?.handleScreenUnlocked()
                self.logNativeBrowser("screen unlocked (isDisplayAsleep=\(self.isDisplayAsleep), sseConnected=\(self.isNativeBrowserSSEConnected))")
                self.nativeBrowserSSEClient?.reconnectIfNeeded(force: false, reason: "screen-unlocked")
                self.remoteViewportController?.reconnectIfNeeded(force: false, reason: "screen-unlocked")
                self.notifyRemoteDisplayStateChanged()
                self.reloadMainWebViewIfNeeded(reason: "screen-unlocked")
                if self.lastBrowserVisible {
                    self.applyBrowserBounds()
                }
                self.syncPollScheduleOnSystemEvent(wake: true)
            }
        )

        let wnc = NSWorkspace.shared.notificationCenter
        workspaceObservers.append(
            wnc.addObserver(
                forName: NSWorkspace.screensDidSleepNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self else { return }
                self.isDisplayAsleep = true
                self.lockScreenGuardian?.handleDisplayStateChanged()
                self.logNativeBrowser("display did sleep (isScreenLocked=\(self.isScreenLocked), sseConnected=\(self.isNativeBrowserSSEConnected))")
                self.ensureBackgroundAutomationWebViewsHealthy()
                self.notifyRemoteDisplayStateChanged()
                self.syncPollScheduleOnSystemEvent(wake: false)
            }
        )
        workspaceObservers.append(
            wnc.addObserver(
                forName: NSWorkspace.screensDidWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self else { return }
                self.isDisplayAsleep = false
                self.lockScreenGuardian?.handleDisplayStateChanged()
                self.logNativeBrowser("display did wake (isScreenLocked=\(self.isScreenLocked), sseConnected=\(self.isNativeBrowserSSEConnected))")
                self.nativeBrowserSSEClient?.reconnectIfNeeded(force: false, reason: "display-did-wake")
                self.remoteViewportController?.reconnectIfNeeded(force: false, reason: "display-did-wake")
                self.notifyRemoteDisplayStateChanged()
                self.reloadMainWebViewIfNeeded(reason: "display-did-wake")
                self.syncPollScheduleOnSystemEvent(wake: true)
            }
        )
        workspaceObservers.append(
            wnc.addObserver(
                forName: NSWorkspace.willSleepNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self else { return }
                self.isDisplayAsleep = true
                self.lockScreenGuardian?.handleDisplayStateChanged()
                self.logNativeBrowser("system will sleep (isScreenLocked=\(self.isScreenLocked))")
                self.notifyRemoteDisplayStateChanged()
                self.syncPollScheduleOnSystemEvent(wake: false)
            }
        )
        workspaceObservers.append(
            wnc.addObserver(
                forName: NSWorkspace.didWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self else { return }
                self.isDisplayAsleep = false
                self.consecutiveZeroNativeSSEPolls = 0
                self.lockScreenGuardian?.handleDisplayStateChanged()
                self.logNativeBrowser("system did wake (isScreenLocked=\(self.isScreenLocked))")
                if let client = self.nativeBrowserSSEClient {
                    client.reconnectIfNeeded(force: true, reason: "system-did-wake")
                } else {
                    self.startNativeBrowserSSE()
                }
                if let remote = self.remoteViewportController {
                    remote.reconnectIfNeeded(force: true, reason: "system-did-wake")
                } else {
                    self.startRemoteViewportStream()
                }
                self.notifyRemoteDisplayStateChanged()
                self.reloadMainWebViewIfNeeded(reason: "system-did-wake")
                self.syncPollScheduleOnSystemEvent(wake: true)
            }
        )
    }

    private func teardownScreenAndPowerObservers() {
        let dnc = DistributedNotificationCenter.default()
        for obs in distributedObservers {
            dnc.removeObserver(obs)
        }
        distributedObservers.removeAll()

        let wnc = NSWorkspace.shared.notificationCenter
        for obs in workspaceObservers {
            wnc.removeObserver(obs)
        }
        workspaceObservers.removeAll()
    }

    // MARK: - Native Direct SSE Command Stream & Direct HTTP Reporting

    private func encodeURIComponent(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: Self.urlPathSegmentAllowed) ?? value
    }

    private func makeOrGetDirectApiSession() -> URLSession {
        if let existing = directApiSession {
            return existing
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 60
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        cfg.httpMaximumConnectionsPerHost = 6
        let session = URLSession(configuration: cfg)
        directApiSession = session
        return session
    }

    private func startNativeBrowserSSE() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.startNativeBrowserSSE()
            }
            return
        }
        if let existing = nativeBrowserSSEClient {
            existing.reconnectIfNeeded(force: false, reason: "start-called")
            return
        }
        guard let sseUrl = URL(string: "\(adminBaseURL)/api/native-browser/events") else { return }
        consecutiveZeroNativeSSEPolls = 0
        let client = NativeBrowserSSEClient(
            url: sseUrl,
            onEvent: { [weak self] sender, eventName, dataStr in
                guard let self = self, self.nativeBrowserSSEClient === sender else { return }
                self.handleNativeSSEEvent(event: eventName, data: dataStr)
            },
            onConnectionChange: { [weak self] sender, connected in
                guard let self = self, self.nativeBrowserSSEClient === sender else { return }
                self.isNativeBrowserSSEConnected = connected
                if connected { self.consecutiveZeroNativeSSEPolls = 0 }
                self.rescheduleAdaptivePollTimers()
            },
            log: { [weak self] msg in
                self?.logNativeBrowser(msg)
            }
        )
        nativeBrowserSSEClient = client
        client.start()
    }

    private func stopNativeBrowserSSE() {
        nativeBrowserSSEClient?.stop()
        nativeBrowserSSEClient = nil
        isNativeBrowserSSEConnected = false
        consecutiveZeroNativeSSEPolls = 0
    }

    private func shouldAcceptDirectCommand(cmdId: String) -> Bool {
        guard !cmdId.isEmpty else { return false }
        let now = ProcessInfo.processInfo.systemUptime
        if let prevTs = recentNativeCommandIds[cmdId], now - prevTs <= recentNativeCommandDedupTTL {
            logNativeBrowser("native SSE ignored duplicate browser_cmd cmdId=\(cmdId)")
            return false
        }
        if recentNativeCommandIds.count >= recentNativeCommandMaxEntries {
            let cutoff = now - recentNativeCommandDedupTTL
            recentNativeCommandIds = recentNativeCommandIds.filter { $0.value >= cutoff }
            if recentNativeCommandIds.count >= recentNativeCommandMaxEntries {
                let overflow = recentNativeCommandIds.count - (recentNativeCommandMaxEntries / 2)
                let oldestKeys = recentNativeCommandIds
                    .sorted { $0.value < $1.value }
                    .prefix(max(1, overflow))
                    .map { $0.key }
                for k in oldestKeys {
                    recentNativeCommandIds.removeValue(forKey: k)
                }
            }
        }
        recentNativeCommandIds[cmdId] = now
        return true
    }

    private func handleNativeSSEEvent(event: String, data: String) {
        if event == "ready" || event == "connected" {
            logNativeBrowser("native SSE channel \(event)")
            return
        }
        if event == "desktop_notify" {
            guard let rawData = data.data(using: .utf8),
                  let dict = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
                logNativeBrowser("native SSE failed to parse desktop_notify payload")
                return
            }
            let notifId = ((dict["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let itemId = ((dict["itemId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (dict["title"] as? String) ?? appDisplayName
            let subtitle = (dict["subtitle"] as? String) ?? ""
            let body = (dict["body"] as? String) ?? ""
            let chatId = ((dict["chatId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveItemId = !itemId.isEmpty ? itemId : notifId
            deliverNativeNotification(
                title: title,
                subtitle: subtitle,
                body: body,
                chatId: chatId,
                itemId: effectiveItemId,
                source: "native_sse"
            )
            return
        }
        guard event == "browser_cmd" else { return }
        guard let rawData = data.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            logNativeBrowser("native SSE failed to parse browser_cmd payload")
            return
        }
        let cmdId = ((dict["cmdId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard shouldAcceptDirectCommand(cmdId: cmdId) else { return }

        let chatId = resolvedChatId(from: dict, fallbackToActive: true)
        let action = (dict["action"] as? String)
            ?? (dict["command"] as? String)
            ?? (dict["cmd"] as? String)
            ?? ""
        let params = (dict["params"] as? [String: Any]) ?? [:]
        let target = resolvedCommandTarget(from: dict, params: params)
        let normCmd = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let wantsNewTab = (normCmd == "new_tab") || boolValue(dict["newTab"]) || boolValue(params["newTab"])
        let tabId = (target == .background && normCmd == "new_tab")
            ? explicitCommandTabId(from: dict, params: params)
            : resolvedCommandTabId(from: dict, params: params, chatId: chatId, target: target, wantsNewTab: wantsNewTab)
        let evictedTabIds = extractEvictedTabIds(from: dict, params: params)
        let silent = boolValue(dict["silent"]) || boolValue(params["silent"])

        executeAgentCommand(
            cmdId: cmdId,
            chatId: chatId,
            tabId: tabId,
            command: action,
            params: params,
            target: target,
            directHttp: true,
            evictedTabIds: evictedTabIds,
            silent: silent,
            wantsNewTab: wantsNewTab
        )
    }

    private func postDirectJSON(
        path: String,
        body: [String: Any],
        timeout: TimeInterval = 20.0,
        label: String,
        retryOnTransportError: Bool = false
    ) {
        guard let url = URL(string: "\(adminBaseURL)\(path)") else { return }
        let session = makeOrGetDirectApiSession()
        nativeDirectHttpQueue.async { [weak self] in
            guard let self = self else { return }
            let safeBody = self.sanitizeForJSON(body)
            guard JSONSerialization.isValidJSONObject(safeBody),
                  let jsonData = try? JSONSerialization.data(withJSONObject: safeBody, options: []) else {
                DispatchQueue.main.async {
                    self.logNativeBrowser("direct HTTP \(label) JSON serialization failed")
                }
                return
            }

            func sendAttempt(attempt: Int) {
                var req = URLRequest(url: url)
                req.httpMethod = "POST"
                req.timeoutInterval = timeout
                req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
                req.setValue("macos-native", forHTTPHeaderField: "X-Workbench-Client")
                req.httpBody = jsonData

                session.dataTask(with: req) { [weak self] _, resp, err in
                    guard let self = self else { return }
                    if let err = err {
                        let nsErr = err as NSError
                        let isCancelled = (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled)
                        if !isCancelled && retryOnTransportError && attempt == 0 {
                            self.nativeDirectHttpQueue.asyncAfter(deadline: .now() + 0.25) {
                                sendAttempt(attempt: 1)
                            }
                            return
                        }
                        if !isCancelled {
                            DispatchQueue.main.async {
                                self.logNativeBrowser("direct HTTP \(label) transport error: \(err.localizedDescription)")
                            }
                        }
                        return
                    }
                    let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    if statusCode < 200 || statusCode >= 300 {
                        // Ignore 404 for telemetry (e.g., chat deleted concurrently)
                        if statusCode == 404 && label.hasPrefix("telemetry") {
                            return
                        }
                        DispatchQueue.main.async {
                            self.logNativeBrowser("direct HTTP \(label) returned HTTP \(statusCode)")
                        }
                    }
                }.resume()
            }

            sendAttempt(attempt: 0)
        }
    }

    private func sendDirectDelete(
        path: String,
        timeout: TimeInterval = 15.0,
        label: String,
        retryOnTransportError: Bool = true
    ) {
        guard let url = URL(string: "\(adminBaseURL)\(path)") else { return }
        let session = makeOrGetDirectApiSession()
        nativeDirectHttpQueue.async { [weak self] in
            guard let self = self else { return }

            func sendAttempt(attempt: Int) {
                var req = URLRequest(url: url)
                req.httpMethod = "DELETE"
                req.timeoutInterval = timeout
                req.setValue("macos-native", forHTTPHeaderField: "X-Workbench-Client")

                session.dataTask(with: req) { [weak self] _, resp, err in
                    guard let self = self else { return }
                    if let err = err {
                        let nsErr = err as NSError
                        let isCancelled = (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled)
                        if !isCancelled && retryOnTransportError && attempt == 0 {
                            self.nativeDirectHttpQueue.asyncAfter(deadline: .now() + 0.25) {
                                sendAttempt(attempt: 1)
                            }
                            return
                        }
                        if !isCancelled {
                            DispatchQueue.main.async {
                                self.logNativeBrowser("direct HTTP DELETE \(label) transport error: \(err.localizedDescription)")
                            }
                        }
                        return
                    }
                    let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                    if statusCode < 200 || statusCode >= 300 {
                        if statusCode == 404 {
                            return
                        }
                        DispatchQueue.main.async {
                            self.logNativeBrowser("direct HTTP DELETE \(label) returned HTTP \(statusCode)")
                        }
                    }
                }.resume()
            }

            sendAttempt(attempt: 0)
        }
    }

    private func shouldDirectDeliverTelemetry(chatId: String) -> Bool {
        let trimmed = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty && trimmed != "default" else { return false }
        return isNativeBrowserSSEConnected || isScreenLocked || isDisplayAsleep
    }

    private func deliverBrowserTelemetry(
        chatId: String,
        tabId: String,
        source: BrowserSlotSource,
        events: [Any]
    ) {
        guard !events.isEmpty else { return }
        let direct = shouldDirectDeliverTelemetry(chatId: chatId)
        if direct {
            let encodedChatId = encodeURIComponent(chatId)
            postDirectJSON(
                path: "/api/chats/\(encodedChatId)/browser/telemetry",
                body: [
                    "source": source.rawValue,
                    "tabId": tabId,
                    "events": events,
                ],
                timeout: 15.0,
                label: "telemetry(\(chatId))"
            )
        }
        var ev: [String: Any] = [
            "type": "telemetry",
            "chatId": chatId,
            "tabId": tabId,
            "source": source.rawValue,
            "events": events,
        ]
        if direct {
            ev["deliveredToServer"] = true
        }
        dispatchNativeBrowserEvent(ev)
    }

    // MARK: - Admin Server Lifecycle

    private struct ProbeResult {
        let alive: Bool
        let mode: String?
        let codeDir: String?
        let buildTime: String?
    }

    private func ensureAdminServerThenLoad() {
        probeAdminServer { [weak self] probe in
            guard let self = self else { return }
            if probe.alive {
                if let remoteMode = probe.mode, !remoteMode.isEmpty, remoteMode != self.appMode {
                    self.showErrorHTML(
                        "端口 127.0.0.1:\(self.adminPort) 当前运行的是 \(remoteMode) 模式服务，与本客户端（\(self.appMode) 模式）不匹配。请调整 WORKBENCH_ADMIN_PORT 或关闭冲突服务。"
                    )
                    return
                }
                self.loadDashboard()
                self.startNativeBrowserSSE()
                self.startRemoteViewportStream()
                self.refreshStatus()
            } else {
                self.spawnAdminServer()
                self.waitForAdminServer(attempts: 30)
            }
        }
    }

    private func probeAdminServer(completion: @escaping (ProbeResult) -> Void) {
        guard let url = URL(string: "\(adminBaseURL)/api/status") else {
            completion(ProbeResult(alive: false, mode: nil, codeDir: nil, buildTime: nil))
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.5
        URLSession.shared.dataTask(with: req) { data, resp, err in
            let ok = err == nil && (resp as? HTTPURLResponse)?.statusCode == 200
            var mode: String? = nil
            var remoteCodeDir: String? = nil
            var remoteBuildTime: String? = nil
            if ok, let data = data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let status = json["status"] as? [String: Any],
               let runtime = status["runtime"] as? [String: Any] {
                mode = runtime["mode"] as? String
                remoteCodeDir = runtime["codeDir"] as? String
                remoteBuildTime = runtime["buildTime"] as? String
            }
            DispatchQueue.main.async {
                completion(ProbeResult(alive: ok, mode: mode, codeDir: remoteCodeDir, buildTime: remoteBuildTime))
            }
        }.resume()
    }

    private func spawnAdminServer() {
        let serverScript = (codeDir as NSString).appendingPathComponent("src/admin-server.mjs")
        let configFile = (dataDir as NSString).appendingPathComponent("config.json")
        guard FileManager.default.fileExists(atPath: serverScript) else {
            showErrorHTML("找不到管理服务脚本：\(serverScript)")
            return
        }

        let proc = Process()
        let resolvedNode = nodePath
        var serverArgs = [
            serverScript,
            "--mode", appMode,
            "--port", "\(adminPort)",
            "--data-dir", dataDir,
            "--config", configFile,
            autoStartBridge ? "--autostart-bridge" : "--no-autostart",
        ]
        if resolvedNode == "/usr/bin/env" {
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            serverArgs.insert("node", at: 0)
            proc.arguments = serverArgs
        } else {
            proc.executableURL = URL(fileURLWithPath: resolvedNode)
            proc.arguments = serverArgs
        }
        proc.currentDirectoryURL = URL(fileURLWithPath: codeDir)

        var env = ProcessInfo.processInfo.environment
        let existingPath = env["PATH"] ?? ""
        env["PATH"] = existingPath.isEmpty ? bundledEnvPath : "\(bundledEnvPath):\(existingPath)"
        env["WORKBENCH_BRIDGE_ENV"] = appMode
        env["WORKBENCH_BRIDGE_DATA_DIR"] = dataDir
        env["WORKBENCH_ADMIN_PORT"] = "\(adminPort)"
        proc.environment = env

        let currentStateDir = stateDir
        try? FileManager.default.createDirectory(atPath: currentStateDir, withIntermediateDirectories: true)
        let bootLogPath = (currentStateDir as NSString).appendingPathComponent("desktop-boot.log")
        let logFd = open(bootLogPath, O_WRONLY | O_CREAT | O_APPEND, 0o644)
        if logFd >= 0 {
            let fh = FileHandle(fileDescriptor: logFd, closeOnDealloc: true)
            proc.standardOutput = fh
            proc.standardError = fh
        }

        do {
            try proc.run()
            self.adminProcess = proc
        } catch {
            showErrorHTML("启动 admin-server 失败：\(error.localizedDescription)")
        }
    }

    private func waitForAdminServer(attempts: Int) {
        probeAdminServer { [weak self] probe in
            guard let self = self else { return }
            if probe.alive {
                self.loadDashboard()
                self.startNativeBrowserSSE()
                self.startRemoteViewportStream()
                self.refreshStatus()
            } else if attempts > 0 {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    self.waitForAdminServer(attempts: attempts - 1)
                }
            } else {
                self.showErrorHTML("本地管理服务启动超时，请查看 \(self.stateDir)/desktop-boot.log")
            }
        }
    }

    private func loadDashboard() {
        mainWebViewNeedsReload = false
        hideBrowserWebView(disableInspect: true)
        guard let url = URL(string: adminBaseURL) else { return }
        webView?.load(URLRequest(url: url))
    }

    private func showErrorHTML(_ message: String) {
        hideBrowserWebView(disableInspect: true)
        let escaped = message
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
        let bg = currentWindowTheme == "light" ? "#fcfcfc" : "#0a0a0a"
        let bodyFg = currentWindowTheme == "light" ? "#27272a" : "#e4e4e7"
        webView?.loadHTMLString(
            """
            <html><body style="font-family:-apple-system;padding:64px 36px 36px;margin:0;color:#ef4444;background:\(bg);">
              <h3>\(appDisplayName) 启动遇到问题</h3>
              <p style="color:\(bodyFg);">\(escaped)</p>
            </body></html>
            """,
            baseURL: nil
        )
    }

    private func stopAdminServerProcess() {
        if let proc = adminProcess, proc.isRunning {
            proc.terminate()
            proc.waitUntilExit()
            adminProcess = nil
            return
        }
        // Fallback: stop detached admin.pid scoped to this mode's dataDir
        let pidPath = (stateDir as NSString).appendingPathComponent("admin.pid")
        if let content = try? String(contentsOfFile: pidPath, encoding: .utf8),
           let pid = Int32(content.trimmingCharacters(in: .whitespacesAndNewlines)),
           pid > 1 {
            kill(pid, SIGTERM)
        }
    }

    @objc private func restartAdminServerFromMenu() {
        stopNativeBrowserSSE()
        stopRemoteViewportStream()
        stopAdminServerProcess()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self = self else { return }
            self.spawnAdminServer()
            self.waitForAdminServer(attempts: 30)
        }
    }

    // MARK: - Status Polling & Menu Actions

    private func refreshStatus() {
        guard let url = URL(string: "\(adminBaseURL)/api/status") else { return }
        var req = URLRequest(url: url)
        req.timeoutInterval = 2.0
        URLSession.shared.dataTask(with: req) { [weak self] data, _, err in
            guard let self = self else { return }
            guard err == nil,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let status = json["status"] as? [String: Any] else {
                DispatchQueue.main.async {
                    self.isRunning = false
                    self.isConnected = false
                    self.serverActiveAgentRuns = 0
                    self.serverPendingBrowserCommands = 0
                    self.consecutiveZeroNativeSSEPolls = 0
                    self.updateDynamicSleepAssertion()
                    self.advancePollBackoff(hasWork: false)
                    self.statusHeaderItem.title = "状态：管理服务未连接"
                    self.updateStatusIcon(symbolName: "exclamationmark.circle", tooltip: "\(self.appDisplayName) (:\(self.adminPort)) — 未连接")
                }
                return
            }

            let running = status["running"] as? Bool ?? false
            let paused = status["paused"] as? Bool ?? false
            let connected = status["connected"] as? Bool ?? false
            let account = status["account"] as? [String: Any]
            let displayName = (account?["myDisplayName"] as? String).flatMap { $0.isEmpty ? nil : $0 }
                ?? (account?["myUserName"] as? String)
                ?? ""
            let stats = status["stats"] as? [String: Any]
            let replied = stats?["replied"] as? Int ?? 0
            let skipped = stats?["skipped"] as? Int ?? 0
            let runtime = status["runtime"] as? [String: Any]
            let remoteCodeDir = runtime?["codeDir"] as? String ?? ""
            let remoteBuildTime = runtime?["buildTime"] as? String ?? ""
            let workbenchActivity = status["workbenchActivity"] as? [String: Any]
            let activeAgentRuns = self.intValue(workbenchActivity?["activeAgentRuns"]) ?? 0
            let pendingBrowserCommands = self.intValue(workbenchActivity?["pendingBrowserCommands"]) ?? 0
            let serverNativeBrowserClients = self.intValue(workbenchActivity?["nativeBrowserClients"])
            let outdated = !self.isDevMode && (
                (!remoteCodeDir.isEmpty && remoteCodeDir != self.codeDir) ||
                (!self.bundleBuildTime.isEmpty && remoteBuildTime != self.bundleBuildTime)
            )

            DispatchQueue.main.async {
                self.isRunning = running
                self.isPaused = paused
                self.isConnected = connected
                self.serverVersionOutdated = outdated
                self.serverActiveAgentRuns = activeAgentRuns
                self.serverPendingBrowserCommands = pendingBrowserCommands
                self.updateDynamicSleepAssertion()
                self.advancePollBackoff(hasWork: self.hasActiveWorkbenchTask)
                if self.nativeBrowserSSEClient == nil {
                    self.consecutiveZeroNativeSSEPolls = 0
                    self.startNativeBrowserSSE()
                } else if let serverNativeClients = serverNativeBrowserClients {
                    if serverNativeClients == 0 {
                        self.consecutiveZeroNativeSSEPolls += 1
                        if self.consecutiveZeroNativeSSEPolls >= 2 {
                            self.logNativeBrowser("native SSE health check: server reports nativeBrowserClients=0 for \(self.consecutiveZeroNativeSSEPolls) consecutive polls (localConnected=\(self.isNativeBrowserSSEConnected)); forcing reconnect")
                            self.consecutiveZeroNativeSSEPolls = 0
                            self.nativeBrowserSSEClient?.reconnectIfNeeded(force: true, reason: "server-zero-native-clients")
                        }
                    } else {
                        self.consecutiveZeroNativeSSEPolls = 0
                    }
                }
                if self.remoteViewportController == nil {
                    self.startRemoteViewportStream()
                }

                if self.isDevMode {
                    self.modeInfoItem.title = "模式：开发版 (Dev · :\(self.adminPort))"
                } else if outdated {
                    self.modeInfoItem.title = "模式：构建版 (:\(self.adminPort)) · 后端可重启升级"
                } else {
                    self.modeInfoItem.title = "模式：构建版 (Release · :\(self.adminPort))"
                }

                let namePrefix = displayName.isEmpty ? "" : "\(displayName) · "
                if !running {
                    self.statusHeaderItem.title = self.isDevMode
                        ? "桥接未连接（安全隔离） · 已回 \(replied) / 跳过 \(skipped)"
                        : "已停止 · \(namePrefix)已回 \(replied) / 跳过 \(skipped)"
                    self.pauseToggleItem.title = self.isDevMode ? "启动桥接服务" : "启动服务"
                    self.updateStatusIcon(symbolName: "stop.circle", tooltip: "\(self.appDisplayName) (:\(self.adminPort)) — 已停止")
                } else if !connected {
                    self.statusHeaderItem.title = "桥接未连接 · \(namePrefix)重连中"
                    self.pauseToggleItem.title = paused ? "恢复自动回复" : "暂停自动回复"
                    self.updateStatusIcon(symbolName: "exclamationmark.circle.fill", tooltip: "\(self.appDisplayName) (:\(self.adminPort)) — 桥接管道未连接")
                } else if paused {
                    self.statusHeaderItem.title = "已暂停 · \(namePrefix)已回 \(replied) / 跳过 \(skipped)"
                    self.pauseToggleItem.title = "恢复自动回复"
                    self.updateStatusIcon(symbolName: "pause.circle.fill", tooltip: "\(self.appDisplayName) (:\(self.adminPort)) — 自动回复已暂停")
                } else {
                    self.statusHeaderItem.title = "运行中 · \(namePrefix)已回 \(replied) / 跳过 \(skipped)"
                    self.pauseToggleItem.title = "暂停自动回复"
                    self.updateStatusIcon(symbolName: "bolt.circle.fill", tooltip: "\(self.appDisplayName) (:\(self.adminPort)) — 自动回复运行中")
                }
            }
        }.resume()
    }

    private func postAPI(_ path: String) {
        guard let url = URL(string: "\(adminBaseURL)\(path)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 10.0
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                self?.refreshStatus()
            }
        }.resume()
    }

    @objc private func togglePauseFromMenu() {
        if !isRunning {
            postAPI("/api/bridge/start")
        } else if isPaused {
            postAPI("/api/bridge/resume")
        } else {
            postAPI("/api/bridge/pause")
        }
    }

    @objc private func restartBridgeFromMenu() {
        postAPI("/api/bridge/restart")
    }

    @objc private func openInBrowser() {
        if let url = URL(string: adminBaseURL) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openStateFolder() {
        let target = isDevMode ? dataDir : stateDir
        try? FileManager.default.createDirectory(atPath: target, withIntermediateDirectories: true)
        NSWorkspace.shared.open(URL(fileURLWithPath: target))
    }

    @objc private func openCodeFolder() {
        NSWorkspace.shared.open(URL(fileURLWithPath: codeDir))
    }

    @objc private func quitKeepService() {
        stopServerOnQuit = false
        NSApp.terminate(nil)
    }

    @objc private func quitAndStopService() {
        stopServerOnQuit = true
        NSApp.terminate(nil)
    }

    // MARK: - Native Embedded Browser (Per-Chat WKWebView Pool + Telemetry + Agent Automation + Element Picker)

    private func normalizedChatId(_ chatId: String) -> String {
        let trimmed = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "default" : trimmed
    }

    private func normalizedTabId(_ tabId: String) -> String {
        tabId.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func foregroundSlotKey(chatId: String, tabId: String) -> String {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)
        return normTab.isEmpty ? normChat : "\(normChat)::\(normTab)"
    }

    private func normalizedBackgroundTabId(_ tabId: String, chatId: String? = nil) -> String {
        let trimmed = normalizedTabId(tabId)
        if !trimmed.isEmpty {
            return trimmed
        }
        if let cid = chatId {
            let normChat = normalizedChatId(cid)
            if let active = activeBackgroundTabIdByChat[normChat], !active.isEmpty {
                return active
            }
            if let latest = backgroundTabOrderByChat[normChat]?.last, !latest.isEmpty {
                return latest
            }
        }
        return defaultBackgroundTabId
    }

    private func bgSlotKey(chatId: String, tabId: String) -> String {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedBackgroundTabId(tabId, chatId: normChat)
        return "\(normChat)::\(normTab)"
    }

    private func nextNativeBackgroundTabId(prefix: String, chatId: String) -> String {
        let normChat = normalizedChatId(chatId)
        while true {
            let candidate: String
            if prefix == "bg-pop" {
                nativeBgPopupSeq += 1
                candidate = "bg-pop-\(nativeBgPopupSeq)"
            } else {
                nativeBgTabSeq += 1
                candidate = "\(prefix)-\(nativeBgTabSeq)"
            }
            if automationSlots["\(normChat)::\(candidate)"] == nil {
                return candidate
            }
        }
    }

    private func touchBackgroundTab(chatId: String, tabId: String, makeActive: Bool = false) {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)
        guard !normTab.isEmpty else { return }
        if let bgSlot = automationSlots["\(normChat)::\(normTab)"] {
            foregroundSlotActiveSeq &+= 1
            bgSlot.lastActiveAt = ProcessInfo.processInfo.systemUptime
            bgSlot.lastActiveSeq = foregroundSlotActiveSeq
        }
        var order = backgroundTabOrderByChat[normChat] ?? []
        order.removeAll { $0 == normTab }
        order.append(normTab)
        backgroundTabOrderByChat[normChat] = order
        if makeActive || (activeBackgroundTabIdByChat[normChat] ?? "").isEmpty {
            activeBackgroundTabIdByChat[normChat] = normTab
        }
    }

    @discardableResult
    private func evictExcessBackgroundSlots(chatId: String, protectedTabIds: Set<String> = []) -> [String] {
        let normChat = normalizedChatId(chatId)
        var evicted: [String] = []
        var chatBgSlots = automationSlots.values.filter { $0.chatId == normChat }
        guard chatBgSlots.count > maxBackgroundTabsPerChat else { return evicted }

        var protected = protectedTabIds
        if let activeTab = activeBackgroundTabIdByChat[normChat], !activeTab.isEmpty {
            protected.insert(activeTab)
        }
        if normChat == normalizedChatId(activeChatId) && !displayedBackgroundTabId.isEmpty {
            protected.insert(displayedBackgroundTabId)
        }

        var order = backgroundTabOrderByChat[normChat] ?? []
        let existingTabIds = Set(chatBgSlots.map { $0.tabId })
        order.removeAll { !existingTabIds.contains($0) }
        for tid in existingTabIds.sorted() where !order.contains(tid) {
            order.insert(tid, at: 0)
        }
        backgroundTabOrderByChat[normChat] = order

        while chatBgSlots.count > maxBackgroundTabsPerChat {
            let victim = order.first(where: { !protected.contains($0) })
                ?? order.first(where: { !protectedTabIds.contains($0) })
                ?? order.first
            guard let victimTabId = victim else { break }
            order.removeAll { $0 == victimTabId }
            backgroundTabOrderByChat[normChat] = order
            logNativeBrowser("evicting LRU background tab \(victimTabId) for chatId=\(normChat) (limit=\(maxBackgroundTabsPerChat))")
            teardownAutomationSlot(chatId: normChat, tabId: victimTabId)
            evicted.append(victimTabId)
            chatBgSlots = automationSlots.values.filter { $0.chatId == normChat }
        }
        let globalLimit = NativePerfPolicy.WebViewSlotLRUPolicy.defaultMaxBackgroundSlots
        if automationSlots.count > globalLimit {
            let activeBgKey = "\(normalizedChatId(activeChatId))::\(displayedBackgroundTabId)"
            let protectedKeys = Set(protectedTabIds.map { "\(normChat)::\($0)" })
            let snaps = automationSlots.map { k, s in NativePerfPolicy.WebViewSlotLRUPolicy.SlotSnapshot(key: k, lastActiveSeq: s.lastActiveSeq, lastActiveAt: s.lastActiveAt, isProtected: NativePerfPolicy.WebViewSlotLRUPolicy.isProtected(isVisible: !s.webView.isHidden, isDisplayedSlot: lastDisplayedSlotSource == .background && lastBrowserVisible && k == activeBgKey, hasActiveCommands: !s.activeAutomationCommandIds.isEmpty, hasPendingNav: !s.pendingNavWaiters.isEmpty, hasAgentCursor: s.hasAgentCursorOverlay, isExplicitlyProtected: protectedKeys.contains(k))) }
            for victimKey in NativePerfPolicy.WebViewSlotLRUPolicy.selectEvictionKeys(slots: snaps, maxSlots: globalLimit) {
                logNativeBrowser("evicting global LRU background slot \(victimKey) (limit=\(globalLimit))")
                teardownAutomationSlot(slotKey: victimKey)
                evicted.append(victimKey)
            }
        }
        return evicted
    }

    private func evictExcessForegroundSlots(protectedKeys: Set<String> = []) {
        let limit = NativePerfPolicy.WebViewSlotLRUPolicy.defaultMaxForegroundSlots
        guard browserSlots.count > limit else { return }
        let activeFgKey = foregroundSlotKey(chatId: activeChatId, tabId: activeBrowserTabId)
        let snaps = browserSlots.map { k, s in NativePerfPolicy.WebViewSlotLRUPolicy.SlotSnapshot(key: k, lastActiveSeq: s.lastActiveSeq, lastActiveAt: s.lastActiveAt, isProtected: NativePerfPolicy.WebViewSlotLRUPolicy.isProtected(isVisible: !s.webView.isHidden, isDisplayedSlot: lastDisplayedSlotSource == .foreground && lastBrowserVisible && k == activeFgKey, hasActiveCommands: !s.activeAutomationCommandIds.isEmpty, hasPendingNav: !s.pendingNavWaiters.isEmpty, hasAgentCursor: s.hasAgentCursorOverlay, isExplicitlyProtected: protectedKeys.contains(k))) }
        for victimKey in NativePerfPolicy.WebViewSlotLRUPolicy.selectEvictionKeys(slots: snaps, maxSlots: limit) {
            if let victim = browserSlots[victimKey] { evictedSlotURLs.store(key: victimKey, urlString: victim.lastLoadedURL) }
            logNativeBrowser("evicting global LRU foreground slot \(victimKey) (limit=\(limit))")
            teardownBrowserSlot(slotKey: victimKey)
        }
    }

    private func isBackgroundTabIdentifier(_ raw: String, chatId: String) -> Bool {
        let trimmed = normalizedTabId(raw)
        guard !trimmed.isEmpty else { return false }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("bg-") || lower.hasPrefix("bg_") {
            return true
        }
        let normChat = normalizedChatId(chatId)
        return automationSlots["\(normChat)::\(trimmed)"] != nil
    }

    private func resolvedUIBackgroundTabId(
        from dict: [String: Any],
        chatId: String,
        preferDisplayed: Bool = true
    ) -> String {
        let normChat = normalizedChatId(chatId)
        if let rawBg = dict["bgTabId"] as? String {
            let trimmed = rawBg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        let rawTab = resolvedTabId(from: dict)
        if !rawTab.isEmpty {
            if automationSlots["\(normChat)::\(rawTab)"] != nil {
                return rawTab
            }
            let lowerTab = rawTab.lowercased()
            let isForegroundSlot = browserSlots[foregroundSlotKey(chatId: normChat, tabId: rawTab)] != nil
            if !isForegroundSlot && !lowerTab.hasPrefix("tab_") && !lowerTab.hasPrefix("tab-") {
                return rawTab
            }
        }
        if preferDisplayed,
           normChat == normalizedChatId(activeChatId),
           !displayedBackgroundTabId.isEmpty,
           automationSlots["\(normChat)::\(displayedBackgroundTabId)"] != nil {
            return displayedBackgroundTabId
        }
        if let activeBg = activeBackgroundTabIdByChat[normChat], !activeBg.isEmpty {
            return activeBg
        }
        if let latestBg = backgroundTabOrderByChat[normChat]?.last, !latestBg.isEmpty {
            return latestBg
        }
        return defaultBackgroundTabId
    }

    private func resolvedChatId(from dict: [String: Any], fallbackToActive: Bool = true) -> String {
        if let raw = dict["chatId"] as? String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return fallbackToActive ? normalizedChatId(activeChatId) : "default"
    }

    private func resolvedTabId(from dict: [String: Any]) -> String {
        guard let raw = dict["tabId"] as? String else { return "" }
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func slot(for webView: WKWebView) -> BrowserChatSlot? {
        for slot in browserSlots.values where slot.webView === webView {
            return slot
        }
        return nil
    }

    private func automationSlot(for webView: WKWebView) -> BrowserChatSlot? {
        for slot in automationSlots.values where slot.webView === webView {
            return slot
        }
        return nil
    }

    private func anySlot(for webView: WKWebView) -> BrowserChatSlot? {
        slot(for: webView) ?? automationSlot(for: webView)
    }

    private func resolvedSlotSource(
        from dict: [String: Any],
        key: String = "slot",
        defaultSource: BrowserSlotSource = .foreground
    ) -> BrowserSlotSource {
        let raw = (dict[key] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if raw == BrowserSlotSource.background.rawValue {
            return .background
        }
        if raw == BrowserSlotSource.foreground.rawValue {
            return .foreground
        }
        return defaultSource
    }

    private func existingSlot(chatId: String, tabId: String = "", source: BrowserSlotSource) -> BrowserChatSlot? {
        if source == .background {
            let normChat = normalizedChatId(chatId)
            let explicitTab = normalizedTabId(tabId)
            if !explicitTab.isEmpty {
                return automationSlots["\(normChat)::\(explicitTab)"]
            }
            if let activeTab = activeBackgroundTabIdByChat[normChat], !activeTab.isEmpty,
               let slot = automationSlots["\(normChat)::\(activeTab)"] {
                return slot
            }
            if let latestTab = backgroundTabOrderByChat[normChat]?.last, !latestTab.isEmpty,
               let slot = automationSlots["\(normChat)::\(latestTab)"] {
                return slot
            }
            return automationSlots.values
                .filter { $0.chatId == normChat }
                .sorted { $0.tabId < $1.tabId }
                .last
        }
        let key = foregroundSlotKey(chatId: chatId, tabId: tabId)
        return browserSlots[key]
    }

    @discardableResult
    private func ensureSlot(chatId: String, tabId: String = "", source: BrowserSlotSource) -> BrowserChatSlot? {
        source == .background
            ? ensureAutomationSlot(chatId: chatId, tabId: tabId)
            : ensureBrowserSlot(chatId: chatId, tabId: tabId)
    }

    private func hasRemainingBrowserSlots(forChatId chatId: String) -> Bool {
        let normChat = normalizedChatId(chatId)
        return browserSlots.values.contains { $0.chatId == normChat }
    }

    private func hasRemainingAutomationSlots(forChatId chatId: String) -> Bool {
        let normChat = normalizedChatId(chatId)
        return automationSlots.values.contains { $0.chatId == normChat }
    }

    private func makeBrowserWebViewConfiguration(chatId: String, isBackground: Bool) -> WKWebViewConfiguration {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = true
        cfg.applicationNameForUserAgent = "Version/17.6 Safari/605.1.15"
        if isBackground {
            cfg.mediaTypesRequiringUserActionForPlayback = .all
        }

        let telemetryScript = WKUserScript(
            source: buildTelemetryUserScript(chatId: chatId),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        cfg.userContentController.addUserScript(telemetryScript)
        cfg.userContentController.addUserScript(
            buildPrintBridgeUserScript(handlerName: innerBrowserHandlerName, forMainFrameOnly: false)
        )
        cfg.userContentController.add(WeakScriptMessageHandler(self), name: innerBrowserHandlerName)
        return cfg
    }

    private func buildPrintBridgeUserScript(handlerName: String, forMainFrameOnly: Bool) -> WKUserScript {
        let handlerLiteral = jsonStringLiteral(handlerName)
        let source = """
        (function() {
          try {
            if (window.__WORKBENCH_PRINT_BRIDGED__) return;
            window.__WORKBENCH_PRINT_BRIDGED__ = true;
            var handlerName = \(handlerLiteral);
            window.print = function() {
              try {
                if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers[handlerName]) {
                  window.webkit.messageHandlers[handlerName].postMessage({ type: 'printPage' });
                }
              } catch (_) {}
            };
          } catch (_) {}
        })();
        """
        return WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: forMainFrameOnly)
    }

    private func attachNavObservers(to slot: BrowserChatSlot) {
        let bwv = slot.webView
        slot.kvoObservations = [
            bwv.observe(\.url, options: [.new]) { [weak self, weak slot] _, _ in
                guard let self = self, let slot = slot else { return }
                self.emitBrowserNavState(for: slot)
            },
            bwv.observe(\.title, options: [.new]) { [weak self, weak slot] _, _ in
                guard let self = self, let slot = slot else { return }
                self.emitBrowserNavState(for: slot)
            },
            bwv.observe(\.canGoBack, options: [.new]) { [weak self, weak slot] _, _ in
                guard let self = self, let slot = slot else { return }
                self.emitBrowserNavState(for: slot)
            },
            bwv.observe(\.canGoForward, options: [.new]) { [weak self, weak slot] _, _ in
                guard let self = self, let slot = slot else { return }
                self.emitBrowserNavState(for: slot)
            },
            bwv.observe(\.isLoading, options: [.new]) { [weak self, weak slot] _, _ in
                guard let self = self, let slot = slot else { return }
                self.emitBrowserNavState(for: slot)
            },
        ]
    }

    private func touchForegroundSlot(_ slot: BrowserChatSlot) {
        guard !slot.isBackground else { return }
        foregroundSlotActiveSeq &+= 1
        slot.lastActiveAt = ProcessInfo.processInfo.systemUptime
        slot.lastActiveSeq = foregroundSlotActiveSeq
    }

    private func selectBestFallbackForegroundTabId(forChatId chatId: String) -> String? {
        let normChat = normalizedChatId(chatId)
        let candidates: [NativeForegroundSlotPolicy.CandidateSlot] = browserSlots.values
            .filter { $0.chatId == normChat && !$0.tabId.isEmpty }
            .map {
                NativeForegroundSlotPolicy.CandidateSlot(
                    tabId: $0.tabId,
                    lastActiveAt: $0.lastActiveAt,
                    activeSeq: $0.lastActiveSeq
                )
            }
        return NativeForegroundSlotPolicy.selectBestFallbackTabId(from: candidates)
    }

    private func recordActiveForegroundTab(chatId: String, tabId: String) {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)
        guard !normTab.isEmpty else { return }
        lastActiveForegroundTabIdByChat[normChat] = normTab
        if let existing = browserSlots[foregroundSlotKey(chatId: normChat, tabId: normTab)] {
            touchForegroundSlot(existing)
        }
    }

    @discardableResult
    private func adoptOrphanForegroundSlotIfNeeded(chatId: String, intoTabId tabId: String) -> BrowserChatSlot? {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)
        let targetKey = foregroundSlotKey(chatId: normChat, tabId: normTab)
        guard NativeForegroundSlotPolicy.shouldAdoptOrphanSlot(
            hasOrphanSlot: browserSlots[normChat] != nil,
            targetTabId: normTab,
            hasTargetSlot: browserSlots[targetKey] != nil
        ) else {
            return nil
        }
        guard let orphan = browserSlots.removeValue(forKey: normChat) else { return nil }
        orphan.tabId = normTab
        orphan.slotKey = targetKey
        orphan.lastEmittedNavSignature = ""
        orphan.lastDirectNavSentSignature = ""
        touchForegroundSlot(orphan)
        browserSlots[targetKey] = orphan
        recordActiveForegroundTab(chatId: normChat, tabId: normTab)
        logNativeBrowser("adopted orphan foreground slot \(normChat) -> \(targetKey)")
        return orphan
    }

    @discardableResult
    private func ensureBrowserSlot(chatId: String, tabId: String = "", adoptOrphan: Bool = true) -> BrowserChatSlot? {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)
        let key = foregroundSlotKey(chatId: normChat, tabId: normTab)
        if let existing = browserSlots[key] {
            touchForegroundSlot(existing)
            if !normTab.isEmpty {
                recordActiveForegroundTab(chatId: normChat, tabId: normTab)
            }
            return existing
        }
        if adoptOrphan,
           !normTab.isEmpty,
           let adopted = adoptOrphanForegroundSlotIfNeeded(chatId: normChat, intoTabId: normTab) {
            return adopted
        }
        if !normTab.isEmpty {
            recordActiveForegroundTab(chatId: normChat, tabId: normTab)
        }
        guard let container = containerView else { return nil }

        let cfg = makeBrowserWebViewConfiguration(chatId: normChat, isBackground: false)
        let bwv = ForegroundBrowserWebView(frame: NSRect(origin: .zero, size: hiddenBrowserMinSize), configuration: cfg)
        bwv.passThroughMouseEvents = isWorkbenchResizing
        bwv.wantsLayer = true
        bwv.layer?.cornerRadius = 0
        bwv.layer?.masksToBounds = true
        bwv.isHidden = true
        bwv.navigationDelegate = self
        bwv.uiDelegate = self

        if let mainWV = webView, mainWV.superview === container {
            container.addSubview(bwv, positioned: .above, relativeTo: mainWV)
        } else {
            container.addSubview(bwv)
        }

        let slot = BrowserChatSlot(chatId: normChat, tabId: normTab, slotKey: key, source: .foreground, webView: bwv)
        touchForegroundSlot(slot)
        attachNavObservers(to: slot)

        browserSlots[key] = slot
        evictExcessForegroundSlots(protectedKeys: [key])
        if let saved = evictedSlotURLs.take(key: key), let url = normalizeBrowserURL(saved, allowAbout: true) {
            slot.lastLoadedURL = url.absoluteString
            slot.webView.load(URLRequest(url: url))
        }
        return slot
    }

    private func ensureSlotMountedWithNonZeroFrame(_ slot: BrowserChatSlot) {
        guard let container = containerView else { return }
        let bwv = slot.webView
        if bwv.superview !== container {
            if slot.isBackground {
                if let mainWV = webView, mainWV.superview === container {
                    container.addSubview(bwv, positioned: .below, relativeTo: mainWV)
                } else {
                    container.addSubview(bwv, positioned: .below, relativeTo: nil)
                }
            } else {
                if let mainWV = webView, mainWV.superview === container {
                    container.addSubview(bwv, positioned: .above, relativeTo: mainWV)
                } else {
                    container.addSubview(bwv)
                }
            }
        }
        let isHiddenOrNonInteractiveBg = bwv.isHidden
            || (slot.isBackground && !((bwv as? BackgroundAutomationWebView)?.isInteractiveVisible ?? false))
        let cur = bwv.frame
        if isHiddenOrNonInteractiveBg {
            if !cur.width.isFinite || !cur.height.isFinite
                || cur.width < hiddenBrowserMinSize.width
                || cur.height < hiddenBrowserMinSize.height {
                bwv.frame = NSRect(
                    x: cur.origin.x.isFinite ? cur.origin.x : 0,
                    y: cur.origin.y.isFinite ? cur.origin.y : 0,
                    width: max(cur.width.isFinite ? cur.width : 0, hiddenBrowserMinSize.width),
                    height: max(cur.height.isFinite ? cur.height : 0, hiddenBrowserMinSize.height)
                )
            }
        } else if !cur.width.isFinite || !cur.height.isFinite || cur.width < 10 || cur.height < 10 {
            bwv.frame = NSRect(
                x: cur.origin.x.isFinite ? cur.origin.x : 0,
                y: cur.origin.y.isFinite ? cur.origin.y : 0,
                width: max(cur.width.isFinite ? cur.width : 0, hiddenBrowserMinSize.width),
                height: max(cur.height.isFinite ? cur.height : 0, hiddenBrowserMinSize.height)
            )
        }
    }

    private func ensureBackgroundAutomationWebViewsHealthy() {
        for slot in automationSlots.values {
            ensureSlotMountedWithNonZeroFrame(slot)
        }
    }

    @discardableResult
    private func ensureAutomationSlot(
        chatId: String,
        tabId: String = "",
        makeActive: Bool = false,
        customConfiguration: WKWebViewConfiguration? = nil,
        extraProtectedTabIds: Set<String> = []
    ) -> BrowserChatSlot? {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedBackgroundTabId(tabId, chatId: normChat)
        let key = "\(normChat)::\(normTab)"
        if customConfiguration == nil, let existing = automationSlots[key] {
            ensureSlotMountedWithNonZeroFrame(existing)
            touchBackgroundTab(chatId: normChat, tabId: normTab, makeActive: makeActive)
            return existing
        }
        guard let container = containerView else { return nil }

        let cfg: WKWebViewConfiguration
        if let custom = customConfiguration {
            // Replace userContentController with a fresh isolated controller so popup teardown never removes opener's script handler,
            // while preserving WebKit's internal relatedWebView / processPool / websiteDataStore (window.opener & cookies).
            let freshUCC = WKUserContentController()
            let telemetryScript = WKUserScript(
                source: buildTelemetryUserScript(chatId: normChat),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            freshUCC.addUserScript(telemetryScript)
            freshUCC.addUserScript(
                buildPrintBridgeUserScript(handlerName: innerBrowserHandlerName, forMainFrameOnly: false)
            )
            freshUCC.add(WeakScriptMessageHandler(self), name: innerBrowserHandlerName)
            custom.userContentController = freshUCC
            custom.preferences.setValue(true, forKey: "developerExtrasEnabled")
            custom.preferences.javaScriptCanOpenWindowsAutomatically = true
            custom.applicationNameForUserAgent = "Version/17.6 Safari/605.1.15"
            custom.mediaTypesRequiringUserActionForPlayback = .all
            cfg = custom
        } else {
            cfg = makeBrowserWebViewConfiguration(chatId: normChat, isBackground: true)
        }

        let bwv = BackgroundAutomationWebView(frame: NSRect(origin: .zero, size: hiddenBrowserMinSize), configuration: cfg)
        bwv.isInteractiveVisible = false
        bwv.passThroughMouseEvents = isWorkbenchResizing
        bwv.wantsLayer = true
        bwv.layer?.cornerRadius = 0
        bwv.layer?.masksToBounds = true
        bwv.isHidden = true
        bwv.navigationDelegate = self
        bwv.uiDelegate = self

        if let mainWV = webView, mainWV.superview === container {
            container.addSubview(bwv, positioned: .below, relativeTo: mainWV)
        } else {
            container.addSubview(bwv, positioned: .below, relativeTo: nil)
        }

        let slot = BrowserChatSlot(chatId: normChat, tabId: normTab, slotKey: key, source: .background, webView: bwv)
        attachNavObservers(to: slot)

        automationSlots[key] = slot
        touchBackgroundTab(chatId: normChat, tabId: normTab, makeActive: makeActive)
        var protected = extraProtectedTabIds
        protected.insert(normTab)
        _ = evictExcessBackgroundSlots(chatId: normChat, protectedTabIds: protected)
        return slot
    }

    private func teardownBrowserSlot(chatId: String, tabId: String = "") {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)
        let key = foregroundSlotKey(chatId: normChat, tabId: normTab)
        let normActiveChat = normalizedChatId(activeChatId)
        let activeFgKey = foregroundSlotKey(chatId: normActiveChat, tabId: activeBrowserTabId)
        let wasActiveTab = (normChat == normActiveChat && key == activeFgKey)
        let hadForegroundSlot = (browserSlots[key] != nil)
        evictedSlotURLs.remove(key: key)
        teardownBrowserSlot(slotKey: key)

        if wasActiveTab {
            activeBrowserTabId = ""
            if hadForegroundSlot || lastDisplayedSlotSource == .foreground {
                lastBrowserVisible = false
                if lastDisplayedSlotSource == .background {
                    for bgSlot in automationSlots.values where bgSlot.chatId == normChat {
                        hideSlotWebView(bgSlot, disableInspect: true)
                    }
                    displayedBackgroundTabId = ""
                }
            }
        }
    }

    private func teardownBrowserSlot(slotKey key: String) {
        guard let slot = browserSlots.removeValue(forKey: key) else { return }
        resolveNavWaiters(on: slot, ok: false, error: "浏览器会话已关闭")
        for obs in slot.kvoObservations {
            obs.invalidate()
        }
        slot.kvoObservations.removeAll()
        let bwv = slot.webView
        if let fg = bwv as? ForegroundBrowserWebView {
            fg.passThroughMouseEvents = false
        }
        bwv.stopLoading()
        bwv.configuration.userContentController.removeAllUserScripts()
        bwv.configuration.userContentController.removeScriptMessageHandler(forName: innerBrowserHandlerName)
        bwv.navigationDelegate = nil
        bwv.uiDelegate = nil
        restoreFocusToMainWebViewIfNeeded(from: bwv)
        bwv.removeFromSuperview()

        let activeFgKey = foregroundSlotKey(chatId: activeChatId, tabId: activeBrowserTabId)
        if key == activeFgKey {
            if lastDisplayedSlotSource == .foreground {
                lastBrowserVisible = false
            }
            activeBrowserTabId = ""
        }
        if !slot.tabId.isEmpty && lastActiveForegroundTabIdByChat[slot.chatId] == slot.tabId {
            if let fallbackTab = selectBestFallbackForegroundTabId(forChatId: slot.chatId) {
                lastActiveForegroundTabIdByChat[slot.chatId] = fallbackTab
            } else {
                lastActiveForegroundTabIdByChat.removeValue(forKey: slot.chatId)
            }
        }
    }

    private func teardownAllBrowserSlots(forChatId chatId: String) {
        let normChat = normalizedChatId(chatId)
        let matchingKeys = browserSlots.compactMap { (key, slot) in
            slot.chatId == normChat ? key : nil
        }
        for key in matchingKeys {
            teardownBrowserSlot(slotKey: key)
        }
        lastActiveForegroundTabIdByChat.removeValue(forKey: normChat)
        if normalizedChatId(activeChatId) == normChat {
            if lastDisplayedSlotSource == .foreground {
                lastBrowserVisible = false
            }
            activeBrowserTabId = ""
            if !hasRemainingAutomationSlots(forChatId: normChat) {
                activeChatId = "default"
                displayedBackgroundTabId = ""
            }
        }
    }

    private func teardownAutomationSlot(chatId: String, tabId: String = "") {
        let normChat = normalizedChatId(chatId)
        let explicitTab = normalizedTabId(tabId)
        if !explicitTab.isEmpty {
            teardownAutomationSlot(slotKey: "\(normChat)::\(explicitTab)")
            return
        }
        if let activeTab = activeBackgroundTabIdByChat[normChat], !activeTab.isEmpty {
            teardownAutomationSlot(slotKey: "\(normChat)::\(activeTab)")
            return
        }
        teardownAllAutomationSlots(forChatId: normChat)
    }

    private func teardownAutomationSlot(slotKey key: String) {
        guard let slot = automationSlots.removeValue(forKey: key) else { return }
        let normChat = slot.chatId
        let closedTabId = slot.tabId
        resolveNavWaiters(on: slot, ok: false, error: "浏览器会话已关闭")
        for obs in slot.kvoObservations {
            obs.invalidate()
        }
        slot.kvoObservations.removeAll()
        let bwv = slot.webView
        slot.activeAutomationCommandIds.removeAll()
        if let bg = bwv as? BackgroundAutomationWebView {
            bg.isInteractiveVisible = false
            bg.passThroughMouseEvents = false
            bg.clearUserInteraction()
        }
        bwv.stopLoading()
        bwv.configuration.userContentController.removeAllUserScripts()
        bwv.configuration.userContentController.removeScriptMessageHandler(forName: innerBrowserHandlerName)
        bwv.navigationDelegate = nil
        bwv.uiDelegate = nil
        restoreFocusToMainWebViewIfNeeded(from: bwv)
        bwv.removeFromSuperview()

        if var order = backgroundTabOrderByChat[normChat] {
            order.removeAll { $0 == closedTabId }
            if order.isEmpty {
                backgroundTabOrderByChat.removeValue(forKey: normChat)
            } else {
                backgroundTabOrderByChat[normChat] = order
            }
        }

        let nextFallbackTab: String = {
            if let latest = backgroundTabOrderByChat[normChat]?.last,
               automationSlots["\(normChat)::\(latest)"] != nil {
                return latest
            }
            return automationSlots.values
                .filter { $0.chatId == normChat }
                .map { $0.tabId }
                .sorted()
                .last ?? ""
        }()

        if activeBackgroundTabIdByChat[normChat] == closedTabId {
            if !nextFallbackTab.isEmpty {
                activeBackgroundTabIdByChat[normChat] = nextFallbackTab
            } else {
                activeBackgroundTabIdByChat.removeValue(forKey: normChat)
            }
        }

        if normalizedChatId(activeChatId) == normChat {
            if lastDisplayedSlotSource == .background && displayedBackgroundTabId == closedTabId {
                displayedBackgroundTabId = activeBackgroundTabIdByChat[normChat] ?? nextFallbackTab
                if displayedBackgroundTabId.isEmpty {
                    lastBrowserVisible = false
                    lastDisplayedSlotSource = .foreground
                }
            }
            if !hasRemainingBrowserSlots(forChatId: normChat) && !hasRemainingAutomationSlots(forChatId: normChat) {
                activeChatId = "default"
                activeBrowserTabId = ""
                displayedBackgroundTabId = ""
            }
        }
    }

    private func teardownAllAutomationSlots(forChatId chatId: String) {
        let normChat = normalizedChatId(chatId)
        let matchingKeys = automationSlots.compactMap { (key, slot) in
            slot.chatId == normChat ? key : nil
        }
        for key in matchingKeys {
            teardownAutomationSlot(slotKey: key)
        }
        activeBackgroundTabIdByChat.removeValue(forKey: normChat)
        backgroundTabOrderByChat.removeValue(forKey: normChat)
        if normalizedChatId(activeChatId) == normChat {
            if lastDisplayedSlotSource == .background {
                lastBrowserVisible = false
                lastDisplayedSlotSource = .foreground
            }
            displayedBackgroundTabId = ""
            if !hasRemainingBrowserSlots(forChatId: normChat) {
                activeChatId = "default"
                activeBrowserTabId = ""
            }
        }
    }

    private func teardownBrowserWebView() {
        cancelPendingOverlayFreeze()
        setForegroundBrowsersPassThrough(false)
        closeAllPopupWindows()
        let fgKeys = Array(browserSlots.keys)
        for key in fgKeys {
            teardownBrowserSlot(slotKey: key)
        }
        let bgKeys = Array(automationSlots.keys)
        for key in bgKeys {
            teardownAutomationSlot(slotKey: key)
        }
        activeChatId = "default"
        activeBrowserTabId = ""
        displayedBackgroundTabId = ""
        lastActiveForegroundTabIdByChat.removeAll()
        activeBackgroundTabIdByChat.removeAll()
        backgroundTabOrderByChat.removeAll()
        evictedSlotURLs.removeAll()
        lastBrowserVisible = false
        lastDisplayedSlotSource = .foreground
        lastBrowserBoundsCSS = nil
    }

    private func hideSlotWebView(_ slot: BrowserChatSlot, disableInspect: Bool = false) {
        if disableInspect && slot.inspectModeEnabled {
            slot.inspectModeEnabled = false
            applyInspectModeToBrowser(false, slot: slot)
        }
        let bwv = slot.webView
        if let bg = bwv as? BackgroundAutomationWebView {
            bg.isInteractiveVisible = false
            bg.setResizeEdgePassThrough(left: 0, bottom: 0)
            bg.clearUserInteraction()
        } else if let fg = bwv as? ForegroundBrowserWebView {
            fg.setResizeEdgePassThrough(left: 0, bottom: 0)
        }
        if !bwv.isHidden {
            bwv.isHidden = true
        }
        restoreFocusToMainWebViewIfNeeded(from: bwv)
        if slot.isBackground,
           let container = containerView,
           let mainWV = webView,
           mainWV.superview === container,
           bwv.superview === container,
           let mainIdx = container.subviews.firstIndex(of: mainWV),
           let bwvIdx = container.subviews.firstIndex(of: bwv),
           bwvIdx > mainIdx {
            container.addSubview(bwv, positioned: .below, relativeTo: mainWV)
        }
        let cur = bwv.frame
        if cur.width < hiddenBrowserMinSize.width || cur.height < hiddenBrowserMinSize.height {
            bwv.frame = NSRect(
                x: cur.origin.x,
                y: cur.origin.y,
                width: max(cur.width, hiddenBrowserMinSize.width),
                height: max(cur.height, hiddenBrowserMinSize.height)
            )
        }
    }

    private func setForegroundBrowsersPassThrough(_ enabled: Bool) {
        isWorkbenchResizing = enabled
        for slot in browserSlots.values {
            if let fg = slot.webView as? ForegroundBrowserWebView {
                fg.passThroughMouseEvents = enabled
            }
        }
        for slot in automationSlots.values {
            if let bg = slot.webView as? BackgroundAutomationWebView {
                bg.passThroughMouseEvents = enabled
            }
        }
    }

    private func cancelPendingOverlayFreeze() {
        overlayFreezeGen += 1
        overlayFreezeTimeoutItem?.cancel()
        overlayFreezeTimeoutItem = nil
    }

    private func hideBrowserWebView(disableInspect: Bool) {
        cancelPendingOverlayFreeze()
        lastBrowserVisible = false
        lastBrowserDevtoolsOpen = false
        for slot in browserSlots.values {
            hideSlotWebView(slot, disableInspect: disableInspect)
        }
        for slot in automationSlots.values {
            hideSlotWebView(slot, disableInspect: disableInspect)
        }
    }

    private func restoreFocusToMainWebViewIfNeeded(from childView: NSView) {
        guard let win = window, let mainWV = webView else { return }
        if let responder = win.firstResponder as? NSView, responder === childView || responder.isDescendant(of: childView) {
            win.makeFirstResponder(mainWV)
        }
    }

    private func applyBrowserBounds() {
        guard let container = containerView else { return }

        let normActiveChat = normalizedChatId(activeChatId)
        let activeFgKey = foregroundSlotKey(chatId: normActiveChat, tabId: activeBrowserTabId)
        let targetBgTabId = displayedBackgroundTabId.isEmpty
            ? (activeBackgroundTabIdByChat[normActiveChat]
                ?? backgroundTabOrderByChat[normActiveChat]?.last
                ?? defaultBackgroundTabId)
            : displayedBackgroundTabId
        let activeBgKey = bgSlotKey(chatId: normActiveChat, tabId: targetBgTabId)
        let showingBackground = (lastDisplayedSlotSource == .background)

        // Always hide non-target slots while keeping their size >= 1280x800
        if showingBackground {
            for slot in browserSlots.values {
                hideSlotWebView(slot, disableInspect: false)
            }
            for (key, slot) in automationSlots where key != activeBgKey {
                hideSlotWebView(slot, disableInspect: false)
            }
        } else {
            for (key, slot) in browserSlots where key != activeFgKey {
                hideSlotWebView(slot, disableInspect: false)
            }
            for slot in automationSlots.values {
                hideSlotWebView(slot, disableInspect: false)
            }
        }

        guard lastBrowserVisible, let css = lastBrowserBoundsCSS else {
            if showingBackground {
                if let activeBg = automationSlots[activeBgKey] {
                    hideSlotWebView(activeBg, disableInspect: false)
                }
            } else if let activeFg = browserSlots[activeFgKey] {
                hideSlotWebView(activeFg, disableInspect: false)
            }
            return
        }

        let refBounds: NSRect
        if let mainWV = webView, mainWV.superview === container {
            refBounds = mainWV.frame
        } else {
            refBounds = container.bounds
        }
        guard css.x.isFinite, css.y.isFinite, css.width.isFinite, css.height.isFinite,
              css.width >= 10, css.height >= 10,
              refBounds.width >= 10, refBounds.height >= 10 else {
            if showingBackground {
                if let activeBg = automationSlots[activeBgKey] {
                    hideSlotWebView(activeBg, disableInspect: false)
                }
            } else if let activeFg = browserSlots[activeFgKey] {
                hideSlotWebView(activeFg, disableInspect: false)
            }
            return
        }

        let targetSlotOpt = showingBackground
            ? ensureAutomationSlot(chatId: normActiveChat, tabId: targetBgTabId, makeActive: false)
            : ensureBrowserSlot(chatId: normActiveChat, tabId: activeBrowserTabId)
        guard let slot = targetSlotOpt else { return }
        if showingBackground {
            displayedBackgroundTabId = slot.tabId
        }
        let bwv = slot.webView
        // With .fullSizeContentView, main webView fills container.bounds (CSS y=0 aligns with refBounds.maxY)
        let flippedY = Double(refBounds.maxY) - css.y - css.height
        let leftInset: Double = css.width > 12 ? 1.0 : 0.0
        let rawRect = NSRect(
            x: Double(refBounds.minX) + css.x + leftInset,
            y: flippedY,
            width: max(0.0, css.width - leftInset),
            height: css.height
        )
        let clamped = rawRect.intersection(refBounds)

        if clamped.isNull || clamped.isEmpty || clamped.width < 10 || clamped.height < 10 {
            hideSlotWebView(slot, disableInspect: false)
            return
        }

        let wasHidden = bwv.isHidden
        let leftPassThrough: CGFloat = (css.width > 12 && abs(clamped.minX - rawRect.minX) < 0.5)
            ? ResizeEdgePassThrough.leftWidth
            : 0.0
        let bottomPassThrough: CGFloat = (lastBrowserDevtoolsOpen && css.height > 14 && abs(clamped.minY - rawRect.minY) < 0.5)
            ? ResizeEdgePassThrough.bottomHeight
            : 0.0
        if let bg = bwv as? BackgroundAutomationWebView {
            bg.isInteractiveVisible = true
            bg.passThroughMouseEvents = isWorkbenchResizing
            bg.setResizeEdgePassThrough(left: leftPassThrough, bottom: bottomPassThrough)
        } else if let fg = bwv as? ForegroundBrowserWebView {
            fg.passThroughMouseEvents = isWorkbenchResizing
            fg.setResizeEdgePassThrough(left: leftPassThrough, bottom: bottomPassThrough)
        }
        if let mainWV = webView,
           mainWV.superview === container,
           let mainIdx = container.subviews.firstIndex(of: mainWV),
           let bwvIdx = container.subviews.firstIndex(of: bwv),
           bwvIdx < mainIdx {
            container.addSubview(bwv, positioned: .above, relativeTo: mainWV)
        }
        bwv.frame = clamped
        bwv.isHidden = false
        bringRemoteControlBannerToFront()
        if wasHidden && bwv.url != nil {
            emitBrowserNavState(for: slot, force: true, forceDirectServerSync: false)
        }
    }

    private func handleSyncBounds(_ dict: [String: Any]) {
        let prevChatId = normalizedChatId(activeChatId)
        let prevBrowserTabId = normalizedTabId(activeBrowserTabId)
        let prevDisplayedSlotSource = lastDisplayedSlotSource
        let prevBrowserVisible = lastBrowserVisible
        if let rawChatId = dict["chatId"] as? String {
            let trimmed = rawChatId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                activeChatId = trimmed
            }
        }
        let normActiveChat = normalizedChatId(activeChatId)
        let chatChanged = (normActiveChat != prevChatId)
        let prevRememberedFgTabId = lastActiveForegroundTabIdByChat[normActiveChat] ?? ""
        let hasTabIdField = dict["tabId"] != nil
        let tabId = resolvedTabId(from: dict)
        let hasExplicitBgTabField = (dict["bgTabId"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .isEmpty == false
        let displaySlot = resolvedSlotSource(from: dict, key: "displaySlot", defaultSource: .foreground)
        let tabLooksLikeBg = isBackgroundTabIdentifier(tabId, chatId: normActiveChat)
        let canRecordForegroundTab = hasTabIdField
            && !tabLooksLikeBg
            && (displaySlot == .foreground || hasExplicitBgTabField)
        let visible = boolValue(dict["visible"])
        lastBrowserVisible = visible
        if !visible {
            let targetSlot: BrowserChatSlot? = {
                if displaySlot == .background {
                    let lookupBgTabId = resolvedUIBackgroundTabId(from: dict, chatId: normActiveChat, preferDisplayed: true)
                    if let candidate = existingSlot(chatId: normActiveChat, tabId: lookupBgTabId, source: .background),
                       !candidate.webView.isHidden {
                        return candidate
                    }
                } else {
                    let lookupFgTabId = !tabId.isEmpty ? tabId : (chatChanged ? "" : prevBrowserTabId)
                    if let candidate = existingSlot(chatId: normActiveChat, tabId: lookupFgTabId, source: .foreground),
                       !candidate.webView.isHidden {
                        return candidate
                    }
                    if !prevBrowserTabId.isEmpty && prevBrowserTabId != lookupFgTabId,
                       let candidate = existingSlot(chatId: prevChatId, tabId: prevBrowserTabId, source: .foreground),
                       !candidate.webView.isHidden {
                        return candidate
                    }
                }
                if prevDisplayedSlotSource == .background {
                    return automationSlots.values.first(where: { !$0.webView.isHidden })
                        ?? browserSlots.values.first(where: { !$0.webView.isHidden })
                }
                return browserSlots.values.first(where: { !$0.webView.isHidden })
                    ?? automationSlots.values.first(where: { !$0.webView.isHidden })
            }()

            if canRecordForegroundTab {
                activeBrowserTabId = tabId
                if displaySlot == .foreground,
                   !tabId.isEmpty,
                   existingSlot(chatId: normActiveChat, tabId: tabId, source: .foreground) != nil {
                    recordActiveForegroundTab(chatId: activeChatId, tabId: tabId)
                }
            } else if chatChanged {
                activeBrowserTabId = ""
            }
            displayedBackgroundTabId = ""

            let hideReason = ((dict["hideReason"] as? String) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            let hasCaptureFreezeField = dict["captureFreezeFrame"] != nil && !(dict["captureFreezeFrame"] is NSNull)
            let wantFreeze = hasCaptureFreezeField
                ? boolValue(dict["captureFreezeFrame"])
                : (hideReason == "overlay")

            // If a freeze-frame capture/eval is already in flight for the same overlay target,
            // do not let a force-resend with explicit captureFreezeFrame:false cancel it or reset its timer.
            if !wantFreeze
                && hideReason == "overlay"
                && !chatChanged
                && (tabId.isEmpty || prevBrowserTabId.isEmpty || tabId == prevBrowserTabId)
                && overlayFreezeTimeoutItem != nil {
                return
            }

            cancelPendingOverlayFreeze()
            let gen = overlayFreezeGen

            guard wantFreeze,
                  !isScreenLocked,
                  !isDisplayAsleep,
                  let slot = targetSlot,
                  slot.webView.bounds.width >= 20,
                  slot.webView.bounds.height >= 20,
                  let currentURL = slot.webView.url else {
                hideBrowserWebView(disableInspect: false)
                return
            }

            let bwv = slot.webView
            let freezeChatId = slot.chatId
            let normSlotChatId = normalizedChatId(slot.chatId)
            let freezeDisplaySlot = slot.source.rawValue
            let freezeBgTabId = slot.source == .background ? slot.tabId : ""
            let freezeFrontendTabId: String = {
                if slot.source == .foreground {
                    if !slot.tabId.isEmpty {
                        return slot.tabId
                    }
                    if !tabId.isEmpty && normSlotChatId == normActiveChat {
                        return tabId
                    }
                    if normSlotChatId == prevChatId && !prevBrowserTabId.isEmpty {
                        return prevBrowserTabId
                    }
                    return (lastActiveForegroundTabIdByChat[slot.chatId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                }
                if !tabId.isEmpty && normSlotChatId == normActiveChat && !isBackgroundTabIdentifier(tabId, chatId: slot.chatId) {
                    return tabId
                }
                if normSlotChatId == prevChatId && !prevBrowserTabId.isEmpty && !isBackgroundTabIdentifier(prevBrowserTabId, chatId: slot.chatId) {
                    return prevBrowserTabId
                }
                let remembered = (lastActiveForegroundTabIdByChat[slot.chatId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if !remembered.isEmpty && !isBackgroundTabIdentifier(remembered, chatId: slot.chatId) {
                    return remembered
                }
                return ""
            }()
            let freezeURL = currentURL.absoluteString
            let fallbackWidth = Int(round(bwv.bounds.width))
            let fallbackHeight = Int(round(bwv.bounds.height))

            let cfg = WKSnapshotConfiguration()
            cfg.afterScreenUpdates = false
            cfg.snapshotWidth = NSNumber(value: Int(min(max(bwv.bounds.width, 320), 1600)))

            let armFreezeTimeout: () -> Void = { [weak self] in
                guard let self = self,
                      self.overlayFreezeGen == gen,
                      !self.lastBrowserVisible else {
                    return
                }
                self.overlayFreezeTimeoutItem?.cancel()
                let item = DispatchWorkItem { [weak self] in
                    guard let self = self,
                          self.overlayFreezeGen == gen,
                          !self.lastBrowserVisible else {
                        return
                    }
                    self.overlayFreezeTimeoutItem = nil
                    self.hideBrowserWebView(disableInspect: false)
                }
                self.overlayFreezeTimeoutItem = item
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(120), execute: item)
            }
            armFreezeTimeout()

            bwv.takeSnapshot(with: cfg) { [weak self, weak bwv] image, _ in
                DispatchQueue.main.async {
                    guard let self = self,
                          self.overlayFreezeGen == gen,
                          !self.lastBrowserVisible else {
                        return
                    }

                    guard let bwv = bwv,
                          bwv.superview != nil,
                          let image = image,
                          let dataUrl = self.encodeFreezeFrameDataURL(image) else {
                        self.overlayFreezeTimeoutItem?.cancel()
                        self.overlayFreezeTimeoutItem = nil
                        self.hideBrowserWebView(disableInspect: false)
                        return
                    }

                    var proposedRect = CGRect(origin: .zero, size: image.size)
                    let cgImage = image.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil)
                    let width = cgImage?.width ?? Int(round(image.size.width))
                    let height = cgImage?.height ?? Int(round(image.size.height))
                    let freezePayload: [String: Any] = [
                        "type": "freezeFrame",
                        "chatId": freezeChatId,
                        "tabId": freezeFrontendTabId,
                        "bgTabId": freezeBgTabId,
                        "displaySlot": freezeDisplaySlot,
                        "url": freezeURL,
                        "dataUrl": dataUrl,
                        "width": width > 0 ? width : fallbackWidth,
                        "height": height > 0 ? height : fallbackHeight,
                    ]
                    // Renew the timeout guard through JS evaluateJavaScript completion so a stalled main WebView never strands the browser visible.
                    armFreezeTimeout()
                    self.dispatchNativeBrowserEvent(freezePayload) { [weak self] in
                        guard let self = self,
                              self.overlayFreezeGen == gen,
                              !self.lastBrowserVisible else {
                            return
                        }
                        self.overlayFreezeTimeoutItem?.cancel()
                        self.overlayFreezeTimeoutItem = nil
                        self.hideBrowserWebView(disableInspect: false)
                    }
                }
            }
            return
        }

        cancelPendingOverlayFreeze()

        var adoptedOrphanSlot: BrowserChatSlot? = nil
        if canRecordForegroundTab {
            activeBrowserTabId = tabId
            if displaySlot == .foreground && !tabId.isEmpty {
                recordActiveForegroundTab(chatId: activeChatId, tabId: tabId)
            }
        } else if displaySlot == .foreground && !hasTabIdField {
            activeBrowserTabId = ""
        } else if chatChanged {
            activeBrowserTabId = ""
        }
        if canRecordForegroundTab && displaySlot == .foreground && !tabId.isEmpty {
            adoptedOrphanSlot = adoptOrphanForegroundSlotIfNeeded(chatId: normActiveChat, intoTabId: tabId)
        }
        if displaySlot == .background {
            displayedBackgroundTabId = resolvedUIBackgroundTabId(from: dict, chatId: normActiveChat, preferDisplayed: false)
        } else {
            displayedBackgroundTabId = ""
        }
        lastDisplayedSlotSource = displaySlot
        lastBrowserDevtoolsOpen = boolValue(dict["devtoolsOpen"])
        if let x = doubleValue(dict["x"]),
           let y = doubleValue(dict["y"]),
           let width = doubleValue(dict["width"]),
           let height = doubleValue(dict["height"]) {
            lastBrowserBoundsCSS = (x: x, y: y, width: width, height: height)
        }
        applyBrowserBounds()
        if let adoptedSlot = adoptedOrphanSlot {
            emitBrowserNavState(for: adoptedSlot, force: true, forceDirectServerSync: true)
        }

        // Fallback load: if syncBounds reveals a freshly created/unloaded slot with a known target URL, load it immediately
        let revealTabId = displaySlot == .background ? displayedBackgroundTabId : activeBrowserTabId
        if let rawUrl = dict["url"] as? String,
           let slot = existingSlot(chatId: activeChatId, tabId: revealTabId, source: displaySlot),
           slot.webView.url == nil,
           !slot.webView.isLoading,
           let targetUrl = normalizeBrowserURL(rawUrl, allowAbout: true) {
            slot.lastError = ""
            slot.lastLoadedURL = targetUrl.absoluteString
            slot.needsReloadAfterTermination = false
            slot.isRecoveringAfterTermination = false
            slot.webView.load(URLRequest(url: targetUrl))
        }

        let foregroundContextSwitched = tabId != prevBrowserTabId
            || tabId != prevRememberedFgTabId
            || prevDisplayedSlotSource != .foreground
            || chatChanged
        let revealedSameForegroundTab = !foregroundContextSwitched && !prevBrowserVisible
        if (foregroundContextSwitched || revealedSameForegroundTab),
           canRecordForegroundTab,
           displaySlot == .foreground,
           !tabId.isEmpty,
           let fgSlot = existingSlot(chatId: activeChatId, tabId: tabId, source: .foreground) {
            let liveUrl = (fgSlot.webView.url?.absoluteString ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackUrl = fgSlot.lastLoadedURL.trimmingCharacters(in: .whitespacesAndNewlines)
            let dictUrl = ((dict["url"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let isValidNavUrl: (String) -> Bool = { raw in
                !raw.isEmpty && raw.lowercased() != "about:blank"
            }
            let effectiveFgUrl: String = isValidNavUrl(liveUrl)
                ? liveUrl
                : (isValidNavUrl(fallbackUrl) ? fallbackUrl : (isValidNavUrl(dictUrl) ? dictUrl : ""))
            if !effectiveFgUrl.isEmpty {
                let urlOverride: String? = isValidNavUrl(liveUrl) ? nil : effectiveFgUrl
                if foregroundContextSwitched {
                    emitBrowserNavState(for: fgSlot, urlOverride: urlOverride, force: true, makeActive: true, forceDirectServerSync: true)
                } else {
                    emitBrowserNavState(for: fgSlot, urlOverride: urlOverride, force: true, makeActive: true, forceDirectServerSync: false)
                }
            }
        }
    }

    private func normalizeBrowserURL(_ raw: String, allowAbout: Bool) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let lower = trimmed.lowercased()
        if lower.hasPrefix("javascript:") || lower.hasPrefix("vbscript:") || lower.hasPrefix("file:") {
            return nil
        }

        let candidate: String
        if allowAbout && lower.hasPrefix("about:") {
            candidate = trimmed
        } else if trimmed.range(of: #"^[a-zA-Z][a-zA-Z0-9+.-]*://"#, options: .regularExpression) != nil {
            guard lower.hasPrefix("http://") || lower.hasPrefix("https://") else {
                return nil
            }
            candidate = trimmed
        } else {
            let isLocalHost = lower == "localhost"
                || lower.hasPrefix("localhost:")
                || lower.hasPrefix("localhost/")
                || lower.hasPrefix("localhost?")
                || lower.hasPrefix("localhost#")
                || lower == "127.0.0.1"
                || lower.hasPrefix("127.0.0.1:")
                || lower.hasPrefix("127.0.0.1/")
                || lower.hasPrefix("127.0.0.1?")
                || lower.hasPrefix("127.0.0.1#")
                || lower == "0.0.0.0"
                || lower.hasPrefix("0.0.0.0:")
                || lower.hasPrefix("0.0.0.0/")
                || lower.hasPrefix("[::1]")
            candidate = (isLocalHost ? "http://" : "https://") + trimmed
        }

        if let url = URL(string: candidate) {
            return url
        }
        if let encoded = candidate.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed),
           let url = URL(string: encoded) {
            return url
        }
        return nil
    }

    private func handleNativeBrowserMessage(_ dict: [String: Any]) {
        guard let action = dict["action"] as? String else { return }

        switch action {
        case "syncBounds":
            handleSyncBounds(dict)

        case "setResizing":
            setForegroundBrowsersPassThrough(boolValue(dict["resizing"]))

        case "closeBrowserTab":
            let chatId = resolvedChatId(from: dict, fallbackToActive: false)
            let tabId = resolvedTabId(from: dict)
            teardownBrowserSlot(chatId: chatId, tabId: tabId)

        case "closeBackgroundTab":
            let chatId = resolvedChatId(from: dict, fallbackToActive: false)
            let normChat = normalizedChatId(chatId)
            let rawBg = (dict["bgTabId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let rawTab = resolvedTabId(from: dict)
            let targetTabId = !rawBg.isEmpty ? rawBg : (!rawTab.isEmpty ? rawTab : (activeBackgroundTabIdByChat[normChat] ?? ""))
            if !targetTabId.isEmpty {
                teardownAutomationSlot(chatId: normChat, tabId: targetTabId)
                if normChat == normalizedChatId(activeChatId) && lastDisplayedSlotSource == .background && lastBrowserVisible {
                    applyBrowserBounds()
                }
            }

        case "closeChat":
            let chatId = resolvedChatId(from: dict, fallbackToActive: false)
            teardownAllBrowserSlots(forChatId: chatId)
            teardownAllAutomationSlots(forChatId: chatId)

        case "navigate":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            let rawUrl = (dict["url"] as? String) ?? ""
            let adoptedOrphan: BrowserChatSlot? = (slotSource == .foreground && !tabId.isEmpty)
                ? adoptOrphanForegroundSlotIfNeeded(chatId: chatId, intoTabId: tabId)
                : nil
            guard let slot = adoptedOrphan ?? ensureSlot(chatId: chatId, tabId: tabId, source: slotSource) else { return }
            guard let url = normalizeBrowserURL(rawUrl, allowAbout: true) else {
                slot.lastError = "无效的网址：\(rawUrl)"
                emitBrowserNavState(for: slot, loadingOverride: false, force: true)
                return
            }
            if adoptedOrphan != nil,
               slot.lastError.isEmpty,
               !slot.needsReloadAfterTermination,
               (slot.webView.url?.absoluteString == url.absoluteString || slot.lastLoadedURL == url.absoluteString),
               (slot.webView.isLoading || slot.webView.url != nil) {
                emitBrowserNavState(for: slot, force: true, forceDirectServerSync: true)
                return
            }
            slot.lastError = ""
            slot.lastLoadedURL = url.absoluteString
            slot.needsReloadAfterTermination = false
            slot.isRecoveringAfterTermination = false
            slot.webView.load(URLRequest(url: url))

        case "back":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            if let slot = existingSlot(chatId: chatId, tabId: tabId, source: slotSource), slot.webView.canGoBack {
                slot.lastError = ""
                slot.needsReloadAfterTermination = false
                slot.isRecoveringAfterTermination = false
                slot.webView.goBack()
            }

        case "forward":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            if let slot = existingSlot(chatId: chatId, tabId: tabId, source: slotSource), slot.webView.canGoForward {
                slot.lastError = ""
                slot.needsReloadAfterTermination = false
                slot.isRecoveringAfterTermination = false
                slot.webView.goForward()
            }

        case "reload":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            if let slot = existingSlot(chatId: chatId, tabId: tabId, source: slotSource) {
                if slot.isRecoveringAfterTermination {
                    return
                }
                slot.lastError = ""
                if (slot.needsReloadAfterTermination || slot.webView.url == nil),
                   let recoverUrl = normalizeBrowserURL(slot.lastLoadedURL, allowAbout: true) {
                    slot.isRecoveringAfterTermination = true
                    slot.webView.load(URLRequest(url: recoverUrl))
                } else {
                    slot.needsReloadAfterTermination = false
                    slot.isRecoveringAfterTermination = false
                    slot.webView.reload()
                }
            }

        case "stop":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            existingSlot(chatId: chatId, tabId: tabId, source: slotSource)?.webView.stopLoading()

        case "setInspectMode":
            let chatId = resolvedChatId(from: dict)
            let normChat = normalizedChatId(chatId)
            let rawFgTabId = resolvedTabId(from: dict)
            let enabled = boolValue(dict["enabled"])
            let hasExplicitSlot = (dict["slot"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .isEmpty == false
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let resolvedTargetTabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: normChat)
                : rawFgTabId
            let slot: BrowserChatSlot? = enabled
                ? ensureSlot(chatId: normChat, tabId: resolvedTargetTabId, source: slotSource)
                : existingSlot(chatId: normChat, tabId: resolvedTargetTabId, source: slotSource)
            slot?.inspectModeEnabled = enabled
            if let slot = slot {
                applyInspectModeToBrowser(enabled, slot: slot)
            }
            var disabledBackgroundSlot = false
            var disabledBackgroundTabId = ""
            if !enabled && !hasExplicitSlot {
                if rawFgTabId.isEmpty {
                    for fgSlot in browserSlots.values where fgSlot.chatId == normChat && fgSlot.inspectModeEnabled {
                        fgSlot.inspectModeEnabled = false
                        applyInspectModeToBrowser(false, slot: fgSlot)
                    }
                } else if let fgSlot = existingSlot(chatId: normChat, tabId: rawFgTabId, source: .foreground), fgSlot.inspectModeEnabled {
                    fgSlot.inspectModeEnabled = false
                    applyInspectModeToBrowser(false, slot: fgSlot)
                }
                let shouldDisableBgSlot = rawFgTabId.isEmpty
                    || (normChat == normalizedChatId(activeChatId)
                        && rawFgTabId == activeBrowserTabId
                        && lastDisplayedSlotSource == .background)
                if shouldDisableBgSlot {
                    for bgSlot in automationSlots.values where bgSlot.chatId == normChat && bgSlot.inspectModeEnabled {
                        bgSlot.inspectModeEnabled = false
                        applyInspectModeToBrowser(false, slot: bgSlot)
                        disabledBackgroundSlot = true
                        disabledBackgroundTabId = bgSlot.tabId
                    }
                }
            }
            let eventTabId: String
            if slotSource == .background {
                eventTabId = !rawFgTabId.isEmpty ? rawFgTabId : (slot?.tabId ?? resolvedTargetTabId)
            } else {
                eventTabId = (slot?.tabId.isEmpty == false) ? slot!.tabId : rawFgTabId
            }
            var inspectEv: [String: Any] = [
                "type": "inspectModeChanged",
                "chatId": normChat,
                "tabId": eventTabId,
                "source": slotSource.rawValue,
                "enabled": enabled,
            ]
            if slotSource == .background {
                inspectEv["bgTabId"] = slot?.tabId ?? resolvedTargetTabId
            }
            dispatchNativeBrowserEvent(inspectEv)
            if disabledBackgroundSlot {
                dispatchNativeBrowserEvent([
                    "type": "inspectModeChanged",
                    "chatId": normChat,
                    "tabId": rawFgTabId,
                    "bgTabId": disabledBackgroundTabId,
                    "source": BrowserSlotSource.background.rawValue,
                    "enabled": false,
                ])
            }

        case "captureSnapshot":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            let requestId = (dict["requestId"] as? String) ?? ""
            captureFullBrowserSnapshot(requestId: requestId, chatId: chatId, tabId: tabId, source: slotSource)

        case "openExternal":
            let chatId = resolvedChatId(from: dict)
            let slotSource = resolvedSlotSource(from: dict, key: "slot", defaultSource: .foreground)
            let tabId = slotSource == .background
                ? resolvedUIBackgroundTabId(from: dict, chatId: chatId)
                : resolvedTabId(from: dict)
            let rawUrl = (dict["url"] as? String) ?? ""
            if let url = normalizeBrowserURL(rawUrl, allowAbout: false) {
                NSWorkspace.shared.open(url)
            } else if let current = existingSlot(chatId: chatId, tabId: tabId, source: slotSource)?.webView.url,
                      let scheme = current.scheme?.lowercased(),
                      scheme == "http" || scheme == "https" {
                NSWorkspace.shared.open(current)
            }

        case "windowStartDrag":
            handleWindowStartDrag()

        case "windowToggleZoom":
            handleWindowToggleZoom()

        case "setWindowTheme":
            let explicitMode = (dict["mode"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let rawTheme = dict["theme"] as? String
            if let target = (explicitMode?.isEmpty == false ? explicitMode : rawTheme) { applyWindowTheme(target, persist: explicitMode?.isEmpty == false || rawTheme?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "light", markUserSource: explicitMode?.isEmpty == false, resolvedHint: rawTheme) }

        case "execCommand":
            let cmdId = (dict["cmdId"] as? String) ?? ""
            let chatId = resolvedChatId(from: dict)
            let command = (dict["command"] as? String) ?? (dict["cmd"] as? String) ?? ""
            let params = (dict["params"] as? [String: Any]) ?? [:]
            let target = resolvedCommandTarget(from: dict, params: params)
            let normCmd = command.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let wantsNewTab = (normCmd == "new_tab") || boolValue(dict["newTab"]) || boolValue(params["newTab"])
            let tabId = (target == .background && normCmd == "new_tab")
                ? explicitCommandTabId(from: dict, params: params)
                : resolvedCommandTabId(from: dict, params: params, chatId: chatId, target: target, wantsNewTab: wantsNewTab)
            let evictedTabIds = extractEvictedTabIds(from: dict, params: params)
            let silent = boolValue(dict["silent"]) || boolValue(params["silent"])
            executeAgentCommand(
                cmdId: cmdId,
                chatId: chatId,
                tabId: tabId,
                command: command,
                params: params,
                target: target,
                evictedTabIds: evictedTabIds,
                silent: silent,
                wantsNewTab: wantsNewTab
            )

        case "enterSoftLock":
            let style = (dict["style"] as? String) ?? "black"
            let autoLockMinutes = intValue(dict["autoLockMinutes"])
            enterSoftLock(style: style, autoLockMinutes: autoLockMinutes)

        case "exitSoftLock":
            exitSoftLock()

        case "lockMacNow":
            lockMacNow(reason: "bridge_request")

        case "disconnectRemoteStream":
            disconnectRemoteViewportStreamByHost()

        default:
            break
        }
    }

    private func resolvedCommandTarget(from dict: [String: Any], params: [String: Any]) -> BrowserSlotSource {
        let rawTop = (dict["target"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        let rawParam = (params["target"] as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        let chosen = rawTop.isEmpty ? rawParam : rawTop
        return chosen == BrowserSlotSource.foreground.rawValue ? .foreground : .background
    }

    private func explicitCommandTabId(from dict: [String: Any], params: [String: Any]) -> String {
        let topTab = resolvedTabId(from: dict)
        if !topTab.isEmpty { return topTab }
        let paramTab = resolvedTabId(from: params)
        if !paramTab.isEmpty { return paramTab }
        if let rawTopBg = dict["bgTabId"] as? String {
            let t = rawTopBg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { return t }
        }
        if let rawParamBg = params["bgTabId"] as? String {
            let t = rawParamBg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !t.isEmpty { return t }
        }
        return ""
    }

    private func extractEvictedTabIds(from dict: [String: Any], params: [String: Any]) -> [String] {
        var rawItems: [String] = []
        for candidate in [dict["evictedTabIds"], params["evictedTabIds"]] {
            if let arr = candidate as? [String] {
                rawItems.append(contentsOf: arr)
            } else if let arr = candidate as? [Any] {
                for item in arr {
                    if let str = item as? String {
                        rawItems.append(str)
                    }
                }
            }
        }
        var seen = Set<String>()
        var result: [String] = []
        for raw in rawItems {
            let tid = normalizedTabId(raw)
            if !tid.isEmpty && seen.insert(tid).inserted {
                result.append(tid)
            }
        }
        return result
    }

    private func resolvedCommandTabId(
        from dict: [String: Any],
        params: [String: Any],
        chatId: String,
        target: BrowserSlotSource,
        wantsNewTab: Bool = false
    ) -> String {
        let normChat = normalizedChatId(chatId)
        if target == .background {
            let explicit = explicitCommandTabId(from: dict, params: params)
            if !explicit.isEmpty {
                return explicit
            }
            if let activeBg = activeBackgroundTabIdByChat[normChat], !activeBg.isEmpty {
                return activeBg
            }
            if let latestBg = backgroundTabOrderByChat[normChat]?.last, !latestBg.isEmpty {
                return latestBg
            }
            return defaultBackgroundTabId
        }
        let topTab = resolvedTabId(from: dict)
        let paramTab = resolvedTabId(from: params)
        let explicitFgTab = !topTab.isEmpty ? topTab : paramTab
        let candidates: [NativeForegroundSlotPolicy.CandidateSlot] = browserSlots.values
            .filter { $0.chatId == normChat && !$0.tabId.isEmpty }
            .map {
                NativeForegroundSlotPolicy.CandidateSlot(
                    tabId: $0.tabId,
                    lastActiveAt: $0.lastActiveAt,
                    activeSeq: $0.lastActiveSeq
                )
            }
        let remembered = lastActiveForegroundTabIdByChat[normChat] ?? ""
        return NativeForegroundSlotPolicy.resolveForegroundCommandTabId(
            explicitTabId: explicitFgTab,
            isActiveChat: normChat == normalizedChatId(activeChatId),
            activeBrowserTabId: activeBrowserTabId,
            lastDisplayedSlotIsForeground: lastDisplayedSlotSource == .foreground,
            hasSlotForActiveBrowserTab: !activeBrowserTabId.isEmpty
                && existingSlot(chatId: normChat, tabId: activeBrowserTabId, source: .foreground) != nil,
            rememberedTabId: remembered,
            hasSlotForRememberedTab: !remembered.isEmpty
                && existingSlot(chatId: normChat, tabId: remembered, source: .foreground) != nil,
            candidates: candidates,
            wantsNewTab: wantsNewTab
        )
    }

    private func handleInnerBrowserMessage(_ dict: [String: Any], message: WKScriptMessage) {
        guard let type = dict["type"] as? String else { return }
        guard let sourceWebView = message.webView else { return }
        if type == "printPage" {
            if isSilentBackgroundWebView(sourceWebView) {
                if let bgSlot = automationSlot(for: sourceWebView) {
                    emitBackgroundDialogTelemetry(
                        slot: bgSlot,
                        kind: "print",
                        message: "window.print() requested",
                        autoResponse: "ignored"
                    )
                } else {
                    logNativeBrowser("ignored background window.print()")
                }
                return
            }
            if anySlot(for: sourceWebView) != nil || popupEntry(for: sourceWebView) != nil {
                printWebView(sourceWebView)
            }
            return
        }
        let matchedSlot: BrowserChatSlot
        if let fgSlot = slot(for: sourceWebView) {
            matchedSlot = fgSlot
        } else if let bgSlot = automationSlot(for: sourceWebView) {
            matchedSlot = bgSlot
        } else {
            return
        }
        let chatId = matchedSlot.chatId
        let tabId = matchedSlot.tabId
        let source = matchedSlot.source

        switch type {
        case "telemetry":
            guard let events = dict["events"] as? [Any], !events.isEmpty else { return }
            deliverBrowserTelemetry(chatId: chatId, tabId: tabId, source: source, events: events)

        case "elementPicked":
            guard !matchedSlot.isBackground || matchedSlot.inspectModeEnabled else { return }
            let element = (dict["element"] as? [String: Any]) ?? [:]
            matchedSlot.inspectModeEnabled = false
            captureElementSnapshotAndDispatch(element: element, slot: matchedSlot, chatId: chatId)

        case "inspectCancelled":
            guard !matchedSlot.isBackground || matchedSlot.inspectModeEnabled else { return }
            matchedSlot.inspectModeEnabled = false
            let eventTabId = matchedSlot.isBackground
                ? (normalizedChatId(chatId) == normalizedChatId(activeChatId) ? activeBrowserTabId : "")
                : tabId
            var cancelEv: [String: Any] = [
                "type": "inspectModeChanged",
                "chatId": chatId,
                "tabId": eventTabId,
                "source": matchedSlot.source.rawValue,
                "enabled": false,
            ]
            if matchedSlot.isBackground {
                cancelEv["bgTabId"] = tabId
            }
            dispatchNativeBrowserEvent(cancelEv)

        default:
            break
        }
    }

    private func applyInspectModeToBrowser(_ enabled: Bool, slot: BrowserChatSlot) {
        let script = buildInspectorBootstrapScript(enabled: enabled)
        slot.webView.evaluateJavaScript(script, completionHandler: nil)
    }

    private func hideAgentCursorBeforeSnapshot(on slot: BrowserChatSlot, delay: TimeInterval = 0.04, completion: @escaping () -> Void) {
        slot.hasAgentCursorOverlay = false
        let hideJs = "window.__workbenchAgentCursor && window.__workbenchAgentCursor.hideImmediate && window.__workbenchAgentCursor.hideImmediate();"
        var finished = false
        var safetyItem: DispatchWorkItem?
        let finishOnce: () -> Void = {
            let run = {
                guard !finished else { return }
                finished = true
                safetyItem?.cancel()
                safetyItem = nil
                DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: completion)
            }
            if Thread.isMainThread {
                run()
            } else {
                DispatchQueue.main.async(execute: run)
            }
        }
        let guardWork = DispatchWorkItem {
            finishOnce()
        }
        safetyItem = guardWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: guardWork)

        slot.webView.evaluateJavaScript(hideJs) { _, _ in
            finishOnce()
        }
    }

    private func lockedSnapshotUnavailableMessage(detail: String?) -> String {
        let base = "当前设备处于锁屏/息屏状态，macOS WindowServer 暂停了原生 WKWebView 画面合成，暂无法截图；但导航、DOM 查询、点击、输入、eval 以及 Console/Network 日志采集仍可正常操作。"
        if let detail = detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            return "\(base)（原因：\(detail)）"
        }
        return base
    }

    private func runSingleWebViewSnapshotAttempt(
        _ webView: WKWebView,
        afterScreenUpdates: Bool,
        rect: CGRect?,
        timeoutSeconds: TimeInterval,
        completion: @escaping (NSImage?, String?, Bool) -> Void
    ) {
        let cfg = WKSnapshotConfiguration()
        cfg.afterScreenUpdates = afterScreenUpdates
        if let r = rect {
            cfg.rect = r
        }

        var finished = false
        var timeoutWorkItem: DispatchWorkItem?
        let finishOnce: (NSImage?, String?, Bool) -> Void = { image, errMsg, timedOut in
            let invoke = {
                guard !finished else { return }
                finished = true
                timeoutWorkItem?.cancel()
                timeoutWorkItem = nil
                completion(image, errMsg, timedOut)
            }
            if Thread.isMainThread {
                invoke()
            } else {
                DispatchQueue.main.async(execute: invoke)
            }
        }

        let workItem = DispatchWorkItem {
            finishOnce(nil, "截图超时 (\(String(format: "%.1f", timeoutSeconds))s)", true)
        }
        timeoutWorkItem = workItem
        DispatchQueue.main.asyncAfter(deadline: .now() + timeoutSeconds, execute: workItem)

        webView.takeSnapshot(with: cfg) { image, error in
            if let error = error {
                finishOnce(nil, error.localizedDescription, false)
            } else if let image = image {
                finishOnce(image, nil, false)
            } else {
                finishOnce(nil, "未能获取页面画面", false)
            }
        }
    }

    private func takeWebViewSnapshotWithTimeout(
        _ webView: WKWebView,
        rect: CGRect? = nil,
        completion: @escaping (NSImage?, String?) -> Void
    ) {
        let screenUnavailable = isScreenLocked || isDisplayAsleep
        if screenUnavailable {
            logNativeBrowser("snapshot requested while screen locked/asleep (locked=\(isScreenLocked), asleep=\(isDisplayAsleep)); trying afterScreenUpdates=false (4.0s timeout)")
            runSingleWebViewSnapshotAttempt(
                webView,
                afterScreenUpdates: false,
                rect: rect,
                timeoutSeconds: 4.0
            ) { [weak self] image, errMsg, timedOut in
                if let image = image {
                    completion(image, nil)
                    return
                }
                let msg = self?.lockedSnapshotUnavailableMessage(detail: errMsg)
                    ?? "当前设备处于锁屏/息屏状态，macOS WindowServer 暂停了原生 WKWebView 画面合成，暂无法截图；但导航、DOM 查询、点击、输入、eval 以及 Console/Network 日志采集仍可正常操作。"
                self?.logNativeBrowser("snapshot degraded while locked/asleep (timedOut=\(timedOut)): \(errMsg ?? "unknown")")
                completion(nil, msg)
            }
            return
        }

        runSingleWebViewSnapshotAttempt(
            webView,
            afterScreenUpdates: true,
            rect: rect,
            timeoutSeconds: 8.0
        ) { [weak self, weak webView] image, firstErr, firstTimedOut in
            if let image = image {
                completion(image, nil)
                return
            }
            guard let self = self, let webView = webView else {
                completion(nil, firstErr ?? "浏览器会话已关闭")
                return
            }
            self.logNativeBrowser("snapshot primary attempt (afterScreenUpdates=true) failed (timedOut=\(firstTimedOut)): \(firstErr ?? "unknown"); retrying with afterScreenUpdates=false (3.0s timeout)")
            self.runSingleWebViewSnapshotAttempt(
                webView,
                afterScreenUpdates: false,
                rect: rect,
                timeoutSeconds: 3.0
            ) { [weak self] fallbackImage, fallbackErr, fallbackTimedOut in
                if let fallbackImage = fallbackImage {
                    completion(fallbackImage, nil)
                    return
                }
                if let self = self, (self.isScreenLocked || self.isDisplayAsleep) {
                    completion(nil, self.lockedSnapshotUnavailableMessage(detail: fallbackErr ?? firstErr))
                    return
                }
                let detail = fallbackErr ?? firstErr ?? (fallbackTimedOut ? "截图超时" : "截图失败")
                completion(nil, detail)
            }
        }
    }

    private func captureElementSnapshotAndDispatch(element: [String: Any], slot: BrowserChatSlot?, chatId: String) {
        let sanitizedElement = (sanitizeForJSON(element) as? [String: Any]) ?? [:]
        let isBgSlot = slot?.isBackground ?? false
        let rawSlotTabId = slot?.tabId ?? ""
        let slotTabId = isBgSlot
            ? (normalizedChatId(chatId) == normalizedChatId(activeChatId) ? activeBrowserTabId : "")
            : rawSlotTabId
        let slotBgTabId = isBgSlot ? rawSlotTabId : ""
        let slotSourceRaw = (slot?.source ?? .foreground).rawValue
        let targetWebView = slot?.webView
            ?? self.existingSlot(chatId: chatId, tabId: self.activeBrowserTabId, source: .foreground)?.webView
            ?? self.browserSlots[self.normalizedChatId(chatId)]?.webView
        if let bwv = targetWebView {
            bwv.evaluateJavaScript("window.__workbenchAgentCursor && window.__workbenchAgentCursor.hideImmediate && window.__workbenchAgentCursor.hideImmediate();", completionHandler: nil)
        }

        // Wait briefly (~60ms) so the compositor flushes the hidden inspector/cursor overlays before snapshotting
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self, weak targetWebView] in
            guard let self = self else { return }
            guard let bwv = targetWebView,
                  bwv.superview != nil,
                  bwv.bounds.width >= 2,
                  bwv.bounds.height >= 2 else {
                var inspectOff: [String: Any] = [
                    "type": "inspectModeChanged",
                    "chatId": chatId,
                    "tabId": slotTabId,
                    "source": slotSourceRaw,
                    "enabled": false,
                ]
                var pickedEv: [String: Any] = [
                    "type": "elementPicked",
                    "chatId": chatId,
                    "tabId": slotTabId,
                    "source": slotSourceRaw,
                    "element": sanitizedElement,
                    "screenshotBase64": "",
                ]
                if !slotBgTabId.isEmpty {
                    inspectOff["bgTabId"] = slotBgTabId
                    pickedEv["bgTabId"] = slotBgTabId
                }
                self.dispatchNativeBrowserEvent(inspectOff)
                self.dispatchNativeBrowserEvent(pickedEv)
                if let mainWV = self.webView {
                    self.window?.makeFirstResponder(mainWV)
                }
                return
            }

            let cfg = WKSnapshotConfiguration()
            cfg.afterScreenUpdates = true

            // WKWebView is flipped (origin top-left), matching CSS viewport rect coordinates directly.
            let zoom = Double(bwv.pageZoom) > 0 ? Double(bwv.pageZoom) : 1.0
            let padding: Double = 12.0
            if let rectDict = element["rect"] as? [String: Any],
               let rx = self.doubleValue(rectDict["x"]),
               let ry = self.doubleValue(rectDict["y"]),
               let rw = self.doubleValue(rectDict["width"]),
               let rh = self.doubleValue(rectDict["height"]),
               rx.isFinite, ry.isFinite, rw.isFinite, rh.isFinite,
               rw > 0, rh > 0 {
                let padded = CGRect(
                    x: rx * zoom - padding,
                    y: ry * zoom - padding,
                    width: rw * zoom + padding * 2.0,
                    height: rh * zoom + padding * 2.0
                )
                let clamped = padded.intersection(bwv.bounds)
                if !clamped.isNull && !clamped.isEmpty && clamped.width >= 4 && clamped.height >= 4 {
                    cfg.rect = clamped
                }
            }

            bwv.takeSnapshot(with: cfg) { [weak self] image, _ in
                guard let self = self else { return }
                let base64 = image.flatMap { self.pngBase64(from: $0) } ?? ""
                var inspectOff: [String: Any] = [
                    "type": "inspectModeChanged",
                    "chatId": chatId,
                    "tabId": slotTabId,
                    "source": slotSourceRaw,
                    "enabled": false,
                ]
                var pickedEv: [String: Any] = [
                    "type": "elementPicked",
                    "chatId": chatId,
                    "tabId": slotTabId,
                    "source": slotSourceRaw,
                    "element": sanitizedElement,
                    "screenshotBase64": base64,
                ]
                if !slotBgTabId.isEmpty {
                    inspectOff["bgTabId"] = slotBgTabId
                    pickedEv["bgTabId"] = slotBgTabId
                }
                self.dispatchNativeBrowserEvent(inspectOff)
                self.dispatchNativeBrowserEvent(pickedEv)
                if let mainWV = self.webView {
                    self.window?.makeFirstResponder(mainWV)
                }
            }
        }
    }

    private func captureFullBrowserSnapshot(
        requestId: String,
        chatId: String,
        tabId: String = "",
        source: BrowserSlotSource = .foreground
    ) {
        let normTab = source == .background
            ? normalizedBackgroundTabId(tabId, chatId: chatId)
            : normalizedTabId(tabId)
        guard let slot = existingSlot(chatId: chatId, tabId: normTab, source: source) else {
            dispatchNativeBrowserEvent([
                "type": "snapshot",
                "chatId": chatId,
                "tabId": normTab,
                "source": source.rawValue,
                "requestId": requestId,
                "url": "",
                "title": "",
                "error": "浏览器尚未加载页面",
            ])
            return
        }

        let bwv = slot.webView
        let slotTabId = slot.tabId
        let currentUrl = bwv.url?.absoluteString ?? slot.lastLoadedURL
        let currentTitle = bwv.title ?? ""

        ensureSlotMountedWithNonZeroFrame(slot)

        guard bwv.bounds.width >= 2, bwv.bounds.height >= 2 else {
            dispatchNativeBrowserEvent([
                "type": "snapshot",
                "chatId": chatId,
                "tabId": slotTabId,
                "source": source.rawValue,
                "requestId": requestId,
                "url": currentUrl,
                "title": currentTitle,
                "error": "浏览器视口当前不可见，无法截图",
            ])
            return
        }

        hideAgentCursorBeforeSnapshot(on: slot, delay: 0.04) { [weak self, weak bwv] in
            guard let self = self else { return }
            guard let bwv = bwv else {
                self.dispatchNativeBrowserEvent([
                    "type": "snapshot",
                    "chatId": chatId,
                    "tabId": slotTabId,
                    "source": source.rawValue,
                    "requestId": requestId,
                    "url": currentUrl,
                    "title": currentTitle,
                    "error": "浏览器会话已关闭",
                ])
                return
            }
            self.takeWebViewSnapshotWithTimeout(bwv) { [weak self, weak bwv] image, errMsg in
                guard let self = self else { return }
                let url = bwv?.url?.absoluteString ?? currentUrl
                let title = bwv?.title ?? currentTitle
                if let errMsg = errMsg {
                    self.dispatchNativeBrowserEvent([
                        "type": "snapshot",
                        "chatId": chatId,
                        "tabId": slotTabId,
                        "source": source.rawValue,
                        "requestId": requestId,
                        "url": url,
                        "title": title,
                        "error": errMsg,
                    ])
                    return
                }
                guard let image = image, let base64 = self.pngBase64(from: image) else {
                    self.dispatchNativeBrowserEvent([
                        "type": "snapshot",
                        "chatId": chatId,
                        "tabId": slotTabId,
                        "source": source.rawValue,
                        "requestId": requestId,
                        "url": url,
                        "title": title,
                        "error": "截图编码 PNG 失败",
                    ])
                    return
                }
                self.dispatchNativeBrowserEvent([
                    "type": "snapshot",
                    "chatId": chatId,
                    "tabId": slotTabId,
                    "source": source.rawValue,
                    "requestId": requestId,
                    "url": url,
                    "title": title,
                    "dataBase64": base64,
                ])
            }
        }
    }

    // MARK: - Agent Browser Automation Executor

    private func dispatchCommandResult(
        cmdId: String,
        chatId: String,
        tabId: String = "",
        target: BrowserSlotSource,
        ok: Bool,
        result: Any?,
        error: String = "",
        directHttp: Bool = false,
        injectResultTabId: Bool = true
    ) {
        finishActiveNativeBrowserCommand(cmdId: cmdId)
        if target == .background {
            for slot in automationSlots.values {
                slot.activeAutomationCommandIds.remove(cmdId)
            }
        }

        var enrichedResult = result
        if injectResultTabId, !tabId.isEmpty, var dictRes = result as? [String: Any] {
            if dictRes["tabId"] == nil {
                dictRes["tabId"] = tabId
            }
            enrichedResult = dictRes
        }

        if directHttp {
            let trimmedChat = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedChat.isEmpty {
                var httpPayload: [String: Any] = [
                    "cmdId": cmdId,
                    "ok": ok,
                    "error": error,
                    "target": target.rawValue,
                    "tabId": tabId,
                ]
                if let resVal = enrichedResult {
                    httpPayload["result"] = resVal
                } else {
                    httpPayload["result"] = NSNull()
                }
                let encodedChatId = encodeURIComponent(trimmedChat)
                postDirectJSON(
                    path: "/api/chats/\(encodedChatId)/browser/command-result",
                    body: httpPayload,
                    timeout: 30.0,
                    label: "command-result(\(cmdId))",
                    retryOnTransportError: true
                )
            }

            // Best-effort UI sync notification to main WebView (strip huge screenshot base64 to keep JS eval lightweight)
            var uiResult: Any = enrichedResult ?? NSNull()
            if var dictResult = enrichedResult as? [String: Any],
               let b64 = dictResult["dataBase64"] as? String,
               b64.count > 65536 {
                dictResult.removeValue(forKey: "dataBase64")
                dictResult["hasScreenshot"] = true
                uiResult = dictResult
            }
            dispatchNativeBrowserEvent([
                "type": "commandResult",
                "cmdId": cmdId,
                "chatId": chatId,
                "tabId": tabId,
                "target": target.rawValue,
                "ok": ok,
                "error": error,
                "result": uiResult,
                "directHttp": true,
                "deliveredToServer": true,
            ])
            return
        }
        var payload: [String: Any] = [
            "type": "commandResult",
            "cmdId": cmdId,
            "chatId": chatId,
            "tabId": tabId,
            "target": target.rawValue,
            "ok": ok,
            "error": error,
        ]
        if let resVal = enrichedResult {
            payload["result"] = resVal
        } else {
            payload["result"] = NSNull()
        }
        dispatchNativeBrowserEvent(payload)
    }

    private func registerNavWaiter(
        on slot: BrowserChatSlot,
        timeoutMs: Double,
        settleIfIdleMs: Double? = nil,
        onComplete: @escaping (Bool, String?) -> Void
    ) {
        let waiter = PendingNavWaiter(onComplete: onComplete)
        slot.pendingNavWaiters.append(waiter)

        let timeoutItem = DispatchWorkItem { [weak self, weak slot, weak waiter] in
            guard let self = self, let slot = slot, let waiter = waiter, !waiter.completed else { return }
            waiter.completed = true
            waiter.cancelTimers()
            slot.pendingNavWaiters.removeAll { $0.id == waiter.id }
            if !slot.isRecoveringAfterTermination
                && !slot.needsReloadAfterTermination
                && !slot.webView.isLoading
                && slot.webView.url != nil {
                waiter.onComplete(true, nil)
            } else {
                waiter.onComplete(false, "页面加载超时 (\(Int(timeoutMs))ms)")
            }
            _ = self
        }
        waiter.timeoutWorkItem = timeoutItem
        DispatchQueue.main.asyncAfter(deadline: .now() + timeoutMs / 1000.0, execute: timeoutItem)

        if let settleMs = settleIfIdleMs, settleMs > 0 {
            let settleItem = DispatchWorkItem { [weak slot, weak waiter] in
                guard let slot = slot, let waiter = waiter, !waiter.completed else { return }
                if !slot.webView.isLoading {
                    waiter.completed = true
                    waiter.cancelTimers()
                    slot.pendingNavWaiters.removeAll { $0.id == waiter.id }
                    waiter.onComplete(true, nil)
                }
            }
            waiter.settleWorkItem = settleItem
            DispatchQueue.main.asyncAfter(deadline: .now() + settleMs / 1000.0, execute: settleItem)
        }
    }

    private func resolveNavWaiters(on slot: BrowserChatSlot, ok: Bool, error: String?) {
        guard !slot.pendingNavWaiters.isEmpty else { return }
        let waiters = slot.pendingNavWaiters
        slot.pendingNavWaiters.removeAll()
        for waiter in waiters {
            guard !waiter.completed else { continue }
            waiter.completed = true
            waiter.cancelTimers()
            waiter.onComplete(ok, error)
        }
    }

    private func isFragmentOnlyNavigation(from current: URL?, to target: URL) -> Bool {
        guard let cur = current else { return false }
        return cur.scheme?.lowercased() == target.scheme?.lowercased()
            && cur.host?.lowercased() == target.host?.lowercased()
            && cur.port == target.port
            && cur.path == target.path
            && cur.query == target.query
            && target.fragment != nil
    }

    private func executeAgentCommand(
        cmdId: String,
        chatId: String,
        tabId: String = "",
        command: String,
        params: [String: Any],
        target: BrowserSlotSource = .background,
        directHttp: Bool = false,
        evictedTabIds: [String] = [],
        silent: Bool = false,
        wantsNewTab: Bool = false
    ) {
        guard !cmdId.isEmpty else { return }
        if !silent {
            beginActiveNativeBrowserCommand(cmdId: cmdId)
        }

        let normChat = normalizedChatId(chatId)
        let cmd = command.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        // Evict any stale background slots requested by server/caller
        if !silent && !evictedTabIds.isEmpty {
            let requestedTab = normalizedTabId(tabId)
            for evTid in evictedTabIds where !evTid.isEmpty && evTid != requestedTab {
                teardownAutomationSlot(chatId: normChat, tabId: evTid)
            }
        }

        // Background multi-tab lifecycle commands (handled before ensureAutomationSlot to avoid auto-creating phantom tabs)
        if target == .background {
            switch cmd {
            case "new_tab":
                let explicitTab = normalizedTabId(tabId)
                let newTabId = explicitTab.isEmpty
                    ? nextNativeBackgroundTabId(prefix: "bg-native", chatId: normChat)
                    : explicitTab
                guard let slot = ensureAutomationSlot(chatId: normChat, tabId: newTabId, makeActive: true) else {
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: newTabId,
                        target: .background,
                        ok: false,
                        result: nil,
                        error: "原生浏览器容器未就绪",
                        directHttp: directHttp
                    )
                    return
                }
                ensureSlotMountedWithNonZeroFrame(slot)
                let rawUrl = ((params["url"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if rawUrl.isEmpty {
                    let curUrl = slot.webView.url?.absoluteString ?? ""
                    let curTitle = slot.webView.title ?? ""
                    emitBrowserNavState(for: slot, loadingOverride: false, force: true, makeActive: true)
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: slot.tabId,
                        target: .background,
                        ok: true,
                        result: [
                            "tabId": slot.tabId,
                            "url": curUrl,
                            "title": curTitle,
                            "loading": false,
                            "target": BrowserSlotSource.background.rawValue,
                        ],
                        directHttp: directHttp
                    )
                    return
                }
                guard let url = normalizeBrowserURL(rawUrl, allowAbout: true) else {
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: slot.tabId,
                        target: .background,
                        ok: false,
                        result: nil,
                        error: "无效的网址：\(rawUrl)",
                        directHttp: directHttp
                    )
                    return
                }
                let timeoutMs = max(1000.0, min(60000.0, doubleValue(params["timeoutMs"]) ?? 15000.0))
                let waitMs = max(0.0, min(10000.0, doubleValue(params["waitMs"]) ?? 250.0))
                let settleMs: Double? = isFragmentOnlyNavigation(from: slot.webView.url, to: url) ? max(250.0, waitMs) : nil
                slot.lastError = ""
                slot.lastLoadedURL = url.absoluteString
                slot.needsReloadAfterTermination = false
                slot.isRecoveringAfterTermination = false
                slot.activeAutomationCommandIds.insert(cmdId)
                (slot.webView as? BackgroundAutomationWebView)?.clearUserInteraction()
                emitBrowserNavState(for: slot, urlOverride: url.absoluteString, loadingOverride: true, force: true, makeActive: true)
                let createdTabId = slot.tabId
                registerNavWaiter(on: slot, timeoutMs: timeoutMs, settleIfIdleMs: settleMs) { [weak self, weak slot] ok, errMsg in
                    guard let self = self else { return }
                    let finalize = {
                        let curUrl = slot?.webView.url?.absoluteString ?? url.absoluteString
                        let curTitle = slot?.webView.title ?? ""
                        let res: [String: Any] = [
                            "tabId": createdTabId,
                            "url": curUrl,
                            "title": curTitle,
                            "loading": false,
                            "target": BrowserSlotSource.background.rawValue,
                        ]
                        if ok {
                            self.dispatchCommandResult(
                                cmdId: cmdId,
                                chatId: chatId,
                                tabId: createdTabId,
                                target: .background,
                                ok: true,
                                result: res,
                                directHttp: directHttp
                            )
                        } else {
                            self.dispatchCommandResult(
                                cmdId: cmdId,
                                chatId: chatId,
                                tabId: createdTabId,
                                target: .background,
                                ok: false,
                                result: res,
                                error: errMsg ?? "页面加载失败",
                                directHttp: directHttp
                            )
                        }
                    }
                    if ok && waitMs > 0 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + waitMs / 1000.0, execute: finalize)
                    } else {
                        finalize()
                    }
                }
                slot.webView.load(URLRequest(url: url))
                return

            case "switch_tab":
                let targetTabId = normalizedTabId(tabId)
                guard !targetTabId.isEmpty,
                      let slot = existingSlot(chatId: normChat, tabId: targetTabId, source: .background) else {
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: targetTabId,
                        target: .background,
                        ok: false,
                        result: nil,
                        error: "未找到指定的后台浏览器标签页：\(targetTabId.isEmpty ? "(空)" : targetTabId)",
                        directHttp: directHttp
                    )
                    return
                }
                ensureSlotMountedWithNonZeroFrame(slot)
                touchBackgroundTab(chatId: normChat, tabId: slot.tabId, makeActive: true)
                emitBrowserNavState(for: slot, force: true, makeActive: true)
                let bwv = slot.webView
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: slot.tabId,
                    target: .background,
                    ok: true,
                    result: [
                        "tabId": slot.tabId,
                        "url": bwv.url?.absoluteString ?? slot.lastLoadedURL,
                        "title": bwv.title ?? "",
                        "loading": bwv.isLoading,
                        "canGoBack": bwv.canGoBack,
                        "canGoForward": bwv.canGoForward,
                        "target": BrowserSlotSource.background.rawValue,
                    ],
                    directHttp: directHttp
                )
                return

            case "close_tab":
                let explicitTab = normalizedTabId(tabId)
                let targetTabId = !explicitTab.isEmpty
                    ? explicitTab
                    : (activeBackgroundTabIdByChat[normChat] ?? backgroundTabOrderByChat[normChat]?.last ?? "")
                if !targetTabId.isEmpty {
                    if existingSlot(chatId: normChat, tabId: targetTabId, source: .background) != nil {
                        teardownAutomationSlot(chatId: normChat, tabId: targetTabId)
                    } else {
                        if var order = backgroundTabOrderByChat[normChat] {
                            order.removeAll { $0 == targetTabId }
                            if order.isEmpty {
                                backgroundTabOrderByChat.removeValue(forKey: normChat)
                            } else {
                                backgroundTabOrderByChat[normChat] = order
                            }
                        }
                        if activeBackgroundTabIdByChat[normChat] == targetTabId {
                            if let fallback = backgroundTabOrderByChat[normChat]?.last, !fallback.isEmpty {
                                activeBackgroundTabIdByChat[normChat] = fallback
                            } else {
                                activeBackgroundTabIdByChat.removeValue(forKey: normChat)
                            }
                        }
                    }
                }
                let nextActive = activeBackgroundTabIdByChat[normChat] ?? ""
                if !nextActive.isEmpty,
                   let nextSlot = existingSlot(chatId: normChat, tabId: nextActive, source: .background) {
                    emitBrowserNavState(for: nextSlot, force: true, makeActive: true)
                }
                if normChat == normalizedChatId(activeChatId) && lastDisplayedSlotSource == .background && lastBrowserVisible {
                    applyBrowserBounds()
                }
                if !targetTabId.isEmpty {
                    dispatchNativeBrowserEvent([
                        "type": "backgroundTabClosed",
                        "chatId": normChat,
                        "tabId": targetTabId,
                        "activeTabId": nextActive,
                        "source": BrowserSlotSource.background.rawValue,
                    ])
                }
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: targetTabId,
                    target: .background,
                    ok: true,
                    result: [
                        "closedTabId": targetTabId,
                        "activeTabId": nextActive,
                        "activeBackgroundTabId": nextActive,
                        "target": BrowserSlotSource.background.rawValue,
                    ],
                    directHttp: directHttp,
                    injectResultTabId: false
                )
                return

            default:
                break
            }
        }

        if target == .foreground {
            switch cmd {
            case "switch_tab":
                let targetTabId = normalizedTabId(tabId)
                guard !targetTabId.isEmpty,
                      let slot = existingSlot(chatId: normChat, tabId: targetTabId, source: .foreground) else {
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: targetTabId,
                        target: .foreground,
                        ok: false,
                        result: nil,
                        error: "未找到指定的前台浏览器标签页：\(targetTabId.isEmpty ? "(空)" : targetTabId)",
                        directHttp: directHttp
                    )
                    return
                }
                ensureSlotMountedWithNonZeroFrame(slot)
                touchForegroundSlot(slot)
                recordActiveForegroundTab(chatId: normChat, tabId: slot.tabId)
                emitBrowserNavState(for: slot, force: true, makeActive: true)
                let bwv = slot.webView
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: slot.tabId,
                    target: .foreground,
                    ok: true,
                    result: [
                        "tabId": slot.tabId,
                        "url": bwv.url?.absoluteString ?? slot.lastLoadedURL,
                        "title": bwv.title ?? "",
                        "loading": bwv.isLoading,
                        "canGoBack": bwv.canGoBack,
                        "canGoForward": bwv.canGoForward,
                        "target": BrowserSlotSource.foreground.rawValue,
                    ],
                    directHttp: directHttp
                )
                return

            case "new_tab":
                let targetTabId = normalizedTabId(tabId)
                guard let slot = ensureBrowserSlot(chatId: normChat, tabId: targetTabId, adoptOrphan: false) else {
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: targetTabId,
                        target: .foreground,
                        ok: false,
                        result: nil,
                        error: "原生浏览器容器未就绪",
                        directHttp: directHttp
                    )
                    return
                }
                ensureSlotMountedWithNonZeroFrame(slot)
                let rawUrl = ((params["url"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if rawUrl.isEmpty {
                    let curUrl = slot.webView.url?.absoluteString ?? ""
                    let curTitle = slot.webView.title ?? ""
                    emitBrowserNavState(for: slot, loadingOverride: false, force: true, makeActive: true)
                    dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: slot.tabId,
                        target: .foreground,
                        ok: true,
                        result: [
                            "tabId": slot.tabId,
                            "url": curUrl,
                            "title": curTitle,
                            "loading": false,
                            "target": BrowserSlotSource.foreground.rawValue,
                        ],
                        directHttp: directHttp
                    )
                    return
                }
                performAgentCommand(
                    cmdId: cmdId,
                    chatId: chatId,
                    slot: slot,
                    cmd: "navigate",
                    rawCommand: command,
                    params: params,
                    target: .foreground,
                    directHttp: directHttp,
                    silent: silent
                )
                return

            case "close_tab":
                let explicitTab = normalizedTabId(tabId)
                let targetTabId = !explicitTab.isEmpty
                    ? explicitTab
                    : (lastActiveForegroundTabIdByChat[normChat]
                        ?? selectBestFallbackForegroundTabId(forChatId: normChat)
                        ?? "")
                let wasActiveChat = (normChat == normalizedChatId(activeChatId))
                let wasVisibleForeground = wasActiveChat && lastDisplayedSlotSource == .foreground && lastBrowserVisible
                if !targetTabId.isEmpty {
                    let targetKey = foregroundSlotKey(chatId: normChat, tabId: targetTabId)
                    if browserSlots[targetKey] != nil {
                        teardownBrowserSlot(chatId: normChat, tabId: targetTabId)
                    } else {
                        if wasActiveChat && activeBrowserTabId == targetTabId {
                            activeBrowserTabId = ""
                        }
                        if lastActiveForegroundTabIdByChat[normChat] == targetTabId {
                            if let fallback = selectBestFallbackForegroundTabId(forChatId: normChat) {
                                lastActiveForegroundTabIdByChat[normChat] = fallback
                            } else {
                                lastActiveForegroundTabIdByChat.removeValue(forKey: normChat)
                            }
                        }
                    }
                }
                let nextActive: String = {
                    if let remembered = lastActiveForegroundTabIdByChat[normChat],
                       !remembered.isEmpty,
                       remembered != targetTabId,
                       existingSlot(chatId: normChat, tabId: remembered, source: .foreground) != nil {
                        return remembered
                    }
                    return selectBestFallbackForegroundTabId(forChatId: normChat) ?? ""
                }()
                if !nextActive.isEmpty {
                    lastActiveForegroundTabIdByChat[normChat] = nextActive
                    if wasActiveChat && lastDisplayedSlotSource == .foreground {
                        activeBrowserTabId = nextActive
                        if wasVisibleForeground {
                            lastBrowserVisible = true
                            applyBrowserBounds()
                        }
                    }
                    if let nextSlot = existingSlot(chatId: normChat, tabId: nextActive, source: .foreground) {
                        let liveUrl = (nextSlot.webView.url?.absoluteString ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        let fallbackUrl = nextSlot.lastLoadedURL.trimmingCharacters(in: .whitespacesAndNewlines)
                        let isValidNavUrl: (String) -> Bool = { raw in
                            !raw.isEmpty && raw.lowercased() != "about:blank"
                        }
                        if isValidNavUrl(liveUrl) {
                            emitBrowserNavState(for: nextSlot, force: true, makeActive: true)
                        } else if isValidNavUrl(fallbackUrl) {
                            emitBrowserNavState(for: nextSlot, urlOverride: fallbackUrl, force: true, makeActive: true)
                        }
                    }
                }
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: targetTabId,
                    target: .foreground,
                    ok: true,
                    result: [
                        "closedTabId": targetTabId,
                        "activeTabId": nextActive,
                        "activeForegroundTabId": nextActive,
                        "target": BrowserSlotSource.foreground.rawValue,
                    ],
                    directHttp: directHttp,
                    injectResultTabId: false
                )
                return

            default:
                break
            }
        }

        let resolvedTargetTabId = target == .foreground
            ? normalizedTabId(tabId)
            : normalizedBackgroundTabId(tabId, chatId: normChat)
        let slotOpt: BrowserChatSlot?
        if silent {
            slotOpt = existingSlot(chatId: normChat, tabId: resolvedTargetTabId, source: target)
        } else {
            let wantsNewFgSlot = (target == .foreground) && (wantsNewTab || cmd == "new_tab" || boolValue(params["newTab"]))
            slotOpt = target == .foreground
                ? ensureBrowserSlot(chatId: normChat, tabId: resolvedTargetTabId, adoptOrphan: !wantsNewFgSlot)
                : ensureAutomationSlot(chatId: normChat, tabId: resolvedTargetTabId, makeActive: false)
        }
        guard let slot = slotOpt else {
            dispatchCommandResult(
                cmdId: cmdId,
                chatId: chatId,
                tabId: resolvedTargetTabId,
                target: target,
                ok: false,
                result: nil,
                error: silent ? "目标浏览器标签页未打开" : "原生浏览器容器未就绪",
                directHttp: directHttp
            )
            return
        }
        if !silent {
            ensureSlotMountedWithNonZeroFrame(slot)
        }
        let slotTabId = slot.tabId

        let pageDependentCommands: Set<String> = [
            "screenshot", "eval", "state", "dom", "click", "type", "fill", "select", "scroll", "press_key", "wait_for",
        ]
        if pageDependentCommands.contains(cmd) {
            if silent && (slot.isRecoveringAfterTermination || slot.needsReloadAfterTermination) {
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: slotTabId,
                    target: target,
                    ok: false,
                    result: nil,
                    error: "网页渲染进程正在恢复，跳过静默探测",
                    directHttp: directHttp
                )
                return
            }
            if slot.isRecoveringAfterTermination {
                let recoverDisplayUrl = slot.lastLoadedURL.isEmpty ? "当前页面" : slot.lastLoadedURL
                logNativeBrowser("joining in-flight WebContent recovery before cmd=\(cmd) chatId=\(chatId) url=\(recoverDisplayUrl)")
                registerNavWaiter(on: slot, timeoutMs: 12000.0) { [weak self, weak slot] ok, errMsg in
                    guard let self = self else { return }
                    guard ok, let slot = slot else {
                        self.dispatchCommandResult(
                            cmdId: cmdId,
                            chatId: chatId,
                            tabId: slot?.tabId ?? slotTabId,
                            target: target,
                            ok: false,
                            result: nil,
                            error: "网页渲染进程曾意外终止，等待页面恢复（\(recoverDisplayUrl)）失败：\(errMsg ?? "加载失败")",
                            directHttp: directHttp
                        )
                        return
                    }
                    self.performAgentCommand(
                        cmdId: cmdId,
                        chatId: chatId,
                        slot: slot,
                        cmd: cmd,
                        rawCommand: command,
                        params: params,
                        target: target,
                        directHttp: directHttp,
                        silent: silent
                    )
                }
                return
            }

            if slot.needsReloadAfterTermination,
               let recoverUrl = normalizeBrowserURL(slot.lastLoadedURL, allowAbout: true) {
                slot.isRecoveringAfterTermination = true
                slot.lastError = ""
                logNativeBrowser("recovering terminated WebContent process before cmd=\(cmd) chatId=\(chatId) url=\(recoverUrl.absoluteString)")
                registerNavWaiter(on: slot, timeoutMs: 12000.0) { [weak self, weak slot] ok, errMsg in
                    guard let self = self else { return }
                    guard ok, let slot = slot else {
                        let currentTabId = slot?.tabId ?? slotTabId
                        if let slot = slot, slot.isRecoveringAfterTermination {
                            slot.isRecoveringAfterTermination = false
                            slot.needsReloadAfterTermination = !slot.lastLoadedURL.isEmpty
                            if slot.webView.isLoading {
                                slot.webView.stopLoading()
                            }
                            self.resolveNavWaiters(on: slot, ok: false, error: errMsg ?? "页面恢复超时")
                        }
                        self.dispatchCommandResult(
                            cmdId: cmdId,
                            chatId: chatId,
                            tabId: currentTabId,
                            target: target,
                            ok: false,
                            result: nil,
                            error: "网页渲染进程曾意外终止，自动重新加载 \(recoverUrl.absoluteString) 失败：\(errMsg ?? "加载失败")",
                            directHttp: directHttp
                        )
                        return
                    }
                    slot.isRecoveringAfterTermination = false
                    slot.needsReloadAfterTermination = false
                    self.performAgentCommand(
                        cmdId: cmdId,
                        chatId: chatId,
                        slot: slot,
                        cmd: cmd,
                        rawCommand: command,
                        params: params,
                        target: target,
                        directHttp: directHttp,
                        silent: silent
                    )
                }
                slot.webView.load(URLRequest(url: recoverUrl))
                return
            }
        }

        performAgentCommand(
            cmdId: cmdId,
            chatId: chatId,
            slot: slot,
            cmd: cmd,
            rawCommand: command,
            params: params,
            target: target,
            directHttp: directHttp,
            silent: silent
        )
    }

    private func performAgentCommand(
        cmdId: String,
        chatId: String,
        slot: BrowserChatSlot,
        cmd: String,
        rawCommand: String,
        params: [String: Any],
        target: BrowserSlotSource,
        directHttp: Bool,
        silent: Bool = false
    ) {
        let slotTabId = slot.tabId
        let bwv = slot.webView
        if !slot.isBackground && !silent {
            touchForegroundSlot(slot)
        }
        if slot.isBackground && !silent {
            slot.activeAutomationCommandIds.insert(cmdId)
            (bwv as? BackgroundAutomationWebView)?.clearUserInteraction()
        }

        switch cmd {
        case "navigate":
            let rawUrl = (params["url"] as? String) ?? ""
            guard let url = normalizeBrowserURL(rawUrl, allowAbout: true) else {
                dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: slot.tabId, target: target, ok: false, result: nil, error: "无效的网址：\(rawUrl)", directHttp: directHttp)
                return
            }
            let timeoutMs = max(1000.0, min(60000.0, doubleValue(params["timeoutMs"]) ?? 15000.0))
            let waitMs = max(0.0, min(10000.0, doubleValue(params["waitMs"]) ?? 250.0))
            let settleMs: Double? = isFragmentOnlyNavigation(from: bwv.url, to: url) ? max(250.0, waitMs) : nil

            slot.lastError = ""
            slot.lastLoadedURL = url.absoluteString
            slot.needsReloadAfterTermination = false
            slot.isRecoveringAfterTermination = false
            registerNavWaiter(on: slot, timeoutMs: timeoutMs, settleIfIdleMs: settleMs) { [weak self, weak slot] ok, errMsg in
                guard let self = self else { return }
                let finalize = {
                    let currentTabId = slot?.tabId ?? slotTabId
                    let curUrl = slot?.webView.url?.absoluteString ?? url.absoluteString
                    let curTitle = slot?.webView.title ?? ""
                    if ok {
                        self.dispatchCommandResult(
                            cmdId: cmdId,
                            chatId: chatId,
                            tabId: currentTabId,
                            target: target,
                            ok: true,
                            result: ["url": curUrl, "title": curTitle, "loading": false],
                            directHttp: directHttp
                        )
                    } else {
                        self.dispatchCommandResult(
                            cmdId: cmdId,
                            chatId: chatId,
                            tabId: currentTabId,
                            target: target,
                            ok: false,
                            result: ["url": curUrl, "title": curTitle, "loading": false],
                            error: errMsg ?? "页面加载失败",
                            directHttp: directHttp
                        )
                    }
                }
                if ok && waitMs > 0 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + waitMs / 1000.0, execute: finalize)
                } else {
                    finalize()
                }
            }
            bwv.load(URLRequest(url: url))

        case "reload", "back", "forward":
            if cmd == "back" && !bwv.canGoBack {
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: slot.tabId,
                    target: target,
                    ok: true,
                    result: ["url": bwv.url?.absoluteString ?? "", "title": bwv.title ?? "", "navigated": false],
                    directHttp: directHttp
                )
                return
            }
            if cmd == "forward" && !bwv.canGoForward {
                dispatchCommandResult(
                    cmdId: cmdId,
                    chatId: chatId,
                    tabId: slot.tabId,
                    target: target,
                    ok: true,
                    result: ["url": bwv.url?.absoluteString ?? "", "title": bwv.title ?? "", "navigated": false],
                    directHttp: directHttp
                )
                return
            }
            let timeoutMs = max(1000.0, min(30000.0, doubleValue(params["timeoutMs"]) ?? 10000.0))
            if cmd == "reload" && slot.isRecoveringAfterTermination {
                registerNavWaiter(on: slot, timeoutMs: timeoutMs) { [weak self, weak slot] ok, errMsg in
                    guard let self = self else { return }
                    let currentTabId = slot?.tabId ?? slotTabId
                    let curUrl = slot?.webView.url?.absoluteString ?? slot?.lastLoadedURL ?? ""
                    let curTitle = slot?.webView.title ?? ""
                    if ok {
                        self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: true, result: ["url": curUrl, "title": curTitle], directHttp: directHttp)
                    } else {
                        self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: false, result: ["url": curUrl, "title": curTitle], error: errMsg ?? "导航失败", directHttp: directHttp)
                    }
                }
                return
            }
            slot.lastError = ""
            let shouldRecoverReload = (cmd == "reload") && (slot.needsReloadAfterTermination || bwv.url == nil)
            let recoverTargetUrl = shouldRecoverReload ? normalizeBrowserURL(slot.lastLoadedURL, allowAbout: true) : nil
            if recoverTargetUrl != nil {
                slot.isRecoveringAfterTermination = true
            } else {
                slot.needsReloadAfterTermination = false
                slot.isRecoveringAfterTermination = false
            }
            registerNavWaiter(on: slot, timeoutMs: timeoutMs, settleIfIdleMs: recoverTargetUrl != nil ? nil : 300.0) { [weak self, weak slot] ok, errMsg in
                guard let self = self else { return }
                let currentTabId = slot?.tabId ?? slotTabId
                let curUrl = slot?.webView.url?.absoluteString ?? slot?.lastLoadedURL ?? ""
                let curTitle = slot?.webView.title ?? ""
                if ok {
                    slot?.isRecoveringAfterTermination = false
                    slot?.needsReloadAfterTermination = false
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: true, result: ["url": curUrl, "title": curTitle], directHttp: directHttp)
                } else {
                    if let slot = slot, slot.isRecoveringAfterTermination {
                        slot.isRecoveringAfterTermination = false
                        slot.needsReloadAfterTermination = !slot.lastLoadedURL.isEmpty
                        if slot.webView.isLoading {
                            slot.webView.stopLoading()
                        }
                        self.resolveNavWaiters(on: slot, ok: false, error: errMsg ?? "导航失败")
                    }
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: false, result: ["url": curUrl, "title": curTitle], error: errMsg ?? "导航失败", directHttp: directHttp)
                }
            }
            if cmd == "reload" {
                if let recoverUrl = recoverTargetUrl {
                    bwv.load(URLRequest(url: recoverUrl))
                } else {
                    bwv.reload()
                }
            } else if cmd == "back" {
                bwv.goBack()
            } else {
                bwv.goForward()
            }

        case "screenshot":
            var resized = false
            let isHiddenBackgroundSlot: Bool = {
                guard slot.isBackground else { return false }
                guard let bgWV = bwv as? BackgroundAutomationWebView else { return true }
                return bwv.isHidden || !bgWV.isInteractiveVisible
            }()
            if isHiddenBackgroundSlot {
                if !bwv.isHidden {
                    bwv.isHidden = true
                }
                if bwv.frame.width < hiddenBrowserMinSize.width
                    || bwv.frame.height < hiddenBrowserMinSize.height
                    || bwv.bounds.width < 10
                    || bwv.bounds.height < 10 {
                    bwv.frame = NSRect(origin: .zero, size: hiddenBrowserMinSize)
                    resized = true
                }
            } else if bwv.isHidden && (bwv.frame.width < hiddenBrowserMinSize.width || bwv.frame.height < hiddenBrowserMinSize.height) {
                bwv.frame = NSRect(origin: bwv.frame.origin, size: hiddenBrowserMinSize)
                resized = true
            } else if bwv.frame.width < 10 || bwv.frame.height < 10 {
                bwv.frame = NSRect(origin: bwv.frame.origin, size: hiddenBrowserMinSize)
                resized = true
            }
            ensureSlotMountedWithNonZeroFrame(slot)

            let fallbackUrl = slot.lastLoadedURL
            let takeShot = { [weak self, weak slot] in
                guard let self = self else { return }
                guard let slot = slot else {
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: slotTabId, target: target, ok: false, result: nil, error: "浏览器会话已关闭", directHttp: directHttp)
                    return
                }
                let targetWV = slot.webView
                self.takeWebViewSnapshotWithTimeout(targetWV) { [weak self, weak slot, weak targetWV] image, errMsg in
                    guard let self = self else { return }
                    let currentTabId = slot?.tabId ?? slotTabId
                    let url = targetWV?.url?.absoluteString ?? fallbackUrl
                    let title = targetWV?.title ?? ""
                    if let errMsg = errMsg {
                        self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: false, result: nil, error: errMsg, directHttp: directHttp)
                        return
                    }
                    guard let image = image, let base64 = self.pngBase64(from: image) else {
                        self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: false, result: nil, error: "截图编码 PNG 失败", directHttp: directHttp)
                        return
                    }
                    self.dispatchCommandResult(
                        cmdId: cmdId,
                        chatId: chatId,
                        tabId: currentTabId,
                        target: target,
                        ok: true,
                        result: ["dataBase64": base64, "url": url, "title": title],
                        directHttp: directHttp
                    )
                }
            }
            if slot.isBackground && !slot.hasAgentCursorOverlay {
                if resized {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.04, execute: takeShot)
                } else {
                    takeShot()
                }
            } else {
                hideAgentCursorBeforeSnapshot(on: slot, delay: resized ? 0.06 : 0.04, completion: takeShot)
            }

        case "eval":
            let expression = (params["expression"] as? String) ?? ""
            executeEvalCommand(cmdId: cmdId, chatId: chatId, slot: slot, expression: expression, directHttp: directHttp)

        case "state", "dom", "click", "type", "fill", "select", "scroll", "press_key", "wait_for":
            var safeParams = (sanitizeForJSON(params) as? [String: Any]) ?? [:]
            if slot.isBackground {
                safeParams["background"] = true
                if safeParams["noCursor"] == nil || safeParams["noCursor"] is NSNull {
                    safeParams["noCursor"] = true
                }
            }
            let cursorEligible = !silent && cmd != "state" && cmd != "dom" && cmd != "wait_for"
            if cursorEligible && !boolValue(safeParams["noCursor"]) {
                slot.hasAgentCursorOverlay = true
            }
            let body = buildAutomationFunctionBody()
            bwv.callAsyncJavaScript(
                body,
                arguments: ["cmd": cmd, "params": safeParams],
                in: nil,
                in: .page
            ) { [weak self, weak slot] result in
                guard let self = self else { return }
                let currentTabId = slot?.tabId ?? slotTabId
                switch result {
                case .success(let value):
                    if let dict = value as? [String: Any] {
                        let ok = self.boolValue(dict["ok"])
                        let errStr = (dict["error"] as? String) ?? ""
                        let resVal = dict["result"]
                        self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: ok, result: resVal, error: errStr, directHttp: directHttp)
                    } else {
                        self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: true, result: value, directHttp: directHttp)
                    }
                case .failure(let error):
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: false, result: nil, error: error.localizedDescription, directHttp: directHttp)
                }
            }

        default:
            dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: slotTabId, target: target, ok: false, result: nil, error: "不支持的浏览器指令：\(rawCommand)", directHttp: directHttp)
        }
    }

    private func executeEvalCommand(
        cmdId: String,
        chatId: String,
        slot: BrowserChatSlot,
        expression: String,
        directHttp: Bool = false
    ) {
        let target = slot.source
        let slotTabId = slot.tabId
        let trimmed = expression.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: slotTabId, target: target, ok: false, result: nil, error: "缺少 expression 参数", directHttp: directHttp)
            return
        }

        let serializerHelper = buildSafeSerializeJsHelper()

        var singleExpr = trimmed
        if !singleExpr.contains("\n") && singleExpr.hasSuffix(";") && !singleExpr.contains("return") {
            singleExpr = String(singleExpr.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        let exprBody = """
        const __workbenchSafeSerialize = \(serializerHelper);
        try {
          const __val = await (async () => (
        \(singleExpr)
          ))();
          return __workbenchSafeSerialize(__val, 16384);
        } catch (__err) {
          return { ok: false, error: (__err && __err.stack) ? String(__err.stack) : String(__err) };
        }
        """

        let stmtBody = """
        const __workbenchSafeSerialize = \(serializerHelper);
        try {
          const __val = await (async () => {
        \(expression)
          })();
          return __workbenchSafeSerialize(__val, 16384);
        } catch (__err) {
          return { ok: false, error: (__err && __err.stack) ? String(__err.stack) : String(__err) };
        }
        """

        let handleEvalOutcome: (Result<Any, Error>, Bool) -> Void = { [weak self, weak slot] outcome, canRetryAsStmt in
            guard let self = self else { return }
            let currentTabId = slot?.tabId ?? slotTabId
            switch outcome {
            case .success(let value):
                if let dict = value as? [String: Any] {
                    let ok = self.boolValue(dict["ok"])
                    let errStr = (dict["error"] as? String) ?? ""
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: ok, result: dict["result"], error: errStr, directHttp: directHttp)
                } else {
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: true, result: ["value": value], directHttp: directHttp)
                }
            case .failure(let error):
                if canRetryAsStmt, let bwv = slot?.webView {
                    bwv.callAsyncJavaScript(stmtBody, arguments: [:], in: nil, in: .page) { [weak self, weak slot] retryOutcome in
                        guard let self = self else { return }
                        let retryTabId = slot?.tabId ?? currentTabId
                        switch retryOutcome {
                        case .success(let value):
                            if let dict = value as? [String: Any] {
                                let ok = self.boolValue(dict["ok"])
                                let errStr = (dict["error"] as? String) ?? ""
                                self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: retryTabId, target: target, ok: ok, result: dict["result"], error: errStr, directHttp: directHttp)
                            } else {
                                self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: retryTabId, target: target, ok: true, result: ["value": value], directHttp: directHttp)
                            }
                        case .failure(let retryErr):
                            let nsErr = retryErr as NSError
                            let detail = (nsErr.userInfo["WKJavaScriptExceptionMessage"] as? String) ?? retryErr.localizedDescription
                            self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: retryTabId, target: target, ok: false, result: nil, error: detail, directHttp: directHttp)
                        }
                    }
                } else {
                    let nsErr = error as NSError
                    let detail = (nsErr.userInfo["WKJavaScriptExceptionMessage"] as? String) ?? error.localizedDescription
                    self.dispatchCommandResult(cmdId: cmdId, chatId: chatId, tabId: currentTabId, target: target, ok: false, result: nil, error: detail, directHttp: directHttp)
                }
            }
        }

        slot.webView.callAsyncJavaScript(exprBody, arguments: [:], in: nil, in: .page) { outcome in
            handleEvalOutcome(outcome, true)
        }
    }

    private func pngBase64(from image: NSImage) -> String? {
        if let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            let rep = NSBitmapImageRep(cgImage: cgImage)
            if let pngData = rep.representation(using: .png, properties: [:]) {
                return pngData.base64EncodedString()
            }
        }
        guard let tiff = image.tiffRepresentation,
              let rep = NSBitmapImageRep(data: tiff),
              let pngData = rep.representation(using: .png, properties: [:]) else {
            return nil
        }
        return pngData.base64EncodedString()
    }

    private func encodeFreezeFrameDataURL(_ image: NSImage) -> String? {
        var proposedRect = CGRect(origin: .zero, size: image.size)
        if let cgImage = image.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil),
           let encoded = RemoteViewportFrameCodec.encodeJPEG(from: cgImage, quality: 0.82) {
            return "data:image/jpeg;base64,\(encoded.data.base64EncodedString())"
        }
        if let tiff = image.tiffRepresentation,
           let rep = NSBitmapImageRep(data: tiff) {
            if let jpegData = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.82]) {
                return "data:image/jpeg;base64,\(jpegData.base64EncodedString())"
            }
            if let pngData = rep.representation(using: .png, properties: [:]) {
                return "data:image/png;base64,\(pngData.base64EncodedString())"
            }
        }
        if let png = pngBase64(from: image) {
            return "data:image/png;base64,\(png)"
        }
        return nil
    }

    private func emitBrowserNavState(
        for slot: BrowserChatSlot,
        urlOverride: String? = nil,
        loadingOverride: Bool? = nil,
        force: Bool = false,
        makeActive: Bool = false,
        openedFromTabId: String? = nil,
        forceDirectServerSync: Bool = true
    ) {
        let bwv = slot.webView
        let url = (urlOverride?.isEmpty == false) ? urlOverride! : (bwv.url?.absoluteString ?? "")
        let title = bwv.title ?? ""
        let loading = loadingOverride ?? bwv.isLoading
        let canGoBack = bwv.canGoBack
        let canGoForward = bwv.canGoForward
        let error = slot.lastError
        let source = slot.source.rawValue
        let tabId = slot.tabId

        if !url.isEmpty && url != "about:blank" {
            slot.lastLoadedURL = url
        }

        let openerStr = openedFromTabId ?? ""
        let signature = "\(source)|\(tabId)|\(url)|\(title)|\(loading)|\(canGoBack)|\(canGoForward)|\(error)|\(makeActive)|\(openerStr)"
        if !force && signature == slot.lastEmittedNavSignature {
            return
        }
        slot.lastEmittedNavSignature = signature

        let forceDirectForTabMeta = (makeActive || !openerStr.isEmpty)
            && !slot.chatId.isEmpty
            && slot.chatId != "default"
        let direct = shouldDirectDeliverTelemetry(chatId: slot.chatId) || forceDirectForTabMeta
        if direct {
            let serverNavSig = "\(source)|\(tabId)|\(url)|\(title)|\(loading)|\(makeActive)|\(openerStr)"
            if (force && forceDirectServerSync) || serverNavSig != slot.lastDirectNavSentSignature {
                slot.lastDirectNavSentSignature = serverNavSig
                let encodedChatId = encodeURIComponent(slot.chatId)
                var navStateBody: [String: Any] = [
                    "url": url,
                    "title": title,
                    "loading": loading,
                    "source": source,
                    "tabId": tabId,
                ]
                if makeActive {
                    navStateBody["makeActive"] = true
                }
                if !openerStr.isEmpty {
                    navStateBody["openedFromTabId"] = openerStr
                }
                postDirectJSON(
                    path: "/api/chats/\(encodedChatId)/browser/telemetry",
                    body: [
                        "source": source,
                        "tabId": tabId,
                        "navState": navStateBody,
                    ],
                    timeout: 15.0,
                    label: "telemetry-nav(\(slot.chatId))"
                )
            }
        }

        var ev: [String: Any] = [
            "type": "navState",
            "chatId": slot.chatId,
            "tabId": tabId,
            "source": source,
            "url": url,
            "title": title,
            "loading": loading,
            "canGoBack": canGoBack,
            "canGoForward": canGoForward,
            "error": error,
        ]
        if makeActive {
            ev["makeActive"] = true
        }
        if !openerStr.isEmpty {
            ev["openedFromTabId"] = openerStr
        }
        if direct {
            ev["deliveredToServer"] = true
        }
        dispatchNativeBrowserEvent(ev)
    }

    private func dispatchNativeBrowserEvent(_ payload: [String: Any], completion: (() -> Void)? = nil) {
        let invokeCompletion: () -> Void = {
            guard let completion = completion else { return }
            if Thread.isMainThread {
                completion()
            } else {
                DispatchQueue.main.async(execute: completion)
            }
        }
        guard let wv = webView else {
            invokeCompletion()
            return
        }
        let safePayload = sanitizeForJSON(payload)
        guard JSONSerialization.isValidJSONObject(safePayload),
              let data = try? JSONSerialization.data(withJSONObject: safePayload, options: []),
              var jsonString = String(data: data, encoding: .utf8) else {
            invokeCompletion()
            return
        }
        jsonString = jsonString
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        let js = "window.__workbenchNativeBrowserEvent && window.__workbenchNativeBrowserEvent(\(jsonString));"
        let runEval: () -> Void = {
            if let completion = completion {
                wv.evaluateJavaScript(js) { _, _ in
                    DispatchQueue.main.async(execute: completion)
                }
            } else {
                wv.evaluateJavaScript(js, completionHandler: nil)
            }
        }
        if Thread.isMainThread {
            runEval()
        } else {
            DispatchQueue.main.async(execute: runEval)
        }
    }

    private func jsonStringLiteral(_ value: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [value], options: []),
           var arrJson = String(data: data, encoding: .utf8),
           arrJson.count >= 2 {
            arrJson.removeFirst()
            arrJson.removeLast()
            return arrJson
                .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
                .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        }
        return "\"default\""
    }

    private func sanitizeForJSON(_ value: Any) -> Any {
        if let dict = value as? [String: Any] {
            var out: [String: Any] = [:]
            out.reserveCapacity(dict.count)
            for (k, v) in dict {
                out[k] = sanitizeForJSON(v)
            }
            return out
        }
        if let arr = value as? [Any] {
            return arr.map { sanitizeForJSON($0) }
        }
        if value is NSNull || value is String || value is Bool {
            return value
        }
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return num.boolValue
            }
            let d = num.doubleValue
            if !d.isFinite {
                return 0
            }
            return num
        }
        if let d = value as? Double {
            return d.isFinite ? d : 0
        }
        if let f = value as? Float {
            return f.isFinite ? f : 0
        }
        return String(describing: value)
    }

    private func doubleValue(_ any: Any?) -> Double? {
        if let d = any as? Double { return d }
        if let i = any as? Int { return Double(i) }
        if let n = any as? NSNumber { return n.doubleValue }
        if let s = any as? String { return Double(s) }
        return nil
    }

    private func boolValue(_ any: Any?) -> Bool {
        if let b = any as? Bool { return b }
        if let n = any as? NSNumber { return n.boolValue }
        if let s = any as? String {
            let low = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return low == "true" || low == "1"
        }
        return false
    }

    private func buildSafeSerializeJsHelper() -> String {
        return #"""
(function(val, maxBytes) {
  var cap = maxBytes || 16384;
  var rawType = val === null ? 'null' : (Array.isArray(val) ? 'array' : typeof val);
  if (val === undefined) {
    return { ok: true, result: { value: null, type: 'undefined', truncated: false } };
  }
  var seen = [];
  function normalize(v, depth) {
    if (v === null || v === undefined) return v === undefined ? null : null;
    var t = typeof v;
    if (t === 'boolean' || t === 'string') return v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'bigint') return String(v) + 'n';
    if (t === 'symbol') return String(v);
    if (t === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (v instanceof Error) {
      return { name: v.name || 'Error', message: v.message || '', stack: String(v.stack || '').slice(0, 2048) };
    }
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (typeof Node !== 'undefined' && v instanceof Node) {
      if (v.nodeType === 1) {
        var tag = (v.tagName || '').toLowerCase();
        var id = v.id ? ('#' + v.id) : '';
        return '<' + tag + id + '>';
      }
      return '[Node ' + v.nodeName + ']';
    }
    if (depth >= 5) return Array.isArray(v) ? '[Array(' + v.length + ')]' : '[Object]';
    if (seen.indexOf(v) !== -1) return '[Circular]';
    seen.push(v);
    try {
      if (Array.isArray(v)) {
        var arr = [];
        var lim = Math.min(v.length, 100);
        for (var i = 0; i < lim; i++) arr.push(normalize(v[i], depth + 1));
        if (v.length > lim) arr.push('...(' + (v.length - lim) + ' more)');
        return arr;
      }
      var obj = {};
      var keys = Object.keys(v);
      var kLim = Math.min(keys.length, 60);
      for (var j = 0; j < kLim; j++) {
        var k = keys[j];
        try {
          obj[k] = normalize(v[k], depth + 1);
        } catch (_) {
          obj[k] = '[Unreadable]';
        }
      }
      if (keys.length > kLim) obj.__truncatedKeys = keys.length - kLim;
      return obj;
    } finally {
      seen.pop();
    }
  }
  var normalized = normalize(val, 0);
  var jsonStr = '';
  try {
    jsonStr = JSON.stringify(normalized);
  } catch (_) {
    jsonStr = String(val);
  }
  if (typeof jsonStr === 'string' && jsonStr.length > cap) {
    return {
      ok: true,
      result: {
        value: jsonStr.slice(0, cap) + '...[truncated]',
        type: rawType,
        truncated: true
      }
    };
  }
  return {
    ok: true,
    result: {
      value: normalized,
      type: rawType,
      truncated: false
    }
  };
})
"""#
    }

    private func buildTelemetryUserScript(chatId: String) -> String {
        let chatIdLiteral = jsonStringLiteral(chatId)
        return #"""
(function() {
  try {
    if (window.__WORKBENCH_TELEMETRY_INSTALLED__) return;
    window.__WORKBENCH_TELEMETRY_INSTALLED__ = true;

    var CHAT_ID = \#(chatIdLiteral);
    var MAX_TEXT = 2048;
    var MAX_BODY = 4096;
    var MAX_READ_BYTES = 65536;
    var queue = [];
    var flushTimer = null;
    var recentFailedResources = Object.create(null);

    function markResourceFailed(url, ts) {
      if (!url) return;
      recentFailedResources[url] = ts;
      var keys = Object.keys(recentFailedResources);
      if (keys.length > 100) {
        for (var k = 0; k < keys.length; k++) {
          if (ts - recentFailedResources[keys[k]] > 2000) {
            delete recentFailedResources[keys[k]];
          }
        }
      }
    }

    function consumeRecentResourceFailure(url, ts) {
      if (!url) return false;
      var prev = recentFailedResources[url];
      if (!prev) return false;
      delete recentFailedResources[url];
      return ts - prev <= 1500;
    }

    function postBatch(events) {
      if (!events || !events.length) return;
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nativeBrowserInner) {
          window.webkit.messageHandlers.nativeBrowserInner.postMessage({
            type: 'telemetry',
            chatId: CHAT_ID,
            events: events
          });
        }
      } catch (_) {}
    }

    function flush() {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!queue.length) return;
      var batch = queue.splice(0, 100);
      postBatch(batch);
      if (queue.length) {
        flushTimer = setTimeout(flush, 250);
      }
    }

    function enqueue(ev) {
      if (!ev) return;
      try {
        queue.push(ev);
        if (queue.length > 300) {
          queue.splice(0, queue.length - 300);
        }
        var urgent = ev.level === 'error' || ev.failed === true || queue.length >= 20;
        if (urgent) {
          flush();
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, 250);
        }
      } catch (_) {}
    }

    function truncate(str, cap) {
      var s = String(str == null ? '' : str);
      if (s.length <= cap) return s;
      return s.slice(0, cap) + '...[truncated]';
    }

    function formatValue(val, depth, seen) {
      try {
        if (val === null) return 'null';
        if (val === undefined) return 'undefined';
        var t = typeof val;
        if (t === 'string') return depth > 0 ? JSON.stringify(truncate(val, 512)) : truncate(val, MAX_TEXT);
        if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return String(val);
        if (t === 'function') return '[Function ' + (val.name || 'anonymous') + ']';
        if (val instanceof Error) {
          return (val.name || 'Error') + ': ' + (val.message || '');
        }
        if (val instanceof Date) return val.toISOString();
        if (val instanceof RegExp) return String(val);
        if (typeof Node !== 'undefined' && val instanceof Node) {
          if (val.nodeType === 1) {
            var tag = (val.tagName || '').toLowerCase();
            var id = val.id ? ('#' + val.id) : '';
            var cls = (typeof val.className === 'string' && val.className.trim())
              ? ('.' + val.className.trim().split(/\s+/).slice(0, 2).join('.'))
              : '';
            return '<' + tag + id + cls + '>';
          }
          return '[Node ' + val.nodeName + ']';
        }
        if (depth >= 2) return Array.isArray(val) ? ('[Array(' + val.length + ')]') : '[Object]';
        if (!seen) seen = [];
        if (seen.indexOf(val) !== -1) return '[Circular]';
        seen.push(val);
        try {
          if (Array.isArray(val)) {
            var parts = [];
            var lim = Math.min(val.length, 20);
            for (var i = 0; i < lim; i++) {
              parts.push(formatValue(val[i], depth + 1, seen));
            }
            if (val.length > lim) parts.push('...(' + (val.length - lim) + ' more)');
            return '[' + parts.join(', ') + ']';
          }
          var keys = Object.keys(val);
          var pairs = [];
          var kLim = Math.min(keys.length, 20);
          for (var j = 0; j < kLim; j++) {
            var k = keys[j];
            var vStr = '[Unreadable]';
            try { vStr = formatValue(val[k], depth + 1, seen); } catch (_) {}
            pairs.push(k + ': ' + vStr);
          }
          if (keys.length > kLim) pairs.push('...(' + (keys.length - kLim) + ' more)');
          return '{' + pairs.join(', ') + '}';
        } finally {
          seen.pop();
        }
      } catch (_) {
        return '[Unserializable]';
      }
    }

    function resolveUrl(raw) {
      try {
        if (!raw) return '';
        if (typeof raw === 'string') return new URL(raw, window.location.href).href;
        if (raw && typeof raw.url === 'string') return new URL(raw.url, window.location.href).href;
        return new URL(String(raw), window.location.href).href;
      } catch (_) {
        return String(raw || '');
      }
    }

    function previewRequestBody(body) {
      try {
        if (body == null) return '';
        if (typeof body === 'string') return truncate(body, MAX_TEXT);
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
          return truncate(body.toString(), MAX_TEXT);
        }
        if (typeof FormData !== 'undefined' && body instanceof FormData) {
          var fields = [];
          body.forEach(function(v, k) {
            if (fields.length < 30) {
              fields.push(k + '=' + (typeof v === 'string' ? truncate(v, 120) : '[File]'));
            }
          });
          return truncate(fields.join('&'), MAX_TEXT);
        }
        return '';
      } catch (_) {
        return '';
      }
    }

    function isTextContentType(ct) {
      var low = String(ct || '').toLowerCase();
      if (!low) return false;
      if (low.indexOf('event-stream') !== -1) return false;
      return low.indexOf('text/') !== -1
        || low.indexOf('json') !== -1
        || low.indexOf('xml') !== -1
        || low.indexOf('javascript') !== -1
        || low.indexOf('ecmascript') !== -1
        || low.indexOf('html') !== -1
        || low.indexOf('x-www-form-urlencoded') !== -1;
    }

    function readSafeResponsePreview(res) {
      return new Promise(function(resolve) {
        try {
          if (!res || typeof res.clone !== 'function') { resolve(''); return; }
          var ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
          if (!isTextContentType(ct)) { resolve(''); return; }
          var clRaw = res.headers && res.headers.get && res.headers.get('content-length');
          if (clRaw && Number(clRaw) > MAX_READ_BYTES) { resolve(''); return; }

          var cloned = res.clone();
          if (cloned.body && typeof cloned.body.getReader === 'function') {
            var reader = cloned.body.getReader();
            var decoder = typeof TextDecoder === 'function' ? new TextDecoder('utf-8', { fatal: false }) : null;
            var totalBytes = 0;
            var chunks = [];
            var doneFlag = false;
            var safetyTimer = setTimeout(function() {
              if (!doneFlag) {
                doneFlag = true;
                try { reader.cancel(); } catch (_) {}
                resolve(truncate(chunks.join(''), MAX_BODY));
              }
            }, 1500);

            function pump() {
              reader.read().then(function(step) {
                if (doneFlag) return;
                if (step.done) {
                  doneFlag = true;
                  clearTimeout(safetyTimer);
                  resolve(truncate(chunks.join(''), MAX_BODY));
                  return;
                }
                var val = step.value;
                if (val && val.byteLength) {
                  totalBytes += val.byteLength;
                  if (totalBytes > MAX_READ_BYTES) {
                    doneFlag = true;
                    clearTimeout(safetyTimer);
                    try { reader.cancel(); } catch (_) {}
                    resolve('');
                    return;
                  }
                  if (decoder) {
                    chunks.push(decoder.decode(val, { stream: true }));
                  }
                }
                pump();
              }, function() {
                if (!doneFlag) {
                  doneFlag = true;
                  clearTimeout(safetyTimer);
                  resolve('');
                }
              });
            }
            pump();
            return;
          }

          cloned.text().then(function(txt) {
            if (typeof txt !== 'string' || txt.length > MAX_READ_BYTES) {
              resolve('');
            } else {
              resolve(truncate(txt, MAX_BODY));
            }
          }, function() { resolve(''); });
        } catch (_) {
          resolve('');
        }
      });
    }

    // 1. Console hooks
    ['log', 'info', 'warn', 'error', 'debug'].forEach(function(level) {
      try {
        var orig = console && console[level];
        if (typeof orig !== 'function') return;
        console[level] = function() {
          try {
            var parts = [];
            var stack = '';
            for (var i = 0; i < arguments.length; i++) {
              var arg = arguments[i];
              if (!stack && arg instanceof Error && arg.stack) {
                stack = truncate(arg.stack, MAX_BODY);
              }
              parts.push(formatValue(arg, 0, []));
            }
            var joined = truncate(parts.join(' '), MAX_TEXT);
            enqueue({
              category: 'console',
              level: level,
              text: joined,
              argsPreview: joined,
              source: '',
              stack: stack,
              pageUrl: String(window.location.href || ''),
              ts: Date.now()
            });
          } catch (_) {}
          return orig.apply(this, arguments);
        };
      } catch (_) {}
    });

    // 2. Uncaught JS errors + resource load errors (capture phase)
    window.addEventListener('error', function(ev) {
      try {
        var now = Date.now();
        var target = ev && ev.target;
        if (target && target !== window && target.tagName) {
          var tag = String(target.tagName || '').toLowerCase();
          if (tag === 'script' || tag === 'link' || tag === 'img' || tag === 'video' || tag === 'audio' || tag === 'source') {
            var resUrl = resolveUrl(target.currentSrc || target.src || target.href || '');
            var mergedQueued = false;
            if (resUrl) {
              // Upgrade any still-queued PerformanceObserver resource entry before console error triggers flush()
              for (var qi = queue.length - 1; qi >= 0; qi--) {
                var qev = queue[qi];
                if (qev && qev.category === 'network' && qev.kind === 'resource' && qev.url === resUrl && Math.abs(now - (qev.ts || 0)) <= 1500) {
                  var qStatus = Number(qev.status || 0);
                  if (!qev.failed && qStatus > 0 && qStatus < 400) continue;
                  qev.ok = false;
                  qev.failed = true;
                  if (!qev.error) qev.error = 'Resource failed to load';
                  if (!qev.initiatorType || qev.initiatorType === 'other') qev.initiatorType = tag;
                  mergedQueued = true;
                  break;
                }
              }
              if (!mergedQueued) {
                markResourceFailed(resUrl, now);
              }
            }
            enqueue({
              category: 'console',
              level: 'error',
              text: truncate('Resource failed to load <' + tag + '>: ' + resUrl, MAX_TEXT),
              argsPreview: '',
              source: resUrl,
              stack: '',
              pageUrl: String(window.location.href || ''),
              ts: now
            });
            if (!mergedQueued) {
              enqueue({
                category: 'network',
                kind: 'resource',
                method: 'GET',
                url: resUrl,
                status: 0,
                statusText: '',
                ok: false,
                failed: true,
                durationMs: 0,
                transferSize: 0,
                initiatorType: tag,
                requestBodyPreview: '',
                responseBodyPreview: '',
                error: 'Resource failed to load',
                pageUrl: String(window.location.href || ''),
                ts: now
              });
            }
            return;
          }
        }
        var msg = (ev && (ev.message || (ev.error && ev.error.message))) || 'Uncaught Error';
        var src = (ev && ev.filename) ? (ev.filename + ':' + (ev.lineno || 0) + ':' + (ev.colno || 0)) : '';
        var stk = (ev && ev.error && ev.error.stack) ? truncate(ev.error.stack, MAX_BODY) : '';
        enqueue({
          category: 'console',
          level: 'error',
          text: truncate(msg, MAX_TEXT),
          argsPreview: '',
          source: src,
          stack: stk,
          pageUrl: String(window.location.href || ''),
          ts: now
        });
      } catch (_) {}
    }, true);

    // 3. Unhandled Promise Rejections
    window.addEventListener('unhandledrejection', function(ev) {
      try {
        var reason = ev ? ev.reason : null;
        var stk = (reason && reason.stack) ? truncate(reason.stack, MAX_BODY) : '';
        var msg = 'Unhandled Promise Rejection: ' + formatValue(reason, 0, []);
        enqueue({
          category: 'console',
          level: 'error',
          text: truncate(msg, MAX_TEXT),
          argsPreview: '',
          source: '',
          stack: stk,
          pageUrl: String(window.location.href || ''),
          ts: Date.now()
        });
      } catch (_) {}
    });

    // 4. fetch wrapper
    if (typeof window.fetch === 'function') {
      var origFetch = window.fetch;
      window.fetch = function(input, init) {
        var method = 'GET';
        var reqUrl = '';
        var reqBody = '';
        var start = performance.now();
        try {
          if (init && init.method) {
            method = String(init.method).toUpperCase();
          } else if (input && typeof input === 'object' && input.method) {
            method = String(input.method).toUpperCase();
          }
          reqUrl = resolveUrl(input);
          if (init && init.body !== undefined) {
            reqBody = previewRequestBody(init.body);
          }
        } catch (_) {}

        var p = origFetch.apply(this, arguments);
        try {
          p.then(function(res) {
            var durationMs = Math.max(0, Math.round(performance.now() - start));
            var status = (res && typeof res.status === 'number') ? res.status : 0;
            var statusText = (res && res.statusText) ? String(res.statusText) : '';
            var ok = !!(res && res.ok);
            var finalUrl = (res && res.url) ? String(res.url) : reqUrl;
            readSafeResponsePreview(res).then(function(respPreview) {
              enqueue({
                category: 'network',
                kind: 'fetch',
                method: method,
                url: finalUrl,
                status: status,
                statusText: statusText,
                ok: ok,
                failed: !ok,
                durationMs: durationMs,
                transferSize: 0,
                initiatorType: 'fetch',
                requestBodyPreview: reqBody,
                responseBodyPreview: respPreview,
                error: ok ? '' : ('HTTP ' + status + (statusText ? (' ' + statusText) : '')),
                pageUrl: String(window.location.href || ''),
                ts: Date.now()
              });
            });
          }, function(err) {
            var durationMs = Math.max(0, Math.round(performance.now() - start));
            var errMsg = (err && err.message) ? String(err.message) : String(err || 'Fetch failed');
            enqueue({
              category: 'network',
              kind: 'fetch',
              method: method,
              url: reqUrl,
              status: 0,
              statusText: '',
              ok: false,
              failed: true,
              durationMs: durationMs,
              transferSize: 0,
              initiatorType: 'fetch',
              requestBodyPreview: reqBody,
              responseBodyPreview: '',
              error: truncate(errMsg, 512),
              pageUrl: String(window.location.href || ''),
              ts: Date.now()
            });
          });
        } catch (_) {}
        return p;
      };
    }

    // 5. XMLHttpRequest wrapper
    if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;

      XMLHttpRequest.prototype.open = function(method, url) {
        try {
          this.__workbenchNetMeta = {
            method: String(method || 'GET').toUpperCase(),
            url: resolveUrl(url),
            reqBody: '',
            start: 0
          };
        } catch (_) {}
        return origOpen.apply(this, arguments);
      };

      XMLHttpRequest.prototype.send = function(body) {
        try {
          var meta = this.__workbenchNetMeta || { method: 'GET', url: '', reqBody: '', start: 0 };
          meta.start = performance.now();
          meta.reqBody = previewRequestBody(body);
          this.__workbenchNetMeta = meta;

          var xhr = this;
          var recorded = false;
          function onLoadEnd() {
            if (recorded) return;
            recorded = true;
            try {
              var durationMs = Math.max(0, Math.round(performance.now() - meta.start));
              var status = Number(xhr.status || 0);
              var statusText = String(xhr.statusText || '');
              var ok = status >= 200 && status < 400;
              var failed = status === 0 || status >= 400;
              var finalUrl = xhr.responseURL ? String(xhr.responseURL) : meta.url;
              var respPreview = '';
              try {
                var ct = xhr.getResponseHeader && xhr.getResponseHeader('content-type');
                if ((xhr.responseType === '' || xhr.responseType === 'text') && isTextContentType(ct)) {
                  var rt = xhr.responseText;
                  if (typeof rt === 'string' && rt.length <= MAX_READ_BYTES) {
                    respPreview = truncate(rt, MAX_BODY);
                  }
                }
              } catch (_) {}
              enqueue({
                category: 'network',
                kind: 'xhr',
                method: meta.method,
                url: finalUrl,
                status: status,
                statusText: statusText,
                ok: ok,
                failed: failed,
                durationMs: durationMs,
                transferSize: 0,
                initiatorType: 'xmlhttprequest',
                requestBodyPreview: meta.reqBody,
                responseBodyPreview: respPreview,
                error: failed ? (status === 0 ? 'XHR network error' : ('HTTP ' + status + (statusText ? (' ' + statusText) : ''))) : '',
                pageUrl: String(window.location.href || ''),
                ts: Date.now()
              });
            } catch (_) {}
          }
          xhr.addEventListener('loadend', onLoadEnd, { once: true });
        } catch (_) {}
        return origSend.apply(this, arguments);
      };
    }

    // 6. PerformanceObserver for Resource Timing
    if (typeof PerformanceObserver === 'function') {
      try {
        var po = new PerformanceObserver(function(list) {
          try {
            var entries = list.getEntries ? list.getEntries() : [];
            for (var i = 0; i < entries.length; i++) {
              var entry = entries[i];
              if (!entry || !entry.name) continue;
              var initType = String(entry.initiatorType || 'other').toLowerCase();
              if (initType === 'fetch' || initType === 'xmlhttprequest') continue;
              var resUrl = String(entry.name || '');
              var respStatus = typeof entry.responseStatus === 'number' ? entry.responseStatus : 0;
              var failed = respStatus >= 400;
              var nowTs = Date.now();
              if (respStatus === 0 && consumeRecentResourceFailure(resUrl, nowTs)) {
                continue;
              }
              if (failed && resUrl && recentFailedResources[resUrl]) {
                delete recentFailedResources[resUrl];
              }
              enqueue({
                category: 'network',
                kind: 'resource',
                method: 'GET',
                url: resUrl,
                status: respStatus,
                statusText: '',
                ok: !failed,
                failed: failed,
                durationMs: Math.max(0, Math.round(entry.duration || 0)),
                transferSize: Math.max(0, Math.round(entry.transferSize || 0)),
                initiatorType: initType,
                requestBodyPreview: '',
                responseBodyPreview: '',
                error: failed ? ('HTTP ' + respStatus) : '',
                pageUrl: String(window.location.href || ''),
                ts: nowTs
              });
            }
          } catch (_) {}
        });
        po.observe({ type: 'resource', buffered: true });
      } catch (_) {}
    }

    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', function() {
      if (document.visibilityState === 'hidden') flush();
    });
  } catch (_) {}
})();
"""#
    }

    private func buildAutomationFunctionBody() -> String {
        return #"""
try {
  var p = (params && typeof params === 'object') ? params : {};
  var isBackground = p.background === true;
  var skipCursor = (p.noCursor === true) || (isBackground && p.noCursor !== false);

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
    return String(str).replace(/([^\w-])/g, '\\$1');
  }

  function getClassList(el, limit) {
    var raw = '';
    if (typeof el.className === 'string') raw = el.className;
    else if (el.className && typeof el.className.baseVal === 'string') raw = el.className.baseVal;
    else if (el.getAttribute) raw = el.getAttribute('class') || '';
    var parts = raw.trim().split(/\s+/).filter(Boolean);
    var out = [];
    for (var i = 0; i < parts.length && out.length < (limit || 2); i++) {
      if (parts[i].length <= 40) out.push(parts[i]);
    }
    return out;
  }

  function buildNodeSegment(el) {
    var tag = (el.tagName || 'div').toLowerCase();
    if (el.id) return tag + '#' + cssEscape(el.id);
    var classes = getClassList(el, 2);
    var seg = tag + (classes.length ? '.' + classes.map(cssEscape).join('.') : '');
    var parent = el.parentElement;
    if (parent) {
      var sameTag = [];
      for (var i = 0; i < parent.children.length; i++) {
        if (parent.children[i].tagName === el.tagName) sameTag.push(parent.children[i]);
      }
      if (sameTag.length > 1) {
        var idx = sameTag.indexOf(el) + 1;
        if (idx > 0) seg += ':nth-of-type(' + idx + ')';
      }
    }
    return seg;
  }

  function buildUniqueSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      var idSel = '#' + cssEscape(el.id);
      try { if (document.querySelectorAll(idSel).length === 1) return idSel; } catch (_) {}
    }
    var testId = el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test'));
    if (testId) {
      var attrName = el.getAttribute('data-testid') ? 'data-testid' : 'data-test';
      var tSel = '[' + attrName + '="' + cssEscape(testId) + '"]';
      try { if (document.querySelectorAll(tSel).length === 1) return tSel; } catch (_) {}
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      var tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag);
        break;
      }
      if (cur.id) {
        parts.unshift('#' + cssEscape(cur.id));
        var candId = parts.join(' > ');
        try { if (document.querySelectorAll(candId).length === 1) return candId; } catch (_) {}
      } else {
        parts.unshift(buildNodeSegment(cur));
        var cand = parts.join(' > ');
        try { if (document.querySelectorAll(cand).length === 1) return cand; } catch (_) {}
      }
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  var CURSOR_HOST_ID = '__workbench_agent_cursor_host__';
  var INSPECTOR_HOST_ID = '__workbench_native_inspector_host__';

  function isOverlayHost(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.id === CURSOR_HOST_ID || el.id === INSPECTOR_HOST_ID) return true;
    if (typeof el.closest === 'function') {
      return !!(el.closest('#' + CURSOR_HOST_ID) || el.closest('#' + INSPECTOR_HOST_ID));
    }
    return false;
  }

  function ensureAgentCursor() {
    if (window.__workbenchAgentCursor && typeof window.__workbenchAgentCursor.moveTo === 'function') {
      return window.__workbenchAgentCursor;
    }

    var CURSOR_STYLES = [
      ':host { all: initial !important; }',
      '.wb-ac-root { all: initial; position: fixed; inset: 0; pointer-events: none; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif; }',
      '.wb-ac-hl { position: fixed; display: none; opacity: 0; pointer-events: none; box-sizing: border-box; border: 2px solid #3b82f6; background: rgba(59, 130, 246, 0.14); border-radius: 6px; box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.16); transition: opacity 280ms ease-out, top 140ms ease-out, left 140ms ease-out, width 140ms ease-out, height 140ms ease-out; }',
      '.wb-ac-ripple { position: fixed; display: none; pointer-events: none; box-sizing: border-box; width: 36px; height: 36px; margin-left: -18px; margin-top: -18px; border-radius: 999px; border: 2px solid #3b82f6; background: rgba(59, 130, 246, 0.18); opacity: 0; transform: scale(0.25); }',
      '.wb-ac-ripple.active { display: block; animation: wb-ac-ripple-anim 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards; }',
      '@keyframes wb-ac-ripple-anim { 0% { opacity: 0.95; transform: scale(0.25); } 100% { opacity: 0; transform: scale(2.15); } }',
      '.wb-ac-cursor { position: fixed; top: 0; left: 0; pointer-events: none; opacity: 0; will-change: transform, opacity; transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease-out; }',
      '.wb-ac-pointer { position: relative; width: 24px; height: 24px; transform-origin: 0 0; transition: transform 95ms ease-out; filter: drop-shadow(0 3px 8px rgba(0, 0, 0, 0.38)) drop-shadow(0 0 2px rgba(59, 130, 246, 0.55)); }',
      '.wb-ac-pointer.pressing { transform: scale(0.88); }',
      '.wb-ac-svg { display: block; width: 24px; height: 24px; margin-left: -1.5px; margin-top: -1.5px; overflow: visible; }',
      '.wb-ac-pill { position: absolute; left: 16px; top: 18px; display: inline-flex; align-items: center; gap: 5px; max-width: 196px; padding: 3px 9px; border-radius: 999px; background: rgba(17, 24, 39, 0.88); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); color: #f8fafc; border: 1px solid rgba(255, 255, 255, 0.18); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32); font-size: 11px; font-weight: 500; line-height: 15px; white-space: nowrap; }',
      '.wb-ac-pill.flip-left { left: auto; right: 10px; }',
      '.wb-ac-pill.flip-top { top: -28px; }',
      '.wb-ac-dot { width: 6px; height: 6px; border-radius: 999px; background: #60a5fa; box-shadow: 0 0 6px rgba(96, 165, 250, 0.85); flex-shrink: 0; }',
      '.wb-ac-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }'
    ].join('\n');

    var st = {
      host: null,
      shadow: null,
      hlEl: null,
      rippleEl: null,
      cursorEl: null,
      pointerEl: null,
      pillEl: null,
      labelEl: null,
      lastX: null,
      lastY: null,
      idleTimer: null,
      hlTimer: null,
      hlHideTimer: null,
      pressTimer: null,
      rippleTimer: null
    };

    function clearTimers() {
      if (st.idleTimer) { clearTimeout(st.idleTimer); st.idleTimer = null; }
      if (st.hlTimer) { clearTimeout(st.hlTimer); st.hlTimer = null; }
      if (st.hlHideTimer) { clearTimeout(st.hlHideTimer); st.hlHideTimer = null; }
      if (st.pressTimer) { clearTimeout(st.pressTimer); st.pressTimer = null; }
      if (st.rippleTimer) { clearTimeout(st.rippleTimer); st.rippleTimer = null; }
    }

    function ensureMounted() {
      if (!document || !document.documentElement) return false;
      if (st.host) {
        if (!st.host.isConnected) {
          document.documentElement.appendChild(st.host);
        }
        return true;
      }
      var existing = document.getElementById(CURSOR_HOST_ID);
      if (existing) existing.remove();

      var host = document.createElement('div');
      host.id = CURSOR_HOST_ID;
      host.style.position = 'fixed';
      host.style.inset = '0';
      host.style.top = '0';
      host.style.left = '0';
      host.style.width = '100vw';
      host.style.height = '100vh';
      host.style.overflow = 'hidden';
      host.style.pointerEvents = 'none';
      host.style.zIndex = '2147483647';

      var shadow = host.attachShadow({ mode: 'open' });
      var styled = false;
      try {
        if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
          var sheet = new CSSStyleSheet();
          sheet.replaceSync(CURSOR_STYLES);
          shadow.adoptedStyleSheets = [sheet];
          styled = true;
        }
      } catch (_) {}
      if (!styled) {
        var styleEl = document.createElement('style');
        styleEl.textContent = CURSOR_STYLES;
        shadow.appendChild(styleEl);
      }

      var root = document.createElement('div');
      root.className = 'wb-ac-root';
      root.style.position = 'fixed';
      root.style.inset = '0';
      root.style.pointerEvents = 'none';

      var hlEl = document.createElement('div');
      hlEl.className = 'wb-ac-hl';
      hlEl.style.position = 'fixed';
      hlEl.style.pointerEvents = 'none';
      hlEl.style.display = 'none';

      var rippleEl = document.createElement('div');
      rippleEl.className = 'wb-ac-ripple';
      rippleEl.style.position = 'fixed';
      rippleEl.style.pointerEvents = 'none';

      var cursorEl = document.createElement('div');
      cursorEl.className = 'wb-ac-cursor';
      cursorEl.style.position = 'fixed';
      cursorEl.style.top = '0';
      cursorEl.style.left = '0';
      cursorEl.style.pointerEvents = 'none';

      var pointerEl = document.createElement('div');
      pointerEl.className = 'wb-ac-pointer';

      var svgNS = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(svgNS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('width', '24');
      svg.setAttribute('height', '24');
      svg.setAttribute('class', 'wb-ac-svg');

      var ring = document.createElementNS(svgNS, 'circle');
      ring.setAttribute('cx', '1.5');
      ring.setAttribute('cy', '1.5');
      ring.setAttribute('r', '3.5');
      ring.setAttribute('fill', 'rgba(59, 130, 246, 0.28)');
      ring.setAttribute('stroke', 'rgba(96, 165, 250, 0.85)');
      ring.setAttribute('stroke-width', '1');

      var arrow = document.createElementNS(svgNS, 'path');
      arrow.setAttribute('d', 'M 1.5 1.5 L 1.5 19.5 L 6.3 15.2 L 9.8 22.2 L 12.6 20.8 L 9.1 13.8 L 15.6 13.8 Z');
      arrow.setAttribute('fill', '#111827');
      arrow.setAttribute('stroke', '#ffffff');
      arrow.setAttribute('stroke-width', '1.65');
      arrow.setAttribute('stroke-linejoin', 'round');

      svg.appendChild(ring);
      svg.appendChild(arrow);
      pointerEl.appendChild(svg);

      var pillEl = document.createElement('div');
      pillEl.className = 'wb-ac-pill';
      var dotEl = document.createElement('span');
      dotEl.className = 'wb-ac-dot';
      var labelEl = document.createElement('span');
      labelEl.className = 'wb-ac-label';
      pillEl.appendChild(dotEl);
      pillEl.appendChild(labelEl);

      cursorEl.appendChild(pointerEl);
      cursorEl.appendChild(pillEl);

      root.appendChild(hlEl);
      root.appendChild(rippleEl);
      root.appendChild(cursorEl);
      shadow.appendChild(root);
      document.documentElement.appendChild(host);

      st.host = host;
      st.shadow = shadow;
      st.hlEl = hlEl;
      st.rippleEl = rippleEl;
      st.cursorEl = cursorEl;
      st.pointerEl = pointerEl;
      st.pillEl = pillEl;
      st.labelEl = labelEl;
      return true;
    }

    function scheduleIdleFade() {
      if (st.idleTimer) clearTimeout(st.idleTimer);
      st.idleTimer = setTimeout(function() {
        if (st.cursorEl) st.cursorEl.style.opacity = '0';
        st.idleTimer = null;
      }, 3500);
    }

    function highlightElement(el, holdMs) {
      if (!ensureMounted() || !el || el.nodeType !== 1 || isOverlayHost(el)) return;
      var rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return;
      var vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      var vh = window.innerHeight || document.documentElement.clientHeight || 800;
      var pad = 2;
      var left = Math.max(0, Math.min(vw - 2, rect.left - pad));
      var top = Math.max(0, Math.min(vh - 2, rect.top - pad));
      var right = Math.max(left + 2, Math.min(vw, rect.right + pad));
      var bottom = Math.max(top + 2, Math.min(vh, rect.bottom + pad));

      if (st.hlTimer) { clearTimeout(st.hlTimer); st.hlTimer = null; }
      if (st.hlHideTimer) { clearTimeout(st.hlHideTimer); st.hlHideTimer = null; }

      st.host.style.display = 'block';
      st.hlEl.style.left = Math.round(left) + 'px';
      st.hlEl.style.top = Math.round(top) + 'px';
      st.hlEl.style.width = Math.round(right - left) + 'px';
      st.hlEl.style.height = Math.round(bottom - top) + 'px';
      st.hlEl.style.display = 'block';
      void st.hlEl.offsetWidth;
      st.hlEl.style.opacity = '1';

      var dur = typeof holdMs === 'number' ? holdMs : 750;
      st.hlTimer = setTimeout(function() {
        if (st.hlEl) st.hlEl.style.opacity = '0';
        st.hlHideTimer = setTimeout(function() {
          if (st.hlEl) st.hlEl.style.display = 'none';
          st.hlHideTimer = null;
        }, 300);
        st.hlTimer = null;
      }, dur);
    }

    function triggerClickEffect(x, y) {
      if (!ensureMounted()) return;
      st.host.style.display = 'block';
      if (st.pressTimer) { clearTimeout(st.pressTimer); st.pressTimer = null; }
      st.pointerEl.classList.add('pressing');
      st.pressTimer = setTimeout(function() {
        if (st.pointerEl) st.pointerEl.classList.remove('pressing');
        st.pressTimer = null;
      }, 130);

      if (st.rippleTimer) { clearTimeout(st.rippleTimer); st.rippleTimer = null; }
      st.rippleEl.classList.remove('active');
      st.rippleEl.style.left = Math.round(x) + 'px';
      st.rippleEl.style.top = Math.round(y) + 'px';
      st.rippleEl.style.display = 'block';
      void st.rippleEl.offsetWidth;
      st.rippleEl.classList.add('active');
      st.rippleTimer = setTimeout(function() {
        if (st.rippleEl) {
          st.rippleEl.classList.remove('active');
          st.rippleEl.style.display = 'none';
        }
        st.rippleTimer = null;
      }, 450);
    }

    function moveTo(x, y, label, targetEl) {
      return new Promise(function(resolve) {
        try {
          if (!ensureMounted()) { resolve(); return; }
          if (st.idleTimer) { clearTimeout(st.idleTimer); st.idleTimer = null; }

          var vw = window.innerWidth || document.documentElement.clientWidth || 1280;
          var vh = window.innerHeight || document.documentElement.clientHeight || 800;
          var tx = Math.max(6, Math.min(vw - 6, Math.round(x)));
          var ty = Math.max(6, Math.min(vh - 6, Math.round(y)));

          st.host.style.display = 'block';

          if (label) {
            st.labelEl.textContent = String(label).slice(0, 32);
            st.pillEl.style.display = 'inline-flex';
            st.pillEl.classList.toggle('flip-left', tx > vw - 185);
            st.pillEl.classList.toggle('flip-top', ty > vh - 58);
          } else {
            st.pillEl.style.display = 'none';
          }

          if (targetEl) {
            highlightElement(targetEl, 750);
          }

          var firstMove = (st.lastX === null || st.lastY === null);
          if (firstMove) {
            var startX = Math.max(12, Math.min(vw - 24, Math.round(vw * 0.72)));
            var startY = Math.max(12, Math.min(vh - 24, Math.round(vh * 0.18)));
            st.cursorEl.style.transition = 'none';
            st.cursorEl.style.transform = 'translate3d(' + startX + 'px, ' + startY + 'px, 0)';
            st.cursorEl.style.opacity = '1';
            void st.cursorEl.offsetWidth;
            st.cursorEl.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease-out';
            st.lastX = startX;
            st.lastY = startY;
          }

          var dist = Math.hypot(tx - st.lastX, ty - st.lastY);
          st.cursorEl.style.opacity = '1';
          st.cursorEl.style.transform = 'translate3d(' + tx + 'px, ' + ty + 'px, 0)';
          st.lastX = tx;
          st.lastY = ty;

          var waitMs = dist < 10 ? 90 : 240;
          setTimeout(function() {
            scheduleIdleFade();
            resolve();
          }, waitMs);
        } catch (_) {
          resolve();
        }
      });
    }

    function hideImmediate() {
      clearTimers();
      if (st.hlEl) {
        st.hlEl.style.opacity = '0';
        st.hlEl.style.display = 'none';
      }
      if (st.rippleEl) {
        st.rippleEl.classList.remove('active');
        st.rippleEl.style.display = 'none';
      }
      if (st.pointerEl) {
        st.pointerEl.classList.remove('pressing');
      }
      if (st.cursorEl) {
        st.cursorEl.style.opacity = '0';
      }
      if (st.host) {
        st.host.style.display = 'none';
      }
    }

    function getLastPos() {
      var vw = window.innerWidth || document.documentElement.clientWidth || 1280;
      var vh = window.innerHeight || document.documentElement.clientHeight || 800;
      return {
        x: st.lastX !== null ? st.lastX : Math.round(vw / 2),
        y: st.lastY !== null ? st.lastY : Math.round(vh / 2)
      };
    }

    window.__workbenchAgentCursor = {
      moveTo: moveTo,
      triggerClickEffect: triggerClickEffect,
      highlightElement: highlightElement,
      hideImmediate: hideImmediate,
      getLastPos: getLastPos
    };
    return window.__workbenchAgentCursor;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1 || isOverlayHost(el)) return false;
    if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'hidden') return false;
    var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (cs) {
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
    }
    var rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function getElementLabel(el) {
    if (!el) return '';
    var txt = '';
    if (typeof el.innerText === 'string' && el.innerText.trim()) txt = el.innerText;
    else if (typeof el.textContent === 'string' && el.textContent.trim()) txt = el.textContent;
    else if (el.getAttribute && el.getAttribute('aria-label')) txt = el.getAttribute('aria-label');
    else if (el.getAttribute && el.getAttribute('title')) txt = el.getAttribute('title');
    else if (el.getAttribute && el.getAttribute('placeholder')) txt = el.getAttribute('placeholder');
    else if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() !== 'password' && el.value) txt = String(el.value);
    return String(txt || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  var INTERACTIVE_SELECTOR = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="combobox"], [role="option"], [contenteditable="true"], [contenteditable=""], [tabindex]:not([tabindex="-1"]), summary';

  function collectInteractive(root, maxCount) {
    var scope = root || document;
    var nodes = scope.querySelectorAll(INTERACTIVE_SELECTOR);
    var out = [];
    for (var i = 0; i < nodes.length && out.length < maxCount; i++) {
      var el = nodes[i];
      if (!isVisible(el)) continue;
      var rect = el.getBoundingClientRect();
      var tag = el.tagName.toLowerCase();
      var inputType = (el.getAttribute('type') || '').toLowerCase();
      var val = '';
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        val = inputType === 'password' ? '***' : String(el.value || '').slice(0, 120);
      }
      out.push({
        index: out.length,
        tag: tag,
        role: el.getAttribute('role') || '',
        text: getElementLabel(el),
        selector: buildUniqueSelector(el),
        placeholder: el.getAttribute('placeholder') || '',
        value: val,
        href: tag === 'a' ? String(el.getAttribute('href') || '').slice(0, 200) : '',
        disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true',
        rect: {
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      });
    }
    return out;
  }

  function findByText(textQuery) {
    var needle = String(textQuery || '').replace(/\s+/g, ' ').trim();
    if (!needle) return null;
    var lowNeedle = needle.toLowerCase();

    function searchPool(nodes) {
      var exact = null;
      var partial = null;
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (!isVisible(el)) continue;
        var label = getElementLabel(el);
        if (!label) continue;
        var lowLabel = label.toLowerCase();
        if (lowLabel === lowNeedle) {
          exact = el;
          break;
        }
        if (!partial && lowLabel.indexOf(lowNeedle) !== -1) {
          partial = el;
        }
      }
      return exact || partial;
    }

    var interactiveHit = searchPool(document.querySelectorAll(INTERACTIVE_SELECTOR + ', label'));
    if (interactiveHit) return interactiveHit;

    var allNodes = document.querySelectorAll('body *');
    var best = null;
    var bestLen = Infinity;
    for (var j = 0; j < allNodes.length; j++) {
      var el2 = allNodes[j];
      if (!isVisible(el2)) continue;
      var txt = String(el2.innerText || el2.textContent || '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      var low = txt.toLowerCase();
      if (low === lowNeedle) return el2;
      if (low.indexOf(lowNeedle) !== -1 && txt.length < bestLen) {
        best = el2;
        bestLen = txt.length;
      }
    }
    return best;
  }

  function keyMeta(rawKey) {
    var k = String(rawKey || '');
    var low = k.toLowerCase();
    if (low === 'enter' || low === 'return') return { key: 'Enter', code: 'Enter', keyCode: 13 };
    if (low === 'escape' || low === 'esc') return { key: 'Escape', code: 'Escape', keyCode: 27 };
    if (low === 'tab') return { key: 'Tab', code: 'Tab', keyCode: 9 };
    if (low === 'backspace') return { key: 'Backspace', code: 'Backspace', keyCode: 8 };
    if (low === 'delete') return { key: 'Delete', code: 'Delete', keyCode: 46 };
    if (low === 'space' || k === ' ') return { key: ' ', code: 'Space', keyCode: 32 };
    if (low === 'arrowup' || low === 'up') return { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 };
    if (low === 'arrowdown' || low === 'down') return { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 };
    if (low === 'arrowleft' || low === 'left') return { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 };
    if (low === 'arrowright' || low === 'right') return { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 };
    var kc = k.length === 1 ? k.toUpperCase().charCodeAt(0) : 0;
    return { key: k, code: k.length === 1 ? ('Key' + k.toUpperCase()) : k, keyCode: kc };
  }

  function dispatchKeyPress(target, rawKey) {
    var km = keyMeta(rawKey);
    var opts = {
      key: km.key,
      code: km.code,
      keyCode: km.keyCode,
      which: km.keyCode,
      bubbles: true,
      cancelable: true
    };
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (km.key === 'Enter' || km.key.length === 1) {
      target.dispatchEvent(new KeyboardEvent('keypress', opts));
    }
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    return km.key;
  }

  if (cmd === 'state') {
    var allInteractive = collectInteractive(document, 200);
    var bodyText = ((document.body && (document.body.innerText || document.body.textContent)) || '')
      .replace(/\s+/g, ' ').trim().slice(0, 1500);
    return {
      ok: true,
      result: {
        url: String(window.location.href || ''),
        title: String(document.title || ''),
        readyState: String(document.readyState || ''),
        viewport: {
          width: window.innerWidth || 0,
          height: window.innerHeight || 0,
          scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
          scrollY: Math.round(window.scrollY || window.pageYOffset || 0)
        },
        textSnippet: bodyText,
        interactiveCount: allInteractive.length,
        interactiveSample: allInteractive.slice(0, 40).map(function(it) {
          return {
            index: it.index,
            tag: it.tag,
            role: it.role,
            text: it.text,
            selector: it.selector,
            placeholder: it.placeholder,
            disabled: it.disabled
          };
        })
      }
    };
  }

  if (cmd === 'dom') {
    var mode = String(p.mode || 'interactive').toLowerCase();
    var maxChars = Math.max(500, Math.min(100000, Number(p.maxChars) || 12000));
    var sel = p.selector ? String(p.selector) : '';
    var rootEl = sel ? document.querySelector(sel) : (document.body || document.documentElement);
    if (sel && !rootEl) {
      return { ok: false, error: '未找到元素：' + sel };
    }
    if (mode === 'interactive') {
      var elements = collectInteractive(sel ? rootEl : document, 80);
      return {
        ok: true,
        result: {
          mode: 'interactive',
          url: String(window.location.href || ''),
          title: String(document.title || ''),
          selector: sel,
          count: elements.length,
          elements: elements
        }
      };
    }
    if (mode === 'text') {
      var rawText = String((rootEl && (rootEl.innerText || rootEl.textContent)) || '').trim();
      var textTrunc = rawText.length > maxChars;
      return {
        ok: true,
        result: {
          mode: 'text',
          url: String(window.location.href || ''),
          title: String(document.title || ''),
          selector: sel || 'body',
          length: rawText.length,
          truncated: textTrunc,
          text: textTrunc ? (rawText.slice(0, maxChars) + '...[truncated]') : rawText
        }
      };
    }
    if (mode === 'html') {
      var rawHtml = String((rootEl && rootEl.outerHTML) || '');
      if (rootEl === document.documentElement) {
        rawHtml = rawHtml.replace(/<div\b[^>]*id=["']__workbench_agent_cursor_host__["'][^>]*><\/div>/gi, '');
      }
      var htmlTrunc = rawHtml.length > maxChars;
      return {
        ok: true,
        result: {
          mode: 'html',
          url: String(window.location.href || ''),
          title: String(document.title || ''),
          selector: sel || 'body',
          length: rawHtml.length,
          truncated: htmlTrunc,
          html: htmlTrunc ? (rawHtml.slice(0, maxChars) + '...[truncated]') : rawHtml
        }
      };
    }
    return { ok: false, error: '不支持的 dom mode：' + mode };
  }

  if (cmd === 'click') {
    var clickTarget = null;
    if (p.selector) {
      clickTarget = document.querySelector(String(p.selector));
    } else if (p.text) {
      clickTarget = findByText(String(p.text));
    } else if (typeof p.x === 'number' && typeof p.y === 'number') {
      clickTarget = document.elementFromPoint(p.x, p.y);
    }
    if (!clickTarget) {
      return { ok: false, error: '未找到可点击的目标元素' };
    }
    try { clickTarget.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {
      try { clickTarget.scrollIntoView(true); } catch (_) {}
    }
    var cRect = clickTarget.getBoundingClientRect();
    var cx = typeof p.x === 'number' ? p.x : Math.round(cRect.left + cRect.width / 2);
    var cy = typeof p.y === 'number' ? p.y : Math.round(cRect.top + cRect.height / 2);
    if (!skipCursor) {
      var clickCursor = ensureAgentCursor();
      var shortLbl = getElementLabel(clickTarget).slice(0, 18);
      await clickCursor.moveTo(cx, cy, shortLbl ? ('点击 ' + shortLbl) : '点击', clickTarget);
      clickCursor.triggerClickEffect(cx, cy);
    }
    try { clickTarget.focus && clickTarget.focus({ preventScroll: true }); } catch (_) {
      try { clickTarget.focus && clickTarget.focus(); } catch (_) {}
    }
    var mOpts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0, buttons: 1 };
    if (typeof PointerEvent === 'function') {
      clickTarget.dispatchEvent(new PointerEvent('pointerdown', mOpts));
    }
    clickTarget.dispatchEvent(new MouseEvent('mousedown', mOpts));
    if (typeof PointerEvent === 'function') {
      clickTarget.dispatchEvent(new PointerEvent('pointerup', mOpts));
    }
    clickTarget.dispatchEvent(new MouseEvent('mouseup', mOpts));
    if (typeof clickTarget.click === 'function') {
      clickTarget.click();
    } else {
      clickTarget.dispatchEvent(new MouseEvent('click', mOpts));
    }
    return {
      ok: true,
      result: {
        clicked: true,
        selector: buildUniqueSelector(clickTarget),
        tag: (clickTarget.tagName || '').toLowerCase(),
        text: getElementLabel(clickTarget)
      }
    };
  }

  if (cmd === 'type' || cmd === 'fill') {
    var inputEl = p.selector ? document.querySelector(String(p.selector)) : document.activeElement;
    if (!inputEl || inputEl === document.body || inputEl === document.documentElement) {
      return { ok: false, error: '未找到输入元素：' + (p.selector || '') };
    }
    try { inputEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {}
    if (!skipCursor) {
      var typeRect = inputEl.getBoundingClientRect();
      var typeCursor = ensureAgentCursor();
      await typeCursor.moveTo(typeRect.left + typeRect.width / 2, typeRect.top + typeRect.height / 2, '输入文本', inputEl);
    }
    try { inputEl.focus && inputEl.focus({ preventScroll: true }); } catch (_) {
      try { inputEl.focus && inputEl.focus(); } catch (_) {}
    }
    var textVal = String(p.text != null ? p.text : (p.value != null ? p.value : ''));
    var shouldClear = p.clear !== false;
    var tag = (inputEl.tagName || '').toUpperCase();
    var nextVal = textVal;

    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      var prevVal = String(inputEl.value || '');
      nextVal = shouldClear ? textVal : (prevVal + textVal);
      var proto = tag === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && typeof desc.set === 'function') {
        desc.set.call(inputEl, nextVal);
      } else {
        inputEl.value = nextVal;
      }
      if (inputEl._valueTracker && typeof inputEl._valueTracker.setValue === 'function') {
        inputEl._valueTracker.setValue(prevVal);
      }
      try {
        inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: textVal, inputType: 'insertText' }));
      } catch (_) {
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (inputEl.isContentEditable) {
      var prevText = String(inputEl.textContent || '');
      nextVal = shouldClear ? textVal : (prevText + textVal);
      inputEl.textContent = nextVal;
      try {
        inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: textVal, inputType: 'insertText' }));
      } catch (_) {
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
      }
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      return { ok: false, error: '目标元素不可输入：<' + tag.toLowerCase() + '>' };
    }

    if (p.pressEnter || p.enter) {
      dispatchKeyPress(inputEl, 'Enter');
    }

    return {
      ok: true,
      result: {
        filled: true,
        selector: buildUniqueSelector(inputEl),
        valueLength: nextVal.length
      }
    };
  }

  if (cmd === 'select') {
    var selEl = p.selector ? document.querySelector(String(p.selector)) : null;
    if (!selEl || selEl.tagName !== 'SELECT') {
      return { ok: false, error: '未找到 <select> 元素：' + (p.selector || '') };
    }
    try { selEl.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {}
    var desired = String(p.value != null ? p.value : '');
    if (!skipCursor) {
      var selRect = selEl.getBoundingClientRect();
      var selCursor = ensureAgentCursor();
      var shortChoice = desired.slice(0, 16);
      await selCursor.moveTo(selRect.left + selRect.width / 2, selRect.top + selRect.height / 2, shortChoice ? ('选择 ' + shortChoice) : '选择', selEl);
    }
    var matchedValue = desired;
    var foundOption = false;
    for (var oi = 0; oi < selEl.options.length; oi++) {
      if (selEl.options[oi].value === desired) {
        matchedValue = selEl.options[oi].value;
        foundOption = true;
        break;
      }
    }
    if (!foundOption) {
      for (var oj = 0; oj < selEl.options.length; oj++) {
        if (String(selEl.options[oj].textContent || '').trim() === desired) {
          matchedValue = selEl.options[oj].value;
          foundOption = true;
          break;
        }
      }
    }
    var selDesc = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value');
    if (selDesc && typeof selDesc.set === 'function') {
      selDesc.set.call(selEl, matchedValue);
    } else {
      selEl.value = matchedValue;
    }
    selEl.dispatchEvent(new Event('input', { bubbles: true }));
    selEl.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      ok: true,
      result: {
        selected: true,
        selector: buildUniqueSelector(selEl),
        value: String(selEl.value || '')
      }
    };
  }

  if (cmd === 'scroll') {
    var dx = typeof p.deltaX === 'number' ? p.deltaX : null;
    var dy = typeof p.deltaY === 'number' ? p.deltaY : null;
    var sx = typeof p.x === 'number' ? p.x : null;
    var sy = typeof p.y === 'number' ? p.y : null;

    if (p.selector) {
      var scrollEl = document.querySelector(String(p.selector));
      if (!scrollEl) return { ok: false, error: '未找到滚动元素：' + p.selector };
      if (!skipCursor) {
        var scRect = scrollEl.getBoundingClientRect();
        var scCursor = ensureAgentCursor();
        await scCursor.moveTo(scRect.left + scRect.width / 2, scRect.top + scRect.height / 2, '滚动', scrollEl);
      }
      if (dx !== null || dy !== null) {
        scrollEl.scrollBy(dx || 0, dy || 0);
      } else if (sx !== null || sy !== null) {
        scrollEl.scrollTo(sx !== null ? sx : scrollEl.scrollLeft, sy !== null ? sy : scrollEl.scrollTop);
      } else {
        scrollEl.scrollIntoView({ block: 'center', inline: 'center' });
      }
      return {
        ok: true,
        result: {
          selector: buildUniqueSelector(scrollEl),
          scrollX: Math.round(scrollEl.scrollLeft || 0),
          scrollY: Math.round(scrollEl.scrollTop || 0)
        }
      };
    }

    if (!skipCursor) {
      var winVw = window.innerWidth || document.documentElement.clientWidth || 1280;
      var winVh = window.innerHeight || document.documentElement.clientHeight || 800;
      var winScrollCursor = ensureAgentCursor();
      await winScrollCursor.moveTo(Math.round(winVw / 2), Math.round(winVh / 2), '滚动', null);
    }

    if (dx !== null || dy !== null) {
      window.scrollBy(dx || 0, dy || 0);
    } else if (sx !== null || sy !== null) {
      window.scrollTo(sx !== null ? sx : (window.scrollX || 0), sy !== null ? sy : (window.scrollY || 0));
    } else {
      window.scrollBy(0, 480);
    }
    return {
      ok: true,
      result: {
        scrollX: Math.round(window.scrollX || window.pageXOffset || 0),
        scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
        scrollHeight: document.documentElement ? document.documentElement.scrollHeight : 0
      }
    };
  }

  if (cmd === 'press_key') {
    var key = String(p.key || '');
    if (!key) return { ok: false, error: '缺少 key 参数' };
    var keyTarget = p.selector
      ? document.querySelector(String(p.selector))
      : (document.activeElement || document.body || document.documentElement);
    if (p.selector && !keyTarget) {
      return { ok: false, error: '未找到目标元素：' + p.selector };
    }
    if (p.selector && keyTarget.focus) {
      try { keyTarget.focus({ preventScroll: true }); } catch (_) {
        try { keyTarget.focus(); } catch (_) {}
      }
    }
    if (!skipCursor) {
      var keyCursor = ensureAgentCursor();
      var kTargetEl = (keyTarget && keyTarget.nodeType === 1 && keyTarget !== document.body && keyTarget !== document.documentElement && isVisible(keyTarget)) ? keyTarget : null;
      var kPos = kTargetEl
        ? (function() { var r = kTargetEl.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()
        : keyCursor.getLastPos();
      await keyCursor.moveTo(kPos.x, kPos.y, '按键 ' + key.slice(0, 16), kTargetEl);
    }
    var dispatched = dispatchKeyPress(keyTarget, key);
    return {
      ok: true,
      result: {
        pressed: true,
        key: dispatched,
        selector: (keyTarget && keyTarget.nodeType === 1) ? buildUniqueSelector(keyTarget) : ''
      }
    };
  }

  if (cmd === 'wait_for') {
    var timeoutMs = Math.max(200, Math.min(30000, Number(p.timeoutMs) || 10000));
    var waitSel = p.selector ? String(p.selector) : '';
    var waitText = p.text ? String(p.text) : '';
    if (!waitSel && !waitText) {
      return { ok: false, error: 'wait_for 需要提供 selector 或 text 参数' };
    }
    var startedAt = Date.now();
    var deadline = startedAt + timeoutMs;
    while (true) {
      if (waitSel) {
        var foundEl = document.querySelector(waitSel);
        if (foundEl && isVisible(foundEl)) {
          return {
            ok: true,
            result: { matched: true, selector: waitSel, elapsedMs: Date.now() - startedAt }
          };
        }
      } else if (waitText) {
        var pageText = (document.body && (document.body.innerText || document.body.textContent)) || '';
        if (pageText.indexOf(waitText) !== -1) {
          return {
            ok: true,
            result: { matched: true, text: waitText, elapsedMs: Date.now() - startedAt }
          };
        }
      }
      if (Date.now() >= deadline) {
        return { ok: false, error: '等待元素/文本超时 (' + timeoutMs + 'ms)' };
      }
      await new Promise(function(resolve) { setTimeout(resolve, 100); });
    }
  }

  return { ok: false, error: '不支持的指令：' + String(cmd) };
} catch (err) {
  return { ok: false, error: (err && err.message) ? String(err.message) : String(err) };
}
"""#
    }

    private func buildInspectorBootstrapScript(enabled: Bool) -> String {
        let enableLiteral = enabled ? "true" : "false"
        return #"""
(function(enableFlag) {
  if (!document || !document.documentElement) return;
  if (window.__workbenchNativeInspector && typeof window.__workbenchNativeInspector.setEnabled === 'function') {
    window.__workbenchNativeInspector.setEnabled(!!enableFlag);
    return;
  }
  if (!enableFlag) return;

  var HOST_ID = '__workbench_native_inspector_host__';
  var state = {
    active: false,
    frozen: false,
    hoveredEl: null,
    frozenEl: null,
    draggingInPopover: false,
    prevHtmlCursor: '',
    host: null,
    shadow: null,
    hlBox: null,
    badge: null,
    hintBar: null,
    popover: null,
    popTag: null,
    popSel: null,
    popDim: null,
    textarea: null,
    submitBtn: null,
    cancelBtn: null
  };

  var STYLES = [
    ':host { all: initial !important; }',
    '.wb-root { all: initial; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif; color: #f4f4f5; }',
    '.wb-hl { position: fixed; display: none; pointer-events: none; box-sizing: border-box; border: 2px solid #3b82f6; background: rgba(59, 130, 246, 0.16); border-radius: 3px; box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.45); z-index: 2147483645; transition: top 40ms ease-out, left 40ms ease-out, width 40ms ease-out, height 40ms ease-out; }',
    '.wb-hl.frozen { border-color: #2563eb; background: rgba(37, 99, 235, 0.22); box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.35); transition: none; }',
    '.wb-badge { position: fixed; display: none; pointer-events: none; box-sizing: border-box; max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 2px 7px; border-radius: 4px; background: #1d4ed8; color: #ffffff; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 11px; font-weight: 600; line-height: 16px; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.32); z-index: 2147483646; }',
    '.wb-hint { position: fixed; top: 10px; left: 50%; transform: translateX(-50%); display: none; pointer-events: none; padding: 5px 12px; border-radius: 999px; background: rgba(24, 24, 27, 0.92); color: #f4f4f5; border: 1px solid rgba(255, 255, 255, 0.16); font-size: 12px; font-weight: 500; line-height: 16px; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35); z-index: 2147483646; white-space: nowrap; }',
    '.wb-popover { position: fixed; display: none; pointer-events: auto; box-sizing: border-box; width: 312px; max-width: calc(100vw - 24px); padding: 10px 12px; border-radius: 10px; background: #18181b; color: #f4f4f5; border: 1px solid rgba(255, 255, 255, 0.16); box-shadow: 0 14px 36px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(0, 0, 0, 0.28); z-index: 2147483647; font-size: 12px; line-height: 1.4; }',
    '.wb-pop-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; min-width: 0; }',
    '.wb-pop-tag { flex-shrink: 0; padding: 1px 6px; border-radius: 4px; background: rgba(59, 130, 246, 0.22); color: #93c5fd; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; font-weight: 600; }',
    '.wb-pop-sel { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e4e4e7; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }',
    '.wb-pop-dim { flex-shrink: 0; color: #a1a1aa; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; font-variant-numeric: tabular-nums; }',
    '.wb-pop-input { display: block; width: 100%; box-sizing: border-box; min-height: 56px; max-height: 140px; padding: 7px 9px; margin: 0 0 9px 0; border-radius: 7px; border: 1px solid rgba(255, 255, 255, 0.16); background: #09090b; color: #fafafa; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif; font-size: 12.5px; line-height: 1.45; resize: vertical; outline: none; }',
    '.wb-pop-input::placeholder { color: #71717a; }',
    '.wb-pop-input:focus { border-color: #3b82f6; box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.28); }',
    '.wb-pop-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; }',
    '.wb-pop-tip { color: #71717a; font-size: 10.5px; user-select: none; }',
    '.wb-pop-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }',
    '.wb-btn { appearance: none; border-radius: 6px; padding: 5px 10px; font-family: inherit; font-size: 12px; font-weight: 500; line-height: 16px; cursor: pointer; transition: background 120ms ease, border-color 120ms ease; }',
    '.wb-btn-cancel { background: transparent; color: #d4d4d8; border: 1px solid rgba(255, 255, 255, 0.16); }',
    '.wb-btn-cancel:hover { background: rgba(255, 255, 255, 0.08); color: #ffffff; }',
    '.wb-btn-primary { background: #2563eb; color: #ffffff; border: 1px solid #3b82f6; }',
    '.wb-btn-primary:hover { background: #1d4ed8; }'
  ].join('\n');

  function cssEscape(str) {
    if (window.CSS && typeof window.CSS.escape === 'function') {
      return window.CSS.escape(str);
    }
    return String(str).replace(/([^\w-])/g, '\\$1');
  }

  function getClassString(el) {
    if (!el) return '';
    if (typeof el.className === 'string') return el.className.trim();
    if (el.className && typeof el.className.baseVal === 'string') return el.className.baseVal.trim();
    return (el.getAttribute && el.getAttribute('class') || '').trim();
  }

  function getReadableClasses(el, limit) {
    var raw = getClassString(el);
    if (!raw) return [];
    var parts = raw.split(/\s+/).filter(Boolean);
    var out = [];
    for (var i = 0; i < parts.length && out.length < (limit || 2); i++) {
      var c = parts[i];
      if (c.length <= 40) out.push(c);
    }
    return out;
  }

  function buildShortBadge(el, rect) {
    var tag = (el.tagName || 'div').toLowerCase();
    var idPart = el.id ? ('#' + el.id) : '';
    var clsPart = '';
    if (!idPart) {
      var classes = getReadableClasses(el, 2);
      if (classes.length) clsPart = '.' + classes.join('.');
    }
    var w = Math.round(rect.width);
    var h = Math.round(rect.height);
    return tag + idPart + clsPart + ' · ' + w + '×' + h;
  }

  function buildNodeSegment(el) {
    var tag = (el.tagName || 'div').toLowerCase();
    if (el.id) {
      return tag + '#' + cssEscape(el.id);
    }
    var classes = getReadableClasses(el, 2);
    var seg = tag + (classes.length ? '.' + classes.map(cssEscape).join('.') : '');
    var parent = el.parentElement;
    if (parent) {
      var sameTag = [];
      for (var i = 0; i < parent.children.length; i++) {
        if (parent.children[i].tagName === el.tagName) sameTag.push(parent.children[i]);
      }
      if (sameTag.length > 1) {
        var idx = sameTag.indexOf(el) + 1;
        if (idx > 0) seg += ':nth-of-type(' + idx + ')';
      }
    }
    return seg;
  }

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      var idSel = '#' + cssEscape(el.id);
      try {
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      } catch (_) {}
    }
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      var tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') {
        parts.unshift(tag);
        break;
      }
      if (cur.id) {
        var anchor = '#' + cssEscape(cur.id);
        parts.unshift(anchor);
        var candidate = parts.join(' > ');
        try {
          if (document.querySelectorAll(candidate).length === 1) return candidate;
        } catch (_) {}
      } else {
        parts.unshift(buildNodeSegment(cur));
        var cand = parts.join(' > ');
        try {
          if (document.querySelectorAll(cand).length === 1) return cand;
        } catch (_) {}
      }
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  function buildDomPath(el) {
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && depth < 10) {
      var tag = cur.tagName.toLowerCase();
      var seg = tag;
      if (cur.id) {
        seg += '#' + cur.id;
      } else {
        var classes = getReadableClasses(cur, 2);
        if (classes.length) seg += '.' + classes.join('.');
      }
      parts.unshift(seg);
      if (tag === 'body' || tag === 'html') break;
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ');
  }

  function ensureUI() {
    if (state.host && state.host.isConnected) return;

    var existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    var host = document.createElement('div');
    host.id = HOST_ID;
    host.style.position = 'fixed';
    host.style.top = '0';
    host.style.left = '0';
    host.style.width = '0';
    host.style.height = '0';
    host.style.overflow = 'visible';
    host.style.zIndex = '2147483647';
    host.style.pointerEvents = 'none';

    var shadow = host.attachShadow({ mode: 'open' });
    var styledViaAdopted = false;
    try {
      if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in shadow) {
        var sheet = new CSSStyleSheet();
        sheet.replaceSync(STYLES);
        shadow.adoptedStyleSheets = [sheet];
        styledViaAdopted = true;
      }
    } catch (_) {}
    if (!styledViaAdopted) {
      var styleEl = document.createElement('style');
      styleEl.textContent = STYLES;
      shadow.appendChild(styleEl);
    }

    var root = document.createElement('div');
    root.className = 'wb-root';

    var hlBox = document.createElement('div');
    hlBox.className = 'wb-hl';
    hlBox.style.position = 'fixed';
    hlBox.style.display = 'none';
    hlBox.style.pointerEvents = 'none';

    var badge = document.createElement('div');
    badge.className = 'wb-badge';
    badge.style.position = 'fixed';
    badge.style.display = 'none';
    badge.style.pointerEvents = 'none';

    var hintBar = document.createElement('div');
    hintBar.className = 'wb-hint';
    hintBar.style.position = 'fixed';
    hintBar.style.display = 'none';
    hintBar.style.pointerEvents = 'none';
    hintBar.textContent = '悬停预览元素 · 点击添加修改意见 · Esc 退出';

    var popover = document.createElement('div');
    popover.className = 'wb-popover';
    popover.style.position = 'fixed';
    popover.style.display = 'none';
    popover.style.pointerEvents = 'auto';

    var popHead = document.createElement('div');
    popHead.className = 'wb-pop-head';
    var popTag = document.createElement('span');
    popTag.className = 'wb-pop-tag';
    var popSel = document.createElement('span');
    popSel.className = 'wb-pop-sel';
    var popDim = document.createElement('span');
    popDim.className = 'wb-pop-dim';
    popHead.appendChild(popTag);
    popHead.appendChild(popSel);
    popHead.appendChild(popDim);

    var textarea = document.createElement('textarea');
    textarea.className = 'wb-pop-input';
    textarea.rows = 2;
    textarea.placeholder = '补充修改意见（可选）...';

    var popFoot = document.createElement('div');
    popFoot.className = 'wb-pop-foot';
    var popTip = document.createElement('span');
    popTip.className = 'wb-pop-tip';
    popTip.textContent = 'Enter 加入 · Esc 取消';

    var actions = document.createElement('div');
    actions.className = 'wb-pop-actions';
    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wb-btn wb-btn-cancel';
    cancelBtn.textContent = '取消';
    var submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'wb-btn wb-btn-primary';
    submitBtn.textContent = '加入对话框';

    actions.appendChild(cancelBtn);
    actions.appendChild(submitBtn);
    popFoot.appendChild(popTip);
    popFoot.appendChild(actions);

    popover.appendChild(popHead);
    popover.appendChild(textarea);
    popover.appendChild(popFoot);

    root.appendChild(hlBox);
    root.appendChild(badge);
    root.appendChild(hintBar);
    root.appendChild(popover);
    shadow.appendChild(root);
    document.documentElement.appendChild(host);

    popover.addEventListener('keyup', function(ev) {
      ev.stopPropagation();
    });
    popover.addEventListener('keypress', function(ev) {
      ev.stopPropagation();
    });

    cancelBtn.addEventListener('click', function(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      unfreeze();
    });
    submitBtn.addEventListener('click', function(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      submitFrozen();
    });

    state.host = host;
    state.shadow = shadow;
    state.hlBox = hlBox;
    state.badge = badge;
    state.hintBar = hintBar;
    state.popover = popover;
    state.popTag = popTag;
    state.popSel = popSel;
    state.popDim = popDim;
    state.textarea = textarea;
    state.submitBtn = submitBtn;
    state.cancelBtn = cancelBtn;
  }

  function isOwnElement(node) {
    if (!node) return false;
    if (node === state.host) return true;
    if (node.id === '__workbench_agent_cursor_host__') return true;
    if (state.host && state.host.contains && state.host.contains(node)) return true;
    if (typeof node.closest === 'function' && node.closest('#__workbench_agent_cursor_host__')) return true;
    return false;
  }

  function isEventInsidePopover(ev) {
    if (!state.popover || state.popover.style.display === 'none') return false;
    if (typeof ev.composedPath === 'function') {
      var path = ev.composedPath();
      for (var i = 0; i < path.length; i++) {
        if (path[i] === state.popover) return true;
      }
    }
    return ev.target === state.host;
  }

  function updateHighlight(el) {
    if (!el || !state.hlBox || !state.badge) return;
    var rect = el.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;

    var left = Math.max(0, Math.min(vw, rect.left));
    var top = Math.max(0, Math.min(vh, rect.top));
    var right = Math.max(left, Math.min(vw, rect.right));
    var bottom = Math.max(top, Math.min(vh, rect.bottom));
    var width = Math.max(2, right - left);
    var height = Math.max(2, bottom - top);

    state.hlBox.style.left = left + 'px';
    state.hlBox.style.top = top + 'px';
    state.hlBox.style.width = width + 'px';
    state.hlBox.style.height = height + 'px';
    state.hlBox.style.display = 'block';
    state.hlBox.classList.toggle('frozen', !!state.frozen);

    if (state.frozen) {
      state.badge.style.display = 'none';
      return;
    }

    state.badge.textContent = buildShortBadge(el, rect);
    state.badge.style.display = 'block';
    var bRect = state.badge.getBoundingClientRect();
    var bw = bRect.width || 120;
    var bh = bRect.height || 20;
    var badgeLeft = Math.max(6, Math.min(vw - bw - 6, left));
    var badgeTop = top - bh - 6;
    if (badgeTop < 6) {
      badgeTop = Math.min(vh - bh - 6, top + 6);
    }
    state.badge.style.left = badgeLeft + 'px';
    state.badge.style.top = badgeTop + 'px';
  }

  function positionPopover(el) {
    if (!el || !state.popover) return;
    var rect = el.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth || 800;
    var vh = window.innerHeight || document.documentElement.clientHeight || 600;
    var pad = 12;
    var gap = 10;

    state.popover.style.display = 'block';
    state.popover.style.visibility = 'hidden';
    var pRect = state.popover.getBoundingClientRect();
    var popW = pRect.width || 312;
    var popH = pRect.height || 152;

    var left = rect.left;
    if (left + popW > vw - pad) left = vw - popW - pad;
    if (left < pad) left = pad;

    var top;
    if (rect.bottom + gap + popH <= vh - pad) {
      top = rect.bottom + gap;
    } else if (rect.top - gap - popH >= pad) {
      top = rect.top - gap - popH;
    } else if (rect.right + gap + popW <= vw - pad) {
      left = rect.right + gap;
      top = Math.max(pad, Math.min(vh - popH - pad, rect.top));
    } else if (rect.left - gap - popW >= pad) {
      left = rect.left - gap - popW;
      top = Math.max(pad, Math.min(vh - popH - pad, rect.top));
    } else {
      top = Math.max(pad, Math.min(vh - popH - pad, rect.top + 12));
    }

    state.popover.style.left = Math.round(left) + 'px';
    state.popover.style.top = Math.round(top) + 'px';
    state.popover.style.visibility = 'visible';
  }

  function freezeElement(el) {
    if (!el || isOwnElement(el)) return;
    state.frozen = true;
    state.frozenEl = el;
    document.documentElement.style.cursor = state.prevHtmlCursor;
    if (state.hintBar) state.hintBar.style.display = 'none';

    var rect = el.getBoundingClientRect();
    var tag = (el.tagName || 'div').toLowerCase();
    var selector = buildSelector(el);

    state.popTag.textContent = '<' + tag + '>';
    state.popSel.textContent = selector;
    state.popSel.title = selector;
    state.popDim.textContent = Math.round(rect.width) + '×' + Math.round(rect.height);
    state.textarea.value = '';

    updateHighlight(el);
    positionPopover(el);

    requestAnimationFrame(function() {
      if (state.textarea && state.frozen) {
        state.textarea.focus();
      }
    });
  }

  function unfreeze() {
    state.frozen = false;
    state.frozenEl = null;
    if (state.popover) state.popover.style.display = 'none';
    if (state.active) {
      document.documentElement.style.cursor = 'crosshair';
      if (state.hintBar) state.hintBar.style.display = 'block';
      if (state.hoveredEl && state.hoveredEl.isConnected) {
        updateHighlight(state.hoveredEl);
      } else if (state.hlBox) {
        state.hlBox.style.display = 'none';
      }
    }
  }

  function collectElementData(el, userNote) {
    var rect = el.getBoundingClientRect();
    var cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
    var rawText = (typeof el.innerText === 'string' && el.innerText.trim()) ? el.innerText : (el.textContent || '');
    var textSnippet = rawText.replace(/\s+/g, ' ').trim();
    if (textSnippet.length > 240) textSnippet = textSnippet.slice(0, 240) + '...';

    var rawHtml = (el.outerHTML || '').replace(/\s+/g, ' ').trim();
    var outerHTMLSnippet = rawHtml.length > 800 ? (rawHtml.slice(0, 800) + '...') : rawHtml;

    return {
      pageUrl: String(window.location.href || ''),
      pageTitle: String(document.title || ''),
      selector: buildSelector(el),
      domPath: buildDomPath(el),
      tagName: (el.tagName || '').toLowerCase(),
      id: String(el.id || ''),
      className: getClassString(el),
      textSnippet: textSnippet,
      outerHTMLSnippet: outerHTMLSnippet,
      rect: {
        x: Math.round(rect.left * 100) / 100,
        y: Math.round(rect.top * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100
      },
      computedStyles: {
        color: cs ? String(cs.color || '') : '',
        backgroundColor: cs ? String(cs.backgroundColor || '') : '',
        fontSize: cs ? String(cs.fontSize || '') : '',
        fontWeight: cs ? String(cs.fontWeight || '') : '',
        display: cs ? String(cs.display || '') : '',
        padding: cs ? String(cs.padding || '') : '',
        borderRadius: cs ? String(cs.borderRadius || '') : ''
      },
      userNote: String(userNote || '').trim()
    };
  }

  function submitFrozen() {
    var target = state.frozenEl;
    if (!target) return;
    var note = state.textarea ? state.textarea.value : '';
    var payload = collectElementData(target, note);

    // Tear down overlay BEFORE notifying Swift so the cropped screenshot is completely clean
    setEnabled(false);

    requestAnimationFrame(function() {
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nativeBrowserInner) {
          window.webkit.messageHandlers.nativeBrowserInner.postMessage({
            type: 'elementPicked',
            element: payload
          });
        }
      } catch (_) {}
    });
  }

  function cancelInspect() {
    setEnabled(false);
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nativeBrowserInner) {
        window.webkit.messageHandlers.nativeBrowserInner.postMessage({
          type: 'inspectCancelled'
        });
      }
    } catch (_) {}
  }

  function pickElementAtPoint(x, y) {
    var el = document.elementFromPoint(x, y);
    if (!el || isOwnElement(el)) return null;
    return el;
  }

  function onMouseMove(ev) {
    if (!state.active || state.frozen) return;
    var el = pickElementAtPoint(ev.clientX, ev.clientY);
    if (!el) return;
    state.hoveredEl = el;
    updateHighlight(el);
  }

  function onPointerDown(ev) {
    if (!state.active) return;
    if (isEventInsidePopover(ev)) {
      state.draggingInPopover = true;
      return;
    }
    state.draggingInPopover = false;
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
  }

  function onPointerUp(ev) {
    if (!state.active) return;
    if (state.draggingInPopover || isEventInsidePopover(ev)) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();
  }

  function onClick(ev) {
    if (!state.active) return;
    if (state.draggingInPopover) {
      state.draggingInPopover = false;
      if (isEventInsidePopover(ev)) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      return;
    }
    if (isEventInsidePopover(ev)) return;

    ev.preventDefault();
    ev.stopPropagation();
    ev.stopImmediatePropagation();

    var target = pickElementAtPoint(ev.clientX, ev.clientY) || state.hoveredEl;
    if (target && !isOwnElement(target)) {
      freezeElement(target);
    }
  }

  function onKeyDown(ev) {
    if (!state.active) return;
    if (isEventInsidePopover(ev)) {
      ev.stopPropagation();
      var composing = !!(ev.isComposing || ev.keyCode === 229);
      if (composing) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        unfreeze();
        return;
      }
      var target = typeof ev.composedPath === 'function' ? ev.composedPath()[0] : ev.target;
      if (target === state.textarea && ev.key === 'Enter' && !ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        ev.preventDefault();
        submitFrozen();
      }
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      if (state.frozen) {
        unfreeze();
      } else {
        cancelInspect();
      }
    }
  }

  function onViewportChange() {
    if (!state.active) return;
    if (state.frozen && state.frozenEl && state.frozenEl.isConnected) {
      updateHighlight(state.frozenEl);
      positionPopover(state.frozenEl);
    } else if (state.hoveredEl && state.hoveredEl.isConnected) {
      updateHighlight(state.hoveredEl);
    }
  }

  function setEnabled(enabled) {
    var next = !!enabled;
    if (next) {
      ensureUI();
      if (!state.active) {
        state.prevHtmlCursor = document.documentElement.style.cursor || '';
        window.addEventListener('mousemove', onMouseMove, true);
        window.addEventListener('pointerdown', onPointerDown, true);
        window.addEventListener('mousedown', onPointerDown, true);
        window.addEventListener('pointerup', onPointerUp, true);
        window.addEventListener('mouseup', onPointerUp, true);
        window.addEventListener('click', onClick, true);
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('scroll', onViewportChange, true);
        window.addEventListener('resize', onViewportChange, true);
      }
      state.active = true;
      state.frozen = false;
      state.frozenEl = null;
      state.hoveredEl = null;
      state.draggingInPopover = false;
      document.documentElement.style.cursor = 'crosshair';
      if (state.host) state.host.style.display = 'block';
      if (state.hlBox) state.hlBox.style.display = 'none';
      if (state.badge) state.badge.style.display = 'none';
      if (state.popover) state.popover.style.display = 'none';
      if (state.hintBar) state.hintBar.style.display = 'block';
    } else {
      if (state.active) {
        window.removeEventListener('mousemove', onMouseMove, true);
        window.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('mousedown', onPointerDown, true);
        window.removeEventListener('pointerup', onPointerUp, true);
        window.removeEventListener('mouseup', onPointerUp, true);
        window.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('scroll', onViewportChange, true);
        window.removeEventListener('resize', onViewportChange, true);
        document.documentElement.style.cursor = state.prevHtmlCursor || '';
      }
      state.active = false;
      state.frozen = false;
      state.frozenEl = null;
      state.hoveredEl = null;
      state.draggingInPopover = false;
      if (state.hlBox) state.hlBox.style.display = 'none';
      if (state.badge) state.badge.style.display = 'none';
      if (state.hintBar) state.hintBar.style.display = 'none';
      if (state.popover) state.popover.style.display = 'none';
      if (state.host && state.host.parentNode) {
        state.host.parentNode.removeChild(state.host);
      }
    }
  }

  window.__workbenchNativeInspector = { setEnabled: setEnabled };
  setEnabled(!!enableFlag);
})(\#(enableLiteral));
"""#
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any] else { return }
        if message.name == mainBrowserHandlerName {
            guard message.webView === self.webView else {
                logNativeBrowser("blocked privileged \(mainBrowserHandlerName) message from non-main webView")
                return
            }
            handleNativeBrowserMessage(dict)
        } else if message.name == innerBrowserHandlerName {
            handleInnerBrowserMessage(dict, message: message)
        } else if message.name == nativeDesktopHandlerName {
            guard message.webView === self.webView else {
                logNativeBrowser("blocked privileged \(nativeDesktopHandlerName) message from non-main webView")
                return
            }
            handleNativeDesktopMessage(dict)
        }
    }

    // MARK: - Native Desktop (Quick Entry, Global Hotkey, Notifications, Dock Badge, Screen Capture)

    private var quickEntryEnabledDefaultsKey: String { "WorkbenchQuickEntryEnabled_\(appMode)" }
    private var quickEntryKeyCodeDefaultsKey: String { "WorkbenchQuickEntryKeyCode_\(appMode)" }
    private var quickEntryModifiersDefaultsKey: String { "WorkbenchQuickEntryModifiers_\(appMode)" }

    private func defaultQuickEntryHotkey() -> QuickEntryHotkeySpec {
        isDevMode ? .devDefault : .releaseDefault
    }

    private func loadQuickEntryHotkeyPreferences() {
        let defaults = UserDefaults.standard
        if defaults.object(forKey: quickEntryEnabledDefaultsKey) != nil {
            quickEntryEnabled = defaults.bool(forKey: quickEntryEnabledDefaultsKey)
        } else {
            quickEntryEnabled = true
        }
        let savedCode = defaults.integer(forKey: quickEntryKeyCodeDefaultsKey)
        let savedMods = defaults.integer(forKey: quickEntryModifiersDefaultsKey)
        if savedMods > 0 {
            quickEntryHotkey = QuickEntryHotkeySpec(keyCode: UInt32(savedCode), carbonModifiers: UInt32(savedMods))
        } else {
            quickEntryHotkey = defaultQuickEntryHotkey()
        }
    }

    private func saveQuickEntryHotkeyPreferences() {
        let defaults = UserDefaults.standard
        defaults.set(quickEntryEnabled, forKey: quickEntryEnabledDefaultsKey)
        defaults.set(Int(quickEntryHotkey.keyCode), forKey: quickEntryKeyCodeDefaultsKey)
        defaults.set(Int(quickEntryHotkey.carbonModifiers), forKey: quickEntryModifiersDefaultsKey)
    }

    private func refreshQuickEntryMenuState() {
        quickEntryMenuItem?.title = "快速发起对话（\(quickEntryEnabled ? quickEntryHotkey.displayString : "快捷键已关闭")）"
        quickEntryToggleHotkeyItem?.state = quickEntryEnabled ? .on : .off
        if let submenu = quickEntryHotkeySubmenu {
            for item in submenu.items where item.action == #selector(selectQuickEntryPreset(_:)) {
                let idx = item.tag
                if idx >= 0 && idx < QuickEntryHotkeySpec.presets.count {
                    item.state = (QuickEntryHotkeySpec.presets[idx].spec == quickEntryHotkey) ? .on : .off
                }
            }
        }
    }

    private func setupQuickEntryHotkey() {
        if hotKeyEventHandlerRef == nil {
            var eventType = EventTypeSpec(
                eventClass: OSType(kEventClassKeyboard),
                eventKind: UInt32(kEventHotKeyPressed)
            )
            let userData = UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque())
            let handler: EventHandlerUPP = { _, eventRef, userData in
                guard let userData = userData, let eventRef = eventRef else {
                    return OSStatus(eventNotHandledErr)
                }
                var hkId = EventHotKeyID()
                let status = GetEventParameter(
                    eventRef,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &hkId
                )
                guard status == noErr else { return status }
                let delegate = Unmanaged<BridgeAdminAppDelegate>.fromOpaque(userData).takeUnretainedValue()
                if hkId.signature == delegate.hotKeySignature && hkId.id == delegate.hotKeyIdValue {
                    DispatchQueue.main.async {
                        delegate.toggleQuickEntryPanel()
                    }
                    return noErr
                }
                return OSStatus(eventNotHandledErr)
            }
            let installStatus = InstallEventHandler(
                GetApplicationEventTarget(),
                handler,
                1,
                &eventType,
                userData,
                &hotKeyEventHandlerRef
            )
            if installStatus != noErr {
                logNativeBrowser("nativeDesktop InstallEventHandler failed: \(installStatus)")
            }
        }
        reregisterQuickEntryHotkey()
    }

    private func unregisterQuickEntryHotkey() {
        if let ref = hotKeyRef {
            UnregisterEventHotKey(ref)
            hotKeyRef = nil
        }
    }

    private func reregisterQuickEntryHotkey() {
        unregisterQuickEntryHotkey()
        refreshQuickEntryMenuState()
        guard quickEntryEnabled else { return }

        let hkId = EventHotKeyID(signature: hotKeySignature, id: hotKeyIdValue)
        var newRef: EventHotKeyRef?
        let status = RegisterEventHotKey(
            quickEntryHotkey.keyCode,
            quickEntryHotkey.carbonModifiers,
            hkId,
            GetApplicationEventTarget(),
            0,
            &newRef
        )
        if status == noErr {
            hotKeyRef = newRef
            logNativeBrowser("nativeDesktop registered global hotkey: \(quickEntryHotkey.displayString)")
        } else {
            logNativeBrowser("nativeDesktop failed to register hotkey \(quickEntryHotkey.displayString): OSStatus=\(status)")
        }
    }

    private func ensureFloatingApprovalController() -> FloatingApprovalController {
        if let existing = floatingApprovalController { return existing }
        let ctrl = FloatingApprovalController(
            baseURLProvider: { [weak self] in self?.adminBaseURL ?? "" },
            onOpenChat: { [weak self] chatId in
                guard let self else { return }
                self.floatingApprovalController?.hide()
                self.showMainWindow()
                self.dispatchNativeDesktopEvent(["type": "openChat", "chatId": chatId, "source": "floatingApproval"])
            }
        )
        ctrl.setAppearance(theme: currentWindowThemeMode)
        ctrl.setEnabled(floatingApprovalEnabled)
        floatingApprovalController = ctrl
        return ctrl
    }

    @objc private func toggleFloatingApprovalFromMenu() {
        floatingApprovalEnabled.toggle()
        UserDefaults.standard.set(floatingApprovalEnabled, forKey: floatingApprovalDefaultsKey)
        floatingApprovalMenuItem?.state = floatingApprovalEnabled ? .on : .off
        rescheduleAdaptivePollTimers()
        if floatingApprovalEnabled { pollFloatingApprovalInboxIfNeeded() } else { floatingApprovalController?.setEnabled(false) }
    }

    private func pollFloatingApprovalInboxIfNeeded() {
        guard floatingApprovalEnabled, !NSApp.isActive, window?.isKeyWindow != true else { floatingApprovalController?.hide(); return }
        guard !isScreenLocked, !isDisplayAsleep, !floatingApprovalFetchInFlight,
              let req = FloatingApprovalAPI.buildInboxRequest(baseURL: adminBaseURL) else { return }
        floatingApprovalFetchInFlight = true
        URLSession.shared.dataTask(with: req) { [weak self] data, response, err in
            DispatchQueue.main.async {
                guard let self else { return }
                self.floatingApprovalFetchInFlight = false
                guard self.floatingApprovalEnabled, !NSApp.isActive, self.window?.isKeyWindow != true else { self.floatingApprovalController?.hide(); return }
                guard err == nil, (200...299).contains((response as? HTTPURLResponse)?.statusCode ?? 0),
                      let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
                let actionable = FloatingApprovalAPI.parseActionableItems(fromInboxJSON: json)
                if actionable.isEmpty && self.floatingApprovalController == nil { return }
                let ctrl = self.ensureFloatingApprovalController()
                ctrl.setEnabled(true)
                ctrl.updateItems(actionable)
            }
        }.resume()
    }

    private func ensureQuickEntryController() -> QuickEntryWindowController {
        if let existing = quickEntryController {
            return existing
        }
        let ctrl = QuickEntryWindowController(
            isDevMode: isDevMode,
            initialTheme: currentWindowThemeMode,
            adminBaseURLProvider: { [weak self] in self?.adminBaseURL ?? "http://127.0.0.1:18765" },
            onOpenCreatedChat: { [weak self] chatId in
                guard let self = self else { return }
                self.showMainWindow()
                self.dispatchNativeDesktopEvent([
                    "type": "openChat",
                    "chatId": chatId,
                    "source": "quickEntry",
                ])
            },
            onRequestRegionCapture: { [weak self] completion in
                guard let self = self else {
                    completion(nil, "客户端不可用")
                    return
                }
                self.performInteractiveScreenCaptureAndUpload { result in
                    switch result {
                    case .success(let id, let name, let kind, let attachmentDict, _):
                        let att = QuickEntryAttachment(
                            id: id,
                            name: name,
                            kind: kind,
                            rawDict: attachmentDict
                        )
                        completion(att, nil)
                    case .cancelled:
                        completion(nil, "已取消截屏")
                    case .failure(let message):
                        completion(nil, message)
                    }
                }
            },
            onChatCreatedNotify: { [weak self] chatId in
                self?.dispatchNativeDesktopEvent([
                    "type": "quickEntryCreated",
                    "chatId": chatId,
                ])
            }
        )
        quickEntryController = ctrl
        return ctrl
    }

    private func toggleQuickEntryPanel(prefillText: String? = nil, workspaceId: String? = nil) {
        let ctrl = ensureQuickEntryController()
        ctrl.toggle(prefillText: prefillText, workspaceId: workspaceId)
    }

    @objc private func openQuickEntryFromMenu() {
        let ctrl = ensureQuickEntryController()
        ctrl.show()
    }

    @objc private func toggleQuickEntryHotkeyFromMenu() {
        quickEntryEnabled.toggle()
        saveQuickEntryHotkeyPreferences()
        reregisterQuickEntryHotkey()
    }

    @objc private func selectQuickEntryPreset(_ sender: NSMenuItem) {
        let idx = sender.tag
        guard idx >= 0 && idx < QuickEntryHotkeySpec.presets.count else { return }
        quickEntryHotkey = QuickEntryHotkeySpec.presets[idx].spec
        quickEntryEnabled = true
        saveQuickEntryHotkeyPreferences()
        reregisterQuickEntryHotkey()
    }

    @objc private func resetQuickEntryHotkeyDefault() {
        quickEntryHotkey = defaultQuickEntryHotkey()
        quickEntryEnabled = true
        saveQuickEntryHotkeyPreferences()
        reregisterQuickEntryHotkey()
    }

    @objc private func rebindQuickEntryHotkeyCustom() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "自定义全局快发快捷键"
        alert.informativeText = "当前快捷键：\(quickEntryHotkey.displayString)。请在下方输入框获得焦点时直接按下新组合键。"
        alert.addButton(withTitle: "保存")
        alert.addButton(withTitle: "取消")
        let captureView = HotkeyCaptureView(frame: NSRect(x: 0, y: 0, width: 320, height: 42))
        alert.accessoryView = captureView
        let resp = alert.runModal()
        if resp == .alertFirstButtonReturn, let spec = captureView.capturedSpec {
            quickEntryHotkey = spec
            quickEntryEnabled = true
            saveQuickEntryHotkeyPreferences()
            reregisterQuickEntryHotkey()
        }
    }

    private enum ScreenCaptureUploadResult {
        case success(id: String, name: String, kind: String, attachmentDict: [String: Any], dataBase64: String)
        case cancelled
        case failure(String)
    }

    private func performInteractiveScreenCaptureAndUpload(completion: @escaping (ScreenCaptureUploadResult) -> Void) {
        let tmpPath = (NSTemporaryDirectory() as NSString).appendingPathComponent("workbench-capture-\(UUID().uuidString).png")
        let baseUrlStr = adminBaseURL

        DispatchQueue.global(qos: .userInitiated).async {
            defer {
                try? FileManager.default.removeItem(atPath: tmpPath)
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
            proc.arguments = ["-i", "-x", tmpPath]
            do {
                try proc.run()
                proc.waitUntilExit()
            } catch {
                DispatchQueue.main.async {
                    completion(.failure("无法调用系统截屏：\(error.localizedDescription)"))
                }
                return
            }

            guard FileManager.default.fileExists(atPath: tmpPath),
                  let pngData = try? Data(contentsOf: URL(fileURLWithPath: tmpPath)),
                  !pngData.isEmpty else {
                DispatchQueue.main.async {
                    completion(.cancelled)
                }
                return
            }

            let base64 = pngData.base64EncodedString()
            let filename = "screenshot-\(Int(Date().timeIntervalSince1970)).png"
            guard let uploadUrl = URL(string: "\(baseUrlStr)/api/attachments"),
                  let reqBody = try? JSONSerialization.data(withJSONObject: [
                      "name": filename,
                      "mimeType": "image/png",
                      "dataBase64": base64,
                  ], options: []) else {
                DispatchQueue.main.async {
                    completion(.failure("截屏附件编码失败"))
                }
                return
            }

            var req = URLRequest(url: uploadUrl)
            req.httpMethod = "POST"
            req.timeoutInterval = 15.0
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = reqBody

            URLSession.shared.dataTask(with: req) { data, resp, err in
                let statusCode = (resp as? HTTPURLResponse)?.statusCode ?? 0
                if err == nil, statusCode >= 200, statusCode < 300,
                   let data = data,
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let attDict = json["attachment"] as? [String: Any],
                   let attId = attDict["id"] as? String {
                    let attName = (attDict["name"] as? String) ?? filename
                    let attKind = (attDict["kind"] as? String) ?? "image"
                    DispatchQueue.main.async {
                        completion(.success(id: attId, name: attName, kind: attKind, attachmentDict: attDict, dataBase64: base64))
                    }
                } else {
                    let serverErr = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["error"] as? String
                    let msg = serverErr ?? err?.localizedDescription ?? "附件上传失败 (HTTP \(statusCode))"
                    DispatchQueue.main.async {
                        completion(.failure(msg))
                    }
                }
            }.resume()
        }
    }

    private func describeUNAuthStatus(_ status: UNAuthorizationStatus) -> String {
        switch status {
        case .notDetermined: return "notDetermined"
        case .denied: return "denied"
        case .authorized: return "authorized"
        case .provisional: return "provisional"
        @unknown default: return "unknown(\(status.rawValue))"
        }
    }

    private func describeUNSetting(_ setting: UNNotificationSetting) -> String {
        switch setting {
        case .notSupported: return "notSupported"
        case .disabled: return "disabled"
        case .enabled: return "enabled"
        @unknown default: return "unknown(\(setting.rawValue))"
        }
    }

    private func describeUNAlertStyle(_ style: UNAlertStyle) -> String {
        switch style {
        case .none: return "none"
        case .banner: return "banner"
        case .alert: return "alert"
        @unknown default: return "unknown(\(style.rawValue))"
        }
    }

    @discardableResult
    private func updateCachedNotificationSettings(_ settings: UNNotificationSettings) -> String {
        let auth = describeUNAuthStatus(settings.authorizationStatus)
        let alertSetting = describeUNSetting(settings.alertSetting)
        let alertStyle = describeUNAlertStyle(settings.alertStyle)
        let soundSetting = describeUNSetting(settings.soundSetting)
        let centerSetting = describeUNSetting(settings.notificationCenterSetting)
        userNotificationsAuthStatus = auth
        userNotificationsAlertSetting = alertSetting
        userNotificationsAlertStyle = alertStyle
        userNotificationsSoundSetting = soundSetting
        userNotificationsCenterSetting = centerSetting
        switch settings.authorizationStatus {
        case .authorized, .provisional:
            userNotificationsAuthorized = true
        default:
            userNotificationsAuthorized = false
        }
        return "authorizationStatus=\(auth) alertSetting=\(alertSetting) alertStyle=\(alertStyle) soundSetting=\(soundSetting) notificationCenterSetting=\(centerSetting)"
    }

    private func setupNotifications() {
        // UNUserNotificationCenter.current() raises an ObjC exception when executed outside a .app bundle
        let bundleId = Bundle.main.bundleIdentifier ?? ""
        let isAppBundle = Bundle.main.bundleURL.pathExtension.lowercased() == "app"
        guard isAppBundle, !bundleId.isEmpty else {
            userNotificationsReady = false
            userNotificationsAuthorized = false
            userNotificationsAuthStatus = "unavailable"
            logNativeBrowser("nativeDesktop UNUserNotificationCenter unavailable at setup (isAppBundle=\(isAppBundle) bundleId=\(bundleId))")
            return
        }

        let center = UNUserNotificationCenter.current()
        center.delegate = self
        userNotificationsReady = true
        center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] granted, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.userNotificationsAuthorized = granted && (err == nil)
                let errDesc = err?.localizedDescription ?? "none"
                center.getNotificationSettings { [weak self] settings in
                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        let summary = self.updateCachedNotificationSettings(settings)
                        self.logNativeBrowser("nativeDesktop setupNotifications bundleId=\(bundleId) granted=\(granted) err=\(errDesc) \(summary)")
                        if !granted && err != nil {
                            self.logNativeBrowser("nativeDesktop UNUserNotificationCenter auth unavailable: \(errDesc)")
                        } else if !granted {
                            self.logNativeBrowser("nativeDesktop UNUserNotificationCenter permission not granted; enable notifications for \(self.appDisplayName) in System Settings > Notifications")
                        } else if settings.alertStyle == .none || settings.alertSetting == .disabled {
                            self.logNativeBrowser("nativeDesktop WARNING: notification banners suppressed for \(self.appDisplayName) (\(summary)); check System Settings > Notifications")
                        }
                    }
                }
            }
        }
    }

    private func shouldAcceptNativeNotification(dedupKey: String, source: String = "unknown") -> Bool {
        let key = dedupKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !key.isEmpty else { return true }
        let now = ProcessInfo.processInfo.systemUptime
        if let prevTs = recentNativeNotificationIds[key], now - prevTs <= recentNativeNotificationDedupTTL {
            logNativeBrowser("nativeDesktop ignored duplicate notification source=\(source) id=\(key)")
            return false
        }
        if recentNativeNotificationIds.count >= recentNativeNotificationMaxEntries {
            let cutoff = now - recentNativeNotificationDedupTTL
            recentNativeNotificationIds = recentNativeNotificationIds.filter { $0.value >= cutoff }
            if recentNativeNotificationIds.count >= recentNativeNotificationMaxEntries {
                let overflow = recentNativeNotificationIds.count - (recentNativeNotificationMaxEntries / 2)
                let oldestKeys = recentNativeNotificationIds
                    .sorted { $0.value < $1.value }
                    .prefix(max(1, overflow))
                    .map { $0.key }
                for k in oldestKeys {
                    recentNativeNotificationIds.removeValue(forKey: k)
                }
            }
        }
        recentNativeNotificationIds[key] = now
        return true
    }

    private func postUNNotification(
        center: UNUserNotificationCenter,
        title: String,
        subtitle: String,
        body: String,
        chatId: String,
        itemId: String,
        source: String = "unknown"
    ) {
        let content = UNMutableNotificationContent()
        content.title = title
        if !subtitle.isEmpty {
            content.subtitle = subtitle
        }
        content.body = body.isEmpty ? title : body
        content.sound = .default
        content.userInfo = [
            "chatId": chatId,
            "itemId": itemId,
            "source": source,
        ]
        let reqId = itemId.isEmpty ? "workbench-notif-\(UUID().uuidString)" : "workbench-notif-\(itemId)"
        let request = UNNotificationRequest(identifier: reqId, content: content, trigger: nil)
        center.add(request) { [weak self] err in
            DispatchQueue.main.async {
                if let err = err {
                    self?.logNativeBrowser("nativeDesktop UNNotification center.add FAILED source=\(source) reqId=\(reqId) chatId=\(chatId) itemId=\(itemId) err=\(err.localizedDescription)")
                } else {
                    self?.logNativeBrowser("nativeDesktop UNNotification center.add OK source=\(source) reqId=\(reqId) chatId=\(chatId) itemId=\(itemId)")
                }
            }
        }
    }

    private func deliverNativeNotification(
        title: String,
        subtitle: String,
        body: String,
        chatId: String,
        itemId: String,
        source: String = "wk_bridge"
    ) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.deliverNativeNotification(
                    title: title,
                    subtitle: subtitle,
                    body: body,
                    chatId: chatId,
                    itemId: itemId,
                    source: source
                )
            }
            return
        }

        let safeTitle = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? appDisplayName : title.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeSubtitle = subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeChatId = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
        let safeItemId = itemId.trimmingCharacters(in: .whitespacesAndNewlines)

        guard shouldAcceptNativeNotification(dedupKey: safeItemId, source: source) else { return }

        let bundleId = Bundle.main.bundleIdentifier ?? ""
        let isAppBundle = Bundle.main.bundleURL.pathExtension.lowercased() == "app"
        guard isAppBundle, !bundleId.isEmpty else {
            userNotificationsReady = false
            userNotificationsAuthorized = false
            userNotificationsAuthStatus = "unavailable"
            logNativeBrowser("nativeDesktop UNUserNotificationCenter unavailable (not a .app bundle with bundleIdentifier); dropping notification source=\(source) itemId=\(safeItemId) chatId=\(safeChatId)")
            return
        }

        let center = UNUserNotificationCenter.current()
        if !userNotificationsReady {
            center.delegate = self
            userNotificationsReady = true
        }
        center.getNotificationSettings { [weak self] settings in
            DispatchQueue.main.async {
                guard let self = self else { return }
                let summary = self.updateCachedNotificationSettings(settings)
                switch settings.authorizationStatus {
                case .authorized, .provisional:
                    self.logNativeBrowser("nativeDesktop deliverNotification source=\(source) itemId=\(safeItemId) chatId=\(safeChatId) \(summary)")
                    self.postUNNotification(
                        center: center,
                        title: safeTitle,
                        subtitle: safeSubtitle,
                        body: safeBody,
                        chatId: safeChatId,
                        itemId: safeItemId,
                        source: source
                    )
                case .notDetermined:
                    self.logNativeBrowser("nativeDesktop deliverNotification requesting auth source=\(source) itemId=\(safeItemId) chatId=\(safeChatId) \(summary)")
                    center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] granted, err in
                        DispatchQueue.main.async {
                            guard let self = self else { return }
                            let ok = granted && (err == nil)
                            self.userNotificationsAuthorized = ok
                            if ok {
                                center.getNotificationSettings { [weak self] updated in
                                    DispatchQueue.main.async {
                                        guard let self = self else { return }
                                        let updatedSummary = self.updateCachedNotificationSettings(updated)
                                        self.logNativeBrowser("nativeDesktop auth granted source=\(source) itemId=\(safeItemId) chatId=\(safeChatId) \(updatedSummary)")
                                        self.postUNNotification(
                                            center: center,
                                            title: safeTitle,
                                            subtitle: safeSubtitle,
                                            body: safeBody,
                                            chatId: safeChatId,
                                            itemId: safeItemId,
                                            source: source
                                        )
                                    }
                                }
                            } else {
                                let reason = err?.localizedDescription ?? "permission not granted"
                                self.logNativeBrowser("nativeDesktop notification skipped source=\(source) itemId=\(safeItemId) chatId=\(safeChatId) (\(reason)); enable notifications for \(self.appDisplayName) in System Settings > Notifications")
                            }
                        }
                    }
                case .denied:
                    self.logNativeBrowser("nativeDesktop notification denied source=\(source) itemId=\(safeItemId) chatId=\(safeChatId) \(summary); enable notifications for \(self.appDisplayName) in System Settings > Notifications")
                @unknown default:
                    self.logNativeBrowser("nativeDesktop notification skipped source=\(source) itemId=\(safeItemId) chatId=\(safeChatId) (\(summary))")
                }
            }
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let reqId = notification.request.identifier
        let info = notification.request.content.userInfo
        let chatId = (info["chatId"] as? String) ?? ""
        let itemId = (info["itemId"] as? String) ?? ""
        let source = (info["source"] as? String) ?? "unknown"
        logNativeBrowser("nativeDesktop UNNotification willPresent reqId=\(reqId) source=\(source) chatId=\(chatId) itemId=\(itemId) options=[banner,list,sound,badge] isAppActive=\(NSApp.isActive)")
        completionHandler([.banner, .list, .sound, .badge])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let reqId = response.notification.request.identifier
        let info = response.notification.request.content.userInfo
        let chatId = (info["chatId"] as? String) ?? ""
        let itemId = (info["itemId"] as? String) ?? ""
        let source = (info["source"] as? String) ?? "unknown"
        let actionId = response.actionIdentifier
        logNativeBrowser("nativeDesktop UNNotification didReceive reqId=\(reqId) source=\(source) chatId=\(chatId) itemId=\(itemId) actionId=\(actionId)")
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                completionHandler()
                return
            }
            let didReload = self.showMainWindowAndReportReload()
            let eventPayload: [String: Any] = [
                "type": "notificationClicked",
                "chatId": chatId,
                "itemId": itemId,
                "actionId": actionId,
            ]
            let loadedUrl = self.webView?.url?.absoluteString ?? ""
            let isMainWebViewReady =
                (self.webView != nil) &&
                !(self.webView?.isLoading ?? true) &&
                !loadedUrl.isEmpty &&
                loadedUrl != "about:blank"
            if didReload || !isMainWebViewReady {
                self.pendingNotificationClickEvent = eventPayload
                self.logNativeBrowser("nativeDesktop deferred notificationClicked until main webView didFinish (didReload=\(didReload), chatId=\(chatId))")
            } else {
                self.dispatchNativeDesktopEvent(eventPayload)
            }
            completionHandler()
        }
    }

    private func updateBadgeCount(_ rawCount: Int) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.updateBadgeCount(rawCount)
            }
            return
        }
        let clamped = max(0, rawCount)
        unreadBadgeCount = clamped
        NSApp.dockTile.badgeLabel = clamped > 0 ? (clamped > 99 ? "99+" : "\(clamped)") : nil
        NSApp.dockTile.display()
        updateStatusIcon(
            symbolName: lastStatusSymbolName,
            tooltip: lastStatusTooltip.isEmpty ? "\(appDisplayName) (:\(adminPort))" : lastStatusTooltip
        )
    }

    private func intValue(_ raw: Any?) -> Int? {
        if let i = raw as? Int { return i }
        if let n = raw as? NSNumber { return n.intValue }
        if let d = raw as? Double, d.isFinite { return Int(d) }
        if let s = raw as? String, let i = Int(s.trimmingCharacters(in: .whitespacesAndNewlines)) { return i }
        return nil
    }

    private func handleNativeDesktopMessage(_ dict: [String: Any]) {
        let rawCmd = (dict["type"] as? String) ?? (dict["action"] as? String) ?? ""
        let cmd = rawCmd.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cmd.isEmpty else { return }

        switch cmd {
        case "setBadgeCount":
            let count = intValue(dict["count"]) ?? 0
            updateBadgeCount(count)

        case "notify":
            let title = (dict["title"] as? String) ?? appDisplayName
            let subtitle = (dict["subtitle"] as? String) ?? ""
            let body = (dict["body"] as? String) ?? ""
            let chatId = ((dict["chatId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawItemId = ((dict["itemId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawId = ((dict["id"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let itemId = !rawItemId.isEmpty ? rawItemId : rawId
            deliverNativeNotification(title: title, subtitle: subtitle, body: body, chatId: chatId, itemId: itemId, source: "wk_bridge")

        case "openQuickEntry":
            let prefill = dict["text"] as? String
            let workspaceId = dict["workspaceId"] as? String
            let ctrl = ensureQuickEntryController()
            ctrl.show(prefillText: prefill, workspaceId: workspaceId)

        case "closeQuickEntry":
            quickEntryController?.hide()

        case "captureScreen":
            let requestId = (dict["requestId"] as? String) ?? ""
            let includeBase64 = boolValue(dict["includeBase64"])
            performInteractiveScreenCaptureAndUpload { [weak self] result in
                guard let self = self else { return }
                switch result {
                case .success(_, _, _, let attachmentDict, let dataBase64):
                    var ev: [String: Any] = [
                        "type": "screenCaptured",
                        "requestId": requestId,
                        "ok": true,
                        "cancelled": false,
                        "attachment": attachmentDict,
                    ]
                    if includeBase64 {
                        ev["dataBase64"] = dataBase64
                    }
                    self.dispatchNativeDesktopEvent(ev)
                case .cancelled:
                    self.dispatchNativeDesktopEvent([
                        "type": "screenCaptured",
                        "requestId": requestId,
                        "ok": false,
                        "cancelled": true,
                        "error": "已取消截屏",
                    ])
                case .failure(let message):
                    self.dispatchNativeDesktopEvent([
                        "type": "screenCaptured",
                        "requestId": requestId,
                        "ok": false,
                        "cancelled": false,
                        "error": message,
                    ])
                }
            }

        case "voiceStart":
            let sessionId = ((dict["sessionId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let lang = ((dict["lang"] as? String) ?? "zh-CN").trimmingCharacters(in: .whitespacesAndNewlines)
            let interimResults = dict["interimResults"] == nil ? true : boolValue(dict["interimResults"])
            let ctrl = ensureVoiceDictationController()
            ctrl.start(
                sessionId: sessionId.isEmpty ? UUID().uuidString : sessionId,
                lang: lang.isEmpty ? "zh-CN" : lang,
                interimResults: interimResults
            )

        case "voiceStop":
            let sessionId = ((dict["sessionId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            voiceDictationController?.stop(sessionId: sessionId.isEmpty ? nil : sessionId, emitEnd: true)

        case "revealInFinder":
            let rawPath = (dict["path"] as? String) ?? ""
            let action = NativeRevealPathPolicy.resolveAction(
                rawPath: rawPath,
                allowedRootDirectory: downloadsDirectoryURL()
            )
            switch action {
            case .activateSelecting(let targetURL):
                NSWorkspace.shared.activateFileViewerSelecting([targetURL])
            case .selectRootedDirectory(let parentURL):
                NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: parentURL.path)
            case .reject:
                logNativeBrowser("blocked revealInFinder outside Downloads or invalid package target")
            }

        case "printPage":
            printWebView(webView)

        case "getDesktopState":
            let emitState: () -> Void = { [weak self] in
                guard let self = self else { return }
                self.dispatchNativeDesktopEvent([
                    "type": "desktopState",
                    "mode": self.appMode,
                    "badgeCount": self.unreadBadgeCount,
                    "quickEntryEnabled": self.quickEntryEnabled,
                    "quickEntryShortcut": self.quickEntryHotkey.displayString,
                    "notificationsAuthorized": self.userNotificationsAuthorized,
                    "notificationAuthStatus": self.userNotificationsAuthStatus,
                    "notificationAlertSetting": self.userNotificationsAlertSetting,
                    "notificationAlertStyle": self.userNotificationsAlertStyle,
                    "notificationSoundSetting": self.userNotificationsSoundSetting,
                    "notificationCenterSetting": self.userNotificationsCenterSetting,
                    "nativeVoiceSupported": true,
                ])
            }
            let bundleId = Bundle.main.bundleIdentifier ?? ""
            let isAppBundle = Bundle.main.bundleURL.pathExtension.lowercased() == "app"
            if isAppBundle, !bundleId.isEmpty {
                UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
                    DispatchQueue.main.async {
                        self?.updateCachedNotificationSettings(settings)
                        emitState()
                    }
                }
            } else {
                userNotificationsAuthStatus = "unavailable"
                emitState()
            }

        default:
            break
        }
    }

    private func ensureVoiceDictationController() -> NativeVoiceDictationController {
        if let existing = voiceDictationController {
            return existing
        }
        let ctrl = NativeVoiceDictationController(
            appDisplayName: appDisplayName,
            emitEvent: { [weak self] payload in
                self?.dispatchNativeDesktopEvent(payload)
            },
            log: { [weak self] msg in
                self?.logNativeBrowser(msg)
            }
        )
        voiceDictationController = ctrl
        return ctrl
    }

    private func dispatchNativeDesktopEvent(_ payload: [String: Any]) {
        guard let wv = webView else { return }
        let safePayload = sanitizeForJSON(payload)
        guard JSONSerialization.isValidJSONObject(safePayload),
              let data = try? JSONSerialization.data(withJSONObject: safePayload, options: []),
              var jsonString = String(data: data, encoding: .utf8) else {
            return
        }
        jsonString = jsonString
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        let js = """
        (function(ev) {
          try {
            if (typeof window.__WORKBENCH_ON_NATIVE_DESKTOP_EVENT__ === 'function') {
              window.__WORKBENCH_ON_NATIVE_DESKTOP_EVENT__(ev);
            }
          } catch (e) {}
          try {
            window.dispatchEvent(new CustomEvent('workbench-native-desktop-event', { detail: ev }));
          } catch (e) {}
        })(\(jsonString));
        """
        if Thread.isMainThread {
            wv.evaluateJavaScript(js, completionHandler: nil)
        } else {
            DispatchQueue.main.async {
                wv.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    private func logNativeBrowser(_ message: String) {
        let ts = logDateFormatter.string(from: Date())
        let line = "\(ts) [native-browser] \(message)\n"
        fputs(line, stderr)
        fflush(stderr)
        NSLog("[native-browser] %@", message)
        let currentStateDir = stateDir
        if !FileManager.default.fileExists(atPath: currentStateDir) {
            try? FileManager.default.createDirectory(atPath: currentStateDir, withIntermediateDirectories: true)
        }
        let bootLogPath = (currentStateDir as NSString).appendingPathComponent("desktop-boot.log")
        if let data = line.data(using: .utf8) {
            let logFd = open(bootLogPath, O_WRONLY | O_CREAT | O_APPEND, 0o644)
            if logFd >= 0 {
                let fh = FileHandle(fileDescriptor: logFd, closeOnDealloc: true)
                try? fh.write(contentsOf: data)
            }
        }
    }

    private func isAllowedInWebViewScheme(_ scheme: String) -> Bool {
        switch scheme {
        case "http", "https", "about", "blob", "data":
            return true
        default:
            return false
        }
    }

    private func isBlockedDangerousScheme(_ scheme: String) -> Bool {
        switch scheme {
        case "javascript", "vbscript", "file":
            return true
        default:
            return false
        }
    }

    private func safeLogTarget(for url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? "unknown"
        if let host = url.host, !host.isEmpty {
            return "\(scheme)://\(host)"
        }
        return "\(scheme):"
    }

    private func stripOuterASN1Sequence(_ data: Data) -> Data {
        guard data.count >= 2, data[data.startIndex] == 0x30 else { return data }
        let lenByte = data[data.startIndex + 1]
        if lenByte < 0x80 {
            let len = Int(lenByte)
            let headerLen = 2
            if data.count == headerLen + len {
                return data.subdata(in: (data.startIndex + headerLen)..<data.endIndex)
            }
        } else {
            let numLenBytes = Int(lenByte & 0x7F)
            guard numLenBytes > 0, numLenBytes <= 4, data.count >= 2 + numLenBytes else { return data }
            var len = 0
            for i in 0..<numLenBytes {
                len = (len << 8) | Int(data[data.startIndex + 2 + i])
            }
            let headerLen = 2 + numLenBytes
            if data.count == headerLen + len {
                return data.subdata(in: (data.startIndex + headerLen)..<data.endIndex)
            }
        }
        return data
    }

    private func certificateValidityDates(_ cert: SecCertificate) -> (notBefore: Date?, notAfter: Date?) {
        let keys = [kSecOIDX509V1ValidityNotBefore, kSecOIDX509V1ValidityNotAfter] as CFArray
        guard let values = SecCertificateCopyValues(cert, keys, nil) as? [String: Any] else {
            return (nil, nil)
        }
        func extractDate(_ oid: CFString) -> Date? {
            guard let entry = values[oid as String] as? [String: Any],
                  let raw = entry[kSecPropertyKeyValue as String] else {
                return nil
            }
            if let d = raw as? Date { return d }
            if let num = raw as? NSNumber {
                return Date(timeIntervalSinceReferenceDate: num.doubleValue)
            }
            return nil
        }
        return (extractDate(kSecOIDX509V1ValidityNotBefore), extractDate(kSecOIDX509V1ValidityNotAfter))
    }

    private func selectBestIdentity(from identities: [SecIdentity]) -> SecIdentity? {
        guard !identities.isEmpty else { return nil }
        if identities.count == 1 { return identities[0] }
        let now = Date()
        var bestValid: (identity: SecIdentity, notAfter: Date)?
        var bestFallback: (identity: SecIdentity, notAfter: Date)?

        for identity in identities {
            var certRef: SecCertificate?
            guard SecIdentityCopyCertificate(identity, &certRef) == errSecSuccess, let cert = certRef else {
                continue
            }
            let (notBefore, notAfter) = certificateValidityDates(cert)
            let expiry = notAfter ?? Date.distantPast
            let started = notBefore.map { $0 <= now } ?? true
            let unexpired = notAfter.map { $0 > now } ?? true

            if started && unexpired {
                if bestValid == nil || expiry > bestValid!.notAfter {
                    bestValid = (identity, expiry)
                }
            } else {
                if bestFallback == nil || expiry > bestFallback!.notAfter {
                    bestFallback = (identity, expiry)
                }
            }
        }
        return bestValid?.identity ?? bestFallback?.identity ?? identities[0]
    }

    private func extractIdentities(from result: CFTypeRef?) -> [SecIdentity] {
        guard let raw = result else { return [] }
        if CFGetTypeID(raw) == SecIdentityGetTypeID() {
            return [raw as! SecIdentity]
        }
        guard let arr = raw as? [AnyObject] else { return [] }
        var out: [SecIdentity] = []
        out.reserveCapacity(arr.count)
        for item in arr {
            if CFGetTypeID(item) == SecIdentityGetTypeID() {
                out.append(item as! SecIdentity)
            }
        }
        return out
    }

    private func findClientIdentity(host: String, port: Int, distinguishedNames: [Data]?) -> (identity: SecIdentity, certificates: [SecCertificate])? {
        let validIssuersCF = (distinguishedNames?.isEmpty == false) ? (distinguishedNames! as CFArray) : nil

        // 1. Check macOS Keychain explicit identity preference for this host/URI first
        var prefNames: [String] = []
        if port > 0 && port != 443 {
            prefNames.append("https://\(host):\(port)")
        }
        prefNames.append("https://\(host)")
        prefNames.append(host)
        for prefName in prefNames {
            if let preferred = SecIdentityCopyPreferred(prefName as CFString, nil, validIssuersCF) {
                var certRef: SecCertificate?
                if SecIdentityCopyCertificate(preferred, &certRef) == errSecSuccess, let cert = certRef {
                    return (preferred, [cert])
                }
                return (preferred, [])
            }
        }

        // Without issuer DNs and without an explicit preference, do not blindly expose an unrelated Keychain identity
        guard let dns = distinguishedNames, !dns.isEmpty else {
            return nil
        }

        // 2. Ask Security framework directly via kSecMatchIssuers (matches full chain & normalized X.500 DNs)
        let issuerQuery: [String: Any] = [
            kSecClass as String: kSecClassIdentity,
            kSecMatchIssuers as String: dns,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecReturnRef as String: true,
        ]
        var issuerResult: CFTypeRef?
        let issuerStatus = SecItemCopyMatching(issuerQuery as CFDictionary, &issuerResult)
        if issuerStatus == errSecSuccess {
            let matched = extractIdentities(from: issuerResult)
            if let best = selectBestIdentity(from: matched) {
                var certRef: SecCertificate?
                if SecIdentityCopyCertificate(best, &certRef) == errSecSuccess, let cert = certRef {
                    return (best, [cert])
                }
                return (best, [])
            }
        }

        // 3. Fallback: scan all Keychain identities and compare normalized issuer / raw DER bytes
        let allQuery: [String: Any] = [
            kSecClass as String: kSecClassIdentity,
            kSecMatchLimit as String: kSecMatchLimitAll,
            kSecReturnRef as String: true,
        ]
        var allResult: CFTypeRef?
        let allStatus = SecItemCopyMatching(allQuery as CFDictionary, &allResult)
        guard allStatus == errSecSuccess else {
            return nil
        }
        let allIdentities = extractIdentities(from: allResult)
        guard !allIdentities.isEmpty else {
            return nil
        }

        let strippedDNs = dns.map { stripOuterASN1Sequence($0) }
        var matched: [SecIdentity] = []
        for identity in allIdentities {
            var certRef: SecCertificate?
            guard SecIdentityCopyCertificate(identity, &certRef) == errSecSuccess, let cert = certRef else {
                continue
            }
            let normalizedIssuer = SecCertificateCopyNormalizedIssuerSequence(cert) as Data?
            let strippedIssuer = normalizedIssuer.map { stripOuterASN1Sequence($0) }
            let certData = SecCertificateCopyData(cert) as Data

            var isMatch = false
            for (idx, dn) in dns.enumerated() {
                if let issuer = normalizedIssuer, issuer == dn {
                    isMatch = true
                    break
                }
                if let sIssuer = strippedIssuer, sIssuer == strippedDNs[idx] {
                    isMatch = true
                    break
                }
                if !dn.isEmpty && certData.range(of: dn) != nil {
                    isMatch = true
                    break
                }
            }
            if isMatch {
                matched.append(identity)
            }
        }

        guard let best = selectBestIdentity(from: matched) else {
            return nil
        }
        var certRef: SecCertificate?
        if SecIdentityCopyCertificate(best, &certRef) == errSecSuccess, let cert = certRef {
            return (best, [cert])
        }
        return (best, [])
    }

    // MARK: - WebView Visibility, Popup Windows, Downloads & Printing Helpers

    private func isSilentBackgroundWebView(_ webView: WKWebView) -> Bool {
        if let slot = automationSlot(for: webView) {
            guard let bgWV = slot.webView as? BackgroundAutomationWebView else {
                return true
            }
            return NativeBackgroundSilencePolicy.shouldStaySilent(
                isInteractiveVisible: bgWV.isInteractiveVisible,
                isHidden: bgWV.isHidden,
                passThroughMouseEvents: bgWV.passThroughMouseEvents,
                hasInFlightAutomationCommand: !slot.activeAutomationCommandIds.isEmpty,
                lastUserInteractionUptime: bgWV.lastUserInteractionUptime,
                nowUptime: ProcessInfo.processInfo.systemUptime
            )
        }
        if webView is BackgroundAutomationWebView {
            return true
        }
        return false
    }

    private func popupEntry(for webView: WKWebView) -> BrowserPopupEntry? {
        for entry in popupWindows.values where entry.webView === webView {
            return entry
        }
        return nil
    }

    private func popupEntry(for window: NSWindow) -> BrowserPopupEntry? {
        for entry in popupWindows.values where entry.window === window {
            return entry
        }
        return nil
    }

    private func hostWindow(for webView: WKWebView) -> NSWindow? {
        if let win = webView.window {
            return win
        }
        if let popup = popupEntry(for: webView) {
            return popup.window
        }
        if webView === self.webView || anySlot(for: webView) != nil {
            return self.window
        }
        return nil
    }

    private func webViewSourceKind(_ webView: WKWebView) -> String {
        if webView === self.webView {
            return "main"
        }
        if popupEntry(for: webView) != nil {
            return "popup"
        }
        if anySlot(for: webView) != nil {
            return "browser"
        }
        return "other"
    }

    private func dialogTitle(for webView: WKWebView, frame: WKFrameInfo, fallback: String) -> String {
        if webView === self.webView {
            return fallback
        }
        let host = frame.securityOrigin.host.trimmingCharacters(in: .whitespacesAndNewlines)
        if !host.isEmpty {
            return host
        }
        if let urlHost = webView.url?.host, !urlHost.isEmpty {
            return urlHost
        }
        return fallback
    }

    private func presentAlert(
        _ alert: NSAlert,
        for webView: WKWebView,
        initialFocusView: NSView? = nil,
        completion: @escaping (NSApplication.ModalResponse) -> Void
    ) {
        var didComplete = false
        let finish: (NSApplication.ModalResponse) -> Void = { response in
            guard !didComplete else { return }
            didComplete = true
            completion(response)
        }

        NSApp.activate(ignoringOtherApps: true)
        if let focusView = initialFocusView {
            alert.layout()
            alert.window.initialFirstResponder = focusView
        }

        if let hostWin = hostWindow(for: webView),
           hostWin.isVisible,
           !hostWin.isMiniaturized {
            hostWin.makeKeyAndOrderFront(nil)
            alert.beginSheetModal(for: hostWin) { response in
                finish(response)
            }
            if let focusView = initialFocusView {
                DispatchQueue.main.async {
                    alert.window.makeFirstResponder(focusView)
                    if let field = focusView as? NSTextField {
                        field.selectText(nil)
                    }
                }
            }
            return
        }

        if let focusView = initialFocusView {
            DispatchQueue.main.async {
                alert.window.makeFirstResponder(focusView)
                if let field = focusView as? NSTextField {
                    field.selectText(nil)
                }
            }
        }
        let response = alert.runModal()
        finish(response)
    }

    private func openBrowserPopupWindow(
        configuration: WKWebViewConfiguration,
        openerWebView: WKWebView,
        navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures,
        hiddenForDownload: Bool = false
    ) -> WKWebView {
        let parentWin = hostWindow(for: openerWebView) ?? self.window
        let targetScreen = parentWin?.screen ?? NSScreen.main ?? NSScreen.screens.first
        let visibleFrame = targetScreen?.visibleFrame ?? NSRect(x: 80, y: 80, width: 1280, height: 800)

        let defaultW: CGFloat = 960
        let defaultH: CGFloat = 720
        let requestedW = windowFeatures.width.map { CGFloat($0.doubleValue) } ?? defaultW
        let requestedH = windowFeatures.height.map { CGFloat($0.doubleValue) } ?? defaultH
        let maxW = max(480, floor(visibleFrame.width * 0.92))
        let maxH = max(360, floor(visibleFrame.height * 0.92))
        let width = min(max(requestedW.isFinite && requestedW > 0 ? requestedW : defaultW, 360), maxW)
        let height = min(max(requestedH.isFinite && requestedH > 0 ? requestedH : defaultH, 280), maxH)

        var originX: CGFloat
        var originY: CGFloat
        if let featX = windowFeatures.x, let featY = windowFeatures.y,
           featX.doubleValue.isFinite, featY.doubleValue.isFinite {
            let webX = CGFloat(featX.doubleValue)
            let webY = CGFloat(featY.doubleValue)
            originX = visibleFrame.minX + webX
            originY = visibleFrame.maxY - webY - height
        } else {
            let anchorFrame = parentWin?.frame ?? visibleFrame
            let cascadeOffset = CGFloat((popupWindows.count % 6) * 26)
            originX = anchorFrame.midX - (width / 2.0) + cascadeOffset
            originY = anchorFrame.midY - (height / 2.0) - cascadeOffset
        }
        originX = min(max(originX, visibleFrame.minX), max(visibleFrame.minX, visibleFrame.maxX - width))
        originY = min(max(originY, visibleFrame.minY), max(visibleFrame.minY, visibleFrame.maxY - height))

        let contentRect = NSRect(x: originX, y: originY, width: width, height: height)
        let popupWin = NSWindow(
            contentRect: contentRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        popupWin.minSize = NSSize(width: 360, height: 280)
        popupWin.isReleasedWhenClosed = false
        popupWin.delegate = self
        popupWin.appearance = resolvedNSAppearance(for: currentWindowThemeMode)
        if let initialHost = navigationAction.request.url?.host, !initialHost.isEmpty {
            popupWin.title = initialHost
        } else {
            popupWin.title = "\(appDisplayName) — 弹出窗口"
        }

        // Must initialize popup WKWebView with WebKit's provided configuration to preserve window.opener and session state.
        // Do NOT re-register script message handlers on configuration.userContentController (it is inherited from the opener).
        let popupWV = WKWebView(frame: NSRect(origin: .zero, size: contentRect.size), configuration: configuration)
        popupWV.autoresizingMask = [.width, .height]
        popupWV.uiDelegate = self
        popupWV.navigationDelegate = self
        popupWin.contentView = popupWV

        let parentChatId: String
        if let slot = anySlot(for: openerWebView) {
            parentChatId = slot.chatId
        } else if let parentPopup = popupEntry(for: openerWebView) {
            parentChatId = parentPopup.parentChatId
        } else {
            parentChatId = activeChatId
        }

        let entry = BrowserPopupEntry(
            window: popupWin,
            webView: popupWV,
            openerWebView: openerWebView,
            parentChatId: parentChatId,
            isMainAppOpener: openerWebView === self.webView,
            isHiddenDownloadPopup: hiddenForDownload
        )

        let updatePopupTitle: () -> Void = { [weak entry] in
            guard let entry = entry, !entry.isClosing else { return }
            let rawTitle = (entry.webView.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !rawTitle.isEmpty {
                entry.window.title = rawTitle
            } else if let host = entry.webView.url?.host, !host.isEmpty {
                entry.window.title = host
            } else if let urlStr = entry.webView.url?.absoluteString, !urlStr.isEmpty, urlStr != "about:blank" {
                entry.window.title = urlStr
            }
        }
        entry.titleObservation = popupWV.observe(\.title, options: [.new]) { _, _ in
            DispatchQueue.main.async { updatePopupTitle() }
        }
        entry.urlObservation = popupWV.observe(\.url, options: [.new]) { _, _ in
            DispatchQueue.main.async { updatePopupTitle() }
        }

        popupWindows[entry.id] = entry

        if hiddenForDownload {
            // Keep popup hidden while waiting for navigationAction -> WKDownload handoff; clean up if no download starts.
            let cleanup = DispatchWorkItem { [weak self, weak entry] in
                guard let self = self, let entry = entry, !entry.isClosing else { return }
                if !entry.hasCommittedNavigation && !entry.didTriggerDownload {
                    self.closePopupEntry(entry, closeWindow: true)
                }
            }
            entry.cleanupWorkItem = cleanup
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.0, execute: cleanup)
        } else {
            NSApp.activate(ignoringOtherApps: true)
            popupWin.makeKeyAndOrderFront(nil)
        }

        logNativeBrowser("opened browser popup window id=\(entry.id.uuidString) hiddenForDownload=\(hiddenForDownload) url=\(navigationAction.request.url?.absoluteString ?? "about:blank")")
        return popupWV
    }

    private func closePopupEntry(_ entry: BrowserPopupEntry, closeWindow: Bool) {
        guard !entry.isClosing else { return }
        entry.isClosing = true
        entry.cleanupWorkItem?.cancel()
        entry.cleanupWorkItem = nil
        popupWindows.removeValue(forKey: entry.id)

        entry.titleObservation?.invalidate()
        entry.titleObservation = nil
        entry.urlObservation?.invalidate()
        entry.urlObservation = nil

        entry.webView.stopLoading()
        entry.webView.navigationDelegate = nil
        entry.webView.uiDelegate = nil
        entry.window.delegate = nil

        for sheet in entry.window.sheets.reversed() {
            entry.window.endSheet(sheet, returnCode: .abort)
        }
        if let attachedSheet = entry.window.attachedSheet {
            entry.window.endSheet(attachedSheet, returnCode: .abort)
        }

        if closeWindow {
            entry.window.close()
        }
        logNativeBrowser("closed browser popup window id=\(entry.id.uuidString)")
    }

    private func closeAllPopupWindows() {
        let entries = Array(popupWindows.values)
        for entry in entries {
            closePopupEntry(entry, closeWindow: true)
        }
    }

    private func printWebView(_ targetWebView: WKWebView?) {
        guard let wv = targetWebView else { return }
        guard !isSilentBackgroundWebView(wv) else { return }
        if #available(macOS 11.0, *) {
            NSApp.activate(ignoringOtherApps: true)
            let printInfo = (NSPrintInfo.shared.copy() as? NSPrintInfo) ?? NSPrintInfo.shared
            printInfo.isHorizontallyCentered = true
            printInfo.horizontalPagination = .fit
            let op = wv.printOperation(with: printInfo)
            op.showsPrintPanel = true
            op.showsProgressPanel = true
            if let hostWin = hostWindow(for: wv),
               hostWin.isVisible,
               !hostWin.isMiniaturized {
                hostWin.makeKeyAndOrderFront(nil)
                op.runModal(for: hostWin, delegate: nil, didRun: nil, contextInfo: nil)
            } else {
                op.run()
            }
            logNativeBrowser("presented print dialog for \(webViewSourceKind(wv)) webView")
        }
    }

    private func hasAttachmentContentDisposition(_ response: URLResponse) -> Bool {
        guard let httpResp = response as? HTTPURLResponse else { return false }
        for (rawKey, rawValue) in httpResp.allHeaderFields {
            guard let key = rawKey as? String,
                  key.caseInsensitiveCompare("Content-Disposition") == .orderedSame else {
                continue
            }
            let rawStr = String(describing: rawValue)
            let firstToken = rawStr
                .split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
                .first
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() } ?? ""
            if firstToken == "attachment" {
                return true
            }
        }
        return false
    }

    private func isDownloadableResponseStatus(_ response: URLResponse) -> Bool {
        guard let httpResp = response as? HTTPURLResponse else {
            return true
        }
        let code = httpResp.statusCode
        return code >= 200 && code < 300 && code != 204
    }

    private func downloadsDirectoryURL() -> URL {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: (NSHomeDirectory() as NSString).appendingPathComponent("Downloads"), isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @available(macOS 11.3, *)
    private func registerActiveDownload(_ download: WKDownload, sourceWebView: WKWebView, initialURL: URL?) {
        let key = ObjectIdentifier(download)
        let popup = popupEntry(for: sourceWebView)
        var popupId: UUID? = nil
        if let popup = popup {
            popup.didTriggerDownload = true
            popup.cleanupWorkItem?.cancel()
            popup.cleanupWorkItem = nil
            if !popup.hasCommittedNavigation {
                popupId = popup.id
                popup.window.orderOut(nil)
            }
        }
        let record = ActiveDownloadRecord(
            downloadObject: download,
            sourceWebView: sourceWebView,
            sourceKind: webViewSourceKind(sourceWebView),
            initialURL: initialURL,
            destinationURL: nil,
            suggestedFilename: "",
            popupId: popupId
        )
        activeDownloads[key] = record
        download.delegate = self
        logNativeBrowser("started download (\(record.sourceKind)): url=\(initialURL?.absoluteString ?? "unknown")")
    }

    private func cancelAllActiveDownloads() {
        let records = Array(activeDownloads.values)
        activeDownloads.removeAll()
        reservedDownloadPaths.removeAll()
        if #available(macOS 11.3, *) {
            for record in records {
                if let dl = record.downloadObject as? WKDownload {
                    dl.cancel { _ in }
                }
            }
        }
    }

    private func handleAuthenticationChallenge(
        _ challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let space = challenge.protectionSpace
        let method = space.authenticationMethod
        let host = space.host
        let port = space.port

        if method == NSURLAuthenticationMethodClientCertificate {
            let dnCount = space.distinguishedNames?.count ?? 0
            if challenge.previousFailureCount > 0 {
                logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) prevFailures=\(challenge.previousFailureCount) -> defaultHandling")
                completionHandler(.performDefaultHandling, nil)
                return
            }
            let distinguishedNames = space.distinguishedNames
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else {
                    DispatchQueue.main.async {
                        completionHandler(.performDefaultHandling, nil)
                    }
                    return
                }
                let found = self.findClientIdentity(host: host, port: port, distinguishedNames: distinguishedNames)
                DispatchQueue.main.async {
                    if let found = found {
                        self.logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) dns=\(dnCount) -> useCredential (matched Keychain identity)")
                        let certsArg: [Any]? = found.certificates.isEmpty ? nil : found.certificates
                        let credential = URLCredential(identity: found.identity, certificates: certsArg, persistence: .forSession)
                        completionHandler(.useCredential, credential)
                    } else {
                        self.logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) dns=\(dnCount) -> defaultHandling (no matching identity)")
                        completionHandler(.performDefaultHandling, nil)
                    }
                }
            }
            return
        }

        if method == NSURLAuthenticationMethodServerTrust {
            let lowerHost = host.lowercased()
            let isLoopback = (lowerHost == "127.0.0.1" || lowerHost == "localhost" || lowerHost == "::1" || lowerHost == "[::1]")
            guard isLoopback, let serverTrust = space.serverTrust else {
                logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) -> defaultHandling")
                completionHandler(.performDefaultHandling, nil)
                return
            }
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                var trustError: CFError?
                let trusted = SecTrustEvaluateWithError(serverTrust, &trustError)
                DispatchQueue.main.async {
                    if !trusted {
                        self?.logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) trusted=false -> useCredential (loopback self-signed trust)")
                        completionHandler(.useCredential, URLCredential(trust: serverTrust))
                    } else {
                        self?.logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) trusted=true -> defaultHandling")
                        completionHandler(.performDefaultHandling, nil)
                    }
                }
            }
            return
        }

        logNativeBrowser("authChallenge method=\(method) host=\(host) port=\(port) -> defaultHandling")
        completionHandler(.performDefaultHandling, nil)
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let matchedSlot = anySlot(for: webView)
        let isPopup = (popupEntry(for: webView) != nil)
        let isBackground = isSilentBackgroundWebView(webView)
        let url = navigationAction.request.url
        let scheme = url?.scheme?.lowercased() ?? ""

        // Block dangerous schemes across all WebViews (main app, embedded browser, popups, downloads)
        if !scheme.isEmpty && isBlockedDangerousScheme(scheme) {
            logNativeBrowser("blocked dangerous scheme navigation (\(isBackground ? "background" : "foreground")): \(scheme):")
            decisionHandler(.cancel)
            return
        }

        // Check download intent BEFORE main app early allow branch so main app, embedded browser, and popups all support downloads
        if #available(macOS 11.3, *), navigationAction.shouldPerformDownload {
            if isBackground {
                if let bgSlot = automationSlot(for: webView) {
                    emitBackgroundDialogTelemetry(
                        slot: bgSlot,
                        kind: "download",
                        message: "navigation download requested: \(url?.absoluteString ?? "")",
                        autoResponse: "cancelled"
                    )
                } else {
                    logNativeBrowser("blocked background download via decidePolicyFor navigationAction")
                }
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.download)
            return
        }

        guard matchedSlot != nil || isPopup || isBackground else {
            decisionHandler(.allow)
            return
        }
        guard let url = url, !scheme.isEmpty else {
            decisionHandler(.allow)
            return
        }
        if isAllowedInWebViewScheme(scheme) {
            decisionHandler(.allow)
            return
        }
        if isBackground {
            logNativeBrowser("blocked background custom scheme via decidePolicyFor: \(safeLogTarget(for: url))")
            decisionHandler(.cancel)
            return
        }
        logNativeBrowser("handoff custom scheme via decidePolicyFor: \(safeLogTarget(for: url))")
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        let response = navigationResponse.response
        if let scheme = response.url?.scheme?.lowercased(), !scheme.isEmpty, isBlockedDangerousScheme(scheme) {
            logNativeBrowser("blocked dangerous scheme response: \(scheme):")
            decisionHandler(.cancel)
            return
        }

        let isAttachment = hasAttachmentContentDisposition(response)
        let cannotShow = !navigationResponse.canShowMIMEType && isDownloadableResponseStatus(response)
        if isAttachment || cannotShow {
            if isSilentBackgroundWebView(webView) {
                if let bgSlot = automationSlot(for: webView) {
                    emitBackgroundDialogTelemetry(
                        slot: bgSlot,
                        kind: "download",
                        message: "response download requested: \(response.url?.absoluteString ?? "")",
                        autoResponse: "cancelled"
                    )
                } else {
                    logNativeBrowser("blocked background download via decidePolicyFor navigationResponse")
                }
                decisionHandler(.cancel)
                return
            }
            if #available(macOS 11.3, *) {
                decisionHandler(.download)
                return
            }
        }
        decisionHandler(.allow)
    }

    @available(macOS 11.3, *)
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        registerActiveDownload(download, sourceWebView: webView, initialURL: navigationAction.request.url)
    }

    @available(macOS 11.3, *)
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        registerActiveDownload(download, sourceWebView: webView, initialURL: navigationResponse.response.url)
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard anySlot(for: webView) != nil || popupEntry(for: webView) != nil else {
            completionHandler(.performDefaultHandling, nil)
            return
        }
        handleAuthenticationChallenge(challenge, completionHandler: completionHandler)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if webView === self.webView {
            voiceDictationController?.stopAll()
            setForegroundBrowsersPassThrough(false)
            hideBrowserWebView(disableInspect: true)
            return
        }
        guard let slot = anySlot(for: webView) else { return }
        slot.lastError = ""
        emitBrowserNavState(for: slot, loadingOverride: true)
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if webView === self.webView {
            if isFullScreen {
                notifyFullScreenChange(true, forceDispatch: true)
            }
            return
        }
        if let popup = popupEntry(for: webView) {
            popup.hasCommittedNavigation = true
            popup.cleanupWorkItem?.cancel()
            popup.cleanupWorkItem = nil
            if popup.isHiddenDownloadPopup && !popup.didTriggerDownload {
                if popup.isMainAppOpener {
                    let committedUrl = webView.url
                    logNativeBrowser("closing main-app hidden download popup on unexpected navigation commit: \(committedUrl?.absoluteString ?? "about:blank")")
                    closePopupEntry(popup, closeWindow: true)
                    if let externalUrl = committedUrl,
                       let scheme = externalUrl.scheme?.lowercased(),
                       scheme == "http" || scheme == "https" {
                        NSWorkspace.shared.open(externalUrl)
                    }
                    return
                }
                popup.isHiddenDownloadPopup = false
                NSApp.activate(ignoringOtherApps: true)
                popup.window.makeKeyAndOrderFront(nil)
            }
            return
        }
        guard let slot = anySlot(for: webView) else { return }
        slot.lastError = ""
        slot.hasAgentCursorOverlay = false
        if !slot.isRecoveringAfterTermination {
            slot.needsReloadAfterTermination = false
        }
        if let curUrl = webView.url?.absoluteString, !curUrl.isEmpty, curUrl != "about:blank" {
            slot.lastLoadedURL = curUrl
        }
        emitBrowserNavState(for: slot, loadingOverride: true)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if webView === self.webView {
            mainWebViewNeedsReload = false
            if isFullScreen {
                notifyFullScreenChange(true, forceDispatch: true)
            }
            if let pending = pendingNotificationClickEvent {
                pendingNotificationClickEvent = nil
                dispatchNativeDesktopEvent(pending)
            }
            return
        }
        guard let slot = anySlot(for: webView) else { return }
        slot.lastError = ""
        slot.isRecoveringAfterTermination = false
        slot.needsReloadAfterTermination = false
        if let curUrl = webView.url?.absoluteString, !curUrl.isEmpty, curUrl != "about:blank" {
            slot.lastLoadedURL = curUrl
        }
        emitBrowserNavState(for: slot, loadingOverride: false)
        resolveNavWaiters(on: slot, ok: true, error: nil)
        if slot.inspectModeEnabled {
            if !slot.isBackground {
                applyInspectModeToBrowser(true, slot: slot)
            } else if let bgWV = slot.webView as? BackgroundAutomationWebView,
                      bgWV.isInteractiveVisible,
                      !bgWV.isHidden {
                applyInspectModeToBrowser(true, slot: slot)
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard let slot = anySlot(for: webView) else { return }
        let nsErr = error as NSError
        if (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled)
            || (nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102) {
            return
        }
        if slot.isRecoveringAfterTermination {
            slot.isRecoveringAfterTermination = false
            slot.needsReloadAfterTermination = !slot.lastLoadedURL.isEmpty
        }
        slot.lastError = error.localizedDescription
        emitBrowserNavState(for: slot, loadingOverride: false, force: true)
        resolveNavWaiters(on: slot, ok: false, error: error.localizedDescription)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard let slot = anySlot(for: webView) else { return }
        let nsErr = error as NSError
        if (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled)
            || (nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102) {
            return
        }
        if slot.isRecoveringAfterTermination {
            slot.isRecoveringAfterTermination = false
            slot.needsReloadAfterTermination = !slot.lastLoadedURL.isEmpty
        }
        slot.lastError = error.localizedDescription
        emitBrowserNavState(for: slot, loadingOverride: false, force: true)
        resolveNavWaiters(on: slot, ok: false, error: error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if webView === self.webView {
            voiceDictationController?.stopAll()
            mainWebViewNeedsReload = true
            logNativeBrowser("main dashboard WKWebView WebContent process terminated (locked=\(isScreenLocked), asleep=\(isDisplayAsleep)); marked for reload")
            if !isScreenLocked && !isDisplayAsleep && (window?.isKeyWindow == true || window?.isVisible == true) {
                reloadMainWebViewIfNeeded(reason: "terminated-while-active")
            }
            return
        }
        if let popup = popupEntry(for: webView) {
            logNativeBrowser("popup webView content process terminated id=\(popup.id.uuidString)")
            return
        }
        guard let slot = anySlot(for: webView) else { return }
        if let curUrl = webView.url?.absoluteString, !curUrl.isEmpty, curUrl != "about:blank" {
            slot.lastLoadedURL = curUrl
        }
        slot.isRecoveringAfterTermination = false
        slot.needsReloadAfterTermination = !slot.lastLoadedURL.isEmpty
        slot.lastError = "网页渲染进程意外终止，已记录最后页面并可在下次操作或刷新时自动恢复"
        slot.hasAgentCursorOverlay = false
        logNativeBrowser("child WebContent process terminated (chatId=\(slot.chatId), source=\(slot.source.rawValue), tabId=\(slot.tabId), lastUrl=\(slot.lastLoadedURL))")
        ensureSlotMountedWithNonZeroFrame(slot)
        emitBrowserNavState(for: slot, loadingOverride: false, force: true)
        resolveNavWaiters(on: slot, ok: false, error: slot.lastError)
    }

    // MARK: - WKUIDelegate (OpenPanel, Popups, Native NSAlert for foreground, Silent Auto-Handling for background)

    private func emitBackgroundDialogTelemetry(
        slot: BrowserChatSlot,
        kind: String,
        message: String,
        defaultText: String? = nil,
        autoResponse: String
    ) {
        let pageUrl = slot.webView.url?.absoluteString ?? ""
        let clippedMsg = message.count > 1024 ? String(message.prefix(1024)) + "...[truncated]" : message
        var text = "[background-dialog] auto-handled \(kind): \(clippedMsg)"
        if let def = defaultText, !def.isEmpty {
            let clippedDef = def.count > 256 ? String(def.prefix(256)) + "...[truncated]" : def
            text += " (default: \(clippedDef))"
        }
        text += " -> \(autoResponse)"
        let tsMs = Int(Date().timeIntervalSince1970 * 1000.0)
        logNativeBrowser("silenced background \(kind) dialog (chatId=\(slot.chatId)): \(clippedMsg)")
        deliverBrowserTelemetry(
            chatId: slot.chatId,
            tabId: slot.tabId,
            source: .background,
            events: [
                [
                    "category": "console",
                    "level": "warn",
                    "text": text,
                    "argsPreview": text,
                    "source": "native-background-dialog",
                    "stack": "",
                    "pageUrl": pageUrl,
                    "ts": tsMs,
                ]
            ]
        )
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        var didComplete = false
        let finish: ([URL]?) -> Void = { urls in
            guard !didComplete else { return }
            didComplete = true
            completionHandler(urls)
        }

        if isSilentBackgroundWebView(webView) {
            if let bgSlot = automationSlot(for: webView) {
                emitBackgroundDialogTelemetry(
                    slot: bgSlot,
                    kind: "openPanel",
                    message: "file open panel requested",
                    autoResponse: "cancelled"
                )
            } else {
                logNativeBrowser("silenced orphaned background openPanel")
            }
            finish(nil)
            return
        }

        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.resolvesAliases = true
        panel.canCreateDirectories = false

        if let hostWin = hostWindow(for: webView),
           hostWin.isVisible,
           !hostWin.isMiniaturized {
            hostWin.makeKeyAndOrderFront(nil)
            panel.beginSheetModal(for: hostWin) { response in
                finish(response == .OK ? panel.urls : nil)
            }
        } else {
            panel.begin { response in
                finish(response == .OK ? panel.urls : nil)
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let matchedSlot = anySlot(for: webView)
        let isPopup = (popupEntry(for: webView) != nil)
        let isBackground = isSilentBackgroundWebView(webView)
        let wantsDownload: Bool = {
            if #available(macOS 11.3, *) {
                return navigationAction.shouldPerformDownload
            }
            return false
        }()

        if isBackground {
            let url = navigationAction.request.url
            let scheme = url?.scheme?.lowercased() ?? ""
            if isBlockedDangerousScheme(scheme) {
                logNativeBrowser("blocked dangerous scheme in createWebViewWith (background): \(scheme):")
                return nil
            }
            if !scheme.isEmpty && !isAllowedInWebViewScheme(scheme) {
                if let url = url {
                    logNativeBrowser("blocked background custom scheme in createWebViewWith: \(safeLogTarget(for: url))")
                }
                return nil
            }
            if wantsDownload {
                if let bgSlot = automationSlot(for: webView) {
                    emitBackgroundDialogTelemetry(
                        slot: bgSlot,
                        kind: "download",
                        message: "popup download requested: \(url?.absoluteString ?? "")",
                        autoResponse: "cancelled"
                    )
                } else {
                    logNativeBrowser("blocked background popup download in createWebViewWith")
                }
                return nil
            }
            guard let sourceSlot = matchedSlot else {
                return nil
            }
            let newTabId = nextNativeBackgroundTabId(prefix: "bg-pop", chatId: sourceSlot.chatId)
            guard let newSlot = ensureAutomationSlot(
                chatId: sourceSlot.chatId,
                tabId: newTabId,
                makeActive: true,
                customConfiguration: configuration,
                extraProtectedTabIds: [sourceSlot.tabId]
            ) else {
                return nil
            }
            let targetUrlStr = url?.absoluteString ?? ""
            if !targetUrlStr.isEmpty && targetUrlStr != "about:blank" {
                newSlot.lastLoadedURL = targetUrlStr
            }
            logNativeBrowser("opened background popup tab \(newTabId) from \(sourceSlot.tabId) (chatId=\(sourceSlot.chatId), url=\(url.map { safeLogTarget(for: $0) } ?? "about:blank"))")
            emitBrowserNavState(
                for: newSlot,
                urlOverride: targetUrlStr,
                loadingOverride: true,
                force: true,
                makeActive: true,
                openedFromTabId: sourceSlot.tabId
            )
            // Returning the new WKWebView created with `configuration` lets WebKit load `navigationAction.request`
            // while preserving window.opener, cookies, and POST bodies without overwriting the opener tab.
            return newSlot.webView
        }

        if matchedSlot != nil || isPopup {
            if let url = navigationAction.request.url {
                let scheme = url.scheme?.lowercased() ?? ""
                if isAllowedInWebViewScheme(scheme) || scheme.isEmpty {
                    return openBrowserPopupWindow(
                        configuration: configuration,
                        openerWebView: webView,
                        navigationAction: navigationAction,
                        windowFeatures: windowFeatures,
                        hiddenForDownload: wantsDownload
                    )
                } else if isBlockedDangerousScheme(scheme) {
                    logNativeBrowser("blocked dangerous scheme in createWebViewWith (foreground): \(scheme):")
                    return nil
                } else {
                    logNativeBrowser("handoff custom scheme via createWebViewWith: \(safeLogTarget(for: url))")
                    NSWorkspace.shared.open(url)
                    return nil
                }
            }
            return openBrowserPopupWindow(
                configuration: configuration,
                openerWebView: webView,
                navigationAction: navigationAction,
                windowFeatures: windowFeatures,
                hiddenForDownload: wantsDownload
            )
        }

        if webView === self.webView {
            if wantsDownload {
                if let url = navigationAction.request.url,
                   let scheme = url.scheme?.lowercased(),
                   !scheme.isEmpty,
                   !isAllowedInWebViewScheme(scheme) {
                    logNativeBrowser("blocked disallowed scheme download in createWebViewWith (main): \(scheme):")
                    return nil
                }
                return openBrowserPopupWindow(
                    configuration: configuration,
                    openerWebView: webView,
                    navigationAction: navigationAction,
                    windowFeatures: windowFeatures,
                    hiddenForDownload: true
                )
            }
            if let url = navigationAction.request.url,
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    func webViewDidClose(_ webView: WKWebView) {
        if let popup = popupEntry(for: webView) {
            closePopupEntry(popup, closeWindow: true)
            return
        }
        guard let bgSlot = automationSlot(for: webView) else { return }
        let chatId = bgSlot.chatId
        let closedTabId = bgSlot.tabId
        logNativeBrowser("background tab closed via window.close(): chatId=\(chatId), tabId=\(closedTabId)")
        teardownAutomationSlot(slotKey: bgSlot.slotKey)
        let nextActive = activeBackgroundTabIdByChat[chatId] ?? ""
        let trimmedChat = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedChat.isEmpty && trimmedChat != "default" && !closedTabId.isEmpty {
            let encodedChatId = encodeURIComponent(trimmedChat)
            let encodedTabId = encodeURIComponent(closedTabId)
            sendDirectDelete(
                path: "/api/chats/\(encodedChatId)/browser/tabs/\(encodedTabId)?skipDispatch=1",
                timeout: 15.0,
                label: "close-bg-tab(\(trimmedChat)/\(closedTabId))"
            )
        }
        if !nextActive.isEmpty,
           let nextSlot = existingSlot(chatId: chatId, tabId: nextActive, source: .background) {
            emitBrowserNavState(for: nextSlot, force: true, makeActive: true)
        }
        if normalizedChatId(activeChatId) == chatId && lastDisplayedSlotSource == .background && lastBrowserVisible {
            applyBrowserBounds()
        }
        dispatchNativeBrowserEvent([
            "type": "backgroundTabClosed",
            "chatId": chatId,
            "tabId": closedTabId,
            "activeTabId": nextActive,
            "source": BrowserSlotSource.background.rawValue,
        ])
    }

    @available(macOS 12.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        if isSilentBackgroundWebView(webView) {
            decisionHandler(.deny)
            return
        }
        if webView === self.webView {
            let host = origin.host.lowercased()
            if host == "127.0.0.1" || host == "localhost" || host == "::1" {
                decisionHandler(.grant)
                return
            }
        }
        decisionHandler(.prompt)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        if isSilentBackgroundWebView(webView) {
            if let bgSlot = automationSlot(for: webView) {
                emitBackgroundDialogTelemetry(slot: bgSlot, kind: "alert", message: message, autoResponse: "dismissed")
                completionHandler()
                return
            }
            logNativeBrowser("silenced orphaned background alert dialog: \(message)")
            completionHandler()
            return
        }
        var didComplete = false
        let finish: () -> Void = {
            guard !didComplete else { return }
            didComplete = true
            completionHandler()
        }
        let alert = NSAlert()
        alert.messageText = dialogTitle(for: webView, frame: frame, fallback: appDisplayName)
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        presentAlert(alert, for: webView) { _ in
            finish()
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        if isSilentBackgroundWebView(webView) {
            if let bgSlot = automationSlot(for: webView) {
                emitBackgroundDialogTelemetry(slot: bgSlot, kind: "confirm", message: message, autoResponse: "true")
                completionHandler(true)
                return
            }
            logNativeBrowser("silenced orphaned background confirm dialog: \(message)")
            completionHandler(true)
            return
        }
        var didComplete = false
        let finish: (Bool) -> Void = { accepted in
            guard !didComplete else { return }
            didComplete = true
            completionHandler(accepted)
        }
        let alert = NSAlert()
        alert.messageText = dialogTitle(for: webView, frame: frame, fallback: "请确认")
        alert.informativeText = message
        alert.addButton(withTitle: "确认")
        alert.addButton(withTitle: "取消")
        presentAlert(alert, for: webView) { response in
            finish(response == .alertFirstButtonReturn)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        if isSilentBackgroundWebView(webView) {
            if let bgSlot = automationSlot(for: webView) {
                let reply = defaultText ?? ""
                emitBackgroundDialogTelemetry(
                    slot: bgSlot,
                    kind: "prompt",
                    message: prompt,
                    defaultText: defaultText,
                    autoResponse: reply.isEmpty ? "\"\"" : reply
                )
                completionHandler(reply)
                return
            }
            logNativeBrowser("silenced orphaned background prompt dialog: \(prompt)")
            completionHandler(defaultText ?? "")
            return
        }
        var didComplete = false
        let finish: (String?) -> Void = { value in
            guard !didComplete else { return }
            didComplete = true
            completionHandler(value)
        }
        let alert = NSAlert()
        alert.messageText = dialogTitle(for: webView, frame: frame, fallback: appDisplayName)
        alert.informativeText = prompt
        alert.addButton(withTitle: "确认")
        alert.addButton(withTitle: "取消")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        input.stringValue = defaultText ?? ""
        alert.accessoryView = input
        presentAlert(alert, for: webView, initialFocusView: input) { response in
            finish(response == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }
}

// MARK: - WKDownloadDelegate (Direct save into ~/Downloads with safe deduplication)

@available(macOS 11.3, *)
extension BridgeAdminAppDelegate: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        var didComplete = false
        let finish: (URL?) -> Void = { url in
            guard !didComplete else { return }
            didComplete = true
            completionHandler(url)
        }

        let work: () -> Void = { [weak self] in
            guard let self = self else {
                finish(nil)
                return
            }
            let downloadsDir = self.downloadsDirectoryURL()
            let cleanName = NativeDownloadFilenamePolicy.resolveFilename(
                suggestedFilename: suggestedFilename,
                responseFilename: response.suggestedFilename
            )
            let destURL = NativeDownloadFilenamePolicy.uniqueDestination(
                in: downloadsDir,
                filename: cleanName,
                reservedPaths: self.reservedDownloadPaths
            )
            self.reservedDownloadPaths.insert(destURL.path)

            let key = ObjectIdentifier(download)
            if var record = self.activeDownloads[key] {
                record.destinationURL = destURL
                record.suggestedFilename = destURL.lastPathComponent
                self.activeDownloads[key] = record
            } else {
                self.activeDownloads[key] = ActiveDownloadRecord(
                    downloadObject: download,
                    sourceWebView: nil,
                    sourceKind: "unknown",
                    initialURL: response.url,
                    destinationURL: destURL,
                    suggestedFilename: destURL.lastPathComponent,
                    popupId: nil
                )
            }
            self.logNativeBrowser("download destination decided: \(destURL.lastPathComponent) -> \(destURL.path)")
            finish(destURL)
        }

        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    func download(
        _ download: WKDownload,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleAuthenticationChallenge(challenge, completionHandler: completionHandler)
    }

    func downloadDidFinish(_ download: WKDownload) {
        let work: () -> Void = { [weak self] in
            guard let self = self else { return }
            let key = ObjectIdentifier(download)
            let record = self.activeDownloads.removeValue(forKey: key)
            if let destPath = record?.destinationURL?.path {
                self.reservedDownloadPaths.remove(destPath)
            }
            if let popupId = record?.popupId, let popup = self.popupWindows[popupId], !popup.hasCommittedNavigation {
                self.closePopupEntry(popup, closeWindow: true)
            }
            let destPath = record?.destinationURL?.path ?? ""
            let filename = record?.destinationURL?.lastPathComponent
                ?? (record?.suggestedFilename.isEmpty == false ? record!.suggestedFilename : "download")
            let sourceKind = record?.sourceKind ?? "browser"
            self.logNativeBrowser("download finished (\(sourceKind)): \(filename) -> \(destPath)")
            self.dispatchNativeDesktopEvent([
                "type": "downloadFinished",
                "filename": filename,
                "path": destPath,
                "directory": "Downloads",
                "source": sourceKind,
            ])
        }

        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let work: () -> Void = { [weak self] in
            guard let self = self else { return }
            let key = ObjectIdentifier(download)
            let record = self.activeDownloads.removeValue(forKey: key)
            if let destPath = record?.destinationURL?.path {
                self.reservedDownloadPaths.remove(destPath)
            }
            if let popupId = record?.popupId, let popup = self.popupWindows[popupId], !popup.hasCommittedNavigation {
                self.closePopupEntry(popup, closeWindow: true)
            }
            let filename = record?.destinationURL?.lastPathComponent
                ?? (record?.suggestedFilename.isEmpty == false ? record!.suggestedFilename : "")
            let sourceKind = record?.sourceKind ?? "browser"
            let nsErr = error as NSError
            self.logNativeBrowser("download failed (\(sourceKind)): \(filename.isEmpty ? "unknown" : filename) code=\(nsErr.code) error=\(error.localizedDescription)")
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            self.dispatchNativeDesktopEvent([
                "type": "downloadFailed",
                "filename": filename,
                "error": error.localizedDescription,
                "source": sourceKind,
            ])
        }

        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }
}

// MARK: - Native macOS Voice Dictation (AVAudioEngine + SFSpeechRecognizer)

private final class NativeVoiceDictationController {
    private let appDisplayName: String
    private let emitEvent: ([String: Any]) -> Void
    private let log: (String) -> Void

    private var activeSessionId: String?
    private var pipelineGeneration: UInt64 = 0
    private var activeLang: String = "zh-CN"
    private var activeInterimResults: Bool = true
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var speechRecognizer: SFSpeechRecognizer?
    private var configChangeObserver: NSObjectProtocol?
    private var hasDeliveredTranscript: Bool = false
    private var didFallbackToServer: Bool = false
    private var isSessionFinalized: Bool = false
    private var committedText: String = ""
    private var activeUtteranceText: String = ""
    private var lastEmittedTranscript: String = ""
    private var lastEmittedIsFinal: Bool = false
    private var lastSegmentFirstTimestamp: TimeInterval?
    private var lastSegmentEndTimestamp: TimeInterval?
    private var lastTranscriptWallTime: TimeInterval = 0
    private var transcriptEventSeq: UInt64 = 0

    init(
        appDisplayName: String,
        emitEvent: @escaping ([String: Any]) -> Void,
        log: @escaping (String) -> Void
    ) {
        self.appDisplayName = appDisplayName
        self.emitEvent = emitEvent
        self.log = log
    }

    deinit {
        teardownActiveEngineAndTask()
    }

    func start(sessionId: String, lang: String, interimResults: Bool) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.start(sessionId: sessionId, lang: lang, interimResults: interimResults)
            }
            return
        }

        teardownActiveEngineAndTask()
        resetTranscriptAccumulation()
        activeSessionId = sessionId
        activeLang = lang.isEmpty ? "zh-CN" : lang
        activeInterimResults = interimResults
        hasDeliveredTranscript = false
        didFallbackToServer = false
        isSessionFinalized = false

        // Guard against missing Info.plist TCC usage descriptions (prevents SIGABRT on non-bundled runs)
        let micUsage = (Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let speechUsage = (Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") as? String)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if micUsage.isEmpty || speechUsage.isEmpty {
            failSession(
                sessionId: sessionId,
                code: "service-not-allowed",
                message: "当前 macOS 客户端缺少麦克风或语音识别权限声明，请重新构建并重启 \(appDisplayName)"
            )
            return
        }

        let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
        switch micStatus {
        case .authorized:
            ensureSpeechAuthorizationAndBegin(sessionId: sessionId)
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
                DispatchQueue.main.async {
                    guard let self = self, self.activeSessionId == sessionId else { return }
                    if granted {
                        self.ensureSpeechAuthorizationAndBegin(sessionId: sessionId)
                    } else {
                        self.failSession(
                            sessionId: sessionId,
                            code: "microphone-denied",
                            message: "麦克风权限被拒绝，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 \(self.appDisplayName)"
                        )
                    }
                }
            }
        case .denied, .restricted:
            failSession(
                sessionId: sessionId,
                code: "microphone-denied",
                message: "麦克风权限未开启，请在「系统设置 → 隐私与安全性 → 麦克风」中允许 \(appDisplayName)"
            )
        @unknown default:
            failSession(
                sessionId: sessionId,
                code: "microphone-denied",
                message: "无法获取麦克风权限，请在系统设置中检查权限配置"
            )
        }
    }

    func stop(sessionId: String?, emitEnd: Bool) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.stop(sessionId: sessionId, emitEnd: emitEnd)
            }
            return
        }
        guard let currentId = activeSessionId else { return }
        if let targetId = sessionId, !targetId.isEmpty, targetId != currentId {
            return
        }
        isSessionFinalized = true
        activeSessionId = nil
        teardownActiveEngineAndTask()
        resetTranscriptAccumulation()
        log("nativeVoice stopped session=\(currentId)")
        if emitEnd {
            emitEvent([
                "type": "voiceEnd",
                "sessionId": currentId,
                "reason": "stopped",
            ])
        }
    }

    func stopAll() {
        stop(sessionId: nil, emitEnd: false)
    }

    private func ensureSpeechAuthorizationAndBegin(sessionId: String) {
        guard activeSessionId == sessionId else { return }
        let speechStatus = SFSpeechRecognizer.authorizationStatus()
        switch speechStatus {
        case .authorized:
            beginRecognitionPipeline(sessionId: sessionId, preferOnDevice: true)
        case .notDetermined:
            SFSpeechRecognizer.requestAuthorization { [weak self] status in
                DispatchQueue.main.async {
                    guard let self = self, self.activeSessionId == sessionId else { return }
                    switch status {
                    case .authorized:
                        self.beginRecognitionPipeline(sessionId: sessionId, preferOnDevice: true)
                    case .denied:
                        self.failSession(
                            sessionId: sessionId,
                            code: "speech-denied",
                            message: "语音识别权限被拒绝，请在「系统设置 → 隐私与安全性 → 语音识别」中允许 \(self.appDisplayName)"
                        )
                    case .restricted:
                        self.failSession(
                            sessionId: sessionId,
                            code: "service-not-allowed",
                            message: "当前设备限制了系统语音识别服务，请检查系统设置或改用系统听写 (Fn×2)"
                        )
                    default:
                        self.failSession(
                            sessionId: sessionId,
                            code: "speech-denied",
                            message: "未获得语音识别权限，请在「系统设置 → 隐私与安全性 → 语音识别」中允许 \(self.appDisplayName)"
                        )
                    }
                }
            }
        case .denied:
            failSession(
                sessionId: sessionId,
                code: "speech-denied",
                message: "语音识别权限未开启，请在「系统设置 → 隐私与安全性 → 语音识别」中允许 \(appDisplayName)"
            )
        case .restricted:
            failSession(
                sessionId: sessionId,
                code: "service-not-allowed",
                message: "当前设备限制了系统语音识别服务，请检查系统设置或改用系统听写 (Fn×2)"
            )
        @unknown default:
            failSession(
                sessionId: sessionId,
                code: "speech-denied",
                message: "无法获取语音识别权限，请在系统设置中检查权限配置"
            )
        }
    }

    private func beginRecognitionPipeline(sessionId: String, preferOnDevice: Bool) {
        guard activeSessionId == sessionId else { return }

        pipelineGeneration &+= 1
        let generation = pipelineGeneration

        let requestedLocale = Locale(identifier: activeLang)
        guard let recognizer = SFSpeechRecognizer(locale: requestedLocale)
            ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
            ?? SFSpeechRecognizer() else {
            failSession(
                sessionId: sessionId,
                code: "language-not-supported",
                message: "当前系统不支持所选听写语言（\(activeLang)）"
            )
            return
        }

        guard recognizer.isAvailable else {
            failSession(
                sessionId: sessionId,
                code: "service-not-allowed",
                message: "系统语音识别服务当前不可用，请检查网络或系统听写设置"
            )
            return
        }

        let effectiveLang = recognizer.locale.identifier
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0 && inputFormat.channelCount > 0 else {
            failSession(
                sessionId: sessionId,
                code: "audio-capture",
                message: "未检测到可用麦克风设备，请检查系统音频输入设置"
            )
            return
        }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = activeInterimResults
        if #available(macOS 13.0, *) {
            request.addsPunctuation = true
        }
        let useOnDevice = preferOnDevice && recognizer.supportsOnDeviceRecognition
        if #available(macOS 10.15, *) {
            request.requiresOnDeviceRecognition = useOnDevice
        }

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { buffer, _ in
            request.append(buffer)
        }

        configChangeObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: .main
        ) { [weak self] _ in
            guard let self = self,
                  !self.isSessionFinalized,
                  self.activeSessionId == sessionId,
                  self.pipelineGeneration == generation else { return }
            if self.hasDeliveredTranscript {
                self.finishSession(sessionId: sessionId, reason: "device-changed")
            } else {
                self.failSession(
                    sessionId: sessionId,
                    code: "audio-capture",
                    message: "音频输入设备已变更，请重新点击开始语音听写"
                )
            }
        }

        engine.prepare()
        do {
            try engine.start()
        } catch {
            inputNode.removeTap(onBus: 0)
            if let obs = configChangeObserver {
                NotificationCenter.default.removeObserver(obs)
                configChangeObserver = nil
            }
            failSession(
                sessionId: sessionId,
                code: "audio-capture",
                message: "无法启动麦克风录音：\(error.localizedDescription)"
            )
            return
        }

        audioEngine = engine
        recognitionRequest = request
        speechRecognizer = recognizer

        let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async {
                guard let self = self,
                      !self.isSessionFinalized,
                      self.activeSessionId == sessionId,
                      self.pipelineGeneration == generation else { return }
                if let result = result {
                    self.handleRecognitionResult(
                        result,
                        sessionId: sessionId,
                        generation: generation
                    )
                    if self.isSessionFinalized || self.activeSessionId != sessionId {
                        return
                    }
                }
                if let error = error {
                    self.handleRecognitionError(
                        error,
                        sessionId: sessionId,
                        generation: generation,
                        wasOnDevice: useOnDevice
                    )
                }
            }
        }
        recognitionTask = task
        log("nativeVoice started session=\(sessionId) gen=\(generation) lang=\(effectiveLang) requested=\(activeLang) onDevice=\(useOnDevice)")
        emitEvent([
            "type": "voiceState",
            "sessionId": sessionId,
            "state": "listening",
            "lang": effectiveLang,
            "onDevice": useOnDevice,
        ])
    }

    private func handleRecognitionError(_ error: Error, sessionId: String, generation: UInt64, wasOnDevice: Bool) {
        guard !isSessionFinalized, activeSessionId == sessionId, pipelineGeneration == generation else { return }
        let nsErr = error as NSError
        let code = nsErr.code
        let desc = nsErr.localizedDescription
        let lowerDesc = desc.lowercased()
        log("nativeVoice error session=\(sessionId) domain=\(nsErr.domain) code=\(code) onDevice=\(wasOnDevice) desc=\(desc)")

        // User/system cancellation
        if code == 216 || code == 301 || lowerDesc.contains("cancel") {
            finishSession(sessionId: sessionId, reason: "cancelled")
            return
        }

        // Silence / no speech detected
        let isNoSpeech = code == 1110 || code == 203 || lowerDesc.contains("no speech")
        if isNoSpeech {
            if hasDeliveredTranscript {
                finishSession(sessionId: sessionId, reason: "final")
            } else {
                failSession(sessionId: sessionId, code: "no-speech", message: "未检测到语音输入，已自动结束")
            }
            return
        }

        // One-time fallback to server recognition if on-device model/asset isn't available yet
        if wasOnDevice && !didFallbackToServer && !hasDeliveredTranscript {
            didFallbackToServer = true
            log("nativeVoice on-device failed before transcript, retrying with server recognition session=\(sessionId)")
            teardownActiveEngineAndTask()
            resetTranscriptAccumulation()
            beginRecognitionPipeline(sessionId: sessionId, preferOnDevice: false)
            return
        }

        // Avoid flashing a red error toast after text was already captured
        if hasDeliveredTranscript {
            finishSession(sessionId: sessionId, reason: "final")
            return
        }

        if code == 1101 || code == 1107 || code == 1700 || code == 201 {
            failSession(
                sessionId: sessionId,
                code: "service-not-allowed",
                message: "系统语音识别服务暂不可用（错误 \(code)），请在「系统设置 → 键盘 → 听写」确认已开启听写，或检查语音识别权限"
            )
            return
        }

        if nsErr.domain == NSURLErrorDomain || lowerDesc.contains("network") || lowerDesc.contains("internet") {
            failSession(
                sessionId: sessionId,
                code: "network",
                message: "语音识别网络服务暂时不可用，请检查网络连接后重试"
            )
            return
        }

        failSession(
            sessionId: sessionId,
            code: "start_failed",
            message: "语音听写出错：\(desc)"
        )
    }

    private func resetTranscriptAccumulation() {
        committedText = ""
        activeUtteranceText = ""
        lastEmittedTranscript = ""
        lastEmittedIsFinal = false
        lastSegmentFirstTimestamp = nil
        lastSegmentEndTimestamp = nil
        lastTranscriptWallTime = 0
        transcriptEventSeq = 0
    }

    private func stripTrailingPunctuation(_ text: String) -> String {
        let punctSet = CharacterSet(charactersIn: " \t\n\r.,!?;:，。！？；：、…~～")
        var scalars = text.unicodeScalars
        while let last = scalars.last, punctSet.contains(last) {
            scalars.removeLast()
        }
        return String(scalars)
    }

    private func isAsciiAlnum(_ ch: Character?) -> Bool {
        guard let scalar = ch?.unicodeScalars.first, ch?.unicodeScalars.count == 1 else {
            return false
        }
        return (scalar.value >= 48 && scalar.value <= 57)
            || (scalar.value >= 65 && scalar.value <= 90)
            || (scalar.value >= 97 && scalar.value <= 122)
    }

    private func commonPrefixLength(_ a: String, _ b: String) -> Int {
        var count = 0
        var iA = a.startIndex
        var iB = b.startIndex
        while iA < a.endIndex && iB < b.endIndex && a[iA] == b[iB] {
            count += 1
            iA = a.index(after: iA)
            iB = b.index(after: iB)
        }
        return count
    }

    private func commonSuffixLength(_ a: String, _ b: String) -> Int {
        let aChars = Array(a)
        let bChars = Array(b)
        let limit = min(aChars.count, bChars.count)
        var count = 0
        while count < limit && aChars[aChars.count - 1 - count] == bChars[bChars.count - 1 - count] {
            count += 1
        }
        return count
    }

    private func longestCommonSubstringLength(_ a: String, _ b: String) -> Int {
        let aAll = Array(a)
        let bAll = Array(b)
        guard !aAll.isEmpty && !bAll.isEmpty else { return 0 }
        let s1 = aAll.count > 96 ? Array(aAll.suffix(96)) : aAll
        let s2 = bAll.count > 96 ? Array(bAll.prefix(96)) : bAll
        var prev = Array(repeating: 0, count: s2.count + 1)
        var best = 0
        for i in 1...s1.count {
            var curr = Array(repeating: 0, count: s2.count + 1)
            for j in 1...s2.count {
                if s1[i - 1] == s2[j - 1] {
                    curr[j] = prev[j - 1] + 1
                    if curr[j] > best {
                        best = curr[j]
                    }
                }
            }
            prev = curr
        }
        return best
    }

    private func positionalOverlapRatio(_ a: String, _ b: String) -> Double {
        let aChars = Array(a)
        let bChars = Array(b)
        let limit = min(aChars.count, bChars.count)
        guard limit > 0 else { return 0 }
        var same = 0
        for i in 0..<limit where aChars[i] == bChars[i] {
            same += 1
        }
        return Double(same) / Double(limit)
    }

    private func isSameUtteranceRevision(_ prev: String, _ next: String) -> Bool {
        let prevCore = stripTrailingPunctuation(prev)
        let nextCore = stripTrailingPunctuation(next)
        let a = prevCore.isEmpty ? prev : prevCore
        let b = nextCore.isEmpty ? next : nextCore
        if next.hasPrefix(prev) || prev.hasPrefix(next) { return true }
        if a.count >= 2 && (next.hasPrefix(a) || b.hasPrefix(a) || b.contains(a)) { return true }
        if b.count >= 2 && a.contains(b) { return true }
        if commonPrefixLength(a, b) >= 2 { return true }

        // 1-2 char head homophone correction (e.g. "给我发一下语音输入" -> "帮我发一下语音输入的问题")
        let aChars = Array(a)
        if aChars.count >= 3 {
            let tail1 = String(aChars.dropFirst(1))
            if tail1.count >= 3 && b.contains(tail1) { return true }
        }
        if aChars.count >= 5 {
            let tail2 = String(aChars.dropFirst(2))
            if tail2.count >= 3 && b.contains(tail2) { return true }
        }

        let suffixLen = commonSuffixLength(a, b)
        let minLen = min(a.count, b.count)
        if suffixLen >= 3 || (minLen <= 4 && suffixLen >= 2) { return true }

        if minLen >= 3 {
            let lcsLen = longestCommonSubstringLength(a, b)
            if lcsLen >= 3 && Double(lcsLen) / Double(a.count) >= 0.5 { return true }
        }

        if b.count >= a.count && positionalOverlapRatio(a, b) >= 0.5 { return true }
        return false
    }

    private func mergeOverlappingTranscript(_ base: String, _ next: String) -> String {
        let aTrim = base.trimmingCharacters(in: .whitespacesAndNewlines)
        let bTrim = next.trimmingCharacters(in: .whitespacesAndNewlines)
        if aTrim.isEmpty { return bTrim }
        if bTrim.isEmpty { return aTrim }

        let aCore = stripTrailingPunctuation(aTrim)
        let bCore = stripTrailingPunctuation(bTrim)

        if aTrim == bTrim { return aTrim }
        if !aCore.isEmpty && !bCore.isEmpty && aCore == bCore {
            return bTrim.count >= aTrim.count ? bTrim : aTrim
        }
        if bTrim.hasPrefix(aTrim) {
            return bTrim
        }
        if aCore.count >= 2 && bTrim.hasPrefix(aCore) {
            return bTrim
        }
        if bTrim.count >= 2 && aTrim.hasSuffix(bTrim) {
            return aTrim
        }
        if bCore.count >= 2 && aCore.hasSuffix(bCore) {
            if aTrim == aCore && bTrim.count > bCore.count {
                let tailIdx = bTrim.index(bTrim.startIndex, offsetBy: bCore.count)
                return aTrim + String(bTrim[tailIdx...])
            }
            return aTrim
        }

        // Suffix-prefix overlap dedup (require >= 2 chars and ASCII word boundary)
        let aChars = Array(aTrim)
        let bChars = Array(bTrim)
        let maxK = min(aChars.count, bChars.count)
        if maxK >= 2 {
            for k in stride(from: maxK, through: 2, by: -1) {
                var matched = true
                for offset in 0..<k {
                    if aChars[aChars.count - k + offset] != bChars[offset] {
                        matched = false
                        break
                    }
                }
                if !matched { continue }
                let overlapStr = String(bChars[0..<k])
                if overlapStr.trimmingCharacters(in: .whitespacesAndNewlines).count < 2 {
                    continue
                }
                let containsNonAscii = overlapStr.unicodeScalars.contains { $0.value > 127 }
                if !containsNonAscii {
                    let beforeOverlap = aChars.count > k ? aChars[aChars.count - k - 1] : nil
                    let afterOverlap = bChars.count > k ? bChars[k] : nil
                    if isAsciiAlnum(beforeOverlap) || isAsciiAlnum(afterOverlap) {
                        continue
                    }
                }
                let tail = String(bChars[k...])
                return aTrim + tail
            }
        }

        let sep = (isAsciiAlnum(aTrim.last) && isAsciiAlnum(bTrim.first)) ? " " : ""
        return "\(aTrim)\(sep)\(bTrim)"
    }

    private func mergeTranscriptOrFallback(_ committed: String, _ active: String, _ fallback: String) -> String {
        let merged = mergeOverlappingTranscript(committed, active)
        return merged.isEmpty ? fallback : merged
    }

    private func handleRecognitionResult(
        _ result: SFSpeechRecognitionResult,
        sessionId: String,
        generation: UInt64
    ) {
        guard !isSessionFinalized,
              activeSessionId == sessionId,
              pipelineGeneration == generation else { return }

        let rawText = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
        let segments = result.bestTranscription.segments
        let firstTs = segments.first?.timestamp
        let endTs = segments.last.map { $0.timestamp + $0.duration }
        let nowWall = ProcessInfo.processInfo.systemUptime

        if rawText.isEmpty {
            if !result.isFinal {
                if !activeUtteranceText.isEmpty {
                    committedText = mergeOverlappingTranscript(committedText, activeUtteranceText)
                    activeUtteranceText = ""
                }
                return
            }
            let finalAgg = mergeTranscriptOrFallback(committedText, activeUtteranceText, lastEmittedTranscript)
            if !finalAgg.isEmpty && (finalAgg != lastEmittedTranscript || !lastEmittedIsFinal) {
                lastEmittedTranscript = finalAgg
                lastEmittedIsFinal = true
                transcriptEventSeq &+= 1
                hasDeliveredTranscript = true
                emitEvent([
                    "type": "voiceTranscript",
                    "sessionId": sessionId,
                    "transcript": finalAgg,
                    "isFinal": true,
                    "seq": transcriptEventSeq,
                    "aggregated": true,
                ])
            }
            finishSession(sessionId: sessionId, reason: "final")
            return
        }

        if activeUtteranceText.isEmpty {
            activeUtteranceText = rawText
        } else {
            let prev = activeUtteranceText

            if !committedText.isEmpty && rawText.hasPrefix(committedText) {
                committedText = ""
                activeUtteranceText = rawText
            } else if !result.isFinal && prev.count >= 4 && prev.hasPrefix(rawText) && rawText.count * 2 < prev.count {
                // Suppress transient partial shrinkage jitter before finalization
                return
            } else {
                let isSameUtterance = isSameUtteranceRevision(prev, rawText)

                var tsReset = false
                if let ft = firstTs, let prevFirst = lastSegmentFirstTimestamp {
                    if ft + 0.08 < prevFirst {
                        tsReset = true
                    } else if let prevEnd = lastSegmentEndTimestamp,
                              ft >= prevEnd - 0.12 && ft > prevFirst + 0.4 {
                        tsReset = true
                    }
                }
                let wallPaused = lastTranscriptWallTime > 0 && (nowWall - lastTranscriptWallTime) >= 0.8

                // Only split into a new committed segment when the text is NOT a same-utterance revision
                // AND there is an actual acoustic timestamp reset or wall-clock pause (never force-split
                // purely by length while firstTs is continuous and unpaused).
                if !isSameUtterance && prev.count >= 2 && (tsReset || wallPaused) {
                    committedText = mergeOverlappingTranscript(committedText, prev)
                    activeUtteranceText = rawText
                } else {
                    activeUtteranceText = rawText
                }
            }
        }

        lastSegmentFirstTimestamp = firstTs
        lastSegmentEndTimestamp = endTs
        lastTranscriptWallTime = nowWall

        let merged = mergeOverlappingTranscript(committedText, activeUtteranceText)
        if !merged.isEmpty {
            let isDuplicateFrame =
                merged == lastEmittedTranscript
                && (result.isFinal == lastEmittedIsFinal || (!result.isFinal && lastEmittedIsFinal))
            if !isDuplicateFrame {
                hasDeliveredTranscript = true
                lastEmittedTranscript = merged
                lastEmittedIsFinal = result.isFinal
                transcriptEventSeq &+= 1
                emitEvent([
                    "type": "voiceTranscript",
                    "sessionId": sessionId,
                    "transcript": merged,
                    "isFinal": result.isFinal,
                    "seq": transcriptEventSeq,
                    "aggregated": true,
                ])
            }
        }

        if result.isFinal {
            finishSession(sessionId: sessionId, reason: "final")
        }
    }

    private func finishSession(sessionId: String, reason: String) {
        guard !isSessionFinalized, activeSessionId == sessionId else { return }
        isSessionFinalized = true
        activeSessionId = nil
        teardownActiveEngineAndTask()
        resetTranscriptAccumulation()
        emitEvent([
            "type": "voiceEnd",
            "sessionId": sessionId,
            "reason": reason,
        ])
    }

    private func failSession(sessionId: String, code: String, message: String) {
        guard !isSessionFinalized, activeSessionId == sessionId else { return }
        isSessionFinalized = true
        activeSessionId = nil
        teardownActiveEngineAndTask()
        resetTranscriptAccumulation()
        emitEvent([
            "type": "voiceError",
            "sessionId": sessionId,
            "code": code,
            "message": message,
        ])
    }

    private func teardownActiveEngineAndTask() {
        pipelineGeneration &+= 1
        if let obs = configChangeObserver {
            NotificationCenter.default.removeObserver(obs)
            configChangeObserver = nil
        }
        if let engine = audioEngine {
            if engine.isRunning {
                engine.stop()
            }
            engine.inputNode.removeTap(onBus: 0)
            audioEngine = nil
        }
        if let req = recognitionRequest {
            req.endAudio()
            recognitionRequest = nil
        }
        if let task = recognitionTask {
            task.cancel()
            recognitionTask = nil
        }
        speechRecognizer = nil
    }
}

// MARK: - Remote Viewport JPEG Stream, Input Injection, Host Banner & Soft-Lock Privacy Curtain

internal let REMOTE_CGEVENT_USER_DATA_MAGIC: Int64 = 0x5742524D43474556

internal enum RemoteViewportFrameCodec {
    static let minMaxWidth: Int = 360
    static let maxMaxWidth: Int = 1280
    static let defaultMaxWidth: Int = 960
    static let minJpegQuality: Double = 0.25
    static let maxJpegQuality: Double = 0.95
    static let defaultJpegQuality: Double = 0.68
    static let maxInFlightFrames: Int = 2
    static let ackWatchdogSeconds: TimeInterval = 2.5
    static let burstFpsInterval: TimeInterval = 0.2
    static let idleFpsInterval: TimeInterval = 1.0
    static let burstDurationSeconds: TimeInterval = 1.8

    static func clampMaxWidth(_ raw: Int?) -> Int {
        guard let v = raw, v > 0 else { return defaultMaxWidth }
        return min(max(v, minMaxWidth), maxMaxWidth)
    }

    static func clampQuality(_ raw: Double?) -> Double {
        guard let raw = raw, raw.isFinite, raw > 0 else { return defaultJpegQuality }
        let normalized = raw > 1.0 ? (raw / 100.0) : raw
        return min(max(normalized, minJpegQuality), maxJpegQuality)
    }

    static func fnv1a64(_ data: Data) -> UInt64 {
        var hash: UInt64 = 0xcbf29ce484222325
        let prime: UInt64 = 0x100000001b3
        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
            let count = rawBuf.count
            for i in 0..<count {
                hash ^= UInt64(base[i])
                hash = hash &* prime
            }
        }
        return hash
    }

    static func encodeBinaryFrame(metaJSON: Data, jpegData: Data) -> Data {
        var metaLenBE = UInt32(metaJSON.count).bigEndian
        var packet = Data(capacity: 4 + metaJSON.count + jpegData.count)
        withUnsafeBytes(of: &metaLenBE) { bytes in
            packet.append(contentsOf: bytes)
        }
        packet.append(metaJSON)
        packet.append(jpegData)
        return packet
    }

    static func decodeBinaryFrame(_ packet: Data) -> (metaJSON: Data, jpegData: Data)? {
        guard packet.count >= 4 else { return nil }
        let s = packet.startIndex
        let len = (UInt32(packet[s]) << 24)
            | (UInt32(packet[s + 1]) << 16)
            | (UInt32(packet[s + 2]) << 8)
            | UInt32(packet[s + 3])
        let metaLen = Int(len)
        guard metaLen >= 0, packet.count >= 4 + metaLen else { return nil }
        let metaStart = packet.index(s, offsetBy: 4)
        let metaEnd = packet.index(metaStart, offsetBy: metaLen)
        return (packet.subdata(in: metaStart..<metaEnd), packet.subdata(in: metaEnd..<packet.endIndex))
    }

    static func encodeJPEG(from cgImage: CGImage, quality: Double) -> (data: Data, width: Int, height: Int)? {
        guard let mutableData = CFDataCreateMutable(kCFAllocatorDefault, 0) else {
            return nil
        }
        guard let destination = CGImageDestinationCreateWithData(
            mutableData,
            "public.jpeg" as CFString,
            1,
            nil
        ) else {
            return nil
        }
        let q = clampQuality(quality)
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: q,
        ]
        CGImageDestinationAddImage(destination, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else {
            return nil
        }
        return (data: mutableData as Data, width: cgImage.width, height: cgImage.height)
    }
}

internal enum SoftLockTriggerPolicy {
    static let remoteCGEventUserDataMagic: Int64 = REMOTE_CGEVENT_USER_DATA_MAGIC
    static let mouseMoveTriggerThresholdPt: CGFloat = 12.0
    static let defaultAutoLockMinutes: Int = 120
    static let minAutoLockMinutes: Int = 1
    static let maxAutoLockMinutes: Int = 1440
    static let curtainContainerAlpha: CGFloat = 0.995

    static func normalizeStyle(_ raw: String?) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed == "wallpaper" ? "wallpaper" : "black"
    }

    static func clampAutoLockMinutes(_ raw: Int?) -> Int {
        guard let v = raw, v > 0 else { return defaultAutoLockMinutes }
        return min(max(v, minAutoLockMinutes), maxAutoLockMinutes)
    }

    static func shouldIgnoreSyntheticEvent(userData: Int64) -> Bool {
        userData == remoteCGEventUserDataMagic
    }

    static func isPhysicalLockedUseEvent(sourcePid: Int64, userData: Int64) -> Bool {
        sourcePid == 0 && userData != remoteCGEventUserDataMagic
    }

    static func shouldIgnoreLockedUseEvent(sourcePid: Int64, userData: Int64) -> Bool {
        !isPhysicalLockedUseEvent(sourcePid: sourcePid, userData: userData)
    }

    static func shouldTriggerOnMouseMove(
        initial: NSPoint,
        current: NSPoint,
        threshold: CGFloat = mouseMoveTriggerThresholdPt
    ) -> Bool {
        let dx = current.x - initial.x
        let dy = current.y - initial.y
        return hypot(dx, dy) > threshold
    }
}

private enum SystemScreenLock {
    private typealias SACLockScreenImmediateFn = @convention(c) () -> Int32
    private static let lockFnLock = NSLock()
    private static var didLookupSAC = false
    private static var cachedSACFn: SACLockScreenImmediateFn?

    static func isSessionScreenLocked() -> Bool? {
        guard let sessionDict = CGSessionCopyCurrentDictionary() as? [String: Any],
              let locked = sessionDict["CGSSessionScreenIsLocked"] as? Bool else {
            return nil
        }
        return locked
    }

    static func currentSessionUUID() -> String? {
        guard let sessionDict = CGSessionCopyCurrentDictionary() as? [String: Any],
              let uuid = sessionDict["CGSSessionUniqueSessionUUID"] as? String else {
            return nil
        }
        let trimmed = uuid.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    @discardableResult
    static func invokeSACLockScreenImmediate() -> Bool {
        let fn: SACLockScreenImmediateFn? = {
            lockFnLock.lock()
            defer { lockFnLock.unlock() }
            if didLookupSAC {
                return cachedSACFn
            }
            didLookupSAC = true
            let frameworkPath = "/System/Library/PrivateFrameworks/login.framework/Versions/Current/login"
            if let handle = dlopen(frameworkPath, RTLD_LAZY),
               let sym = dlsym(handle, "SACLockScreenImmediate") {
                cachedSACFn = unsafeBitCast(sym, to: SACLockScreenImmediateFn.self)
            }
            return cachedSACFn
        }()
        guard let fn = fn else {
            return false
        }
        return fn() == 0
    }

    static func triggerDisplaySleepFallback() {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/pmset")
        proc.arguments = ["displaysleepnow"]
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try? proc.run()
    }

    static func lockImmediately() {
        if invokeSACLockScreenImmediate() {
            return
        }
        triggerDisplaySleepFallback()
    }
}

private struct RemoteDisplayState: Equatable {
    let screenLocked: Bool
    let displayAsleep: Bool
    let softLockActive: Bool
    let softLockStyle: String
    let accessibilityGranted: Bool
    let windowMinimized: Bool
    let lockedUseActive: Bool
    let keychainLocked: Bool?

    func toPayload(type: String) -> [String: Any] {
        var payload: [String: Any] = [
            "type": type,
            "screenLocked": screenLocked,
            "displayAsleep": displayAsleep,
            "softLockActive": softLockActive,
            "softLockStyle": softLockStyle,
            "accessibilityGranted": accessibilityGranted,
            "windowMinimized": windowMinimized,
            "lockedUseActive": lockedUseActive,
        ]
        if let keychainLocked = keychainLocked {
            payload["keychainLocked"] = keychainLocked
        }
        return payload
    }
}

private final class RemoteControlBannerView: NSView {
    var onDisconnect: (() -> Void)?

    private let dotView = NSView()
    private let label = NSTextField(labelWithString: "手机远程查看/操控中")
    private let disconnectButton = NSButton(title: "断开", target: nil, action: nil)
    private var themeName: String = "dark"

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setupUI()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setupUI()
    }

    private func setupUI() {
        wantsLayer = true
        layer?.cornerRadius = 8
        layer?.borderWidth = 1

        dotView.wantsLayer = true
        dotView.layer?.cornerRadius = 3
        addSubview(dotView)

        label.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        label.lineBreakMode = .byTruncatingTail
        label.alignment = .left
        addSubview(label)

        disconnectButton.isBordered = false
        disconnectButton.wantsLayer = true
        disconnectButton.layer?.cornerRadius = 5
        disconnectButton.layer?.borderWidth = 1
        disconnectButton.font = NSFont.systemFont(ofSize: 11.5, weight: .medium)
        disconnectButton.target = self
        disconnectButton.action = #selector(handleDisconnectTap)
        addSubview(disconnectButton)

        applyColors()
    }

    override func layout() {
        super.layout()
        let h = bounds.height
        let dotSize: CGFloat = 6
        dotView.frame = NSRect(x: 11, y: round((h - dotSize) / 2.0), width: dotSize, height: dotSize)

        let btnW: CGFloat = 44
        let btnH: CGFloat = 22
        let btnX = bounds.width - btnW - 6
        disconnectButton.frame = NSRect(x: btnX, y: round((h - btnH) / 2.0), width: btnW, height: btnH)

        let labelX: CGFloat = 24
        let labelW = max(20, btnX - labelX - 8)
        let labelH: CGFloat = 16
        label.frame = NSRect(x: labelX, y: round((h - labelH) / 2.0) - 0.5, width: labelW, height: labelH)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyColors()
    }

    func applyTheme(_ theme: String) {
        let norm = theme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if norm == "light" || norm == "dark" {
            themeName = norm
        }
        applyColors()
    }

    private func isDarkEffective() -> Bool {
        if let match = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) {
            return match == .darkAqua
        }
        return themeName != "light"
    }

    private func applyColors() {
        let isDark = isDarkEffective()
        let bg = isDark
            ? NSColor(srgbRed: 24.0 / 255.0, green: 24.0 / 255.0, blue: 27.0 / 255.0, alpha: 0.94)
            : NSColor(srgbRed: 248.0 / 255.0, green: 248.0 / 255.0, blue: 249.0 / 255.0, alpha: 0.96)
        let border = isDark
            ? NSColor(white: 1.0, alpha: 0.14)
            : NSColor(white: 0.0, alpha: 0.12)
        let fg = isDark
            ? NSColor(srgbRed: 228.0 / 255.0, green: 228.0 / 255.0, blue: 231.0 / 255.0, alpha: 1.0)
            : NSColor(srgbRed: 39.0 / 255.0, green: 39.0 / 255.0, blue: 42.0 / 255.0, alpha: 1.0)
        let dot = isDark
            ? NSColor(srgbRed: 161.0 / 255.0, green: 161.0 / 255.0, blue: 170.0 / 255.0, alpha: 0.9)
            : NSColor(srgbRed: 113.0 / 255.0, green: 113.0 / 255.0, blue: 122.0 / 255.0, alpha: 0.9)
        let btnBg = isDark
            ? NSColor(white: 1.0, alpha: 0.08)
            : NSColor(white: 0.0, alpha: 0.05)
        let btnBorder = isDark
            ? NSColor(white: 1.0, alpha: 0.16)
            : NSColor(white: 0.0, alpha: 0.14)

        layer?.backgroundColor = bg.cgColor
        layer?.borderColor = border.cgColor
        dotView.layer?.backgroundColor = dot.cgColor
        label.textColor = fg

        disconnectButton.layer?.backgroundColor = btnBg.cgColor
        disconnectButton.layer?.borderColor = btnBorder.cgColor
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        disconnectButton.attributedTitle = NSAttributedString(
            string: "断开",
            attributes: [
                .font: NSFont.systemFont(ofSize: 11.5, weight: .medium),
                .foregroundColor: fg,
                .paragraphStyle: paragraph,
            ]
        )
    }

    @objc private func handleDisconnectTap() {
        onDisconnect?()
    }
}

private final class SoftLockCurtainPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(screenFrame: NSRect) {
        super.init(
            contentRect: screenFrame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        level = .screenSaver
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        sharingType = .none
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        acceptsMouseMovedEvents = true
        ignoresMouseEvents = false
    }
}

private final class SoftLockCurtainContentView: NSView {
    static let softLockHintText = "远程托管遮罩已开启 · 轻触键鼠立即锁定 Mac"
    static let lockedUseHintText = "Agent Workbench 正在执行受控任务 · 轻触键鼠立即锁定 Mac"

    var onMouseMoved: ((NSEvent) -> Void)?
    private var styleName: String = "black"
    private var wallpaperImage: NSImage?
    private var hintText: String = SoftLockCurtainContentView.softLockHintText
    private var mouseTrackingArea: NSTrackingArea?
    private let clockLabel = NSTextField(labelWithString: "")
    private let dateLabel = NSTextField(labelWithString: "")
    private let hintLabel = NSTextField(labelWithString: SoftLockCurtainContentView.softLockHintText)

    private static let timeFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "HH:mm"
        return df
    }()

    private static let dateFormatter: DateFormatter = {
        let df = DateFormatter()
        df.locale = Locale(identifier: "zh_CN")
        df.dateFormat = "M月d日 EEEE"
        return df
    }()

    init(frame: NSRect, style: String, wallpaperImage: NSImage?, hintText: String = SoftLockCurtainContentView.softLockHintText) {
        self.styleName = SoftLockTriggerPolicy.normalizeStyle(style)
        self.wallpaperImage = wallpaperImage
        self.hintText = hintText
        super.init(frame: frame)
        setupView()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setupView()
    }

    private func setupView() {
        wantsLayer = true
        // Keep alphaValue = 0.995 so macOS WindowServer does NOT classify the underlying
        // AgentWorkbench window as occluded, keeping WKWebView visibilityState === 'visible'
        // and allowing takeSnapshot to continue rendering frames cleanly.
        alphaValue = SoftLockTriggerPolicy.curtainContainerAlpha

        clockLabel.alignment = .center
        clockLabel.isBezeled = false
        clockLabel.drawsBackground = false
        clockLabel.isEditable = false
        clockLabel.isSelectable = false
        clockLabel.font = NSFont.monospacedDigitSystemFont(ofSize: 78, weight: .ultraLight)
        addSubview(clockLabel)

        dateLabel.alignment = .center
        dateLabel.isBezeled = false
        dateLabel.drawsBackground = false
        dateLabel.isEditable = false
        dateLabel.isSelectable = false
        dateLabel.font = NSFont.systemFont(ofSize: 16, weight: .regular)
        addSubview(dateLabel)

        hintLabel.stringValue = hintText
        hintLabel.alignment = .center
        hintLabel.isBezeled = false
        hintLabel.drawsBackground = false
        hintLabel.isEditable = false
        hintLabel.isSelectable = false
        hintLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        addSubview(hintLabel)

        applyAppearanceForStyle()
        updateClock()
        updateTrackingAreas()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let existing = mouseTrackingArea {
            removeTrackingArea(existing)
            mouseTrackingArea = nil
        }
        let area = NSTrackingArea(
            rect: bounds,
            options: [.activeAlways, .mouseMoved, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(area)
        mouseTrackingArea = area
    }

    override func mouseMoved(with event: NSEvent) {
        onMouseMoved?(event)
    }

    func update(style: String, wallpaperImage: NSImage?, hintText: String) {
        self.styleName = SoftLockTriggerPolicy.normalizeStyle(style)
        self.wallpaperImage = wallpaperImage
        self.hintText = hintText
        hintLabel.stringValue = hintText
        applyAppearanceForStyle()
        needsDisplay = true
    }

    func updateClock() {
        let now = Date()
        clockLabel.stringValue = Self.timeFormatter.string(from: now)
        dateLabel.stringValue = Self.dateFormatter.string(from: now)
    }

    private func applyAppearanceForStyle() {
        let isWallpaper = (styleName == "wallpaper")
        clockLabel.textColor = isWallpaper
            ? NSColor(white: 1.0, alpha: 0.88)
            : NSColor(white: 1.0, alpha: 0.24)
        dateLabel.textColor = isWallpaper
            ? NSColor(white: 1.0, alpha: 0.68)
            : NSColor(white: 1.0, alpha: 0.18)
        hintLabel.textColor = isWallpaper
            ? NSColor(white: 1.0, alpha: 0.56)
            : NSColor(white: 1.0, alpha: 0.16)
    }

    override func layout() {
        super.layout()
        let w = bounds.width
        let h = bounds.height
        let centerY = round(h * 0.54)
        clockLabel.frame = NSRect(x: 40, y: centerY - 24, width: max(200, w - 80), height: 96)
        dateLabel.frame = NSRect(x: 40, y: centerY - 54, width: max(200, w - 80), height: 24)
        hintLabel.frame = NSRect(x: 40, y: 42, width: max(200, w - 80), height: 22)
    }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.setFill()
        bounds.fill()

        if styleName == "wallpaper", let img = wallpaperImage, img.size.width > 0, img.size.height > 0 {
            let scale = max(bounds.width / img.size.width, bounds.height / img.size.height)
            let drawW = img.size.width * scale
            let drawH = img.size.height * scale
            let drawRect = NSRect(
                x: (bounds.width - drawW) / 2.0,
                y: (bounds.height - drawH) / 2.0,
                width: drawW,
                height: drawH
            )
            img.draw(in: drawRect, from: .zero, operation: .sourceOver, fraction: 1.0)

            // Subtle dark scrim + soft edge vignette for calm readability
            NSColor(white: 0.0, alpha: 0.32).setFill()
            bounds.fill()

            if let gradient = NSGradient(
                starting: NSColor(white: 0.0, alpha: 0.06),
                ending: NSColor(white: 0.0, alpha: 0.52)
            ) {
                gradient.draw(in: bounds, relativeCenterPosition: .zero)
            }
        }
    }
}

private final class SoftLockCurtainController {
    enum Mode: String {
        case softLock = "soft_lock"
        case lockedUse = "locked_use"
    }

    private(set) var isActive: Bool = false
    private(set) var mode: Mode = .softLock
    private(set) var style: String = "black"
    private(set) var autoLockMinutes: Int = SoftLockTriggerPolicy.defaultAutoLockMinutes

    private let onStateChanged: () -> Void
    private let log: (String) -> Void
    var onImmediateSystemLock: ((String) -> Void)?

    private var panels: [SoftLockCurtainPanel] = []
    private var contentViews: [SoftLockCurtainContentView] = []
    private var localEventMonitor: Any?
    private var globalEventMonitor: Any?
    private var eventTap: CFMachPort?
    private var eventTapRunLoopSource: CFRunLoopSource?
    private var appObservers: [NSObjectProtocol] = []
    private var clockTimer: Timer?
    private var autoLockWorkItem: DispatchWorkItem?
    private var powerActivityToken: NSObjectProtocol?
    private var initialMouseLocation: NSPoint = .zero
    private var initialTapMouseLocation: CGPoint?
    private var armedAtUptime: TimeInterval = 0
    private var isLockingOut: Bool = false
    private var passThroughRefCount: Int = 0
    private var isPhysicalInputArmed: Bool = false
    private var lockedUseRelockDispatched: Bool = false
    private var lockedUsePhysicalInputHandler: ((String) -> Void)?

    init(onStateChanged: @escaping () -> Void, log: @escaping (String) -> Void) {
        self.onStateChanged = onStateChanged
        self.log = log
    }

    deinit {
        teardownCurtainInfrastructure()
    }

    private var currentHintText: String {
        mode == .lockedUse
            ? SoftLockCurtainContentView.lockedUseHintText
            : SoftLockCurtainContentView.softLockHintText
    }

    private var shouldIgnoreMouseEventsForPanels: Bool {
        mode == .lockedUse || passThroughRefCount > 0
    }

    func enter(style rawStyle: String, autoLockMinutes rawMinutes: Int?) {
        let nextStyle = SoftLockTriggerPolicy.normalizeStyle(rawStyle)
        let nextMinutes = SoftLockTriggerPolicy.clampAutoLockMinutes(rawMinutes)
        let switchingFromLockedUse = isActive && mode != .softLock

        self.mode = .softLock
        self.style = nextStyle
        self.autoLockMinutes = nextMinutes
        self.lockedUsePhysicalInputHandler = nil
        self.lockedUseRelockDispatched = false
        self.isPhysicalInputArmed = true

        if isActive {
            applyPresentationOptionsForCurrentMode()
            refreshPanelsStyle()
            applyPanelsMouseIgnoreState()
            if switchingFromLockedUse {
                initialMouseLocation = NSEvent.mouseLocation
                initialTapMouseLocation = nil
                armedAtUptime = ProcessInfo.processInfo.systemUptime + 0.5
                installMonitorsAndObservers()
            }
            scheduleAutoLockTimer()
            onStateChanged()
            log("soft-lock updated (style=\(nextStyle), autoLockMinutes=\(nextMinutes))")
            return
        }

        isLockingOut = false
        isActive = true

        applyPresentationOptionsForCurrentMode()

        if powerActivityToken == nil {
            powerActivityToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleDisplaySleepDisabled, .idleSystemSleepDisabled, .userInitiated, .latencyCritical],
                reason: "AgentWorkbench Soft-Lock Curtain"
            )
        }

        buildPanelsForAllScreens()
        initialMouseLocation = NSEvent.mouseLocation
        initialTapMouseLocation = nil
        armedAtUptime = ProcessInfo.processInfo.systemUptime + 0.5

        installMonitorsAndObservers()
        startClockTimer()
        scheduleAutoLockTimer()

        log("soft-lock entered (style=\(nextStyle), screens=\(panels.count), autoLockMinutes=\(nextMinutes))")
        onStateChanged()
    }

    func enterLockedUse(style rawStyle: String, onPhysicalInput: @escaping (String) -> Void) {
        let nextStyle = SoftLockTriggerPolicy.normalizeStyle(rawStyle)
        let switchingFromSoftLock = isActive && mode != .lockedUse

        self.mode = .lockedUse
        self.style = nextStyle
        self.lockedUsePhysicalInputHandler = onPhysicalInput
        self.lockedUseRelockDispatched = false
        self.isPhysicalInputArmed = false

        autoLockWorkItem?.cancel()
        autoLockWorkItem = nil

        if isActive {
            applyPresentationOptionsForCurrentMode()
            refreshPanelsStyle()
            applyPanelsMouseIgnoreState()
            if switchingFromSoftLock {
                initialMouseLocation = NSEvent.mouseLocation
                initialTapMouseLocation = CGEvent(source: nil)?.location
                installMonitorsAndObservers()
            }
            onStateChanged()
            log("locked-use curtain updated (style=\(nextStyle), screens=\(panels.count))")
            return
        }

        isLockingOut = false
        isActive = true

        applyPresentationOptionsForCurrentMode()

        if powerActivityToken == nil {
            powerActivityToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleDisplaySleepDisabled, .idleSystemSleepDisabled, .userInitiated, .latencyCritical],
                reason: "AgentWorkbench Locked Use Curtain"
            )
        }

        buildPanelsForAllScreens()
        initialMouseLocation = NSEvent.mouseLocation
        initialTapMouseLocation = CGEvent(source: nil)?.location
        armedAtUptime = ProcessInfo.processInfo.systemUptime + 0.5

        installMonitorsAndObservers()
        startClockTimer()

        log("locked-use curtain entered (style=\(nextStyle), screens=\(panels.count), sharingType=none)")
        onStateChanged()
    }

    func armPhysicalInput() {
        guard isActive, mode == .lockedUse else { return }
        initialMouseLocation = NSEvent.mouseLocation
        initialTapMouseLocation = CGEvent(source: nil)?.location
        armedAtUptime = ProcessInfo.processInfo.systemUptime + 0.35
        lockedUseRelockDispatched = false
        isPhysicalInputArmed = true
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: true)
        }
        log("locked-use physical HID monitor armed")
    }

    func updateStyle(_ rawStyle: String) {
        let nextStyle = SoftLockTriggerPolicy.normalizeStyle(rawStyle)
        self.style = nextStyle
        if isActive {
            refreshPanelsStyle()
            onStateChanged()
        }
    }

    func touchRemoteActivity() {
        guard isActive, mode == .softLock else { return }
        scheduleAutoLockTimer()
    }

    func setCurtainsIgnoreMouseEvents(_ ignore: Bool) {
        if ignore {
            passThroughRefCount += 1
            if passThroughRefCount == 1 {
                applyPanelsMouseIgnoreState()
            }
        } else {
            guard passThroughRefCount > 0 else { return }
            passThroughRefCount -= 1
            if passThroughRefCount == 0 {
                applyPanelsMouseIgnoreState()
                if isActive && mode == .softLock {
                    initialMouseLocation = NSEvent.mouseLocation
                }
            }
        }
    }

    func resetCurtainsIgnoreMouseEvents() {
        passThroughRefCount = 0
        applyPanelsMouseIgnoreState()
        if isActive && mode == .softLock {
            initialMouseLocation = NSEvent.mouseLocation
        }
    }

    func exit(notify: Bool = true) {
        let wasActive = isActive
        let previousMode = mode
        teardownCurtainInfrastructure()
        isActive = false
        isLockingOut = false
        if wasActive {
            log("\(previousMode == .lockedUse ? "locked-use curtain" : "soft-lock") exited without locking Mac")
            if notify {
                onStateChanged()
            }
        }
    }

    func triggerImmediateSystemLock(reason: String) {
        guard !isLockingOut else { return }
        if mode == .lockedUse, let handler = lockedUsePhysicalInputHandler {
            dispatchLockedUsePhysicalRelock(reason: reason, handler: handler)
            return
        }

        isLockingOut = true
        let wasActive = isActive
        teardownCurtainInfrastructure()
        isActive = false

        onImmediateSystemLock?(reason)
        log("soft-lock triggering immediate Mac system lock (reason=\(reason), wasActive=\(wasActive))")
        onStateChanged()
        SystemScreenLock.lockImmediately()
        isLockingOut = false
    }

    private func applyPresentationOptionsForCurrentMode() {
        if mode == .lockedUse {
            NSApp.presentationOptions = [
                .hideDock,
                .hideMenuBar,
            ]
        } else {
            NSApp.activate(ignoringOtherApps: true)
            NSApp.presentationOptions = [
                .hideDock,
                .hideMenuBar,
                .disableProcessSwitching,
                .disableForceQuit,
                .disableHideApplication,
            ]
        }
    }

    private func applyPanelsMouseIgnoreState() {
        let ignore = shouldIgnoreMouseEventsForPanels
        for panel in panels {
            panel.ignoresMouseEvents = ignore
        }
    }

    private func loadWallpaperImage(for screen: NSScreen) -> NSImage? {
        guard style == "wallpaper" else { return nil }
        guard let url = NSWorkspace.shared.desktopImageURL(for: screen) else { return nil }
        return NSImage(contentsOf: url)
    }

    private func buildPanelsForAllScreens() {
        teardownPanelsOnly()
        let ignoreMouse = shouldIgnoreMouseEventsForPanels
        let hint = currentHintText
        for screen in NSScreen.screens {
            let panel = SoftLockCurtainPanel(screenFrame: screen.frame)
            let wallpaper = loadWallpaperImage(for: screen)
            let view = SoftLockCurtainContentView(
                frame: NSRect(origin: .zero, size: screen.frame.size),
                style: style,
                wallpaperImage: wallpaper,
                hintText: hint
            )
            view.autoresizingMask = [.width, .height]
            view.onMouseMoved = { [weak self] event in
                _ = self?.handleMouseMovedEvent(event)
            }
            panel.contentView = view
            panel.ignoresMouseEvents = ignoreMouse
            panel.setFrame(screen.frame, display: true)
            panel.orderFrontRegardless()
            panels.append(panel)
            contentViews.append(view)
        }
    }

    private func refreshPanelsStyle() {
        let screens = NSScreen.screens
        guard panels.count == screens.count else {
            buildPanelsForAllScreens()
            return
        }
        let hint = currentHintText
        for (idx, screen) in screens.enumerated() {
            let wallpaper = loadWallpaperImage(for: screen)
            contentViews[idx].update(style: style, wallpaperImage: wallpaper, hintText: hint)
            panels[idx].setFrame(screen.frame, display: true)
            panels[idx].orderFrontRegardless()
        }
    }

    private func teardownPanelsOnly() {
        for panel in panels {
            panel.orderOut(nil)
            panel.close()
        }
        panels.removeAll()
        contentViews.removeAll()
    }

    private func dispatchLockedUsePhysicalRelock(reason: String, handler: @escaping (String) -> Void) {
        guard !lockedUseRelockDispatched else { return }
        lockedUseRelockDispatched = true
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        onImmediateSystemLock?(reason)
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isActive, self.mode == .lockedUse else { return }
            handler(reason)
        }
    }

    private func handleLockedUseCGEvent(type: CGEventType, event: CGEvent) {
        guard isActive, mode == .lockedUse, isPhysicalInputArmed, !isLockingOut, !lockedUseRelockDispatched else {
            return
        }
        let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
        let userData = event.getIntegerValueField(.eventSourceUserData)
        if SoftLockTriggerPolicy.shouldIgnoreLockedUseEvent(sourcePid: pid, userData: userData) {
            switch type {
            case .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
                initialTapMouseLocation = event.location
                if Thread.isMainThread {
                    initialMouseLocation = NSEvent.mouseLocation
                }
            default:
                break
            }
            return
        }

        guard ProcessInfo.processInfo.systemUptime >= armedAtUptime else {
            if type == .mouseMoved {
                initialTapMouseLocation = event.location
            }
            return
        }

        if type == .mouseMoved {
            guard let initial = initialTapMouseLocation else {
                initialTapMouseLocation = event.location
                return
            }
            let current = event.location
            if SoftLockTriggerPolicy.shouldTriggerOnMouseMove(initial: initial, current: current) {
                if let handler = lockedUsePhysicalInputHandler {
                    dispatchLockedUsePhysicalRelock(reason: "physical_mouse_moved", handler: handler)
                }
            }
            return
        }

        if let handler = lockedUsePhysicalInputHandler {
            dispatchLockedUsePhysicalRelock(reason: "physical_input_\(type.rawValue)", handler: handler)
        }
    }

    private func handleNSEventMonitor(_ event: NSEvent) -> Bool {
        guard isActive else { return false }

        if mode == .lockedUse {
            guard isPhysicalInputArmed, !isLockingOut, !lockedUseRelockDispatched else { return false }
            if let cgEvent = event.cgEvent {
                let pid = cgEvent.getIntegerValueField(.eventSourceUnixProcessID)
                let userData = cgEvent.getIntegerValueField(.eventSourceUserData)
                if SoftLockTriggerPolicy.shouldIgnoreLockedUseEvent(sourcePid: pid, userData: userData) {
                    switch event.type {
                    case .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
                        initialMouseLocation = NSEvent.mouseLocation
                    default:
                        break
                    }
                    return false
                }
            }
            guard ProcessInfo.processInfo.systemUptime >= armedAtUptime else {
                if event.type == .mouseMoved {
                    initialMouseLocation = NSEvent.mouseLocation
                }
                return false
            }
            if event.type == .mouseMoved {
                if SoftLockTriggerPolicy.shouldTriggerOnMouseMove(
                    initial: initialMouseLocation,
                    current: NSEvent.mouseLocation
                ) {
                    if let handler = lockedUsePhysicalInputHandler {
                        dispatchLockedUsePhysicalRelock(reason: "physical_mouse_moved", handler: handler)
                    }
                    return true
                }
                return false
            }
            if let handler = lockedUsePhysicalInputHandler {
                dispatchLockedUsePhysicalRelock(reason: "physical_input_\(event.type.rawValue)", handler: handler)
            }
            return true
        }

        if let cgEvent = event.cgEvent {
            let userData = cgEvent.getIntegerValueField(.eventSourceUserData)
            if SoftLockTriggerPolicy.shouldIgnoreSyntheticEvent(userData: userData) {
                switch event.type {
                case .mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
                    initialMouseLocation = NSEvent.mouseLocation
                default:
                    break
                }
                return false
            }
        }

        if event.type == .mouseMoved {
            return handleMouseMovedEvent(event)
        }

        triggerImmediateSystemLock(reason: "physical_input_\(event.type.rawValue)")
        return true
    }

    private func handleMouseMovedEvent(_ event: NSEvent) -> Bool {
        guard isActive else { return false }
        if mode == .lockedUse {
            return handleNSEventMonitor(event)
        }
        if let cgEvent = event.cgEvent {
            let userData = cgEvent.getIntegerValueField(.eventSourceUserData)
            if SoftLockTriggerPolicy.shouldIgnoreSyntheticEvent(userData: userData) {
                initialMouseLocation = NSEvent.mouseLocation
                return false
            }
        }
        guard ProcessInfo.processInfo.systemUptime >= armedAtUptime else {
            initialMouseLocation = NSEvent.mouseLocation
            return false
        }
        if SoftLockTriggerPolicy.shouldTriggerOnMouseMove(
            initial: initialMouseLocation,
            current: NSEvent.mouseLocation
        ) {
            triggerImmediateSystemLock(reason: "physical_mouse_moved")
            return true
        }
        return false
    }

    private func installLockedUseCGEventTap() -> Bool {
        let eventTypes: [CGEventType] = [
            .keyDown,
            .leftMouseDown,
            .rightMouseDown,
            .otherMouseDown,
            .scrollWheel,
            .mouseMoved,
        ]
        var mask: CGEventMask = 0
        for t in eventTypes {
            mask |= (CGEventMask(1) << t.rawValue)
        }

        let callback: CGEventTapCallBack = { _, type, event, refcon in
            guard let refcon = refcon else {
                return Unmanaged.passUnretained(event)
            }
            let controller = Unmanaged<SoftLockCurtainController>.fromOpaque(refcon).takeUnretainedValue()
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if controller.isActive && controller.mode == .lockedUse && !controller.lockedUseRelockDispatched,
                   let tap = controller.eventTap {
                    CGEvent.tapEnable(tap: tap, enable: true)
                }
                return Unmanaged.passUnretained(event)
            }
            controller.handleLockedUseCGEvent(type: type, event: event)
            return Unmanaged.passUnretained(event)
        }

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: refcon
        ) else {
            return false
        }
        guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0) else {
            CFMachPortInvalidate(tap)
            return false
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        self.eventTap = tap
        self.eventTapRunLoopSource = source
        return true
    }

    private func installMonitorsAndObservers() {
        removeMonitorsAndObservers()

        let mask: NSEvent.EventTypeMask = [
            .keyDown,
            .leftMouseDown,
            .rightMouseDown,
            .otherMouseDown,
            .scrollWheel,
            .mouseMoved,
        ]

        if mode == .lockedUse {
            let tapInstalled = installLockedUseCGEventTap()
            if tapInstalled {
                log("locked-use physical HID monitoring via CGEventTap (listenOnly)")
            } else {
                globalEventMonitor = NSEvent.addGlobalMonitorForEvents(matching: mask) { [weak self] event in
                    _ = self?.handleNSEventMonitor(event)
                }
                log("locked-use CGEventTap unavailable; degraded to NSEvent global+local monitors")
            }
            localEventMonitor = NSEvent.addLocalMonitorForEvents(matching: mask) { [weak self] event in
                guard let self = self else { return event }
                _ = self.handleNSEventMonitor(event)
                return event
            }
        } else {
            localEventMonitor = NSEvent.addLocalMonitorForEvents(matching: mask) { [weak self] event in
                guard let self = self, self.isActive else { return event }
                return self.handleNSEventMonitor(event) ? nil : event
            }
        }

        let nc = NotificationCenter.default
        if mode == .softLock {
            appObservers.append(
                nc.addObserver(
                    forName: NSApplication.didResignActiveNotification,
                    object: nil,
                    queue: .main
                ) { [weak self] _ in
                    guard let self = self, self.isActive, self.mode == .softLock else { return }
                    guard ProcessInfo.processInfo.systemUptime >= self.armedAtUptime else { return }
                    self.triggerImmediateSystemLock(reason: "app_resigned_active")
                }
            )
        }
        appObservers.append(
            nc.addObserver(
                forName: NSApplication.didChangeScreenParametersNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self, self.isActive else { return }
                if self.mode == .lockedUse {
                    if !NSScreen.screens.isEmpty {
                        self.buildPanelsForAllScreens()
                    }
                    return
                }
                guard ProcessInfo.processInfo.systemUptime >= self.armedAtUptime else { return }
                self.triggerImmediateSystemLock(reason: "screen_parameters_changed")
            }
        )
        appObservers.append(
            nc.addObserver(
                forName: NSApplication.willTerminateNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                guard let self = self, self.mode != .lockedUse else { return }
                self.exit(notify: false)
            }
        )
    }

    private func removeMonitorsAndObservers() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
            if let source = eventTapRunLoopSource {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            }
            CFMachPortInvalidate(tap)
        }
        eventTapRunLoopSource = nil
        eventTap = nil

        if let globalMonitor = globalEventMonitor {
            NSEvent.removeMonitor(globalMonitor)
            globalEventMonitor = nil
        }
        if let monitor = localEventMonitor {
            NSEvent.removeMonitor(monitor)
            localEventMonitor = nil
        }
        let nc = NotificationCenter.default
        for obs in appObservers {
            nc.removeObserver(obs)
        }
        appObservers.removeAll()
    }

    private func startClockTimer() {
        clockTimer?.invalidate()
        clockTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            guard let self = self, self.isActive else { return }
            for view in self.contentViews {
                view.updateClock()
            }
        }
    }

    private func scheduleAutoLockTimer() {
        autoLockWorkItem?.cancel()
        autoLockWorkItem = nil
        guard isActive, mode == .softLock else { return }
        let seconds = TimeInterval(autoLockMinutes) * 60.0
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, self.isActive, self.mode == .softLock else { return }
            self.triggerImmediateSystemLock(reason: "inactivity_timeout_\(self.autoLockMinutes)m")
        }
        autoLockWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    private func teardownCurtainInfrastructure() {
        clockTimer?.invalidate()
        clockTimer = nil
        autoLockWorkItem?.cancel()
        autoLockWorkItem = nil
        removeMonitorsAndObservers()
        passThroughRefCount = 0
        isPhysicalInputArmed = false
        lockedUseRelockDispatched = false
        lockedUsePhysicalInputHandler = nil
        mode = .softLock
        teardownPanelsOnly()
        NSApp.presentationOptions = []
        if let token = powerActivityToken {
            ProcessInfo.processInfo.endActivity(token)
            powerActivityToken = nil
        }
    }
}

// MARK: - Locked Use Ticket Broker & LockScreenGuardian

private final class LockedUseTicketBroker {
    struct UnlockTicket {
        let ticketId: String
        let sessionUid: uid_t
        let createdAtMs: Int64
        let expiresAtMs: Int64
        var consumed: Bool = false
        var consumedAtMs: Int64?
        var consumedNonce: String?
    }

    static let policyPlistPath = "/Library/Application Support/AgentWorkbench/locked-use/policy.plist"
    static let applePeerRequirementString = "anchor apple and (identifier \"com.apple.SecurityAgent\" or identifier \"com.apple.authorizationhost\" or identifier \"com.apple.authorizationhosthelper.arm64\" or identifier \"com.apple.authorizationhosthelper.x86_64\" or identifier \"com.apple.SecurityAgentHelper.arm64\" or identifier \"com.apple.SecurityAgentHelper.x86_64\" or identifier \"com.apple.authd\")"
    static let maxRequestBytes = 4096
    static let ioDeadlineSeconds: TimeInterval = 1.0

    private let isDevMode: Bool
    private let log: (String) -> Void
    private let acceptQueue = DispatchQueue(label: "local.agent.workbench.lockedUseBrokerAccept", qos: .userInitiated)
    private let clientQueue = DispatchQueue(label: "local.agent.workbench.lockedUseBrokerClient", qos: .userInitiated, attributes: .concurrent)

    private let stateLock = NSLock()
    private let lifecycleLock = NSLock()
    private var enabled: Bool = false
    private var activeTicket: UnlockTicket?
    private var lastConsumedTicketId: String?
    private var lastConsumedTicketAtUptime: TimeInterval?
    private var listenFd: Int32 = -1
    private var acceptSource: DispatchSourceRead?
    private var boundSocketPath: String = ""
    private var _onBeforeTicketAllow: (() -> Void)?
    private var cachedRequirement: SecRequirement?
    private var isStarted: Bool = false

    var onBeforeTicketAllow: (() -> Void)? {
        get {
            stateLock.lock()
            defer { stateLock.unlock() }
            return _onBeforeTicketAllow
        }
        set {
            stateLock.lock()
            _onBeforeTicketAllow = newValue
            stateLock.unlock()
        }
    }

    init(isDevMode: Bool, log: @escaping (String) -> Void) {
        self.isDevMode = isDevMode
        self.log = log
        var req: SecRequirement?
        if SecRequirementCreateWithString(Self.applePeerRequirementString as CFString, [], &req) == errSecSuccess {
            self.cachedRequirement = req
        }
    }

    deinit {
        stop()
    }

    var brokerReady: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return listenFd >= 0 && acceptSource != nil
    }

    var socketPath: String {
        stateLock.lock()
        defer { stateLock.unlock() }
        if !boundSocketPath.isEmpty {
            return boundSocketPath
        }
        return fallbackSocketPath()
    }

    func setEnabled(_ value: Bool) {
        stateLock.lock()
        enabled = value
        if !value {
            activeTicket = nil
        }
        stateLock.unlock()
    }

    func start() {
        lifecycleLock.lock()
        stateLock.lock()
        if isStarted {
            stateLock.unlock()
            lifecycleLock.unlock()
            return
        }
        isStarted = true
        stateLock.unlock()

        let resolved = resolveSocketPath()
        let path = resolved.path
        let isPolicyPath = resolved.isPolicyPath

        guard let listener = openListener(at: path, isPolicyPath: isPolicyPath) else {
            stateLock.lock()
            boundSocketPath = path
            isStarted = false
            stateLock.unlock()
            lifecycleLock.unlock()
            return
        }

        stateLock.lock()
        self.listenFd = listener.fd
        self.acceptSource = listener.source
        self.boundSocketPath = path
        stateLock.unlock()
        lifecycleLock.unlock()

        listener.source.resume()
        log("locked-use broker listening at \(path) (policy=\(isPolicyPath))")
    }

    @discardableResult
    func rebindIfPolicyChanged() -> Bool {
        guard !isDevMode else { return false }
        guard let targetPath = resolvePolicySocketPath() else { return false }

        lifecycleLock.lock()
        stateLock.lock()
        let currentSource = acceptSource
        let currentFd = listenFd
        let currentPath = boundSocketPath
        let currentlyReady = (currentFd >= 0 && currentSource != nil)
        stateLock.unlock()

        if currentlyReady && currentPath == targetPath {
            lifecycleLock.unlock()
            return false
        }

        guard let newListener = openListener(at: targetPath, isPolicyPath: true) else {
            lifecycleLock.unlock()
            if currentlyReady {
                log("locked-use broker failed to rebind to \(targetPath); keeping current listener at \(currentPath)")
            } else {
                log("locked-use broker failed to bind policy socket at \(targetPath)")
            }
            return false
        }

        stateLock.lock()
        let hadTicket = (activeTicket != nil)
        let oldSource = acceptSource
        let oldFd = listenFd
        let oldPath = boundSocketPath
        self.listenFd = newListener.fd
        self.acceptSource = newListener.source
        self.boundSocketPath = targetPath
        self.isStarted = true
        self.activeTicket = nil
        stateLock.unlock()

        if let src = oldSource {
            src.cancel()
        } else if oldFd >= 0 {
            Darwin.close(oldFd)
        }
        if oldSource != nil && !oldPath.isEmpty && oldPath != targetPath {
            var st = stat()
            if lstat(oldPath, &st) == 0, (st.st_mode & S_IFMT) == S_IFSOCK {
                unlink(oldPath)
            }
        }
        lifecycleLock.unlock()

        newListener.source.resume()

        if oldSource == nil || oldPath.isEmpty || oldPath == targetPath {
            log("locked-use broker listening at \(targetPath) (policy=true, rebound=true)")
        } else {
            let ticketNote = hadTicket ? ", revokedStaleTicket=true" : ""
            log("locked-use broker rebound from \(oldPath) to \(targetPath) (policy=true\(ticketNote))")
        }
        return true
    }

    func stop() {
        lifecycleLock.lock()
        stateLock.lock()
        let source = acceptSource
        let path = boundSocketPath
        let fd = listenFd
        acceptSource = nil
        listenFd = -1
        boundSocketPath = ""
        activeTicket = nil
        isStarted = false
        stateLock.unlock()

        if let source = source {
            source.cancel()
        } else if fd >= 0 {
            Darwin.close(fd)
        }
        if source != nil && !path.isEmpty {
            var st = stat()
            if lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFSOCK {
                unlink(path)
            }
        }
        lifecycleLock.unlock()
    }

    private func openListener(at path: String, isPolicyPath: Bool) -> (fd: Int32, source: DispatchSourceRead)? {
        guard prepareDirectory(for: path, isPolicyPath: isPolicyPath) else {
            log("locked-use broker failed to prepare socket directory for \(path)")
            return nil
        }

        // Remove stale Unix domain socket only if it is actually a socket.
        var st = stat()
        if lstat(path, &st) == 0 {
            if (st.st_mode & S_IFMT) == S_IFSOCK {
                unlink(path)
            } else {
                log("locked-use broker refused to replace non-socket path \(path)")
                return nil
            }
        }

        let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            log("locked-use broker socket() failed errno=\(errno)")
            return nil
        }
        setCloExec(fd)
        setNonBlocking(fd)

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(path.utf8)
        let maxSunPath = MemoryLayout.size(ofValue: addr.sun_path)
        guard pathBytes.count < maxSunPath else {
            Darwin.close(fd)
            log("locked-use broker socket path exceeds sun_path limit (\(pathBytes.count))")
            return nil
        }
        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: maxSunPath) { cBuf in
                for i in 0..<pathBytes.count {
                    cBuf[i] = CChar(bitPattern: pathBytes[i])
                }
                cBuf[pathBytes.count] = 0
            }
        }
        addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)

        let bindRc = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindRc == 0 else {
            let err = errno
            Darwin.close(fd)
            log("locked-use broker bind(\(path)) failed errno=\(err)")
            return nil
        }

        // Keep socket mode 0600 (install.sh creates run/ as 0700 owned by console user and uses
        // :unlock,privileged running as root; fallback dir is also 0700 owned by current user).
        // Peer identity is additionally verified via LOCAL_PEERTOKEN + Apple code signature requirement.
        chmod(path, 0o600)

        guard Darwin.listen(fd, 8) == 0 else {
            let err = errno
            Darwin.close(fd)
            unlink(path)
            log("locked-use broker listen() failed errno=\(err)")
            return nil
        }

        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
        source.setEventHandler { [weak self] in
            self?.drainAccepts()
        }
        source.setCancelHandler {
            Darwin.close(fd)
        }
        return (fd, source)
    }

    @discardableResult
    func issueTicket(ttlSeconds: Int, sessionUid: uid_t = getuid()) -> UnlockTicket {
        let clampedTtl = min(max(ttlSeconds, 1), 15)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let ticket = UnlockTicket(
            ticketId: generateTicketId(),
            sessionUid: sessionUid,
            createdAtMs: nowMs,
            expiresAtMs: nowMs + Int64(clampedTtl) * 1000
        )
        stateLock.lock()
        activeTicket = ticket
        stateLock.unlock()
        log("locked-use broker issued single-use ticket (id=\(ticket.ticketId.prefix(8))..., ttl=\(clampedTtl)s)")
        return ticket
    }

    func hasActiveUnconsumedTicket() -> Bool {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        stateLock.lock()
        defer { stateLock.unlock() }
        guard enabled, let ticket = activeTicket else {
            return false
        }
        if ticket.consumed {
            return false
        }
        if nowMs > ticket.expiresAtMs {
            activeTicket = nil
            return false
        }
        return true
    }

    func revokeAllTickets(reason: String) {
        _ = revokeTicketsAndCheckConsumed(ticketId: nil, reason: reason)
    }

    func revokeTicketsAndCheckConsumed(ticketId: String?, reason: String) -> Bool {
        stateLock.lock()
        let wasConsumed: Bool
        if let tid = ticketId, !tid.isEmpty {
            wasConsumed = (lastConsumedTicketId == tid) || (activeTicket?.ticketId == tid && activeTicket?.consumed == true)
        } else {
            wasConsumed = (activeTicket?.consumed == true)
        }
        let hadTicket = (activeTicket != nil)
        activeTicket = nil
        stateLock.unlock()
        if hadTicket {
            log("locked-use broker revoked tickets (reason=\(reason), wasConsumed=\(wasConsumed))")
        }
        return wasConsumed
    }

    func clearLastConsumedTicketIfMatches(ticketId: String?) {
        stateLock.lock()
        if ticketId == nil || lastConsumedTicketId == ticketId {
            lastConsumedTicketId = nil
            lastConsumedTicketAtUptime = nil
        }
        stateLock.unlock()
    }

    func hasRecentlyConsumedTicket(withinSeconds window: TimeInterval) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let consumedAt = lastConsumedTicketAtUptime else { return false }
        return (ProcessInfo.processInfo.systemUptime - consumedAt) <= window
    }

    private func fallbackSocketPath() -> String {
        let mode = isDevMode ? "dev" : "release"
        return "/tmp/agent-workbench-locked-use-\(mode)-\(getuid())/broker.sock"
    }

    private func resolvePolicySocketPath() -> String? {
        guard !isDevMode,
              let data = FileManager.default.contents(atPath: Self.policyPlistPath),
              let plist = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any],
              let rawPath = plist["socketPath"] as? String else {
            return nil
        }
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("/"),
              !trimmed.contains("/../"),
              !trimmed.hasSuffix("/.."),
              trimmed.utf8.count < MemoryLayout.size(ofValue: sockaddr_un().sun_path) else {
            return nil
        }
        let parentDir = (trimmed as NSString).deletingLastPathComponent
        var st = stat()
        guard lstat(parentDir, &st) == 0,
              (st.st_mode & S_IFMT) == S_IFDIR,
              access(parentDir, W_OK | X_OK) == 0 else {
            return nil
        }
        return trimmed
    }

    private func resolveSocketPath() -> (path: String, isPolicyPath: Bool) {
        if let policyPath = resolvePolicySocketPath() {
            return (policyPath, true)
        }
        return (fallbackSocketPath(), false)
    }

    private func prepareDirectory(for socketPath: String, isPolicyPath: Bool) -> Bool {
        let parentDir = (socketPath as NSString).deletingLastPathComponent
        var st = stat()
        if isPolicyPath {
            return lstat(parentDir, &st) == 0
                && (st.st_mode & S_IFMT) == S_IFDIR
                && access(parentDir, W_OK | X_OK) == 0
        }

        if lstat(parentDir, &st) != 0 {
            if mkdir(parentDir, 0o700) != 0 && errno != EEXIST {
                return false
            }
            guard lstat(parentDir, &st) == 0 else { return false }
        }
        guard (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == getuid() else {
            return false
        }
        chmod(parentDir, 0o700)
        return true
    }

    private func drainAccepts() {
        while true {
            stateLock.lock()
            let fd = listenFd
            stateLock.unlock()
            guard fd >= 0 else { return }

            var peerAddr = sockaddr_un()
            var peerLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let clientFd = withUnsafeMutablePointer(to: &peerAddr) { ptr in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    Darwin.accept(fd, sockPtr, &peerLen)
                }
            }
            if clientFd < 0 {
                if errno == EAGAIN || errno == EWOULDBLOCK {
                    return
                }
                if errno == EINTR {
                    continue
                }
                log("locked-use broker accept() error errno=\(errno)")
                return
            }

            setCloExec(clientFd)
            setNonBlocking(clientFd)
            var noSigPipe: Int32 = 1
            setsockopt(clientFd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))

            clientQueue.async { [weak self] in
                self?.handleClient(clientFd)
            }
        }
    }

    private func handleClient(_ clientFd: Int32) {
        defer { Darwin.close(clientFd) }

        guard verifyPeerSignature(clientFd) else {
            writeResponse(clientFd, allow: false, ticketId: "", nonce: "", expiresAtMs: 0, reason: "peer_verification_failed")
            return
        }

        let deadline = ProcessInfo.processInfo.systemUptime + Self.ioDeadlineSeconds
        guard let lineData = readLineWithDeadline(clientFd, maxBytes: Self.maxRequestBytes, deadline: deadline) else {
            return
        }

        guard let obj = try? JSONSerialization.jsonObject(with: lineData, options: []) as? [String: Any] else {
            writeResponse(clientFd, allow: false, ticketId: "", nonce: "", expiresAtMs: 0, reason: "invalid_json")
            return
        }

        let version = (obj["v"] as? Int) ?? (obj["v"] as? NSNumber)?.intValue ?? -1
        let action = ((obj["action"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let nonce = (obj["nonce"] as? String) ?? ""
        let mechanism = ((obj["mechanism"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        let rawUid: Int64?
        if let i = obj["sessionUid"] as? Int {
            rawUid = Int64(i)
        } else if let n = obj["sessionUid"] as? NSNumber {
            rawUid = n.int64Value
        } else {
            rawUid = nil
        }

        guard version == 1 else {
            writeResponse(clientFd, allow: false, ticketId: "", nonce: nonce, expiresAtMs: 0, reason: "unsupported_version", deadline: deadline)
            return
        }
        guard action == "consume_unlock_ticket" else {
            writeResponse(clientFd, allow: false, ticketId: "", nonce: nonce, expiresAtMs: 0, reason: "unsupported_action", deadline: deadline)
            return
        }
        guard let uidVal = rawUid, uidVal >= 0, uidVal <= Int64(UInt32.max) else {
            writeResponse(clientFd, allow: false, ticketId: "", nonce: nonce, expiresAtMs: 0, reason: "invalid_session_uid", deadline: deadline)
            return
        }

        let decision = consumeTicket(nonce: nonce, mechanism: mechanism, sessionUid: uid_t(uidVal))
        var finalAllow = decision.allow
        var finalReason = decision.reason
        if decision.allow {
            let hook = onBeforeTicketAllow
            hook?()
            // Re-check under stateLock so a concurrent shutdown/disable/revoke during hook denies allow=true.
            stateLock.lock()
            if !enabled || activeTicket?.ticketId != decision.ticketId {
                finalAllow = false
                finalReason = !enabled ? "locked_use_disabled" : "ticket_revoked"
            }
            stateLock.unlock()
        }
        writeResponse(
            clientFd,
            allow: finalAllow,
            ticketId: finalAllow ? decision.ticketId : "",
            nonce: nonce,
            expiresAtMs: finalAllow ? decision.expiresAtMs : 0,
            reason: finalReason,
            deadline: deadline
        )
    }

    private static func copyPeerPid(_ clientFd: Int32) -> pid_t? {
        var pid: pid_t = -1
        var pidLen = socklen_t(MemoryLayout<pid_t>.size)
        let rc = getsockopt(clientFd, SOL_LOCAL, LOCAL_PEERPID, &pid, &pidLen)
        guard rc == 0, pidLen == socklen_t(MemoryLayout<pid_t>.size), pid >= 0 else {
            return nil
        }
        return pid
    }

    private static func copySigningIdentifier(for code: SecCode) -> String? {
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess,
              let resolvedStaticCode = staticCode else {
            return nil
        }
        var infoRef: CFDictionary?
        guard SecCodeCopySigningInformation(resolvedStaticCode, [], &infoRef) == errSecSuccess,
              let info = infoRef as? [String: Any],
              let identifier = info[kSecCodeInfoIdentifier as String] as? String,
              !identifier.isEmpty else {
            return nil
        }
        return identifier
    }

    private func verifyPeerSignature(_ clientFd: Int32) -> Bool {
        var auditToken = audit_token_t()
        var tokenLen = socklen_t(MemoryLayout<audit_token_t>.size)
        let rc = getsockopt(clientFd, SOL_LOCAL, LOCAL_PEERTOKEN, &auditToken, &tokenLen)
        guard rc == 0, tokenLen == socklen_t(MemoryLayout<audit_token_t>.size) else {
            let err = errno
            let pidLabel = Self.copyPeerPid(clientFd).map(String.init) ?? "unknown"
            log("locked-use broker rejected peer: LOCAL_PEERTOKEN failed (pid=\(pidLabel), rc=\(rc), errno=\(err))")
            return false
        }

        guard let requirement = cachedRequirement else {
            let pidLabel = Self.copyPeerPid(clientFd).map(String.init) ?? "unknown"
            log("locked-use broker rejected peer: missing SecRequirement (pid=\(pidLabel))")
            return false
        }

        let tokenData = withUnsafeBytes(of: &auditToken) { Data($0) }
        var guestCode: SecCode?
        let attrs: [CFString: Any] = [kSecGuestAttributeAudit: tokenData as CFData]
        let copyStatus = SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, [], &guestCode)
        guard copyStatus == errSecSuccess, let code = guestCode else {
            let pidLabel = Self.copyPeerPid(clientFd).map(String.init) ?? "unknown"
            log("locked-use broker rejected peer: SecCodeCopyGuestWithAttributes failed (pid=\(pidLabel), status=\(copyStatus))")
            return false
        }

        var cfError: Unmanaged<CFError>?
        let validStatus = SecCodeCheckValidityWithErrors(code, [], requirement, &cfError)
        if validStatus != errSecSuccess {
            let pidLabel = Self.copyPeerPid(clientFd).map(String.init) ?? "unknown"
            let identifier = Self.copySigningIdentifier(for: code) ?? "unknown"
            let desc = cfError?.takeRetainedValue().localizedDescription ?? "invalid signature"
            log("locked-use broker rejected peer: code validity failed (pid=\(pidLabel), id=\(identifier), status=\(validStatus), error=\(desc))")
            return false
        }
        return true
    }

    private func consumeTicket(
        nonce: String,
        mechanism: String,
        sessionUid: uid_t
    ) -> (allow: Bool, ticketId: String, expiresAtMs: Int64, reason: String) {
        guard isValidNonce(nonce) else {
            return (false, "", 0, "invalid_nonce")
        }
        guard mechanism == "unlock" else {
            return (false, "", 0, "invalid_mechanism")
        }
        let localUid = getuid()
        guard sessionUid == localUid else {
            return (false, "", 0, "session_uid_mismatch")
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        stateLock.lock()
        defer { stateLock.unlock() }

        guard enabled else {
            return (false, "", 0, "locked_use_disabled")
        }
        guard var ticket = activeTicket else {
            return (false, "", 0, "no_ticket")
        }
        if ticket.consumed {
            return (false, "", 0, "ticket_already_consumed")
        }
        if nowMs > ticket.expiresAtMs {
            activeTicket = nil
            return (false, "", 0, "ticket_expired")
        }
        if ticket.sessionUid != sessionUid {
            return (false, "", 0, "session_uid_mismatch")
        }

        ticket.consumed = true
        ticket.consumedAtMs = nowMs
        ticket.consumedNonce = nonce
        activeTicket = ticket
        lastConsumedTicketId = ticket.ticketId
        lastConsumedTicketAtUptime = ProcessInfo.processInfo.systemUptime

        log("locked-use broker consumed ticket (id=\(ticket.ticketId.prefix(8))...)")
        return (true, ticket.ticketId, ticket.expiresAtMs, "ok")
    }

    private func writeResponse(
        _ clientFd: Int32,
        allow: Bool,
        ticketId: String,
        nonce: String,
        expiresAtMs: Int64,
        reason: String,
        deadline: TimeInterval = ProcessInfo.processInfo.systemUptime + LockedUseTicketBroker.ioDeadlineSeconds
    ) {
        let payload: [String: Any] = [
            "v": 1,
            "allow": allow,
            "ticketId": ticketId,
            "nonce": nonce,
            "expiresAtMs": expiresAtMs,
            "reason": reason,
        ]
        guard JSONSerialization.isValidJSONObject(payload),
              var data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            return
        }
        data.append(0x0A)
        writeAllWithDeadline(clientFd, data: data, deadline: deadline)
    }

    private func readLineWithDeadline(_ fd: Int32, maxBytes: Int, deadline: TimeInterval) -> Data? {
        var buffer = Data()
        buffer.reserveCapacity(256)
        var chunk = [UInt8](repeating: 0, count: 512)

        while buffer.count < maxBytes {
            let remainingMs = Int32(max(0, (deadline - ProcessInfo.processInfo.systemUptime) * 1000.0))
            if remainingMs <= 0 { return nil }
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let prc = Darwin.poll(&pfd, 1, remainingMs)
            if prc <= 0 {
                if prc < 0 && errno == EINTR { continue }
                return nil
            }
            let n = Darwin.read(fd, &chunk, min(chunk.count, maxBytes - buffer.count))
            if n > 0 {
                if let nlIdx = chunk[0..<n].firstIndex(of: 0x0A) {
                    buffer.append(contentsOf: chunk[0..<nlIdx])
                    return buffer
                }
                buffer.append(contentsOf: chunk[0..<n])
            } else if n == 0 {
                return nil
            } else if errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR {
                continue
            } else {
                return nil
            }
        }
        return nil
    }

    private func writeAllWithDeadline(_ fd: Int32, data: Data, deadline: TimeInterval) {
        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.bindMemory(to: UInt8.self).baseAddress else { return }
            var sent = 0
            let total = rawBuf.count
            while sent < total {
                let remainingMs = Int32(max(0, (deadline - ProcessInfo.processInfo.systemUptime) * 1000.0))
                if remainingMs <= 0 { return }
                var pfd = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                let prc = Darwin.poll(&pfd, 1, remainingMs)
                if prc <= 0 {
                    if prc < 0 && errno == EINTR { continue }
                    return
                }
                let n = Darwin.write(fd, base.advanced(by: sent), total - sent)
                if n > 0 {
                    sent += n
                } else if errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR {
                    continue
                } else {
                    return
                }
            }
        }
    }

    private func isValidNonce(_ nonce: String) -> Bool {
        guard nonce.utf8.count == 32 else { return false }
        return nonce.utf8.allSatisfy { b in
            (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66)
        }
    }

    private func generateTicketId() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        let rc = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if rc == errSecSuccess {
            return bytes.map { String(format: "%02x", $0) }.joined()
        }
        return UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    private func setNonBlocking(_ fd: Int32) {
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 {
            _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }
    }

    private func setCloExec(_ fd: Int32) {
        let flags = fcntl(fd, F_GETFD, 0)
        if flags >= 0 {
            _ = fcntl(fd, F_SETFD, flags | FD_CLOEXEC)
        }
    }
}

private final class LockScreenGuardian {
    enum State: String {
        case idle = "idle"
        case unlocking = "unlocking"
        case active = "active"
        case relocking = "relocking"
        case error = "error"
    }

    struct Config {
        var enabled: Bool = false
        var maxSessionMinutes: Int = 30
        var idleRelockMinutes: Int = 5
        var curtainStyle: String = "black"
        var ticketTtlSeconds: Int = 10
        var virtualDisplayFallback: Bool = false
        var humanTakeoverCooldownSeconds: Int = LockedUseRelockPolicy.defaultHumanTakeoverCooldownSeconds
    }

    private static let unlockWaitTimeoutSeconds: TimeInterval = 5.0
    private static let unlockPollIntervalSeconds: TimeInterval = 0.1
    private static let defaultTicketTtlSeconds: Int = 10
    private static let maxTicketTtlSeconds: Int = 15
    private static let wsDisconnectRelockGraceSeconds: TimeInterval = LockedUseRelockPolicy.wsDisconnectRelockGraceSeconds
    private static let lateConsumedTicketGraceSeconds: TimeInterval = LockedUseRelockPolicy.lateConsumedTicketGraceSeconds
    private static let relockVerifyDelaysSeconds: [TimeInterval] = LockedUseRelockPolicy.relockVerifyDelaysSeconds

    private let isDevMode: Bool
    private let stateDir: String
    private let curtainController: SoftLockCurtainController
    private let broker: LockedUseTicketBroker
    private let readDisplayAsleep: () -> Bool
    private let readCachedScreenLocked: () -> Bool
    private let emitLockedUseMessage: ([String: Any]) -> Void
    private let onDisplayStateChanged: () -> Void
    private let log: (String) -> Void

    private let virtualDisplayQueue = DispatchQueue(label: "local.agent.workbench.lockedUseVirtualDisplay", qos: .userInitiated)
    private let stateSyncLock = NSLock()
    private let markerFileLock = NSLock()
    private var _brokerHookGeneration: UInt64 = 0
    private var _state: State = .idle
    private var _unlockGeneration: UInt64 = 0
    private var _activeTicketId: String?
    private var _consumedTicketForGeneration: UInt64?
    private var _lastConsumedTicketAtUptime: TimeInterval?
    private var _didObserveUnlockForConsumedTicket: Bool = false
    private var _activeMarkerLeaseId: String = ""
    private var _activeMarkerReason: String = ""
    private var _activeMarkerUnlockedAtMs: Int64?
    private var _terminationRelockAlreadyRan: Bool = false
    private var _terminationRelockConfirmed: Bool = false
    private var _humanTakeoverCooldownSeconds: Int = LockedUseRelockPolicy.defaultHumanTakeoverCooldownSeconds
    private var _humanTakeoverCooldownUntilMs: Int64?
    private var _humanTakeoverCooldownReason: String?
    private var _cooldownExpiryGeneration: UInt64 = 0
    private var cooldownExpiryWorkItem: DispatchWorkItem?
    private var lastPersistedMarkerGen: UInt64 = 0
    private var lastPersistedMarkerConsumed: Bool = false

    private(set) var config = Config()
    private(set) var state: State {
        get {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return _state
        }
        set {
            stateSyncLock.lock()
            _state = newValue
            stateSyncLock.unlock()
        }
    }
    private var unlockGeneration: UInt64 {
        get {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return _unlockGeneration
        }
        set {
            stateSyncLock.lock()
            _unlockGeneration = newValue
            stateSyncLock.unlock()
        }
    }
    private var activeLeaseId: String?
    private var pendingRequestId: String?
    private var pendingLeaseId: String?
    private var activeMaxSessionMinutes: Int = 30
    private var activeIdleRelockMinutes: Int = 5
    private var activeCurtainStyle: String = "black"
    private var unlockedAtMs: Int64?
    private var expiresAtMs: Int64?
    private var lastError: String?
    private var lastRelockReason: String?
    private var virtualDisplayObject: AnyObject?
    private var unlockTimeoutWorkItem: DispatchWorkItem?
    private var triggerWorkItems: [DispatchWorkItem] = []
    private var unlockPollTimer: Timer?
    private var maxSessionWorkItem: DispatchWorkItem?
    private var idleRelockWorkItem: DispatchWorkItem?
    private var wsDisconnectRelockWorkItem: DispatchWorkItem?
    private var isBackendConnected: Bool = false
    private var relockGeneration: UInt64 = 0
    private var relockWorkItems: [DispatchWorkItem] = []
    private var pendingRelockRequestId: String?
    private var pendingRelockInterruptedUnlockRequestId: String?
    private var relockHadAutoUnlockSession: Bool = false
    private var lastRelockFailed: Bool = false
    private var powerActivityToken: NSObjectProtocol?
    private var ioUserActivityAssertionID: IOPMAssertionID = 0
    private var cachedKeychainLocked: Bool?
    private var lastKeychainQueryUptime: TimeInterval = -1000
    private var lastVirtualDisplayDiagnostic: String?
    private static let keychainCacheTTLSeconds: TimeInterval = 5.0

    private var markerPath: String {
        LockedUseActiveMarkerStore.markerPath(stateDir: stateDir)
    }

    init(
        isDevMode: Bool,
        stateDir: String,
        curtainController: SoftLockCurtainController,
        readDisplayAsleep: @escaping () -> Bool,
        readCachedScreenLocked: @escaping () -> Bool,
        emitLockedUseMessage: @escaping ([String: Any]) -> Void,
        onDisplayStateChanged: @escaping () -> Void,
        log: @escaping (String) -> Void
    ) {
        self.isDevMode = isDevMode
        self.stateDir = stateDir
        self.curtainController = curtainController
        self.broker = LockedUseTicketBroker(isDevMode: isDevMode, log: log)
        self.readDisplayAsleep = readDisplayAsleep
        self.readCachedScreenLocked = readCachedScreenLocked
        self.emitLockedUseMessage = emitLockedUseMessage
        self.onDisplayStateChanged = onDisplayStateChanged
        self.log = log
        self.broker.onBeforeTicketAllow = { [weak self] in
            self?.raiseCurtainBeforeTicketAllow()
        }
    }

    var isLockedUseActive: Bool {
        state == .active || state == .relocking || (curtainController.isActive && curtainController.mode == .lockedUse)
    }

    var keychainLockedStatus: Bool? {
        refreshKeychainStatus(force: false)
    }

    private func refreshKeychainStatus(force: Bool) -> Bool? {
        let now = ProcessInfo.processInfo.systemUptime
        if !force && (now - lastKeychainQueryUptime) < Self.keychainCacheTTLSeconds {
            return cachedKeychainLocked
        }
        lastKeychainQueryUptime = now
        if let fresh = Self.queryLoginKeychainLocked() {
            cachedKeychainLocked = fresh
        }
        return cachedKeychainLocked
    }

    func start() {
        broker.setEnabled(config.enabled)
        broker.start()
        _ = refreshKeychainStatus(force: true)
        performStartupRecoveryIfNeeded()
    }

    func hasActiveRecoveryMarkerForCurrentSession() -> Bool {
        guard let marker = readActiveMarker() else {
            return false
        }
        return LockedUseActiveMarkerStore.matchesCurrentSession(
            marker: marker,
            currentSessionUuid: SystemScreenLock.currentSessionUUID()
        )
    }

    private func hasConsumedRecoveryMarkerForCurrentSession() -> Bool {
        guard let marker = readActiveMarker() else {
            return false
        }
        return marker.ticketConsumed && LockedUseActiveMarkerStore.matchesCurrentSession(
            marker: marker,
            currentSessionUuid: SystemScreenLock.currentSessionUUID()
        )
    }

    private func hasUnreconciledConsumedTicket() -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        let localConsumed: Bool = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            if _consumedTicketForGeneration != nil {
                return true
            }
            if let consumedAt = _lastConsumedTicketAtUptime {
                return (now - consumedAt) <= Self.lateConsumedTicketGraceSeconds
            }
            return false
        }()
        return localConsumed || broker.hasRecentlyConsumedTicket(withinSeconds: Self.lateConsumedTicketGraceSeconds)
    }

    func needsMandatoryRelockForShutdown() -> Bool {
        let currentState: State = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return _state
        }()
        if currentState == .active || currentState == .unlocking || currentState == .relocking {
            return true
        }
        if hasActiveRecoveryMarkerForCurrentSession() {
            return true
        }
        return hasUnreconciledConsumedTicket()
    }

    func performStartupRecoveryIfNeeded() {
        guard let marker = readActiveMarker() else {
            return
        }
        let locked = SystemScreenLock.isSessionScreenLocked()
        let currentSessionUuid = SystemScreenLock.currentSessionUUID()
        let decision = LockedUseActiveMarkerStore.evaluateStartupRecovery(
            marker: marker,
            isScreenLocked: locked,
            currentSessionUuid: currentSessionUuid
        )
        switch decision {
        case .ignore:
            break
        case .clearLockedMarker:
            log("locked-use startup recovery: screen already locked; clearing stale marker (leaseId=\(marker.leaseId), reason=\(marker.reason))")
            removeActiveMarker()
        case .clearDifferentSessionMarker:
            log("locked-use startup recovery: stale marker sessionUuid=\(marker.sessionUuid) != current=\(currentSessionUuid ?? ""); clearing marker from prior session to avoid false relock")
            removeActiveMarker()
        case .relockCurrentSession:
            log("locked-use startup recovery: stale active marker found on unlocked session (leaseId=\(marker.leaseId), reason=\(marker.reason), ticketConsumed=\(marker.ticketConsumed)); forcing immediate relock")
            activeCurtainStyle = config.curtainStyle
            relock(reason: "startup_recovery_stale_marker", requestId: nil)
        }
    }

    @discardableResult
    func emergencyRelockForTermination(
        reason: String,
        timeoutSeconds: TimeInterval = LockedUseRelockPolicy.terminationRelockTimeoutSeconds
    ) -> (needed: Bool, confirmedLocked: Bool) {
        let prior: (ran: Bool, confirmed: Bool) = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return (_terminationRelockAlreadyRan, _terminationRelockConfirmed)
        }()
        if prior.ran {
            return (false, prior.confirmed)
        }
        guard needsMandatoryRelockForShutdown() else {
            return (false, false)
        }

        stateSyncLock.lock()
        if _terminationRelockAlreadyRan {
            let confirmed = _terminationRelockConfirmed
            stateSyncLock.unlock()
            return (false, confirmed)
        }
        _terminationRelockAlreadyRan = true
        _terminationRelockConfirmed = false
        let stateSnapshot = _state
        let genSnapshot = _unlockGeneration
        let leaseSnapshot = _activeMarkerLeaseId
        let reasonSnapshot = _activeMarkerReason.isEmpty ? reason : _activeMarkerReason
        let unlockedAtSnapshot = _activeMarkerUnlockedAtMs
        let consumedSnapshot = (_consumedTicketForGeneration != nil || _lastConsumedTicketAtUptime != nil || stateSnapshot == .active)
        stateSyncLock.unlock()

        broker.setEnabled(false)
        broker.revokeAllTickets(reason: reason)

        if !hasActiveRecoveryMarkerForCurrentSession() {
            persistActiveMarker(
                generation: genSnapshot,
                ticketConsumed: consumedSnapshot,
                leaseId: leaseSnapshot,
                reason: reasonSnapshot,
                unlockedAt: unlockedAtSnapshot
            )
        }

        let confirmed = LockedUseRelockPolicy.performBlockingEmergencyRelock(
            timeoutSeconds: timeoutSeconds,
            isScreenLocked: { SystemScreenLock.isSessionScreenLocked() },
            invokePrimaryLock: { SystemScreenLock.invokeSACLockScreenImmediate() },
            invokeFallbackSleep: { SystemScreenLock.triggerDisplaySleepFallback() }
        )

        if confirmed {
            removeActiveMarker()
        }

        stateSyncLock.lock()
        _terminationRelockConfirmed = confirmed
        stateSyncLock.unlock()

        fputs("[locked-use] emergency relock (reason=\(reason), confirmedLocked=\(confirmed))\n", stderr)
        fflush(stderr)
        return (true, confirmed)
    }

    func shutdown(reason: String = "shutdown") {
        let relockOutcome = emergencyRelockForTermination(reason: reason)
        let priorUnconfirmed: Bool = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return _terminationRelockAlreadyRan && !_terminationRelockConfirmed
        }()
        let mustPreserveCurtainAndMarker = (relockOutcome.needed && !relockOutcome.confirmedLocked) || priorUnconfirmed

        cancelAllTimers()
        cancelCooldownExpiryTimer()
        unlockGeneration &+= 1
        relockGeneration &+= 1
        setBrokerHookGeneration(unlockGeneration)
        broker.setEnabled(false)
        broker.revokeAllTickets(reason: reason)
        broker.stop()

        if !mustPreserveCurtainAndMarker {
            if curtainController.isActive && curtainController.mode == .lockedUse {
                curtainController.exit(notify: false)
            }
        } else {
            log("locked-use shutdown: screen lock not confirmed; preserving active marker and curtain until process exit")
        }

        releaseVirtualDisplay()
        releasePowerAssertions()

        if mustPreserveCurtainAndMarker {
            lastRelockFailed = true
            state = .error
            lastError = "退出时未能确认屏幕锁定，已保留恢复标记"
        } else {
            lastRelockFailed = false
            state = .idle
            activeLeaseId = nil
            pendingRequestId = nil
            pendingLeaseId = nil
            unlockedAtMs = nil
            expiresAtMs = nil
        }
    }

    private func currentTicketConsumedStatus() -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        let localSnapshot: (active: Bool, consumed: Bool) = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            let consumedByGen = (_consumedTicketForGeneration != nil)
            let consumedByTime = _lastConsumedTicketAtUptime.map { (now - $0) <= Self.lateConsumedTicketGraceSeconds } ?? false
            return (_state == .active, consumedByGen || consumedByTime)
        }()
        if localSnapshot.consumed {
            return true
        }
        if broker.hasRecentlyConsumedTicket(withinSeconds: Self.lateConsumedTicketGraceSeconds) {
            return true
        }
        if hasConsumedRecoveryMarkerForCurrentSession() {
            return true
        }
        return localSnapshot.active
    }

    private static func currentUnixMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000.0)
    }

    private func currentHumanTakeoverCooldown(
        nowMs: Int64 = LockScreenGuardian.currentUnixMs()
    ) -> LockedUseRelockPolicy.HumanTakeoverCooldownSnapshot {
        stateSyncLock.lock()
        let snapshot = LockedUseRelockPolicy.evaluateHumanTakeoverCooldown(
            untilMs: _humanTakeoverCooldownUntilMs,
            reason: _humanTakeoverCooldownReason,
            nowMs: nowMs
        )
        var expiredCleared = false
        if !snapshot.active && (_humanTakeoverCooldownUntilMs != nil || _humanTakeoverCooldownReason != nil) {
            _humanTakeoverCooldownUntilMs = nil
            _humanTakeoverCooldownReason = nil
            _cooldownExpiryGeneration &+= 1
            expiredCleared = true
        }
        stateSyncLock.unlock()
        if expiredCleared {
            cancelCooldownExpiryTimer()
        }
        return snapshot
    }

    private func updateHumanTakeoverCooldownSeconds(_ raw: Int) {
        let clamped = LockedUseRelockPolicy.clampHumanTakeoverCooldownSeconds(raw)
        config.humanTakeoverCooldownSeconds = clamped
        stateSyncLock.lock()
        _humanTakeoverCooldownSeconds = clamped
        stateSyncLock.unlock()
        if clamped == 0 {
            clearHumanTakeoverCooldown(reason: "cooldown_disabled")
        }
    }

    @discardableResult
    func activateHumanTakeoverCooldown(reason: String, emit: Bool = true) -> Bool {
        guard LockedUseRelockPolicy.isHumanTakeoverRelockReason(reason) else {
            return false
        }
        let normalizedReason = reason.trimmingCharacters(in: .whitespacesAndNewlines)
        let nowMs = Self.currentUnixMs()
        stateSyncLock.lock()
        let cooldownSeconds = _humanTakeoverCooldownSeconds
        guard cooldownSeconds > 0 else {
            stateSyncLock.unlock()
            return false
        }
        let untilMs = nowMs + Int64(cooldownSeconds) * 1000
        _humanTakeoverCooldownUntilMs = untilMs
        _humanTakeoverCooldownReason = normalizedReason
        _cooldownExpiryGeneration &+= 1
        let capturedGen = _cooldownExpiryGeneration
        stateSyncLock.unlock()

        log("locked-use human takeover cooldown activated (reason=\(normalizedReason), duration=\(cooldownSeconds)s, untilMs=\(untilMs))")
        scheduleCooldownExpiryTimer(generation: capturedGen, delaySeconds: TimeInterval(cooldownSeconds) + 0.05)

        if emit {
            let notifyWork = { [weak self] in
                self?.emitState()
                self?.onDisplayStateChanged()
            }
            if Thread.isMainThread {
                notifyWork()
            } else {
                DispatchQueue.main.async(execute: notifyWork)
            }
        }
        return true
    }

    private func clearHumanTakeoverCooldown(reason: String) {
        stateSyncLock.lock()
        let hadCooldown = (_humanTakeoverCooldownUntilMs != nil || _humanTakeoverCooldownReason != nil)
        let prevReason = _humanTakeoverCooldownReason
        let prevUntil = _humanTakeoverCooldownUntilMs
        _humanTakeoverCooldownUntilMs = nil
        _humanTakeoverCooldownReason = nil
        _cooldownExpiryGeneration &+= 1
        stateSyncLock.unlock()

        if hadCooldown {
            cancelCooldownExpiryTimer()
            let wasActive = prevUntil.map { $0 > Self.currentUnixMs() } ?? false
            if wasActive {
                log("locked-use human takeover cooldown cleared (reason=\(reason), prevReason=\(prevReason ?? ""))")
            }
        }
    }

    private func cancelCooldownExpiryTimer() {
        let cancelWork = { [weak self] in
            self?.cooldownExpiryWorkItem?.cancel()
            self?.cooldownExpiryWorkItem = nil
        }
        if Thread.isMainThread {
            cancelWork()
        } else {
            DispatchQueue.main.async(execute: cancelWork)
        }
    }

    private func scheduleCooldownExpiryTimer(generation: UInt64, delaySeconds: TimeInterval) {
        let clampedDelay = max(0.05, delaySeconds)
        let scheduleWork = { [weak self] in
            guard let self = self else { return }
            let isCurrent: Bool = {
                self.stateSyncLock.lock()
                defer { self.stateSyncLock.unlock() }
                return self._cooldownExpiryGeneration == generation
            }()
            guard isCurrent else { return }
            self.cooldownExpiryWorkItem?.cancel()
            let item = DispatchWorkItem { [weak self] in
                guard let self = self else { return }
                let stillCurrent: Bool = {
                    self.stateSyncLock.lock()
                    defer { self.stateSyncLock.unlock() }
                    return self._cooldownExpiryGeneration == generation
                }()
                guard stillCurrent else { return }
                self.cooldownExpiryWorkItem = nil
                let snapshot = self.currentHumanTakeoverCooldown()
                if snapshot.active {
                    let remainingDelay = TimeInterval(snapshot.remainingMs) / 1000.0 + 0.05
                    self.scheduleCooldownExpiryTimer(generation: generation, delaySeconds: remainingDelay)
                    return
                }
                self.log("locked-use human takeover cooldown expired")
                self.emitState()
                self.onDisplayStateChanged()
            }
            self.cooldownExpiryWorkItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + clampedDelay, execute: item)
        }
        if Thread.isMainThread {
            scheduleWork()
        } else {
            DispatchQueue.main.async(execute: scheduleWork)
        }
    }

    func statePayload(forceKeychainRefresh: Bool = false) -> [String: Any] {
        let screenLocked = currentScreenLocked()
        let displayAsleep = readDisplayAsleep()
        let clamshellClosed = Self.readClamshellClosed()
        let keychainLocked = refreshKeychainStatus(force: forceKeychainRefresh)
        let curtainActive = curtainController.isActive
        let sessionUuid = SystemScreenLock.currentSessionUUID() ?? ""
        let ticketConsumed = currentTicketConsumedStatus()
        let cooldown = currentHumanTakeoverCooldown()
        return [
            "type": "locked_use_state",
            "state": state.rawValue,
            "screenLocked": screenLocked,
            "displayAsleep": displayAsleep,
            "curtainActive": curtainActive,
            "lockedUseActive": isLockedUseActive,
            "activeLeaseId": activeLeaseId ?? NSNull(),
            "unlockedAt": unlockedAtMs ?? NSNull(),
            "expiresAt": expiresAtMs ?? NSNull(),
            "lastError": lastError ?? NSNull(),
            "lastRelockReason": lastRelockReason ?? NSNull(),
            "cooldownUntil": cooldown.untilMs.map { NSNumber(value: $0) } ?? NSNull(),
            "cooldownRemainingMs": cooldown.remainingMs,
            "cooldownReason": cooldown.reason ?? NSNull(),
            "inHumanTakeoverCooldown": cooldown.active,
            "keychainLocked": keychainLocked ?? NSNull(),
            "clamshellClosed": clamshellClosed,
            "brokerReady": broker.brokerReady,
            "socketPath": broker.socketPath,
            "sessionUuid": sessionUuid,
            "ticketConsumed": ticketConsumed,
        ]
    }

    func emitState(forceKeychainRefresh: Bool = false) {
        emitLockedUseMessage(statePayload(forceKeychainRefresh: forceKeychainRefresh))
    }

    func handleCommand(type: String, dict: [String: Any]) {
        switch type {
        case "locked_use_config":
            applyConfig(dict)
        case "locked_use_unlock":
            let requestId = Self.stringField(dict["requestId"])
            let leaseId = Self.stringField(dict["leaseId"])
            let reason = Self.stringField(dict["reason"])
            let source = Self.stringField(dict["source"])
            requestUnlock(
                requestId: requestId,
                leaseId: leaseId,
                reason: reason,
                source: source,
                ttlMinutes: Self.intField(dict["ttlMinutes"]),
                maxSessionMinutes: Self.intField(dict["maxSessionMinutes"]),
                idleRelockMinutes: Self.intField(dict["idleRelockMinutes"]),
                ticketTtlSeconds: Self.intField(dict["ticketTtlSeconds"]),
                curtainStyle: dict["curtainStyle"] as? String,
                allowDuringCooldown: Self.boolField(dict["allowDuringCooldown"]),
                humanTakeoverCooldownSeconds: Self.intField(dict["humanTakeoverCooldownSeconds"])
            )
        case "locked_use_release":
            let requestId = Self.stringField(dict["requestId"])
            let leaseId = Self.stringField(dict["leaseId"])
            let reason = Self.stringField(dict["reason"])
            let relockNow = (dict["relockNow"] == nil) ? true : Self.boolField(dict["relockNow"])
            handleRelease(requestId: requestId, leaseId: leaseId, relockNow: relockNow, reason: reason)
        case "locked_use_relock":
            let requestId = Self.stringField(dict["requestId"])
            let reason = Self.stringField(dict["reason"])
            relock(reason: reason.isEmpty ? "remote_locked_use_relock" : reason, requestId: requestId.isEmpty ? nil : requestId)
        case "locked_use_ping":
            broker.rebindIfPolicyChanged()
            if !broker.brokerReady {
                broker.start()
            }
            emitState(forceKeychainRefresh: true)
        default:
            break
        }
    }

    func touchActivity() {
        guard state == .active else { return }
        scheduleIdleRelockTimer()
    }

    func handleBackendConnectionChanged(connected: Bool) {
        isBackendConnected = connected
        if connected {
            if wsDisconnectRelockWorkItem != nil {
                log("locked-use backend WS reconnected within grace window; cancelling disconnect relock timer")
            }
            cancelWsDisconnectRelockTimer()
            return
        }
        guard state == .active || state == .unlocking else {
            cancelWsDisconnectRelockTimer()
            return
        }
        scheduleWsDisconnectRelockTimerIfNeeded()
    }

    func handleScreenLocked() {
        let verifiedLocked = (SystemScreenLock.isSessionScreenLocked() == true)
        let hadMarker = hasActiveRecoveryMarkerForCurrentSession()
        let currentState = state

        if currentState == .relocking {
            if verifiedLocked {
                finalizeRelockSuccess(relockGen: relockGeneration, reason: lastRelockReason ?? "screen_locked")
            } else {
                log("locked-use screenIsLocked received during relocking but CGSSessionScreenIsLocked != true; waiting for verification retry")
                let capturedGen = relockGeneration
                let checkItem = DispatchWorkItem { [weak self] in
                    guard let self = self, self.relockGeneration == capturedGen, self.state == .relocking else { return }
                    if SystemScreenLock.isSessionScreenLocked() == true {
                        self.finalizeRelockSuccess(relockGen: capturedGen, reason: self.lastRelockReason ?? "screen_locked")
                    }
                }
                relockWorkItems.append(checkItem)
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: checkItem)
            }
            return
        }

        let hasLockedUseCurtain = curtainController.isActive && curtainController.mode == .lockedUse
        let wasEngaged = (currentState == .active || currentState == .unlocking || hadMarker || (currentState == .error && hasLockedUseCurtain))
        if wasEngaged {
            guard verifiedLocked else {
                log("locked-use screenIsLocked received (state=\(currentState.rawValue), hadMarker=\(hadMarker)) but CGSSessionScreenIsLocked != true; preserving marker and scheduling re-check")
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.20) { [weak self] in
                    guard let self = self else { return }
                    if SystemScreenLock.isSessionScreenLocked() == true {
                        self.handleScreenLocked()
                    }
                }
                return
            }

            let pendingUnlockReq = (currentState == .unlocking) ? pendingRequestId : nil
            let shouldPreserveLateTicketWindow: Bool = {
                stateSyncLock.lock()
                defer { stateSyncLock.unlock() }
                return currentState == .unlocking
                    && (_consumedTicketForGeneration != nil || _lastConsumedTicketAtUptime != nil)
                    && !_didObserveUnlockForConsumedTicket
            }()

            cancelAllTimers()
            unlockGeneration &+= 1
            relockGeneration &+= 1
            setBrokerHookGeneration(unlockGeneration)
            broker.revokeAllTickets(reason: "screen_locked")
            removeActiveMarker()

            if !shouldPreserveLateTicketWindow {
                clearConsumedTicketTracking()
            }
            if curtainController.isActive && curtainController.mode == .lockedUse {
                curtainController.exit(notify: false)
            }
            releaseVirtualDisplay()
            releasePowerAssertions()
            if let reqId = pendingUnlockReq, !reqId.isEmpty {
                emitResult(requestId: reqId, ok: false, code: "screen_locked", error: "解锁期间屏幕重新锁定")
            }
            state = .idle
            activeLeaseId = nil
            pendingRequestId = nil
            pendingLeaseId = nil
            unlockedAtMs = nil
            expiresAtMs = nil
            lastError = nil
            lastRelockFailed = false
            if currentState != .error {
                lastRelockReason = "external_screen_lock"
            }
            onDisplayStateChanged()
        }
        emitState()
    }

    func handleScreenUnlocked() {
        _ = refreshKeychainStatus(force: true)
        let currentState = state
        if currentState == .unlocking {
            completeUnlockSuccess(generation: unlockGeneration)
            return
        }
        if currentState == .relocking {
            stateSyncLock.lock()
            _didObserveUnlockForConsumedTicket = true
            stateSyncLock.unlock()
            log("locked-use screen unlocked while relocking; issuing immediate lock nudge")
            SystemScreenLock.lockImmediately()
            emitState()
            return
        }

        let lastConsumedAt: TimeInterval? = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return _lastConsumedTicketAtUptime
        }()
        let brokerRecent = broker.hasRecentlyConsumedTicket(withinSeconds: Self.lateConsumedTicketGraceSeconds)
        let markerConsumed = hasConsumedRecoveryMarkerForCurrentSession()
        let shouldForceLateRelock = LockedUseRelockPolicy.shouldForceRelockOnLateUnlock(
            stateRaw: currentState.rawValue,
            lastConsumedAtUptime: lastConsumedAt,
            brokerRecentlyConsumed: brokerRecent,
            markerConsumedForCurrentSession: markerConsumed,
            nowUptime: ProcessInfo.processInfo.systemUptime
        )
        if shouldForceLateRelock {
            stateSyncLock.lock()
            _didObserveUnlockForConsumedTicket = true
            stateSyncLock.unlock()
            log("locked-use late unlock detected (state=\(currentState.rawValue), brokerRecent=\(brokerRecent), markerConsumed=\(markerConsumed)); forcing immediate relock")
            relock(reason: "late_unlock_after_consumed_ticket", requestId: nil)
            return
        }
        if LockedUseRelockPolicy.shouldClearCooldownOnScreenUnlocked(
            stateRaw: currentState.rawValue,
            shouldForceLateUnlockRelock: shouldForceLateRelock
        ) {
            clearHumanTakeoverCooldown(reason: "user_manual_unlock")
        }
        emitState()
    }

    func handleDisplayStateChanged() {
        emitState()
    }

    private func applyConfig(_ dict: [String: Any]) {
        let payload = (dict["config"] as? [String: Any]) ?? dict
        if payload["enabled"] != nil {
            config.enabled = Self.boolField(payload["enabled"])
        }
        if let maxMin = Self.intField(payload["maxSessionMinutes"]) {
            config.maxSessionMinutes = min(max(maxMin, 1), SoftLockTriggerPolicy.maxAutoLockMinutes)
        }
        if let idleMin = Self.intField(payload["idleRelockMinutes"]) {
            config.idleRelockMinutes = min(max(idleMin, 1), SoftLockTriggerPolicy.maxAutoLockMinutes)
        }
        if let style = payload["curtainStyle"] as? String {
            config.curtainStyle = SoftLockTriggerPolicy.normalizeStyle(style)
        }
        if let ttl = Self.intField(payload["ticketTtlSeconds"]) {
            config.ticketTtlSeconds = min(max(ttl, 1), Self.maxTicketTtlSeconds)
        }
        if payload["virtualDisplayFallback"] != nil {
            config.virtualDisplayFallback = Self.boolField(payload["virtualDisplayFallback"])
        }
        if let cooldownSec = Self.intField(payload["humanTakeoverCooldownSeconds"]) {
            updateHumanTakeoverCooldownSeconds(cooldownSec)
        }

        broker.setEnabled(config.enabled)
        broker.rebindIfPolicyChanged()
        if !broker.brokerReady {
            broker.start()
        }

        if curtainController.isActive && curtainController.mode == .lockedUse {
            curtainController.updateStyle(config.curtainStyle)
        }

        if !config.enabled && (state == .active || state == .unlocking) {
            log("locked-use disabled via config; immediately relocking")
            relock(reason: "config_disabled", requestId: nil)
            return
        }

        emitState()
        onDisplayStateChanged()
    }

    private func requestUnlock(
        requestId: String,
        leaseId: String,
        reason: String,
        source: String,
        ttlMinutes: Int?,
        maxSessionMinutes: Int?,
        idleRelockMinutes: Int?,
        ticketTtlSeconds: Int?,
        curtainStyle: String?,
        allowDuringCooldown: Bool = false,
        humanTakeoverCooldownSeconds: Int? = nil
    ) {
        if let cooldownSec = humanTakeoverCooldownSeconds {
            updateHumanTakeoverCooldownSeconds(cooldownSec)
        }
        if state == .unlocking {
            emitResult(requestId: requestId, ok: false, code: "unlock_in_progress", error: "已有解锁流程正在进行中")
            return
        }
        if state == .relocking {
            emitResult(requestId: requestId, ok: false, code: "relock_in_progress", error: "正在回锁中，请稍后重试")
            return
        }
        guard config.enabled else {
            emitResult(requestId: requestId, ok: false, code: "locked_use_disabled", error: "Locked Use 未启用")
            return
        }

        let locked = currentScreenLocked()
        if !locked {
            if state == .active {
                if !leaseId.isEmpty {
                    activeLeaseId = leaseId
                }
                scheduleIdleRelockTimer()
                emitState()
                emitResult(requestId: requestId, ok: true, code: "already_active", error: nil)
            } else if LockedUseRelockPolicy.shouldRejectUnlockWhileUnlocked(
                stateRaw: state.rawValue,
                hasLockedUseCurtain: curtainController.isActive && curtainController.mode == .lockedUse,
                hasActiveMarker: hasActiveRecoveryMarkerForCurrentSession(),
                hasUnreconciledConsumedTicket: hasUnreconciledConsumedTicket(),
                lastRelockFailed: lastRelockFailed
            ) {
                let errMsg = lastError ?? "当前仍存在未收口的自动解锁状态或防窥屏，请先完成回锁确认后再重试"
                log("locked-use requestUnlock rejected while unlocked (state=\(state.rawValue), lastRelockFailed=\(lastRelockFailed))")
                emitState()
                emitResult(requestId: requestId, ok: false, code: "relock_required", error: errMsg)
            } else {
                clearHumanTakeoverCooldown(reason: "already_unlocked")
                lastError = nil
                emitState()
                emitResult(requestId: requestId, ok: true, code: "already_unlocked", error: nil)
            }
            return
        }

        let cooldownNowMs = Self.currentUnixMs()
        let rawCooldown = currentHumanTakeoverCooldown(nowMs: cooldownNowMs)
        switch LockedUseRelockPolicy.evaluateUnlockCooldownGate(
            untilMs: rawCooldown.untilMs,
            cooldownReason: rawCooldown.reason,
            nowMs: cooldownNowMs,
            source: source,
            allowDuringCooldown: allowDuringCooldown
        ) {
        case .allow:
            break
        case .allowAndClearCooldown:
            clearHumanTakeoverCooldown(reason: "manual_unlock_override")
        case .deny(let remainingMs, let remainSec, let cooldownReason):
            log("locked-use requestUnlock blocked by human takeover cooldown (source=\(source), reason=\(reason), cooldownReason=\(cooldownReason ?? ""), remainingMs=\(remainingMs))")
            emitState()
            emitResult(
                requestId: requestId,
                ok: false,
                code: "human_takeover_cooldown",
                error: "检测到人工接管/手动锁屏，冷却期内（剩余 \(remainSec)s）暂停自动解锁"
            )
            return
        }

        broker.rebindIfPolicyChanged()
        if !broker.brokerReady {
            broker.start()
        }

        let configuredMaxMin = min(max(maxSessionMinutes ?? config.maxSessionMinutes, 1), SoftLockTriggerPolicy.maxAutoLockMinutes)
        let effectiveMaxMin: Int
        if let ttl = ttlMinutes, ttl > 0 {
            effectiveMaxMin = min(ttl, configuredMaxMin)
        } else {
            effectiveMaxMin = configuredMaxMin
        }
        let effectiveIdleMin = min(max(min(idleRelockMinutes ?? config.idleRelockMinutes, effectiveMaxMin), 1), SoftLockTriggerPolicy.maxAutoLockMinutes)
        let effectiveTtlSec = min(max(ticketTtlSeconds ?? config.ticketTtlSeconds, 1), Self.maxTicketTtlSeconds)
        let effectiveStyle = SoftLockTriggerPolicy.normalizeStyle(curtainStyle ?? config.curtainStyle)

        unlockGeneration &+= 1
        let gen = unlockGeneration
        setBrokerHookGeneration(gen)
        state = .unlocking
        pendingRequestId = requestId
        pendingLeaseId = leaseId.isEmpty ? nil : leaseId
        activeMaxSessionMinutes = effectiveMaxMin
        activeIdleRelockMinutes = effectiveIdleMin
        activeCurtainStyle = effectiveStyle
        lastError = nil
        lastRelockReason = nil
        lastRelockFailed = false
        lastVirtualDisplayDiagnostic = nil

        log("locked-use unlock requested (source=\(source), reason=\(reason), leaseId=\(leaseId), maxMin=\(effectiveMaxMin), idleMin=\(effectiveIdleMin), ttl=\(effectiveTtlSec)s)")
        emitState()
        onDisplayStateChanged()

        // 1. Wake display & hold sleep assertions during unlock + session
        acquirePowerAssertions()

        // 2. Clamshell & active display check (optional runtime-safe CGVirtualDisplay fallback)
        ensureVirtualDisplayIfNeeded()

        // 3. Issue single-use short-TTL ticket (do not pre-raise curtain before loginwindow consumes the ticket)
        broker.setEnabled(true)
        guard broker.brokerReady else {
            let diag = lastVirtualDisplayDiagnostic.map { " (\($0))" } ?? ""
            failUnlock(
                generation: gen,
                code: "broker_unavailable",
                error: "票据 Broker Socket 未就绪\(diag)"
            )
            return
        }
        let ticket = broker.issueTicket(ttlSeconds: effectiveTtlSec, sessionUid: getuid())
        stateSyncLock.lock()
        _activeTicketId = ticket.ticketId
        _consumedTicketForGeneration = nil
        _lastConsumedTicketAtUptime = nil
        _didObserveUnlockForConsumedTicket = false
        _activeMarkerLeaseId = pendingLeaseId ?? ""
        _activeMarkerReason = reason
        _activeMarkerUnlockedAtMs = nil
        _terminationRelockAlreadyRan = false
        _terminationRelockConfirmed = false
        stateSyncLock.unlock()
        broker.clearLastConsumedTicketIfMatches(ticketId: nil)
        persistActiveMarker(
            generation: gen,
            ticketConsumed: false,
            leaseId: pendingLeaseId ?? "",
            reason: reason,
            unlockedAt: nil
        )

        // 4. Start 5s unlock observation timeout + poll
        let timeoutItem = DispatchWorkItem { [weak self] in
            guard let self = self, self.unlockGeneration == gen, self.state == .unlocking else { return }
            if !self.currentScreenLocked() {
                self.completeUnlockSuccess(generation: gen)
                return
            }
            let diag = self.lastVirtualDisplayDiagnostic.map { " (\($0))" } ?? ""
            self.failUnlock(
                generation: gen,
                code: "unlock_timeout",
                error: "等待系统解锁超时（5s），请确认 AuthorizationPlugin 已正确安装并核验策略\(diag)"
            )
        }
        unlockTimeoutWorkItem = timeoutItem
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.unlockWaitTimeoutSeconds, execute: timeoutItem)

        unlockPollTimer?.invalidate()
        unlockPollTimer = Timer.scheduledTimer(withTimeInterval: Self.unlockPollIntervalSeconds, repeats: true) { [weak self] _ in
            guard let self = self, self.unlockGeneration == gen, self.state == .unlocking else { return }
            if !self.currentScreenLocked() {
                self.completeUnlockSuccess(generation: gen)
            }
        }

        // 5. Trigger loginwindow via public CoreGraphics CGEventPost sequence
        scheduleLoginWindowUnlockTriggerSequence(generation: gen)
    }

    private func ensureVirtualDisplayIfNeeded() {
        let clamshellClosed = Self.readClamshellClosed()
        let activeDisplays = Self.activeDisplayCount()
        guard config.virtualDisplayFallback && clamshellClosed && activeDisplays == 0 else {
            return
        }
        let diag = attemptCreateVirtualDisplayFallback()
        if let diag = diag {
            lastVirtualDisplayDiagnostic = diag
            log("locked-use virtual display fallback unavailable/failed: \(diag)")
        } else {
            log("locked-use virtual display fallback created (clamshellClosed=true, activeDisplays=0)")
        }
    }

    private func setBrokerHookGeneration(_ gen: UInt64) {
        stateSyncLock.lock()
        _brokerHookGeneration = gen
        stateSyncLock.unlock()
    }

    private func currentBrokerHookGeneration() -> UInt64 {
        stateSyncLock.lock()
        defer { stateSyncLock.unlock() }
        return _brokerHookGeneration
    }

    private func clearConsumedTicketTracking() {
        stateSyncLock.lock()
        let ticketId = _activeTicketId
        _activeTicketId = nil
        _consumedTicketForGeneration = nil
        _lastConsumedTicketAtUptime = nil
        _didObserveUnlockForConsumedTicket = false
        stateSyncLock.unlock()
        broker.clearLastConsumedTicketIfMatches(ticketId: ticketId)
    }

    private func readActiveMarker() -> LockedUseActiveMarker? {
        markerFileLock.lock()
        defer { markerFileLock.unlock() }
        return LockedUseActiveMarkerStore.read(at: markerPath)
    }

    @discardableResult
    private func persistActiveMarker(
        generation: UInt64,
        ticketConsumed: Bool,
        leaseId: String,
        reason: String,
        unlockedAt: Int64?
    ) -> Bool {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let marker = LockedUseActiveMarker(
            v: 1,
            active: true,
            source: "native",
            leaseId: leaseId,
            reason: reason,
            sessionUuid: SystemScreenLock.currentSessionUUID() ?? "",
            pid: Int(getpid()),
            ticketConsumed: ticketConsumed,
            unlockedAt: unlockedAt,
            updatedAt: nowMs
        )
        markerFileLock.lock()
        defer { markerFileLock.unlock() }
        if generation < lastPersistedMarkerGen && !ticketConsumed {
            return false
        }
        if generation == lastPersistedMarkerGen && lastPersistedMarkerConsumed && !ticketConsumed {
            return false
        }
        let ok = LockedUseActiveMarkerStore.writeAtomic(marker, to: markerPath)
        if ok {
            if generation > lastPersistedMarkerGen {
                lastPersistedMarkerGen = generation
                lastPersistedMarkerConsumed = ticketConsumed
            } else if generation == lastPersistedMarkerGen {
                lastPersistedMarkerConsumed = lastPersistedMarkerConsumed || ticketConsumed
            }
        } else {
            log("locked-use failed to persist active marker at \(markerPath)")
        }
        return ok
    }

    private func removeActiveMarker() {
        markerFileLock.lock()
        defer { markerFileLock.unlock() }
        let ok = LockedUseActiveMarkerStore.remove(at: markerPath)
        if ok {
            lastPersistedMarkerConsumed = false
        } else {
            log("locked-use failed to remove active marker at \(markerPath)")
        }
    }

    private func ensureLockedUseCurtainEntered(style: String) {
        if curtainController.isActive && curtainController.mode == .lockedUse {
            return
        }
        curtainController.enterLockedUse(style: style) { [weak self] inputReason in
            self?.relock(reason: inputReason, requestId: nil)
        }
    }

    private func raiseCurtainBeforeTicketAllow() {
        stateSyncLock.lock()
        let capturedGen = _brokerHookGeneration
        let terminationAlreadyConfirmed = _terminationRelockAlreadyRan && _terminationRelockConfirmed
        if terminationAlreadyConfirmed {
            stateSyncLock.unlock()
            log("locked-use onBeforeTicketAllow skipped after termination relock already confirmed; broker will deny reply")
            return
        }
        _consumedTicketForGeneration = capturedGen
        _lastConsumedTicketAtUptime = ProcessInfo.processInfo.systemUptime
        _didObserveUnlockForConsumedTicket = false
        let isStale = (_unlockGeneration != capturedGen || _state != .unlocking)
        let leaseId = _activeMarkerLeaseId
        let reason = _activeMarkerReason
        let unlockedAt = _activeMarkerUnlockedAtMs
        stateSyncLock.unlock()

        // Persist ticketConsumed=true synchronously on the broker thread BEFORE replying allow=true.
        persistActiveMarker(
            generation: capturedGen,
            ticketConsumed: true,
            leaseId: leaseId,
            reason: reason,
            unlockedAt: unlockedAt
        )

        if isStale {
            log("locked-use onBeforeTicketAllow fired after unlock attempt ended (gen=\(capturedGen)); keeping ticketConsumed=true marker and scheduling forced relock")
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                if SystemScreenLock.isSessionScreenLocked() != true {
                    self.ensureLockedUseCurtainEntered(style: self.activeCurtainStyle)
                }
                self.relock(reason: "late_unlock_after_timeout", requestId: nil)
            }
            return
        }

        let work = { [weak self] in
            guard let self = self,
                  self.unlockGeneration == capturedGen,
                  (self.state == .unlocking || self.state == .active) else {
                return
            }
            self.ensureLockedUseCurtainEntered(style: self.activeCurtainStyle)
        }
        if Thread.isMainThread {
            work()
            return
        }
        let start = ProcessInfo.processInfo.systemUptime
        let semaphore = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            work()
            semaphore.signal()
        }
        let waitResult = semaphore.wait(timeout: .now() + .milliseconds(40))
        let elapsedMs = Int((ProcessInfo.processInfo.systemUptime - start) * 1000.0)
        if waitResult == .timedOut {
            log("locked-use onBeforeTicketAllow curtain wait timed out after \(elapsedMs)ms (limit=40ms); replying allow=true")
        } else {
            log("locked-use onBeforeTicketAllow curtain raised in \(elapsedMs)ms before ticket allow")
        }
    }

    private func appendTriggerWorkItem(delay: TimeInterval, block: @escaping () -> Void) {
        let item = DispatchWorkItem(block: block)
        triggerWorkItems.append(item)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func canRunUnlockTriggerStep(generation gen: UInt64, step: String) -> Bool {
        guard unlockGeneration == gen, state == .unlocking else { return false }
        let axTrusted = AXIsProcessTrusted()
        let lockedNow = currentScreenLocked()
        let hasPendingTicket = broker.hasActiveUnconsumedTicket()
        if !lockedNow {
            log("locked-use trigger step=\(step) skipped (screenLocked=false, axTrusted=\(axTrusted), hasPendingTicket=\(hasPendingTicket))")
            completeUnlockSuccess(generation: gen)
            return false
        }
        if !hasPendingTicket {
            log("locked-use trigger step=\(step) skipped (screenLocked=true, axTrusted=\(axTrusted), hasPendingTicket=false)")
            return false
        }
        log("locked-use trigger step=\(step) sending CGEventPost (screenLocked=true, axTrusted=\(axTrusted), hasPendingTicket=true)")
        return true
    }

    private func postSyntheticUnlockKeyTap(keyCode: CGKeyCode, step: String) -> Bool {
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            log("locked-use trigger step=\(step) failed: CGEventSource(.hidSystemState) unavailable")
            return false
        }
        guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
              let keyUp = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) else {
            log("locked-use trigger step=\(step) failed: CGEvent(keyCode=\(keyCode)) creation failed")
            return false
        }
        keyDown.flags = []
        keyUp.flags = []
        keyDown.setIntegerValueField(.eventSourceUserData, value: SoftLockTriggerPolicy.remoteCGEventUserDataMagic)
        keyUp.setIntegerValueField(.eventSourceUserData, value: SoftLockTriggerPolicy.remoteCGEventUserDataMagic)
        keyDown.post(tap: .cghidEventTap)
        keyUp.post(tap: .cghidEventTap)
        return true
    }

    private func scheduleLoginWindowUnlockTriggerSequence(generation gen: UInt64) {
        let axTrusted = AXIsProcessTrusted()
        let hasPendingTicket = broker.hasActiveUnconsumedTicket()
        log("locked-use CGEventPost trigger sequence scheduled (accessibilityGranted=\(axTrusted), hasPendingTicket=\(hasPendingTicket))")

        appendTriggerWorkItem(delay: 0.15) { [weak self] in
            guard let self = self, self.canRunUnlockTriggerStep(generation: gen, step: "1_return_150ms") else { return }
            _ = self.postSyntheticUnlockKeyTap(keyCode: CGKeyCode(kVK_Return), step: "1_return_150ms")
        }

        appendTriggerWorkItem(delay: 0.55) { [weak self] in
            guard let self = self, self.canRunUnlockTriggerStep(generation: gen, step: "2_return_550ms") else { return }
            _ = self.postSyntheticUnlockKeyTap(keyCode: CGKeyCode(kVK_Return), step: "2_return_550ms")
        }

        appendTriggerWorkItem(delay: 1.10) { [weak self] in
            guard let self = self, self.canRunUnlockTriggerStep(generation: gen, step: "3a_space_1100ms") else { return }
            guard self.postSyntheticUnlockKeyTap(keyCode: CGKeyCode(kVK_Space), step: "3a_space_1100ms") else { return }
            self.appendTriggerWorkItem(delay: 0.10) { [weak self] in
                guard let self = self, self.canRunUnlockTriggerStep(generation: gen, step: "3b_return_1200ms") else { return }
                _ = self.postSyntheticUnlockKeyTap(keyCode: CGKeyCode(kVK_Return), step: "3b_return_1200ms")
            }
        }
    }

    private func completeUnlockSuccess(generation: UInt64) {
        guard unlockGeneration == generation, state == .unlocking else { return }
        cancelUnlockWaiters()
        broker.revokeAllTickets(reason: "unlock_completed")
        clearConsumedTicketTracking()

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let reqId = pendingRequestId ?? ""
        activeLeaseId = pendingLeaseId
        pendingRequestId = nil
        pendingLeaseId = nil
        unlockedAtMs = nowMs
        expiresAtMs = nowMs + Int64(activeMaxSessionMinutes) * 60_000
        lastError = nil
        state = .active
        _ = refreshKeychainStatus(force: true)

        let markerReason: String = {
            stateSyncLock.lock()
            _activeMarkerLeaseId = activeLeaseId ?? ""
            _activeMarkerUnlockedAtMs = nowMs
            let reason = _activeMarkerReason
            stateSyncLock.unlock()
            return reason
        }()
        persistActiveMarker(
            generation: generation,
            ticketConsumed: true,
            leaseId: activeLeaseId ?? "",
            reason: markerReason,
            unlockedAt: nowMs
        )

        ensureLockedUseCurtainEntered(style: activeCurtainStyle)
        curtainController.armPhysicalInput()
        scheduleMaxSessionTimer()
        scheduleIdleRelockTimer()
        if !isBackendConnected {
            scheduleWsDisconnectRelockTimerIfNeeded()
        }

        log("locked-use active (leaseId=\(activeLeaseId ?? ""), maxMin=\(activeMaxSessionMinutes), idleMin=\(activeIdleRelockMinutes), keychainLocked=\(String(describing: cachedKeychainLocked)))")
        emitState()
        if !reqId.isEmpty {
            emitResult(requestId: reqId, ok: true, code: "unlocked", error: nil)
        }
        onDisplayStateChanged()
    }

    private func failUnlock(generation: UInt64, code: String, error: String) {
        guard unlockGeneration == generation, state == .unlocking else { return }
        cancelUnlockWaiters()

        let ticketSnapshot: (ticketId: String?, hookConsumed: Bool, leaseId: String, reason: String) = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return (_activeTicketId, _consumedTicketForGeneration == generation, _activeMarkerLeaseId, _activeMarkerReason)
        }()
        let brokerConsumed = broker.revokeTicketsAndCheckConsumed(
            ticketId: ticketSnapshot.ticketId,
            reason: "unlock_failed_\(code)"
        )
        let markerConsumed = hasConsumedRecoveryMarkerForCurrentSession()
        let screenLockedNow = SystemScreenLock.isSessionScreenLocked()
        let anyConsumed = brokerConsumed || ticketSnapshot.hookConsumed || markerConsumed

        if LockedUseRelockPolicy.shouldForceRelockOnFailUnlock(
            brokerConsumed: brokerConsumed,
            hookConsumed: ticketSnapshot.hookConsumed,
            markerConsumed: markerConsumed,
            isScreenLocked: screenLockedNow
        ) {
            stateSyncLock.lock()
            if anyConsumed && _lastConsumedTicketAtUptime == nil {
                _lastConsumedTicketAtUptime = ProcessInfo.processInfo.systemUptime
            }
            if anyConsumed {
                _consumedTicketForGeneration = generation
            }
            stateSyncLock.unlock()

            if anyConsumed {
                persistActiveMarker(
                    generation: generation,
                    ticketConsumed: true,
                    leaseId: ticketSnapshot.leaseId,
                    reason: ticketSnapshot.reason,
                    unlockedAt: nil
                )
            }

            let reqId = pendingRequestId ?? ""
            pendingRequestId = nil
            pendingLeaseId = nil
            log("locked-use failUnlock(\(code)) refused to drop guard (consumed=\(anyConsumed), screenLocked=\(String(describing: screenLockedNow))); forcing relock")
            if !reqId.isEmpty {
                emitResult(requestId: reqId, ok: false, code: code, error: "\(error)（检测到票据已消费或屏幕未确认锁定，已立即强制回锁）")
            }
            relock(reason: "late_unlock_after_timeout", requestId: nil)
            return
        }

        cancelWsDisconnectRelockTimer()
        removeActiveMarker()
        clearConsumedTicketTracking()
        if curtainController.isActive && curtainController.mode == .lockedUse {
            curtainController.exit(notify: false)
        }
        releaseVirtualDisplay()
        releasePowerAssertions()

        let reqId = pendingRequestId ?? ""
        pendingRequestId = nil
        pendingLeaseId = nil
        activeLeaseId = nil
        unlockedAtMs = nil
        expiresAtMs = nil
        lastError = error
        state = .error

        log("locked-use unlock failed (code=\(code), error=\(error))")
        emitState()
        if !reqId.isEmpty {
            emitResult(requestId: reqId, ok: false, code: code, error: error)
        }
        onDisplayStateChanged()
    }

    private func handleRelease(requestId: String, leaseId: String, relockNow: Bool, reason: String) {
        let effectiveReason = reason.isEmpty ? "lease_released" : reason
        if !relockNow {
            if !leaseId.isEmpty, let current = activeLeaseId, current != leaseId {
                emitState()
                if !requestId.isEmpty {
                    emitResult(requestId: requestId, ok: true, code: "lease_mismatch_ignored", error: nil)
                }
                return
            }
            activeLeaseId = nil
            emitState()
            if !requestId.isEmpty {
                emitResult(requestId: requestId, ok: true, code: "lease_released", error: nil)
            }
            onDisplayStateChanged()
            return
        }

        if !leaseId.isEmpty, let current = activeLeaseId, current != leaseId, state == .active {
            log("locked-use release forcing relock (requestedLease=\(leaseId), activeLease=\(current), reason=\(effectiveReason))")
        }
        relock(reason: effectiveReason, requestId: requestId.isEmpty ? nil : requestId)
    }

    func relock(reason: String, requestId: String?) {
        let activatedCooldown = activateHumanTakeoverCooldown(reason: reason, emit: false)

        if state == .relocking {
            if activatedCooldown {
                emitState()
                onDisplayStateChanged()
            }
            if let reqId = requestId, !reqId.isEmpty {
                emitResult(requestId: reqId, ok: false, code: "relock_in_progress", error: "正在回锁中")
            } else if reason == "late_unlock_after_consumed_ticket" || reason == "late_unlock_after_timeout" {
                log("locked-use relock already in progress; issuing extra lock nudge (reason=\(reason))")
                SystemScreenLock.lockImmediately()
            }
            return
        }

        let previousState = state
        let hadMarker = hasActiveRecoveryMarkerForCurrentSession()
        let curtainWasLockedUse = curtainController.isActive && curtainController.mode == .lockedUse
        let hasConsumedTicket = hasUnreconciledConsumedTicket()
        let hadAutoUnlockSession = (previousState == .active || previousState == .unlocking || hadMarker || curtainWasLockedUse || hasConsumedTicket)

        cancelAllTimers()
        unlockGeneration &+= 1
        setBrokerHookGeneration(unlockGeneration)
        relockGeneration &+= 1
        let relockGen = relockGeneration

        let pendingUnlockReq = (previousState == .unlocking) ? pendingRequestId : nil
        pendingRequestId = nil
        pendingLeaseId = nil
        pendingRelockRequestId = (requestId?.isEmpty == false) ? requestId : nil
        pendingRelockInterruptedUnlockRequestId = (pendingUnlockReq?.isEmpty == false) ? pendingUnlockReq : nil
        relockHadAutoUnlockSession = hadAutoUnlockSession

        state = .relocking
        lastRelockReason = reason
        lastError = nil
        broker.revokeAllTickets(reason: reason)
        releasePowerAssertions()

        // Keep existing curtain active while verifying lock; raise curtain immediately if recovering an unlocked auto-unlock session.
        if !curtainController.isActive && hadAutoUnlockSession && SystemScreenLock.isSessionScreenLocked() != true {
            ensureLockedUseCurtainEntered(style: activeCurtainStyle)
        }

        emitState()
        onDisplayStateChanged()

        log("locked-use relocking Mac with verification loop (reason=\(reason), hadAutoUnlockSession=\(hadAutoUnlockSession))")
        SystemScreenLock.lockImmediately()
        scheduleRelockVerificationLoop(relockGen: relockGen, reason: reason)
    }

    private func scheduleRelockVerificationLoop(relockGen: UInt64, reason: String) {
        cancelRelockTimers()
        let delays = Self.relockVerifyDelaysSeconds
        for (idx, delay) in delays.enumerated() {
            let isLast = (idx == delays.count - 1)
            let item = DispatchWorkItem { [weak self] in
                guard let self = self, self.relockGeneration == relockGen, self.state == .relocking else { return }
                if SystemScreenLock.isSessionScreenLocked() == true {
                    self.finalizeRelockSuccess(relockGen: relockGen, reason: reason)
                    return
                }
                self.log("locked-use relock verify attempt=\(idx + 1)/\(delays.count) still unlocked (reason=\(reason))")
                if idx <= 1 {
                    if !SystemScreenLock.invokeSACLockScreenImmediate() {
                        SystemScreenLock.triggerDisplaySleepFallback()
                    }
                } else {
                    _ = SystemScreenLock.invokeSACLockScreenImmediate()
                    SystemScreenLock.triggerDisplaySleepFallback()
                }
                if isLast {
                    self.handleRelockVerificationFailed(relockGen: relockGen, reason: reason)
                }
            }
            relockWorkItems.append(item)
            DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
        }
    }

    private func finalizeRelockSuccess(relockGen: UInt64, reason: String) {
        guard relockGeneration == relockGen, state == .relocking else { return }
        cancelRelockTimers()

        let keepLateTicketWindow: Bool = {
            stateSyncLock.lock()
            defer { stateSyncLock.unlock() }
            return reason == "late_unlock_after_timeout"
                && !_didObserveUnlockForConsumedTicket
                && (_consumedTicketForGeneration != nil || _lastConsumedTicketAtUptime != nil)
        }()

        removeActiveMarker()
        if !keepLateTicketWindow {
            clearConsumedTicketTracking()
        }
        if curtainController.isActive && curtainController.mode == .lockedUse {
            curtainController.exit(notify: false)
        }
        releaseVirtualDisplay()
        releasePowerAssertions()

        let interruptedUnlockReq = pendingRelockInterruptedUnlockRequestId
        let relockReq = pendingRelockRequestId
        pendingRelockInterruptedUnlockRequestId = nil
        pendingRelockRequestId = nil
        relockHadAutoUnlockSession = false

        activeLeaseId = nil
        unlockedAtMs = nil
        expiresAtMs = nil
        lastError = nil
        lastRelockFailed = false
        state = .idle
        _ = refreshKeychainStatus(force: true)

        log("locked-use relock confirmed locked (reason=\(reason), keepLateTicketWindow=\(keepLateTicketWindow))")
        emitState()
        if let pendingReq = interruptedUnlockReq, !pendingReq.isEmpty {
            emitResult(requestId: pendingReq, ok: false, code: "relocked", error: "解锁过程被回锁中断 (\(reason))")
        }
        if let reqId = relockReq, !reqId.isEmpty {
            emitResult(requestId: reqId, ok: true, code: "relocked", error: nil)
        }
        onDisplayStateChanged()
    }

    private func handleRelockVerificationFailed(relockGen: UInt64, reason: String) {
        guard relockGeneration == relockGen, state == .relocking else { return }
        cancelRelockTimers()

        if relockHadAutoUnlockSession && !hasActiveRecoveryMarkerForCurrentSession() {
            let snapshot: (gen: UInt64, consumed: Bool, leaseId: String, markerReason: String, unlockedAt: Int64?) = {
                stateSyncLock.lock()
                defer { stateSyncLock.unlock() }
                return (
                    _unlockGeneration,
                    _consumedTicketForGeneration != nil || _lastConsumedTicketAtUptime != nil || activeLeaseId != nil,
                    activeLeaseId ?? _activeMarkerLeaseId,
                    _activeMarkerReason.isEmpty ? reason : _activeMarkerReason,
                    unlockedAtMs ?? _activeMarkerUnlockedAtMs
                )
            }()
            persistActiveMarker(
                generation: snapshot.gen,
                ticketConsumed: snapshot.consumed,
                leaseId: snapshot.leaseId,
                reason: snapshot.markerReason,
                unlockedAt: snapshot.unlockedAt
            )
        }

        let interruptedUnlockReq = pendingRelockInterruptedUnlockRequestId
        let relockReq = pendingRelockRequestId
        pendingRelockInterruptedUnlockRequestId = nil
        pendingRelockRequestId = nil

        let errMsg = "锁屏核验失败：多次重试 SACLockScreenImmediate 与 pmset displaysleepnow 后仍未确认锁定（reason=\(reason)），已保留防窥屏与恢复标记"
        lastError = errMsg
        lastRelockFailed = true
        state = .error
        _ = refreshKeychainStatus(force: true)

        log("locked-use ERROR: \(errMsg)")
        emitState()
        if let pendingReq = interruptedUnlockReq, !pendingReq.isEmpty {
            emitResult(requestId: pendingReq, ok: false, code: "relock_verification_failed", error: errMsg)
        }
        if let reqId = relockReq, !reqId.isEmpty {
            emitResult(requestId: reqId, ok: false, code: "relock_verification_failed", error: errMsg)
        }
        onDisplayStateChanged()
    }

    private func emitResult(requestId: String, ok: Bool, code: String, error: String?) {
        let cooldown = currentHumanTakeoverCooldown()
        let payload: [String: Any] = [
            "type": "locked_use_result",
            "requestId": requestId,
            "ok": ok,
            "code": code,
            "error": error ?? NSNull(),
            "state": state.rawValue,
            "screenLocked": currentScreenLocked(),
            "curtainActive": curtainController.isActive,
            "unlockedAt": unlockedAtMs ?? NSNull(),
            "lastRelockReason": lastRelockReason ?? NSNull(),
            "cooldownUntil": cooldown.untilMs.map { NSNumber(value: $0) } ?? NSNull(),
            "cooldownRemainingMs": cooldown.remainingMs,
            "cooldownReason": cooldown.reason ?? NSNull(),
            "inHumanTakeoverCooldown": cooldown.active,
            "sessionUuid": SystemScreenLock.currentSessionUUID() ?? "",
            "ticketConsumed": currentTicketConsumedStatus(),
        ]
        emitLockedUseMessage(payload)
    }

    private func currentScreenLocked() -> Bool {
        if let queried = SystemScreenLock.isSessionScreenLocked() {
            return queried
        }
        return readCachedScreenLocked()
    }

    private func acquirePowerAssertions() {
        if powerActivityToken == nil {
            powerActivityToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleDisplaySleepDisabled, .idleSystemSleepDisabled, .userInitiated, .latencyCritical],
                reason: "AgentWorkbench Locked Use"
            )
        }
        var assertionID = ioUserActivityAssertionID
        let rc = IOPMAssertionDeclareUserActivity(
            "AgentWorkbench Locked Use" as CFString,
            kIOPMUserActiveLocal,
            &assertionID
        )
        if rc == kIOReturnSuccess {
            ioUserActivityAssertionID = assertionID
        }
    }

    private func releasePowerAssertions() {
        if let token = powerActivityToken {
            ProcessInfo.processInfo.endActivity(token)
            powerActivityToken = nil
        }
        if ioUserActivityAssertionID != 0 {
            IOPMAssertionRelease(ioUserActivityAssertionID)
            ioUserActivityAssertionID = 0
        }
    }

    private func cancelUnlockWaiters() {
        unlockTimeoutWorkItem?.cancel()
        unlockTimeoutWorkItem = nil
        for item in triggerWorkItems {
            item.cancel()
        }
        triggerWorkItems.removeAll()
        unlockPollTimer?.invalidate()
        unlockPollTimer = nil
    }

    private func cancelRelockTimers() {
        for item in relockWorkItems {
            item.cancel()
        }
        relockWorkItems.removeAll()
    }

    private func cancelWsDisconnectRelockTimer() {
        wsDisconnectRelockWorkItem?.cancel()
        wsDisconnectRelockWorkItem = nil
    }

    private func scheduleWsDisconnectRelockTimerIfNeeded() {
        guard wsDisconnectRelockWorkItem == nil else { return }
        guard state == .active || state == .unlocking else { return }
        log("locked-use backend WS disconnected while \(state.rawValue); scheduling relock in \(Int(Self.wsDisconnectRelockGraceSeconds))s unless reconnected")
        let item = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.wsDisconnectRelockWorkItem = nil
            guard !self.isBackendConnected else { return }
            guard self.state == .active || self.state == .unlocking else { return }
            self.relock(reason: "backend_ws_disconnected", requestId: nil)
        }
        wsDisconnectRelockWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.wsDisconnectRelockGraceSeconds, execute: item)
    }

    private func cancelAllTimers() {
        cancelUnlockWaiters()
        cancelRelockTimers()
        cancelWsDisconnectRelockTimer()
        maxSessionWorkItem?.cancel()
        maxSessionWorkItem = nil
        idleRelockWorkItem?.cancel()
        idleRelockWorkItem = nil
    }

    private func scheduleMaxSessionTimer() {
        maxSessionWorkItem?.cancel()
        maxSessionWorkItem = nil
        let seconds = TimeInterval(activeMaxSessionMinutes) * 60.0
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, self.state == .active else { return }
            self.relock(reason: "max_session_timeout_\(self.activeMaxSessionMinutes)m", requestId: nil)
        }
        maxSessionWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    private func scheduleIdleRelockTimer() {
        idleRelockWorkItem?.cancel()
        idleRelockWorkItem = nil
        guard state == .active else { return }
        let seconds = TimeInterval(activeIdleRelockMinutes) * 60.0
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, self.state == .active else { return }
            self.relock(reason: "idle_relock_timeout_\(self.activeIdleRelockMinutes)m", requestId: nil)
        }
        idleRelockWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    // MARK: - Clamshell, Keychain & Runtime-Safe CGVirtualDisplay Fallback

    static func readClamshellClosed() -> Bool {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        guard service != 0 else { return false }
        defer { IOObjectRelease(service) }
        guard let prop = IORegistryEntryCreateCFProperty(
            service,
            "AppleClamshellState" as CFString,
            kCFAllocatorDefault,
            0
        )?.takeRetainedValue() else {
            return false
        }
        return (prop as? Bool) ?? false
    }

    static func activeDisplayCount() -> Int {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success else { return 0 }
        return Int(count)
    }

    static func queryLoginKeychainLocked() -> Bool? {
        typealias SecKeychainOpenFn = @convention(c) (UnsafePointer<CChar>, UnsafeMutablePointer<Unmanaged<SecKeychain>?>) -> OSStatus
        typealias SecKeychainGetStatusFn = @convention(c) (SecKeychain?, UnsafeMutablePointer<SecKeychainStatus>) -> OSStatus

        let home = NSHomeDirectory() as NSString
        let candidates = [
            home.appendingPathComponent("Library/Keychains/login.keychain-db"),
            home.appendingPathComponent("Library/Keychains/login.keychain"),
        ]
        guard let kcPath = candidates.first(where: { FileManager.default.fileExists(atPath: $0) }) else {
            return nil
        }
        guard let handle = dlopen("/System/Library/Frameworks/Security.framework/Security", RTLD_LAZY),
              let openSym = dlsym(handle, "SecKeychainOpen"),
              let statusSym = dlsym(handle, "SecKeychainGetStatus") else {
            return nil
        }
        let openFn = unsafeBitCast(openSym, to: SecKeychainOpenFn.self)
        let statusFn = unsafeBitCast(statusSym, to: SecKeychainGetStatusFn.self)

        var kcUnmanaged: Unmanaged<SecKeychain>?
        let openStatus = kcPath.withCString { openFn($0, &kcUnmanaged) }
        guard openStatus == errSecSuccess, let kc = kcUnmanaged?.takeRetainedValue() else {
            return nil
        }
        var kcStatus: SecKeychainStatus = 0
        let getStatus = statusFn(kc, &kcStatus)
        guard getStatus == errSecSuccess else {
            return nil
        }
        return (kcStatus & kSecUnlockStateStatus) == 0
    }

    private func attemptCreateVirtualDisplayFallback() -> String? {
        releaseVirtualDisplay()

        guard let displayCls = NSClassFromString("CGVirtualDisplay") as? NSObject.Type,
              let descCls = NSClassFromString("CGVirtualDisplayDescriptor") as? NSObject.Type,
              let settingsCls = NSClassFromString("CGVirtualDisplaySettings") as? NSObject.Type,
              let modeCls = NSClassFromString("CGVirtualDisplayMode") as? NSObject.Type else {
            return "virtual_display_unavailable"
        }

        let selSetName = sel_registerName("setName:")
        let selSetVendor = sel_registerName("setVendorID:")
        let selSetProduct = sel_registerName("setProductID:")
        let selSetSerial = sel_registerName("setSerialNum:")
        let selSetMaxW = sel_registerName("setMaxPixelsWide:")
        let selSetMaxH = sel_registerName("setMaxPixelsHigh:")
        let selSetSizeMM = sel_registerName("setSizeInMillimeters:")
        let selSetDispatchQueue = sel_registerName("setDispatchQueue:")
        let selInitMode = sel_registerName("initWithWidth:height:refreshRate:")
        let selSetHiDPI = sel_registerName("setHiDPI:")
        let selSetModes = sel_registerName("setModes:")
        let selInitDesc = sel_registerName("initWithDescriptor:")
        let selApplySettings = sel_registerName("applySettings:")
        let selAlloc = sel_registerName("alloc")

        func hasMethod(_ cls: AnyClass, _ sel: Selector, expectedPrefix: String) -> Method? {
            guard let m = class_getInstanceMethod(cls, sel),
                  let encPtr = method_getTypeEncoding(m) else {
                return nil
            }
            let enc = String(cString: encPtr)
            return enc.hasPrefix(expectedPrefix) ? m : nil
        }

        guard let mSetName = hasMethod(descCls, selSetName, expectedPrefix: "v"),
              let mSetVendor = hasMethod(descCls, selSetVendor, expectedPrefix: "v"),
              let mSetProduct = hasMethod(descCls, selSetProduct, expectedPrefix: "v"),
              let mSetSerial = hasMethod(descCls, selSetSerial, expectedPrefix: "v"),
              let mSetMaxW = hasMethod(descCls, selSetMaxW, expectedPrefix: "v"),
              let mSetMaxH = hasMethod(descCls, selSetMaxH, expectedPrefix: "v"),
              let mSetSizeMM = hasMethod(descCls, selSetSizeMM, expectedPrefix: "v"),
              let mSetQueue = hasMethod(descCls, selSetDispatchQueue, expectedPrefix: "v"),
              let mInitMode = hasMethod(modeCls, selInitMode, expectedPrefix: "@"),
              let mSetHiDPI = hasMethod(settingsCls, selSetHiDPI, expectedPrefix: "v"),
              let mSetModes = hasMethod(settingsCls, selSetModes, expectedPrefix: "v"),
              let mInitDesc = hasMethod(displayCls, selInitDesc, expectedPrefix: "@"),
              let mApplySettings = hasMethod(displayCls, selApplySettings, expectedPrefix: "B"),
              let mModeAlloc = class_getClassMethod(modeCls, selAlloc),
              let mDisplayAlloc = class_getClassMethod(displayCls, selAlloc) else {
            return "virtual_display_selector_mismatch"
        }

        typealias SetObjFn = @convention(c) (AnyObject, Selector, AnyObject) -> Void
        typealias SetUInt32Fn = @convention(c) (AnyObject, Selector, UInt32) -> Void
        typealias SetCGSizeFn = @convention(c) (AnyObject, Selector, CGSize) -> Void
        typealias AllocFn = @convention(c) (AnyClass, Selector) -> Unmanaged<AnyObject>
        typealias InitModeFn = @convention(c) (Unmanaged<AnyObject>, Selector, UInt32, UInt32, Double) -> Unmanaged<AnyObject>?
        typealias InitDisplayFn = @convention(c) (Unmanaged<AnyObject>, Selector, AnyObject) -> Unmanaged<AnyObject>?
        typealias ApplySettingsFn = @convention(c) (AnyObject, Selector, AnyObject) -> Bool

        let desc = descCls.init()
        unsafeBitCast(method_getImplementation(mSetName), to: SetObjFn.self)(desc, selSetName, "Agent Workbench Virtual Display" as NSString)
        unsafeBitCast(method_getImplementation(mSetVendor), to: SetUInt32Fn.self)(desc, selSetVendor, 0x5742)
        unsafeBitCast(method_getImplementation(mSetProduct), to: SetUInt32Fn.self)(desc, selSetProduct, 0x4C55)
        unsafeBitCast(method_getImplementation(mSetSerial), to: SetUInt32Fn.self)(desc, selSetSerial, 1)
        unsafeBitCast(method_getImplementation(mSetMaxW), to: SetUInt32Fn.self)(desc, selSetMaxW, 1920)
        unsafeBitCast(method_getImplementation(mSetMaxH), to: SetUInt32Fn.self)(desc, selSetMaxH, 1080)
        unsafeBitCast(method_getImplementation(mSetSizeMM), to: SetCGSizeFn.self)(desc, selSetSizeMM, CGSize(width: 597, height: 336))
        unsafeBitCast(method_getImplementation(mSetQueue), to: SetObjFn.self)(desc, selSetDispatchQueue, virtualDisplayQueue)

        let modeAlloc = unsafeBitCast(method_getImplementation(mModeAlloc), to: AllocFn.self)(modeCls, selAlloc)
        guard let mode = unsafeBitCast(method_getImplementation(mInitMode), to: InitModeFn.self)(modeAlloc, selInitMode, 1920, 1080, 60.0)?.takeRetainedValue() else {
            return "virtual_display_mode_failed"
        }

        let settings = settingsCls.init()
        unsafeBitCast(method_getImplementation(mSetHiDPI), to: SetUInt32Fn.self)(settings, selSetHiDPI, 0)
        unsafeBitCast(method_getImplementation(mSetModes), to: SetObjFn.self)(settings, selSetModes, [mode] as NSArray)

        let displayAlloc = unsafeBitCast(method_getImplementation(mDisplayAlloc), to: AllocFn.self)(displayCls, selAlloc)
        guard let display = unsafeBitCast(method_getImplementation(mInitDesc), to: InitDisplayFn.self)(displayAlloc, selInitDesc, desc)?.takeRetainedValue() else {
            return "virtual_display_init_failed"
        }

        let applied = unsafeBitCast(method_getImplementation(mApplySettings), to: ApplySettingsFn.self)(display, selApplySettings, settings)
        guard applied else {
            return "virtual_display_apply_failed"
        }
        virtualDisplayObject = display
        return nil
    }

    private func releaseVirtualDisplay() {
        virtualDisplayObject = nil
    }

    // MARK: - Field Helpers

    private static func stringField(_ any: Any?) -> String {
        ((any as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func intField(_ any: Any?) -> Int? {
        if let i = any as? Int { return i }
        if let d = any as? Double, d.isFinite { return Int(d) }
        if let n = any as? NSNumber { return n.intValue }
        if let s = any as? String { return Int(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    private static func boolField(_ any: Any?) -> Bool {
        if let b = any as? Bool { return b }
        if let n = any as? NSNumber { return n.boolValue }
        if let s = any as? String {
            let low = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return low == "true" || low == "1"
        }
        return false
    }
}

private final class RemoteViewportStreamController: NSObject, URLSessionWebSocketDelegate {
    private final class WeakBackgroundWebViewBox {
        weak var webView: BackgroundAutomationWebView?
        var count: Int

        init(_ webView: BackgroundAutomationWebView, count: Int = 1) {
            self.webView = webView
            self.count = count
        }
    }

    private struct ActiveStreamSession {
        var streamId: String
        var captureGeneration: UInt64
        var chatId: String
        var target: BrowserSlotSource
        var tabId: String
        var maxWidth: Int
        var quality: Double
        var defaultInputMode: String
        var isPaused: Bool = false
        var seq: UInt64 = 0
        var lastFrameHash: UInt64?
        var lastMetaSignature: String = ""
        var forceNextFrame: Bool = true
        var lastStatusState: String = ""
        var didAttemptDeminiaturize: Bool = false
    }

    private struct InFlightFrame {
        let seq: UInt64
        let sentAt: TimeInterval
    }

    private let wsURL: URL
    private let readDisplayState: () -> RemoteDisplayState
    private let resolveSlot: (_ chatId: String, _ target: BrowserSlotSource, _ tabId: String) -> BrowserChatSlot?
    private let prepareSlotForRemoteControl: (_ slot: BrowserChatSlot, _ makeVisibleForCGEvent: Bool) -> NSWindow?
    private let deminiaturizeMainWindowIfNeeded: () -> Bool
    private let normalizeRemoteURL: (_ raw: String) -> URL?
    private let onStreamingActiveChanged: (_ active: Bool) -> Void
    private let onSoftLockCommand: (_ action: String, _ style: String, _ autoLockMinutes: Int?) -> Void
    private let onLockedUseCommand: (_ type: String, _ payload: [String: Any]) -> Void
    private let readLockedUseState: () -> [String: Any]?
    private let onConnectionStateChanged: (_ connected: Bool) -> Void
    private let onRemoteActivity: () -> Void
    private let setSoftLockCurtainsPassThrough: (_ ignore: Bool) -> Void
    private let resetSoftLockCurtainsPassThrough: () -> Void
    private let log: (String) -> Void

    private let encodeQueue = DispatchQueue(label: "local.agent.workbench.remoteViewportEncode", qos: .userInitiated)
    private let backoffDelays: [TimeInterval] = [1.0, 2.0, 4.0, 8.0, 15.0]

    private var urlSession: URLSession?
    private var webSocketTask: URLSessionWebSocketTask?
    private var isStopped: Bool = false
    private var isConnected: Bool = false
    private var lastNotifiedConnected: Bool?
    private var reconnectAttempt: Int = 0
    private var reconnectWorkItem: DispatchWorkItem?
    private var pingTimer: Timer?
    private var lastPongUptime: TimeInterval = 0
    private var lastSentDisplayState: RemoteDisplayState?

    private var activeStream: ActiveStreamSession?
    private var nextCaptureGeneration: UInt64 = 0
    private var captureWorkItem: DispatchWorkItem?
    private var isCapturingFrame: Bool = false
    private var inFlightFrames: [InFlightFrame] = []
    private var burstUntilUptime: TimeInterval = 0

    private var streamDisplaySleepToken: NSObjectProtocol?
    private var ioUserActivityAssertionID: IOPMAssertionID = 0
    private var lastDisplayWakeUptime: TimeInterval = 0

    private var remoteControlBoxes: [ObjectIdentifier: WeakBackgroundWebViewBox] = [:]
    private var remoteControlEpoch: UInt64 = 0
    private var passThroughEpoch: UInt64 = 0
    private var syntheticEventNumber: Int = 1000
    private var lastRemoteWinPt: NSPoint?

    init(
        wsURL: URL,
        readDisplayState: @escaping () -> RemoteDisplayState,
        resolveSlot: @escaping (_ chatId: String, _ target: BrowserSlotSource, _ tabId: String) -> BrowserChatSlot?,
        prepareSlotForRemoteControl: @escaping (_ slot: BrowserChatSlot, _ makeVisibleForCGEvent: Bool) -> NSWindow?,
        deminiaturizeMainWindowIfNeeded: @escaping () -> Bool,
        normalizeRemoteURL: @escaping (_ raw: String) -> URL?,
        onStreamingActiveChanged: @escaping (_ active: Bool) -> Void,
        onSoftLockCommand: @escaping (_ action: String, _ style: String, _ autoLockMinutes: Int?) -> Void,
        onLockedUseCommand: @escaping (_ type: String, _ payload: [String: Any]) -> Void,
        readLockedUseState: @escaping () -> [String: Any]?,
        onConnectionStateChanged: @escaping (_ connected: Bool) -> Void,
        onRemoteActivity: @escaping () -> Void,
        setSoftLockCurtainsPassThrough: @escaping (_ ignore: Bool) -> Void,
        resetSoftLockCurtainsPassThrough: @escaping () -> Void,
        log: @escaping (String) -> Void
    ) {
        self.wsURL = wsURL
        self.readDisplayState = readDisplayState
        self.resolveSlot = resolveSlot
        self.prepareSlotForRemoteControl = prepareSlotForRemoteControl
        self.deminiaturizeMainWindowIfNeeded = deminiaturizeMainWindowIfNeeded
        self.normalizeRemoteURL = normalizeRemoteURL
        self.onStreamingActiveChanged = onStreamingActiveChanged
        self.onSoftLockCommand = onSoftLockCommand
        self.onLockedUseCommand = onLockedUseCommand
        self.readLockedUseState = readLockedUseState
        self.onConnectionStateChanged = onConnectionStateChanged
        self.onRemoteActivity = onRemoteActivity
        self.setSoftLockCurtainsPassThrough = setSoftLockCurtainsPassThrough
        self.resetSoftLockCurtainsPassThrough = resetSoftLockCurtainsPassThrough
        self.log = log
        super.init()
    }

    deinit {
        let trackedWebViews = remoteControlBoxes.values.compactMap { $0.webView }
        let resetCurtains = resetSoftLockCurtainsPassThrough
        let cleanup = {
            for bgWV in trackedWebViews {
                bgWV.isRemoteControlling = false
            }
            resetCurtains()
        }
        if Thread.isMainThread {
            cleanup()
        } else {
            DispatchQueue.main.async(execute: cleanup)
        }
    }

    func start() {
        runOnMain {
            self.isStopped = false
            self.openConnection()
        }
    }

    func stop() {
        runOnMain {
            self.isStopped = true
            self.reconnectWorkItem?.cancel()
            self.reconnectWorkItem = nil
            self.stopPingTimer()
            self.stopActiveStreamInternal(notifyHostBanner: true)
            self.resetAllRemoteControlStates()
            self.passThroughEpoch &+= 1
            self.resetSoftLockCurtainsPassThrough()
            self.isConnected = false
            self.notifyConnectionStateChanged(false)
            let task = self.webSocketTask
            self.webSocketTask = nil
            task?.cancel(with: .goingAway, reason: nil)
            self.urlSession?.invalidateAndCancel()
            self.urlSession = nil
            self.lastSentDisplayState = nil
        }
    }

    func reconnectIfNeeded(force: Bool = false, reason: String = "health-check") {
        runOnMain {
            guard !self.isStopped else { return }
            if !force && self.isConnected && self.webSocketTask != nil {
                return
            }
            self.reconnectWorkItem?.cancel()
            self.reconnectWorkItem = nil
            self.stopPingTimer()
            self.isConnected = false
            self.notifyConnectionStateChanged(false)
            self.reconnectAttempt = 0
            let old = self.webSocketTask
            self.webSocketTask = nil
            old?.cancel(with: .goingAway, reason: nil)
            self.log("remote viewport WS reconnecting (\(reason))")
            self.openConnection()
        }
    }

    func notifyDisplayStateChanged(force: Bool = false) {
        runOnMain {
            let state = self.readDisplayState()
            if !force && self.lastSentDisplayState == state {
                return
            }
            self.lastSentDisplayState = state
            if self.isConnected {
                self.sendJSON(state.toPayload(type: "display_state"))
            }
            if var stream = self.activeStream, !stream.isPaused {
                if !state.windowMinimized {
                    stream.didAttemptDeminiaturize = false
                }
                if !state.screenLocked && !state.windowMinimized && stream.lastStatusState != "streaming" {
                    stream.forceNextFrame = true
                }
                self.activeStream = stream
                self.scheduleNextCapture(delay: 0.05)
            }
        }
    }

    func sendLockedUseMessage(_ payload: [String: Any]) {
        runOnMain {
            if self.isConnected {
                self.sendJSON(payload)
            }
        }
    }

    func disconnectByHost() {
        runOnMain {
            guard let stream = self.activeStream else {
                self.onStreamingActiveChanged(false)
                return
            }
            let streamId = stream.streamId
            self.stopActiveStreamInternal(notifyHostBanner: true)
            self.sendStatus(
                streamId: streamId,
                state: "disconnected_by_host",
                message: "Mac 本地已主动断开远程操控"
            )
            self.log("remote viewport stream disconnected by host (streamId=\(streamId))")
        }
    }

    // MARK: - WebSocket Transport

    private func runOnMain(_ work: @escaping () -> Void) {
        if Thread.isMainThread {
            work()
        } else {
            DispatchQueue.main.async(execute: work)
        }
    }

    private func ensureSession() -> URLSession {
        if let existing = urlSession {
            return existing
        }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.urlCache = nil
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 0
        let created = URLSession(configuration: cfg, delegate: self, delegateQueue: .main)
        urlSession = created
        return created
    }

    private func openConnection() {
        guard !isStopped else { return }
        if webSocketTask != nil { return }
        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil

        var req = URLRequest(url: wsURL)
        req.setValue("macos-native", forHTTPHeaderField: "X-Workbench-Client")
        let task = ensureSession().webSocketTask(with: req)
        task.maximumMessageSize = 4 * 1024 * 1024
        webSocketTask = task
        task.resume()
    }

    private func notifyConnectionStateChanged(_ connected: Bool) {
        if lastNotifiedConnected == connected {
            return
        }
        lastNotifiedConnected = connected
        onConnectionStateChanged(connected)
    }

    private func scheduleReconnect(reason: String) {
        guard !isStopped else { return }
        stopPingTimer()
        isConnected = false
        webSocketTask = nil
        notifyConnectionStateChanged(false)
        stopActiveStreamInternal(notifyHostBanner: true)

        let idx = min(reconnectAttempt, backoffDelays.count - 1)
        let delay = backoffDelays[idx]
        reconnectAttempt += 1

        log("remote viewport WS disconnected (\(reason)); reconnecting in \(Int(delay))s (attempt=\(reconnectAttempt))")
        reconnectWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self = self, !self.isStopped else { return }
            self.reconnectWorkItem = nil
            self.openConnection()
        }
        reconnectWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func startPingTimer() {
        stopPingTimer()
        lastPongUptime = ProcessInfo.processInfo.systemUptime
        pingTimer = Timer.scheduledTimer(withTimeInterval: 15.0, repeats: true) { [weak self] _ in
            guard let self = self, self.isConnected, let task = self.webSocketTask else { return }
            let now = ProcessInfo.processInfo.systemUptime
            if self.lastPongUptime > 0 && (now - self.lastPongUptime) > 35.0 {
                task.cancel(with: .goingAway, reason: nil)
                self.scheduleReconnect(reason: "ping-timeout")
                return
            }
            task.sendPing { [weak self] error in
                DispatchQueue.main.async {
                    guard let self = self, self.webSocketTask === task else { return }
                    if let error = error {
                        task.cancel(with: .goingAway, reason: nil)
                        self.scheduleReconnect(reason: "ping-error: \(error.localizedDescription)")
                    } else {
                        self.lastPongUptime = ProcessInfo.processInfo.systemUptime
                    }
                }
            }
        }
    }

    private func stopPingTimer() {
        pingTimer?.invalidate()
        pingTimer = nil
    }

    private func receiveNextMessage(for task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self = self, !self.isStopped, self.webSocketTask === task else { return }
                switch result {
                case .success(let message):
                    self.lastPongUptime = ProcessInfo.processInfo.systemUptime
                    switch message {
                    case .string(let text):
                        self.handleIncomingTextMessage(text)
                    case .data(let data):
                        if let text = String(data: data, encoding: .utf8) {
                            self.handleIncomingTextMessage(text)
                        }
                    @unknown default:
                        break
                    }
                    self.receiveNextMessage(for: task)

                case .failure(let error):
                    let nsErr = error as NSError
                    if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                        return
                    }
                    self.scheduleReconnect(reason: error.localizedDescription)
                }
            }
        }
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocolName: String?
    ) {
        guard !isStopped, self.webSocketTask === webSocketTask else { return }
        isConnected = true
        reconnectAttempt = 0
        lastPongUptime = ProcessInfo.processInfo.systemUptime
        log("remote viewport WS connected -> \(wsURL.absoluteString)")

        let state = readDisplayState()
        lastSentDisplayState = state
        sendJSON(state.toPayload(type: "hello"))
        if let lockedUseState = readLockedUseState() {
            sendJSON(lockedUseState)
        }
        notifyConnectionStateChanged(true)

        startPingTimer()
        receiveNextMessage(for: webSocketTask)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        guard !isStopped, self.webSocketTask === webSocketTask else { return }
        scheduleReconnect(reason: "closed(\(closeCode.rawValue))")
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !isStopped, self.webSocketTask === task else { return }
        if let error = error {
            let nsErr = error as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                return
            }
            scheduleReconnect(reason: error.localizedDescription)
        } else {
            scheduleReconnect(reason: "completed")
        }
    }

    private func sendJSON(_ payload: [String: Any]) {
        guard isConnected, let task = webSocketTask else { return }
        guard JSONSerialization.isValidJSONObject(payload),
              let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let text = String(data: data, encoding: .utf8) else {
            return
        }
        task.send(.string(text)) { [weak self] error in
            if let error = error {
                DispatchQueue.main.async {
                    guard let self = self, self.webSocketTask === task else { return }
                    self.log("remote viewport WS sendJSON error: \(error.localizedDescription)")
                }
            }
        }
    }

    private func sendStatus(streamId: String, state: String, message: String, extra: [String: Any] = [:]) {
        var payload: [String: Any] = [
            "type": "status",
            "state": state,
            "message": message,
        ]
        if !streamId.isEmpty {
            payload["streamId"] = streamId
        }
        for (k, v) in extra {
            payload[k] = v
        }
        sendJSON(payload)
    }

    // MARK: - Command Dispatch

    private func parseInt(_ any: Any?) -> Int? {
        if let i = any as? Int { return i }
        if let d = any as? Double, d.isFinite { return Int(d) }
        if let n = any as? NSNumber { return n.intValue }
        if let s = any as? String { return Int(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    private func parseUInt64(_ any: Any?) -> UInt64? {
        if let u = any as? UInt64 { return u }
        if let i = any as? Int, i >= 0 { return UInt64(i) }
        if let n = any as? NSNumber, n.int64Value >= 0 { return UInt64(n.int64Value) }
        if let s = any as? String { return UInt64(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    private func parseDouble(_ any: Any?) -> Double? {
        if let d = any as? Double, d.isFinite { return d }
        if let i = any as? Int { return Double(i) }
        if let n = any as? NSNumber {
            let v = n.doubleValue
            return v.isFinite ? v : nil
        }
        if let s = any as? String, let v = Double(s.trimmingCharacters(in: .whitespacesAndNewlines)), v.isFinite {
            return v
        }
        return nil
    }

    private func parseBool(_ any: Any?) -> Bool {
        if let b = any as? Bool { return b }
        if let n = any as? NSNumber { return n.boolValue }
        if let s = any as? String {
            let low = s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return low == "true" || low == "1"
        }
        return false
    }

    private func handleIncomingTextMessage(_ text: String) {
        guard let data = text.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawType = dict["type"] as? String else {
            return
        }
        let type = rawType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        switch type {
        case "start":
            handleStartCommand(dict)
        case "stop":
            handleStopCommand(dict)
        case "pause":
            handlePauseCommand(dict)
        case "resume":
            handleResumeCommand(dict)
        case "ack":
            handleAckCommand(dict)
        case "tap":
            handleTapCommand(dict)
        case "scroll":
            handleScrollCommand(dict)
        case "insert_text":
            handleInsertTextCommand(dict)
        case "key":
            handleKeyCommand(dict)
        case "nav":
            handleNavCommand(dict)
        case "soft_lock":
            handleSoftLockCommand(dict)
        case "locked_use_config", "locked_use_unlock", "locked_use_release", "locked_use_relock", "locked_use_ping":
            onLockedUseCommand(type, dict)
        default:
            break
        }
    }

    private func handleStartCommand(_ dict: [String: Any]) {
        let rawStreamId = ((dict["streamId"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedStreamId = rawStreamId.isEmpty ? UUID().uuidString : rawStreamId
        let chatId = ((dict["chatId"] as? String) ?? "default")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let rawTarget = ((dict["target"] as? String) ?? (dict["slot"] as? String) ?? "foreground")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let target: BrowserSlotSource = (rawTarget == "background") ? .background : .foreground
        let rawTabId = ((dict["tabId"] as? String) ?? (dict["bgTabId"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let maxWidth = RemoteViewportFrameCodec.clampMaxWidth(parseInt(dict["maxWidth"]))
        let quality = RemoteViewportFrameCodec.clampQuality(parseDouble(dict["quality"]))
        let rawMode = ((dict["inputMode"] as? String) ?? "appkit")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let inputMode = (rawMode == "cgevent") ? "cgevent" : "appkit"

        let preservedSeq: UInt64 = (activeStream?.streamId == resolvedStreamId) ? (activeStream?.seq ?? 0) : 0
        nextCaptureGeneration &+= 1
        let generation = nextCaptureGeneration

        captureWorkItem?.cancel()
        captureWorkItem = nil
        inFlightFrames.removeAll()
        isCapturingFrame = false
        lastRemoteWinPt = nil

        activeStream = ActiveStreamSession(
            streamId: resolvedStreamId,
            captureGeneration: generation,
            chatId: chatId.isEmpty ? "default" : chatId,
            target: target,
            tabId: rawTabId,
            maxWidth: maxWidth,
            quality: quality,
            defaultInputMode: inputMode,
            seq: preservedSeq
        )

        acquireStreamDisplayAssertion()
        onStreamingActiveChanged(true)
        onRemoteActivity()
        triggerBurst()

        log("remote viewport stream started (streamId=\(resolvedStreamId), gen=\(generation), seq=\(preservedSeq), chatId=\(chatId), target=\(target.rawValue), tabId=\(rawTabId), maxWidth=\(maxWidth))")
        scheduleNextCapture(delay: 0.02)
    }

    private func handleStopCommand(_ dict: [String: Any]) {
        let reqStreamId = ((dict["streamId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !reqStreamId.isEmpty, let cur = activeStream, cur.streamId != reqStreamId {
            return
        }
        let stoppedId = activeStream?.streamId ?? reqStreamId
        stopActiveStreamInternal(notifyHostBanner: true)
        if !stoppedId.isEmpty {
            log("remote viewport stream stopped (streamId=\(stoppedId))")
        }
    }

    private func handlePauseCommand(_ dict: [String: Any]) {
        guard var stream = activeStream else { return }
        let reqStreamId = ((dict["streamId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !reqStreamId.isEmpty && stream.streamId != reqStreamId {
            return
        }
        stream.isPaused = true
        stream.lastStatusState = "paused"
        activeStream = stream
        captureWorkItem?.cancel()
        captureWorkItem = nil
        releaseStreamDisplayAssertion()
        sendStatus(streamId: stream.streamId, state: "paused", message: "远程视口推流已暂停")
    }

    private func handleResumeCommand(_ dict: [String: Any]) {
        guard var stream = activeStream else { return }
        let reqStreamId = ((dict["streamId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !reqStreamId.isEmpty && stream.streamId != reqStreamId {
            return
        }
        if let mw = parseInt(dict["maxWidth"]) {
            stream.maxWidth = RemoteViewportFrameCodec.clampMaxWidth(mw)
        }
        if let q = parseDouble(dict["quality"]) {
            stream.quality = RemoteViewportFrameCodec.clampQuality(q)
        }
        stream.isPaused = false
        stream.forceNextFrame = true
        stream.didAttemptDeminiaturize = false
        activeStream = stream
        acquireStreamDisplayAssertion()
        onRemoteActivity()
        triggerBurst()
        scheduleNextCapture(delay: 0.02)
    }

    private func handleAckCommand(_ dict: [String: Any]) {
        guard let stream = activeStream else { return }
        let reqStreamId = ((dict["streamId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !reqStreamId.isEmpty && stream.streamId != reqStreamId {
            return
        }
        guard let ackSeq = parseUInt64(dict["seq"]) else { return }
        let beforeCount = inFlightFrames.count
        inFlightFrames.removeAll { $0.seq <= ackSeq }
        if beforeCount >= RemoteViewportFrameCodec.maxInFlightFrames
            && inFlightFrames.count < RemoteViewportFrameCodec.maxInFlightFrames
            && !stream.isPaused
            && !isCapturingFrame {
            scheduleNextCapture(delay: 0.02)
        }
    }

    private func handleSoftLockCommand(_ dict: [String: Any]) {
        let action = ((dict["action"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let style = SoftLockTriggerPolicy.normalizeStyle(dict["style"] as? String)
        let autoLockMinutes = parseInt(dict["autoLockMinutes"])
        onRemoteActivity()
        if action == "status" {
            notifyDisplayStateChanged(force: true)
            return
        }
        onSoftLockCommand(action, style, autoLockMinutes)
    }

    private func stopActiveStreamInternal(notifyHostBanner: Bool) {
        captureWorkItem?.cancel()
        captureWorkItem = nil
        activeStream = nil
        isCapturingFrame = false
        inFlightFrames.removeAll()
        burstUntilUptime = 0
        lastRemoteWinPt = nil
        resetAllRemoteControlStates()
        passThroughEpoch &+= 1
        resetSoftLockCurtainsPassThrough()
        releaseStreamDisplayAssertion()
        if notifyHostBanner {
            onStreamingActiveChanged(false)
        }
    }

    // MARK: - Power Assertions & Display Wake

    private func acquireStreamDisplayAssertion() {
        if streamDisplaySleepToken == nil {
            streamDisplaySleepToken = ProcessInfo.processInfo.beginActivity(
                options: [.idleDisplaySleepDisabled, .userInitiated, .latencyCritical],
                reason: "AgentWorkbench Remote Viewport Stream"
            )
        }
    }

    private func releaseStreamDisplayAssertion() {
        if let token = streamDisplaySleepToken {
            ProcessInfo.processInfo.endActivity(token)
            streamDisplaySleepToken = nil
        }
        if ioUserActivityAssertionID != 0 {
            IOPMAssertionRelease(ioUserActivityAssertionID)
            ioUserActivityAssertionID = 0
        }
    }

    private func wakeDisplayTemporarilyIfAsleep() {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastDisplayWakeUptime >= 3.0 else { return }
        lastDisplayWakeUptime = now

        var assertionID = ioUserActivityAssertionID
        let result = IOPMAssertionDeclareUserActivity(
            "AgentWorkbench Remote Viewport Stream" as CFString,
            kIOPMUserActiveLocal,
            &assertionID
        )
        if result == kIOReturnSuccess {
            ioUserActivityAssertionID = assertionID
            log("remote viewport woke sleeping display via IOPMAssertionDeclareUserActivity")
        }
    }

    // MARK: - On-Demand Adaptive JPEG Capture Engine

    private func triggerBurst() {
        burstUntilUptime = ProcessInfo.processInfo.systemUptime + RemoteViewportFrameCodec.burstDurationSeconds
        if let stream = activeStream, !stream.isPaused, !isCapturingFrame {
            scheduleNextCapture(delay: 0.04)
        }
    }

    private func currentCaptureInterval(webView: WKWebView?) -> TimeInterval {
        let now = ProcessInfo.processInfo.systemUptime
        if (webView?.isLoading == true) || now < burstUntilUptime {
            return RemoteViewportFrameCodec.burstFpsInterval
        }
        return RemoteViewportFrameCodec.idleFpsInterval
    }

    private func pruneExpiredInFlightFrames(now: TimeInterval) {
        let cutoff = now - RemoteViewportFrameCodec.ackWatchdogSeconds
        inFlightFrames.removeAll { $0.sentAt < cutoff }
    }

    private func scheduleNextCapture(delay: TimeInterval) {
        captureWorkItem?.cancel()
        captureWorkItem = nil
        guard isConnected, let stream = activeStream, !stream.isPaused else { return }

        let safeDelay = max(0.01, delay)
        let item = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.captureWorkItem = nil
            self.captureTick()
        }
        captureWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + safeDelay, execute: item)
    }

    private func emitStreamStatusIfChanged(_ state: String, message: String) {
        guard var stream = activeStream else { return }
        if stream.lastStatusState == state {
            return
        }
        stream.lastStatusState = state
        activeStream = stream
        sendStatus(streamId: stream.streamId, state: state, message: message)
    }

    private func captureTick() {
        guard isConnected, var stream = activeStream, !stream.isPaused else { return }
        guard !isCapturingFrame else { return }

        let displayState = readDisplayState()

        // 1. Pre-check: system lock screen -> do NOT spin takeSnapshot
        if displayState.screenLocked {
            emitStreamStatusIfChanged(
                "screen_locked",
                message: "Mac 当前处于系统锁屏态，无法实时截屏或点击跨源验证；请先解锁 Mac 或改用远程托管遮罩。"
            )
            scheduleNextCapture(delay: 1.5)
            return
        }

        // 2. Pre-check: display asleep while unlocked -> wake display temporarily & keep display awake during stream
        if displayState.displayAsleep {
            acquireStreamDisplayAssertion()
            wakeDisplayTemporarilyIfAsleep()
            scheduleNextCapture(delay: 0.5)
            return
        }

        // 3. Pre-check: main window minimized -> report & attempt deminiaturize once when unlocked
        if displayState.windowMinimized {
            emitStreamStatusIfChanged(
                "window_minimized",
                message: "Mac 主窗口已最小化，正在尝试恢复窗口画面合成。"
            )
            if !stream.didAttemptDeminiaturize {
                stream.didAttemptDeminiaturize = true
                activeStream = stream
                _ = deminiaturizeMainWindowIfNeeded()
                scheduleNextCapture(delay: 0.4)
                return
            }
            scheduleNextCapture(delay: 1.5)
            return
        }

        // 4. Resolve target WKWebView slot without creating blank slots
        guard let slot = resolveSlot(stream.chatId, stream.target, stream.tabId) else {
            emitStreamStatusIfChanged(
                "slot_missing",
                message: "当前标签尚未在 Mac 原生浏览器中打开"
            )
            scheduleNextCapture(delay: 1.0)
            return
        }

        // 5. Credit/ACK backpressure check with 2.5s watchdog
        let now = ProcessInfo.processInfo.systemUptime
        pruneExpiredInFlightFrames(now: now)
        if inFlightFrames.count >= RemoteViewportFrameCodec.maxInFlightFrames {
            let earliestSent = inFlightFrames.first?.sentAt ?? now
            let waitRemaining = max(0.15, (earliestSent + RemoteViewportFrameCodec.ackWatchdogSeconds) - now)
            scheduleNextCapture(delay: min(waitRemaining, 0.5))
            return
        }

        let wv = slot.webView
        _ = prepareSlotForRemoteControl(slot, false)
        guard wv.bounds.width >= 2, wv.bounds.height >= 2 else {
            scheduleNextCapture(delay: 0.5)
            return
        }

        let snapshotCfg = WKSnapshotConfiguration()
        snapshotCfg.snapshotWidth = NSNumber(value: stream.maxWidth)
        snapshotCfg.afterScreenUpdates = false

        let capturedStreamId = stream.streamId
        let capturedGeneration = stream.captureGeneration
        let quality = stream.quality
        let targetRaw = slot.source.rawValue
        let resolvedTabId = slot.tabId
        let viewportW = Double(wv.bounds.width)
        let viewportH = Double(wv.bounds.height)
        let currentUrl = wv.url?.absoluteString ?? slot.lastLoadedURL
        let currentTitle = wv.title ?? ""
        let isLoading = wv.isLoading
        let canGoBack = wv.canGoBack
        let canGoForward = wv.canGoForward
        let metaSignature = "\(resolvedTabId)|\(currentUrl)|\(currentTitle)|\(isLoading)|\(canGoBack)|\(canGoForward)|\(Int(viewportW))x\(Int(viewportH))"

        isCapturingFrame = true
        var callbackDone = false
        var timeoutItem: DispatchWorkItem?

        let isSameGeneration: () -> Bool = { [weak self] in
            guard let self = self, let current = self.activeStream else { return false }
            return current.streamId == capturedStreamId && current.captureGeneration == capturedGeneration
        }

        let guardWork = DispatchWorkItem { [weak self] in
            guard let self = self, !callbackDone else { return }
            callbackDone = true
            timeoutItem?.cancel()
            timeoutItem = nil
            guard isSameGeneration() else { return }
            self.isCapturingFrame = false
            self.scheduleNextCapture(delay: self.currentCaptureInterval(webView: wv))
        }
        timeoutItem = guardWork
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0, execute: guardWork)

        wv.takeSnapshot(with: snapshotCfg) { [weak self, weak wv] image, _ in
            DispatchQueue.main.async {
                guard let self = self, !callbackDone else { return }
                callbackDone = true
                timeoutItem?.cancel()
                timeoutItem = nil

                guard self.isConnected,
                      let currentStream = self.activeStream,
                      currentStream.streamId == capturedStreamId,
                      currentStream.captureGeneration == capturedGeneration,
                      !currentStream.isPaused else {
                    if isSameGeneration() {
                        self.isCapturingFrame = false
                    }
                    return
                }

                guard let image = image else {
                    self.isCapturingFrame = false
                    self.scheduleNextCapture(delay: self.currentCaptureInterval(webView: wv))
                    return
                }

                var proposedRect = CGRect(origin: .zero, size: image.size)
                guard let cgImage = image.cgImage(forProposedRect: &proposedRect, context: nil, hints: nil) else {
                    self.isCapturingFrame = false
                    self.scheduleNextCapture(delay: self.currentCaptureInterval(webView: wv))
                    return
                }

                let forceFrame = currentStream.forceNextFrame || (currentStream.lastMetaSignature != metaSignature)
                let prevHash = currentStream.lastFrameHash

                self.encodeQueue.async { [weak self, weak wv] in
                    guard let self = self else { return }
                    guard let encoded = RemoteViewportFrameCodec.encodeJPEG(from: cgImage, quality: quality) else {
                        DispatchQueue.main.async {
                            guard isSameGeneration() else { return }
                            self.isCapturingFrame = false
                            self.scheduleNextCapture(delay: self.currentCaptureInterval(webView: wv))
                        }
                        return
                    }

                    let frameHash = RemoteViewportFrameCodec.fnv1a64(encoded.data)
                    if !forceFrame, let prev = prevHash, prev == frameHash {
                        DispatchQueue.main.async {
                            guard isSameGeneration() else { return }
                            self.isCapturingFrame = false
                            self.scheduleNextCapture(delay: self.currentCaptureInterval(webView: wv))
                        }
                        return
                    }

                    DispatchQueue.main.async {
                        guard isSameGeneration() else { return }
                        self.isCapturingFrame = false
                        guard self.isConnected,
                              var liveStream = self.activeStream,
                              liveStream.streamId == capturedStreamId,
                              liveStream.captureGeneration == capturedGeneration,
                              !liveStream.isPaused,
                              let task = self.webSocketTask else {
                            return
                        }

                        if liveStream.lastStatusState != "streaming" {
                            liveStream.lastStatusState = "streaming"
                            self.sendStatus(
                                streamId: capturedStreamId,
                                state: "streaming",
                                message: "远程视口实时流已就绪",
                                extra: [
                                    "inputMode": liveStream.defaultInputMode,
                                    "accessibilityGranted": AXIsProcessTrusted(),
                                ]
                            )
                        }

                        liveStream.seq &+= 1
                        let seq = liveStream.seq
                        liveStream.lastFrameHash = frameHash
                        liveStream.lastMetaSignature = metaSignature
                        liveStream.forceNextFrame = false
                        self.activeStream = liveStream

                        let tsMs = Int64(Date().timeIntervalSince1970 * 1000.0)
                        let meta: [String: Any] = [
                            "streamId": capturedStreamId,
                            "seq": seq,
                            "width": encoded.width,
                            "height": encoded.height,
                            "viewportWidth": viewportW,
                            "viewportHeight": viewportH,
                            "target": targetRaw,
                            "tabId": resolvedTabId,
                            "url": currentUrl,
                            "title": currentTitle,
                            "loading": isLoading,
                            "canGoBack": canGoBack,
                            "canGoForward": canGoForward,
                            "ts": tsMs,
                        ]

                        if let metaJSON = try? JSONSerialization.data(withJSONObject: meta, options: []) {
                            let packet = RemoteViewportFrameCodec.encodeBinaryFrame(
                                metaJSON: metaJSON,
                                jpegData: encoded.data
                            )
                            self.inFlightFrames.append(
                                InFlightFrame(seq: seq, sentAt: ProcessInfo.processInfo.systemUptime)
                            )
                            task.send(.data(packet)) { [weak self] error in
                                if let error = error {
                                    DispatchQueue.main.async {
                                        guard let self = self else { return }
                                        self.inFlightFrames.removeAll { $0.seq == seq }
                                        self.log("remote viewport WS send frame seq=\(seq) error: \(error.localizedDescription)")
                                    }
                                }
                            }
                        }

                        self.scheduleNextCapture(delay: self.currentCaptureInterval(webView: wv))
                    }
                }
            }
        }
    }

    // MARK: - Focus Gate Helpers & Coordinate Conversion

    @discardableResult
    private func beginRemoteControl(on webView: WKWebView) -> () -> Void {
        guard let bgWV = webView as? BackgroundAutomationWebView else {
            return {}
        }
        let oid = ObjectIdentifier(bgWV)
        let capturedEpoch = remoteControlEpoch
        if let box = remoteControlBoxes[oid], box.webView != nil {
            box.count += 1
        } else {
            remoteControlBoxes[oid] = WeakBackgroundWebViewBox(bgWV, count: 1)
        }
        bgWV.isRemoteControlling = true

        var released = false
        return { [weak self, weak bgWV] in
            guard !released else { return }
            released = true
            let performRelease = {
                guard let bgWV = bgWV else {
                    if let self = self, self.remoteControlEpoch == capturedEpoch {
                        self.remoteControlBoxes.removeValue(forKey: oid)
                    }
                    return
                }
                if let self = self {
                    guard self.remoteControlEpoch == capturedEpoch else { return }
                    self.endRemoteControl(on: bgWV)
                } else {
                    bgWV.isRemoteControlling = false
                }
            }
            if Thread.isMainThread {
                performRelease()
            } else {
                DispatchQueue.main.async(execute: performRelease)
            }
        }
    }

    private func endRemoteControl(on webView: WKWebView) {
        guard let bgWV = webView as? BackgroundAutomationWebView else { return }
        let oid = ObjectIdentifier(bgWV)
        guard let box = remoteControlBoxes[oid] else {
            bgWV.isRemoteControlling = false
            return
        }
        box.count = max(0, box.count - 1)
        if box.count == 0 {
            remoteControlBoxes.removeValue(forKey: oid)
            bgWV.isRemoteControlling = false
        }
    }

    private func resetAllRemoteControlStates() {
        remoteControlEpoch &+= 1
        for box in remoteControlBoxes.values {
            box.webView?.isRemoteControlling = false
        }
        remoteControlBoxes.removeAll()
    }

    private func acquireCurtainPassThrough() -> () -> Void {
        let capturedEpoch = passThroughEpoch
        setSoftLockCurtainsPassThrough(true)
        var released = false
        let releaseHandler = setSoftLockCurtainsPassThrough
        return { [weak self] in
            guard !released else { return }
            released = true
            let perform = {
                if let self = self, self.passThroughEpoch == capturedEpoch {
                    releaseHandler(false)
                }
            }
            if Thread.isMainThread {
                perform()
            } else {
                DispatchQueue.main.async(execute: perform)
            }
        }
    }

    private func nextEventNum() -> Int {
        syntheticEventNumber += 1
        return syntheticEventNumber
    }

    private func resolvedInputMode(from dict: [String: Any], stream: ActiveStreamSession) -> String {
        let requested = ((dict["inputMode"] as? String) ?? stream.defaultInputMode)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard requested == "cgevent" else { return "appkit" }
        if AXIsProcessTrusted() {
            return "cgevent"
        }
        sendStatus(
            streamId: stream.streamId,
            state: "accessibility_required",
            message: "未授予 macOS 辅助功能权限，已自动回退 AppKit 输入模式",
            extra: [
                "inputMode": "appkit",
                "accessibilityGranted": false,
            ]
        )
        return "appkit"
    }

    private func resolveActiveInputTarget(
        dict: [String: Any],
        makeVisibleForCGEvent: Bool
    ) -> (stream: ActiveStreamSession, slot: BrowserChatSlot, webView: WKWebView, window: NSWindow)? {
        guard let stream = activeStream else { return nil }
        let reqStreamId = ((dict["streamId"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !reqStreamId.isEmpty && stream.streamId != reqStreamId {
            return nil
        }

        let displayState = readDisplayState()
        if displayState.screenLocked {
            emitStreamStatusIfChanged(
                "screen_locked",
                message: "Mac 当前处于系统锁屏态，无法执行远程交互，请先解锁 Mac。"
            )
            return nil
        }
        if displayState.displayAsleep {
            wakeDisplayTemporarilyIfAsleep()
        }

        guard let slot = resolveSlot(stream.chatId, stream.target, stream.tabId) else {
            emitStreamStatusIfChanged(
                "slot_missing",
                message: "当前标签尚未在 Mac 原生浏览器中打开"
            )
            return nil
        }
        guard let win = prepareSlotForRemoteControl(slot, makeVisibleForCGEvent) else {
            return nil
        }
        onRemoteActivity()
        triggerBurst()
        return (stream, slot, slot.webView, win)
    }

    private func windowPoint(forNormalizedNX nx: Double, ny: Double, in webView: WKWebView) -> (local: NSPoint, win: NSPoint) {
        let clampedNX = min(max(nx, 0.0), 1.0)
        let clampedNY = min(max(ny, 0.0), 1.0)
        let localPt = NSPoint(x: clampedNX * webView.bounds.width, y: clampedNY * webView.bounds.height)
        let winPt = webView.convert(localPt, to: nil)
        return (localPt, winPt)
    }

    private func cgScreenPoint(from winPt: NSPoint, in window: NSWindow) -> CGPoint {
        let screenPt = window.convertPoint(toScreen: winPt)
        let primaryHeight = NSScreen.screens.first?.frame.height ?? (window.screen?.frame.height ?? 0)
        return CGPoint(x: screenPt.x, y: primaryHeight - screenPt.y)
    }

    // MARK: - Input Injection: Tap

    private func handleTapCommand(_ dict: [String: Any]) {
        guard let stream = activeStream else { return }
        let mode = resolvedInputMode(from: dict, stream: stream)
        guard let ctx = resolveActiveInputTarget(dict: dict, makeVisibleForCGEvent: mode == "cgevent") else { return }

        let nx = parseDouble(dict["nx"]) ?? parseDouble(dict["x"]) ?? 0.5
        let ny = parseDouble(dict["ny"]) ?? parseDouble(dict["y"]) ?? 0.5
        let buttonRaw = ((dict["button"] as? String) ?? "left").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isRight = (buttonRaw == "right")
        let clickCount: Int = {
            if let cc = parseInt(dict["clicks"]) ?? parseInt(dict["clickCount"]), cc >= 2 { return 2 }
            if parseBool(dict["doubleClick"]) { return 2 }
            return 1
        }()

        let pts = windowPoint(forNormalizedNX: nx, ny: ny, in: ctx.webView)
        if mode == "cgevent" {
            injectCGEventTap(
                winPt: pts.win,
                window: ctx.window,
                isRight: isRight,
                clickCount: clickCount
            )
            return
        }

        injectAppKitTap(
            winPt: pts.win,
            webView: ctx.webView,
            window: ctx.window,
            isRight: isRight,
            clickCount: clickCount
        )
    }

    private func injectAppKitTap(
        winPt: NSPoint,
        webView wv: WKWebView,
        window win: NSWindow,
        isRight: Bool,
        clickCount: Int
    ) {
        let releaseRemoteControl = beginRemoteControl(on: wv)

        let startPt = lastRemoteWinPt ?? NSPoint(x: max(0, winPt.x - 24), y: max(0, winPt.y - 18))
        let nowTs = ProcessInfo.processInfo.systemUptime
        let steps: [CGFloat] = [0.33, 0.66, 1.0]
        for (idx, t) in steps.enumerated() {
            let stepPt = NSPoint(
                x: startPt.x + (winPt.x - startPt.x) * t,
                y: startPt.y + (winPt.y - startPt.y) * t
            )
            if let moveEv = NSEvent.mouseEvent(
                with: .mouseMoved,
                location: stepPt,
                modifierFlags: [],
                timestamp: nowTs + Double(idx) * 0.008,
                windowNumber: win.windowNumber,
                context: nil,
                eventNumber: nextEventNum(),
                clickCount: 0,
                pressure: 0
            ) {
                wv.mouseMoved(with: moveEv)
            }
        }
        lastRemoteWinPt = winPt
        _ = win.makeFirstResponder(wv)

        let downType: NSEvent.EventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: NSEvent.EventType = isRight ? .rightMouseUp : .leftMouseUp

        func sendSingleClick(count: Int, dwellSeconds: TimeInterval, completion: @escaping () -> Void) {
            let downTs = ProcessInfo.processInfo.systemUptime
            if let downEv = NSEvent.mouseEvent(
                with: downType,
                location: winPt,
                modifierFlags: [],
                timestamp: downTs,
                windowNumber: win.windowNumber,
                context: nil,
                eventNumber: nextEventNum(),
                clickCount: count,
                pressure: 1.0
            ) {
                if isRight {
                    wv.rightMouseDown(with: downEv)
                } else {
                    wv.mouseDown(with: downEv)
                }
            }

            DispatchQueue.main.asyncAfter(deadline: .now() + dwellSeconds) { [weak self, weak wv, weak win] in
                if let self = self, let wv = wv, let win = win {
                    let upTs = ProcessInfo.processInfo.systemUptime
                    if let upEv = NSEvent.mouseEvent(
                        with: upType,
                        location: winPt,
                        modifierFlags: [],
                        timestamp: upTs,
                        windowNumber: win.windowNumber,
                        context: nil,
                        eventNumber: self.nextEventNum(),
                        clickCount: count,
                        pressure: 0.0
                    ) {
                        if isRight {
                            wv.rightMouseUp(with: upEv)
                        } else {
                            wv.mouseUp(with: upEv)
                        }
                    }
                }
                completion()
            }
        }

        if clickCount >= 2 {
            sendSingleClick(count: 1, dwellSeconds: 0.055) { [weak self] in
                guard self != nil else {
                    releaseRemoteControl()
                    return
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) { [weak self] in
                    guard self != nil else {
                        releaseRemoteControl()
                        return
                    }
                    sendSingleClick(count: 2, dwellSeconds: 0.075) {
                        releaseRemoteControl()
                    }
                }
            }
        } else {
            sendSingleClick(count: 1, dwellSeconds: 0.075) {
                releaseRemoteControl()
            }
        }
    }

    private func postTaggedCGEvent(_ event: CGEvent?) {
        guard let ev = event else { return }
        ev.setIntegerValueField(.eventSourceUserData, value: REMOTE_CGEVENT_USER_DATA_MAGIC)
        ev.post(tap: .cghidEventTap)
    }

    private func injectCGEventTap(
        winPt: NSPoint,
        window win: NSWindow,
        isRight: Bool,
        clickCount: Int
    ) {
        let targetCG = cgScreenPoint(from: winPt, in: win)
        let startWinPt = lastRemoteWinPt ?? NSPoint(x: max(0, winPt.x - 24), y: max(0, winPt.y - 18))
        let startCG = cgScreenPoint(from: startWinPt, in: win)
        lastRemoteWinPt = winPt

        let releaseCurtains = acquireCurtainPassThrough()
        let src = CGEventSource(stateID: .hidSystemState)
        for t in [0.33, 0.66, 1.0] {
            let pt = CGPoint(
                x: startCG.x + (targetCG.x - startCG.x) * t,
                y: startCG.y + (targetCG.y - startCG.y) * t
            )
            postTaggedCGEvent(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left))
        }

        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
        let mouseBtn: CGMouseButton = isRight ? .right : .left

        func performCGClick(count: Int64, dwell: TimeInterval, done: @escaping () -> Void) {
            let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: targetCG, mouseButton: mouseBtn)
            down?.setIntegerValueField(.mouseEventClickState, value: count)
            postTaggedCGEvent(down)

            DispatchQueue.main.asyncAfter(deadline: .now() + dwell) { [weak self] in
                if let self = self {
                    let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: targetCG, mouseButton: mouseBtn)
                    up?.setIntegerValueField(.mouseEventClickState, value: count)
                    self.postTaggedCGEvent(up)
                }
                done()
            }
        }

        if clickCount >= 2 {
            performCGClick(count: 1, dwell: 0.055) { [weak self] in
                guard self != nil else {
                    releaseCurtains()
                    return
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) { [weak self] in
                    guard self != nil else {
                        releaseCurtains()
                        return
                    }
                    performCGClick(count: 2, dwell: 0.075) {
                        releaseCurtains()
                    }
                }
            }
        } else {
            performCGClick(count: 1, dwell: 0.075) {
                releaseCurtains()
            }
        }
    }

    // MARK: - Input Injection: Scroll

    private func handleScrollCommand(_ dict: [String: Any]) {
        guard let stream = activeStream else { return }
        let mode = resolvedInputMode(from: dict, stream: stream)
        guard let ctx = resolveActiveInputTarget(dict: dict, makeVisibleForCGEvent: mode == "cgevent") else { return }

        let nx = min(max(parseDouble(dict["nx"]) ?? parseDouble(dict["x"]) ?? 0.5, 0.0), 1.0)
        let ny = min(max(parseDouble(dict["ny"]) ?? parseDouble(dict["y"]) ?? 0.5, 0.0), 1.0)
        let deltaX = parseDouble(dict["deltaX"]) ?? 0.0
        let deltaY = parseDouble(dict["deltaY"]) ?? 0.0
        guard deltaX != 0 || deltaY != 0 else { return }

        let pts = windowPoint(forNormalizedNX: nx, ny: ny, in: ctx.webView)
        let cgPt = cgScreenPoint(from: pts.win, in: ctx.window)
        let wheel1 = Int32(max(-4000, min(4000, Int((-deltaY).rounded()))))
        let wheel2 = Int32(max(-4000, min(4000, Int((-deltaX).rounded()))))

        if mode == "cgevent" {
            let releaseCurtains = acquireCurtainPassThrough()
            let src = CGEventSource(stateID: .hidSystemState)
            postTaggedCGEvent(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: cgPt, mouseButton: .left))
            if let scrollCG = CGEvent(
                scrollWheelEvent2Source: src,
                units: .pixel,
                wheelCount: 2,
                wheel1: wheel1,
                wheel2: wheel2,
                wheel3: 0
            ) {
                scrollCG.location = cgPt
                postTaggedCGEvent(scrollCG)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) {
                releaseCurtains()
            }
            return
        }

        let wv = ctx.webView
        let win = ctx.window
        let releaseRemoteControl = beginRemoteControl(on: wv)

        // Probe same-origin scroll container before AppKit scrollWheel so we only fall back if unconsumed
        let probeBeforeJS = """
        (function(nx, ny) {
          try {
            var x = Math.max(0, Math.min(window.innerWidth - 1, Math.round(nx * window.innerWidth)));
            var y = Math.max(0, Math.min(window.innerHeight - 1, Math.round(ny * window.innerHeight)));
            var el = document.elementFromPoint(x, y);
            if (el && el.tagName === 'IFRAME') return { skip: true };
            var sc = null;
            var cur = el;
            while (cur && cur !== document.documentElement && cur !== document.body) {
              var st = window.getComputedStyle(cur);
              if (st && (/(auto|scroll|overlay)/.test(st.overflowY) || /(auto|scroll|overlay)/.test(st.overflowX))) {
                if (cur.scrollHeight > cur.clientHeight + 1 || cur.scrollWidth > cur.clientWidth + 1) {
                  sc = cur;
                  break;
                }
              }
              cur = cur.parentElement;
            }
            var root = document.scrollingElement || document.documentElement || document.body;
            return {
              skip: false,
              winX: window.scrollX || (root ? root.scrollLeft : 0) || 0,
              winY: window.scrollY || (root ? root.scrollTop : 0) || 0,
              elX: sc ? sc.scrollLeft : 0,
              elY: sc ? sc.scrollTop : 0
            };
          } catch (_) { return { skip: true }; }
        })(\(nx), \(ny));
        """

        wv.evaluateJavaScript(probeBeforeJS) { [weak self, weak wv, weak win] beforeVal, _ in
            guard let self = self, let wv = wv, let win = win else {
                releaseRemoteControl()
                return
            }
            let before = beforeVal as? [String: Any]
            let skipFallback = (before?["skip"] as? Bool) ?? true

            // Position WebKit pointer hover target directly over the normalized point (critical for cross-origin iframes)
            if let moveEv = NSEvent.mouseEvent(
                with: .mouseMoved,
                location: pts.win,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: win.windowNumber,
                context: nil,
                eventNumber: self.nextEventNum(),
                clickCount: 0,
                pressure: 0
            ) {
                wv.mouseMoved(with: moveEv)
                self.lastRemoteWinPt = pts.win
            }

            // Recompute screen coordinates via convertPoint(toScreen:) right before building CGEvent scrollWheel
            let screenPt = win.convertPoint(toScreen: pts.win)
            let primaryHeight = NSScreen.screens.first?.frame.height ?? (win.screen?.frame.height ?? 0)
            let liveCgPt = CGPoint(x: screenPt.x, y: primaryHeight - screenPt.y)

            var deliveredAppKit = false
            if let cgEvent = CGEvent(
                scrollWheelEvent2Source: nil,
                units: .pixel,
                wheelCount: 2,
                wheel1: wheel1,
                wheel2: wheel2,
                wheel3: 0
            ) {
                cgEvent.location = liveCgPt
                if let nsEvent = NSEvent(cgEvent: cgEvent) {
                    wv.scrollWheel(with: nsEvent)
                    deliveredAppKit = true
                }
            }

            let finalizeAndMaybeFallback = { [weak wv] in
                guard let wv = wv else {
                    releaseRemoteControl()
                    return
                }
                if !skipFallback, let before = before {
                    let prevWinX = (before["winX"] as? NSNumber)?.doubleValue ?? 0
                    let prevWinY = (before["winY"] as? NSNumber)?.doubleValue ?? 0
                    let prevElX = (before["elX"] as? NSNumber)?.doubleValue ?? 0
                    let prevElY = (before["elY"] as? NSNumber)?.doubleValue ?? 0
                    let fallbackJS = """
                    (function(nx, ny, dx, dy, prevWinX, prevWinY, prevElX, prevElY, hadAppKit) {
                      try {
                        var x = Math.max(0, Math.min(window.innerWidth - 1, Math.round(nx * window.innerWidth)));
                        var y = Math.max(0, Math.min(window.innerHeight - 1, Math.round(ny * window.innerHeight)));
                        var el = document.elementFromPoint(x, y);
                        if (el && el.tagName === 'IFRAME') return;
                        var sc = null;
                        var cur = el;
                        while (cur && cur !== document.documentElement && cur !== document.body) {
                          var st = window.getComputedStyle(cur);
                          if (st && (/(auto|scroll|overlay)/.test(st.overflowY) || /(auto|scroll|overlay)/.test(st.overflowX))) {
                            if (cur.scrollHeight > cur.clientHeight + 1 || cur.scrollWidth > cur.clientWidth + 1) {
                              sc = cur;
                              break;
                            }
                          }
                          cur = cur.parentElement;
                        }
                        var root = document.scrollingElement || document.documentElement || document.body;
                        var curWinX = window.scrollX || (root ? root.scrollLeft : 0) || 0;
                        var curWinY = window.scrollY || (root ? root.scrollTop : 0) || 0;
                        var curElX = sc ? sc.scrollLeft : 0;
                        var curElY = sc ? sc.scrollTop : 0;
                        if (hadAppKit && (Math.abs(curWinX - prevWinX) > 0.5 || Math.abs(curWinY - prevWinY) > 0.5 || Math.abs(curElX - prevElX) > 0.5 || Math.abs(curElY - prevElY) > 0.5)) {
                          return;
                        }
                        if (sc) {
                          sc.scrollBy({ left: dx, top: dy, behavior: 'auto' });
                        } else {
                          window.scrollBy({ left: dx, top: dy, behavior: 'auto' });
                        }
                      } catch (_) {}
                    })(\(nx), \(ny), \(deltaX), \(deltaY), \(prevWinX), \(prevWinY), \(prevElX), \(prevElY), \(deliveredAppKit ? "true" : "false"));
                    """
                    wv.evaluateJavaScript(fallbackJS) { _, _ in
                        releaseRemoteControl()
                    }
                    return
                }
                releaseRemoteControl()
            }

            if deliveredAppKit {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.04, execute: finalizeAndMaybeFallback)
            } else {
                finalizeAndMaybeFallback()
            }
        }
    }

    // MARK: - Input Injection: Insert Text

    private func handleInsertTextCommand(_ dict: [String: Any]) {
        guard let stream = activeStream else { return }
        let mode = resolvedInputMode(from: dict, stream: stream)
        guard let ctx = resolveActiveInputTarget(dict: dict, makeVisibleForCGEvent: mode == "cgevent") else { return }
        guard let text = dict["text"] as? String, !text.isEmpty else { return }
        let shouldSubmit = parseBool(dict["submit"])

        if mode == "cgevent" {
            injectCGEventInsertText(text: text, submit: shouldSubmit)
            return
        }

        let wv = ctx.webView
        let win = ctx.window
        let releaseRemoteControl = beginRemoteControl(on: wv)

        let probeBeforeJS = """
        (function() {
          try {
            var el = document.activeElement;
            if (!el || el.tagName === 'IFRAME' || el === document.body || el === document.documentElement) {
              return { canCheck: false };
            }
            var tag = (el.tagName || '').toUpperCase();
            if (tag === 'INPUT' || tag === 'TEXTAREA') {
              return { canCheck: true, kind: 'input', value: String(el.value || '') };
            }
            if (el.isContentEditable) {
              return { canCheck: true, kind: 'editable', value: String(el.innerText || el.textContent || '') };
            }
            return { canCheck: false };
          } catch (_) {
            return { canCheck: false };
          }
        })();
        """

        wv.evaluateJavaScript(probeBeforeJS) { [weak self, weak wv, weak win] beforeVal, _ in
            guard let self = self, let wv = wv, let win = win else {
                releaseRemoteControl()
                return
            }
            let before = beforeVal as? [String: Any]
            let canCheck = (before?["canCheck"] as? Bool) ?? false
            let beforeValue = (before?["value"] as? String) ?? ""

            _ = win.makeFirstResponder(wv)
            let notFoundRange = NSRange(location: NSNotFound, length: 0)
            if let frView = win.firstResponder as? NSView,
               (frView === wv || frView.isDescendant(of: wv)),
               let textInput = frView as? NSTextInputClient {
                textInput.insertText(text, replacementRange: notFoundRange)
            } else if let textInput = wv as? NSTextInputClient {
                textInput.insertText(text, replacementRange: notFoundRange)
            } else {
                wv.insertText(text)
            }

            DispatchQueue.main.asyncAfter(deadline: .now() + 0.065) { [weak self, weak wv, weak win] in
                guard let wv = wv else {
                    releaseRemoteControl()
                    return
                }

                let finish = {
                    if shouldSubmit, let self = self, let win = win {
                        self.injectAppKitKey(keyName: "Enter", modifiers: [], webView: wv, window: win)
                    }
                    releaseRemoteControl()
                }

                guard canCheck, self != nil else {
                    finish()
                    return
                }

                let textJSON = (try? JSONSerialization.data(withJSONObject: [text], options: []))
                    .flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
                let beforeJSON = (try? JSONSerialization.data(withJSONObject: [beforeValue], options: []))
                    .flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"

                let fallbackJS = """
                (function(textArr, beforeArr) {
                  try {
                    var txt = textArr[0];
                    var prev = beforeArr[0];
                    var el = document.activeElement;
                    if (!el || el.tagName === 'IFRAME') return;
                    var tag = (el.tagName || '').toUpperCase();
                    if (tag === 'INPUT' || tag === 'TEXTAREA') {
                      if (String(el.value || '') !== prev) return;
                      var ok = false;
                      try { ok = document.execCommand('insertText', false, txt); } catch (_) {}
                      if (!ok && String(el.value || '') === prev) {
                        var start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
                        var end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
                        el.value = el.value.slice(0, start) + txt + el.value.slice(end);
                        try { el.selectionStart = el.selectionEnd = start + txt.length; } catch (_) {}
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                      }
                    } else if (el.isContentEditable) {
                      if (String(el.innerText || el.textContent || '') !== prev) return;
                      try { document.execCommand('insertText', false, txt); } catch (_) {}
                    }
                  } catch (_) {}
                })(\(textJSON), \(beforeJSON));
                """

                wv.evaluateJavaScript(fallbackJS) { _, _ in
                    finish()
                }
            }
        }
    }

    private func injectCGEventInsertText(text: String, submit: Bool) {
        let releaseCurtains = acquireCurtainPassThrough()
        let src = CGEventSource(stateID: .hidSystemState)
        let utf16 = Array(text.utf16)
        // Post in safe UTF-16 chunks (CGEvent keyboardSetUnicodeString caps at ~20 chars per event)
        let chunkSize = 16
        var offset = 0
        while offset < utf16.count {
            let end = min(offset + chunkSize, utf16.count)
            var slice = Array(utf16[offset..<end])
            if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
                down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                postTaggedCGEvent(down)
            }
            if let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
                up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                postTaggedCGEvent(up)
            }
            offset = end
        }
        if submit {
            postTaggedCGEvent(CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: true))
            postTaggedCGEvent(CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: false))
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) {
            releaseCurtains()
        }
    }

    // MARK: - Input Injection: Key

    private func parseModifierFlags(from dict: [String: Any]) -> NSEvent.ModifierFlags {
        var flags: NSEvent.ModifierFlags = []
        if let arr = dict["modifiers"] as? [String] {
            for raw in arr {
                switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                case "cmd", "command", "meta", "super":
                    flags.insert(.command)
                case "ctrl", "control":
                    flags.insert(.control)
                case "alt", "option":
                    flags.insert(.option)
                case "shift":
                    flags.insert(.shift)
                default:
                    break
                }
            }
        }
        if parseBool(dict["metaKey"]) || parseBool(dict["cmdKey"]) { flags.insert(.command) }
        if parseBool(dict["ctrlKey"]) { flags.insert(.control) }
        if parseBool(dict["altKey"]) { flags.insert(.option) }
        if parseBool(dict["shiftKey"]) { flags.insert(.shift) }
        return flags
    }

    private func resolveKeyMapping(_ keyName: String) -> (keyCode: UInt16, chars: String, charsIgnoring: String, extraFlags: NSEvent.ModifierFlags)? {
        let trimmed = keyName.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        switch lower {
        case "enter", "return":
            return (36, "\r", "\r", [])
        case "backspace":
            return (51, "\u{7F}", "\u{7F}", [])
        case "tab":
            return (48, "\t", "\t", [])
        case "escape", "esc":
            return (53, "\u{1B}", "\u{1B}", [])
        case "space", "spacebar":
            return (49, " ", " ", [])
        case "delete", "forwarddelete":
            let s = String(UnicodeScalar(NSDeleteFunctionKey)!)
            return (117, s, s, [.function])
        case "arrowleft", "left":
            let s = String(UnicodeScalar(NSLeftArrowFunctionKey)!)
            return (123, s, s, [.numericPad, .function])
        case "arrowright", "right":
            let s = String(UnicodeScalar(NSRightArrowFunctionKey)!)
            return (124, s, s, [.numericPad, .function])
        case "arrowdown", "down":
            let s = String(UnicodeScalar(NSDownArrowFunctionKey)!)
            return (125, s, s, [.numericPad, .function])
        case "arrowup", "up":
            let s = String(UnicodeScalar(NSUpArrowFunctionKey)!)
            return (126, s, s, [.numericPad, .function])
        case "home":
            let s = String(UnicodeScalar(NSHomeFunctionKey)!)
            return (115, s, s, [.function])
        case "end":
            let s = String(UnicodeScalar(NSEndFunctionKey)!)
            return (119, s, s, [.function])
        case "pageup":
            let s = String(UnicodeScalar(NSPageUpFunctionKey)!)
            return (116, s, s, [.function])
        case "pagedown":
            let s = String(UnicodeScalar(NSPageDownFunctionKey)!)
            return (121, s, s, [.function])
        case "f1":
            let s = String(UnicodeScalar(NSF1FunctionKey)!)
            return (122, s, s, [.function])
        case "f2":
            let s = String(UnicodeScalar(NSF2FunctionKey)!)
            return (120, s, s, [.function])
        case "f3":
            let s = String(UnicodeScalar(NSF3FunctionKey)!)
            return (99, s, s, [.function])
        case "f4":
            let s = String(UnicodeScalar(NSF4FunctionKey)!)
            return (118, s, s, [.function])
        case "f5":
            let s = String(UnicodeScalar(NSF5FunctionKey)!)
            return (96, s, s, [.function])
        case "f6":
            let s = String(UnicodeScalar(NSF6FunctionKey)!)
            return (97, s, s, [.function])
        case "f7":
            let s = String(UnicodeScalar(NSF7FunctionKey)!)
            return (98, s, s, [.function])
        case "f8":
            let s = String(UnicodeScalar(NSF8FunctionKey)!)
            return (100, s, s, [.function])
        case "f9":
            let s = String(UnicodeScalar(NSF9FunctionKey)!)
            return (101, s, s, [.function])
        case "f10":
            let s = String(UnicodeScalar(NSF10FunctionKey)!)
            return (109, s, s, [.function])
        case "f11":
            let s = String(UnicodeScalar(NSF11FunctionKey)!)
            return (103, s, s, [.function])
        case "f12":
            let s = String(UnicodeScalar(NSF12FunctionKey)!)
            return (111, s, s, [.function])
        case "a":
            return (0, "a", "a", [])
        case "c":
            return (8, "c", "c", [])
        case "v":
            return (9, "v", "v", [])
        case "x":
            return (7, "x", "x", [])
        case "z":
            return (6, "z", "z", [])
        default:
            if keyName == " " {
                return (49, " ", " ", [])
            }
            if trimmed.count == 1 {
                return (0, trimmed, lower, [])
            }
            return nil
        }
    }

    private func handleKeyCommand(_ dict: [String: Any]) {
        guard let stream = activeStream else { return }
        let mode = resolvedInputMode(from: dict, stream: stream)
        guard let ctx = resolveActiveInputTarget(dict: dict, makeVisibleForCGEvent: mode == "cgevent") else { return }
        guard let keyName = dict["key"] as? String, !keyName.isEmpty else { return }

        let modifiers = parseModifierFlags(from: dict)
        if mode == "cgevent" {
            injectCGEventKey(keyName: keyName, modifiers: modifiers)
            return
        }

        let releaseRemoteControl = beginRemoteControl(on: ctx.webView)
        defer { releaseRemoteControl() }
        injectAppKitKey(keyName: keyName, modifiers: modifiers, webView: ctx.webView, window: ctx.window)
    }

    private func injectAppKitKey(
        keyName: String,
        modifiers: NSEvent.ModifierFlags,
        webView wv: WKWebView,
        window win: NSWindow
    ) {
        _ = win.makeFirstResponder(wv)

        // Direct NSResponder selectors for Cmd+A/C/V/X
        if modifiers.contains(.command) && !modifiers.contains(.control) && !modifiers.contains(.option) {
            switch keyName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "a":
                NSApp.sendAction(#selector(NSText.selectAll(_:)), to: wv, from: nil)
                return
            case "c":
                NSApp.sendAction(#selector(NSText.copy(_:)), to: wv, from: nil)
                return
            case "v":
                NSApp.sendAction(#selector(NSText.paste(_:)), to: wv, from: nil)
                return
            case "x":
                NSApp.sendAction(#selector(NSText.cut(_:)), to: wv, from: nil)
                return
            default:
                break
            }
        }

        guard let mapped = resolveKeyMapping(keyName) else { return }
        let effectiveFlags = modifiers.union(mapped.extraFlags)
        let ts = ProcessInfo.processInfo.systemUptime

        if let downEv = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: effectiveFlags,
            timestamp: ts,
            windowNumber: win.windowNumber,
            context: nil,
            characters: mapped.chars,
            charactersIgnoringModifiers: mapped.charsIgnoring,
            isARepeat: false,
            keyCode: mapped.keyCode
        ) {
            wv.keyDown(with: downEv)
        }
        if let upEv = NSEvent.keyEvent(
            with: .keyUp,
            location: .zero,
            modifierFlags: effectiveFlags,
            timestamp: ts + 0.015,
            windowNumber: win.windowNumber,
            context: nil,
            characters: mapped.chars,
            charactersIgnoringModifiers: mapped.charsIgnoring,
            isARepeat: false,
            keyCode: mapped.keyCode
        ) {
            wv.keyUp(with: upEv)
        }
    }

    private func injectCGEventKey(keyName: String, modifiers: NSEvent.ModifierFlags) {
        guard let mapped = resolveKeyMapping(keyName) else { return }
        let releaseCurtains = acquireCurtainPassThrough()
        let src = CGEventSource(stateID: .hidSystemState)
        var cgFlags: CGEventFlags = []
        if modifiers.contains(.command) { cgFlags.insert(.maskCommand) }
        if modifiers.contains(.control) { cgFlags.insert(.maskControl) }
        if modifiers.contains(.option) { cgFlags.insert(.maskAlternate) }
        if modifiers.contains(.shift) { cgFlags.insert(.maskShift) }

        if let down = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(mapped.keyCode), keyDown: true) {
            down.flags = cgFlags
            postTaggedCGEvent(down)
        }
        if let up = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(mapped.keyCode), keyDown: false) {
            up.flags = cgFlags
            postTaggedCGEvent(up)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) {
            releaseCurtains()
        }
    }

    // MARK: - Input Injection: Navigation

    private func handleNavCommand(_ dict: [String: Any]) {
        guard let ctx = resolveActiveInputTarget(dict: dict, makeVisibleForCGEvent: false) else { return }
        let action = ((dict["action"] as? String) ?? (dict["navAction"] as? String) ?? (dict["cmd"] as? String) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let wv = ctx.webView

        switch action {
        case "back":
            if wv.canGoBack {
                ctx.slot.lastError = ""
                wv.goBack()
            }
        case "forward":
            if wv.canGoForward {
                ctx.slot.lastError = ""
                wv.goForward()
            }
        case "reload":
            ctx.slot.lastError = ""
            wv.reload()
        case "goto":
            let rawUrl = ((dict["url"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard let url = normalizeRemoteURL(rawUrl),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https" else {
                sendStatus(streamId: ctx.stream.streamId, state: "error", message: "仅支持跳转 http/https 网址")
                return
            }
            ctx.slot.lastError = ""
            ctx.slot.lastLoadedURL = url.absoluteString
            ctx.slot.needsReloadAfterTermination = false
            ctx.slot.isRecoveringAfterTermination = false
            wv.load(URLRequest(url: url))
        default:
            return
        }

        if var stream = activeStream, stream.streamId == ctx.stream.streamId {
            stream.forceNextFrame = true
            activeStream = stream
        }
        triggerBurst()
    }
}

// MARK: - BridgeAdminAppDelegate Remote Viewport & Soft-Lock Integration

extension BridgeAdminAppDelegate {
    private func currentRemoteDisplayState() -> RemoteDisplayState {
        RemoteDisplayState(
            screenLocked: isScreenLocked,
            displayAsleep: isDisplayAsleep,
            softLockActive: softLockCurtainController?.isActive ?? false,
            softLockStyle: softLockCurtainController?.style ?? "black",
            accessibilityGranted: AXIsProcessTrusted(),
            windowMinimized: window?.isMiniaturized ?? false,
            lockedUseActive: lockScreenGuardian?.isLockedUseActive ?? false,
            keychainLocked: lockScreenGuardian?.keychainLockedStatus
        )
    }

    private func ensureLockScreenGuardian() -> LockScreenGuardian {
        if let existing = lockScreenGuardian {
            return existing
        }
        let curtain = ensureSoftLockCurtainController()
        let guardian = LockScreenGuardian(
            isDevMode: isDevMode,
            stateDir: stateDir,
            curtainController: curtain,
            readDisplayAsleep: { [weak self] in
                self?.isDisplayAsleep ?? false
            },
            readCachedScreenLocked: { [weak self] in
                self?.isScreenLocked ?? false
            },
            emitLockedUseMessage: { [weak self] payload in
                self?.remoteViewportController?.sendLockedUseMessage(payload)
            },
            onDisplayStateChanged: { [weak self] in
                self?.notifyRemoteDisplayStateChanged(force: true)
            },
            log: { [weak self] msg in
                self?.logNativeBrowser(msg)
            }
        )
        curtain.onImmediateSystemLock = { [weak guardian] reason in
            guardian?.activateHumanTakeoverCooldown(reason: reason, emit: true)
        }
        lockScreenGuardian = guardian
        guardian.start()
        return guardian
    }

    private func ensureSoftLockCurtainController() -> SoftLockCurtainController {
        if let existing = softLockCurtainController {
            return existing
        }
        let ctrl = SoftLockCurtainController(
            onStateChanged: { [weak self] in
                self?.notifyRemoteDisplayStateChanged(force: true)
            },
            log: { [weak self] msg in
                self?.logNativeBrowser(msg)
            }
        )
        softLockCurtainController = ctrl
        return ctrl
    }

    private func startRemoteViewportStream() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.startRemoteViewportStream()
            }
            return
        }
        if let existing = remoteViewportController {
            existing.reconnectIfNeeded(force: false, reason: "start-called")
            return
        }
        guard let wsURL = URL(string: "ws://127.0.0.1:\(adminPort)/ws/native-browser/stream") else { return }
        _ = ensureSoftLockCurtainController()
        _ = ensureLockScreenGuardian()

        let ctrl = RemoteViewportStreamController(
            wsURL: wsURL,
            readDisplayState: { [weak self] in
                self?.currentRemoteDisplayState() ?? RemoteDisplayState(
                    screenLocked: false,
                    displayAsleep: false,
                    softLockActive: false,
                    softLockStyle: "black",
                    accessibilityGranted: false,
                    windowMinimized: false,
                    lockedUseActive: false,
                    keychainLocked: nil
                )
            },
            resolveSlot: { [weak self] chatId, target, tabId in
                self?.resolveSlotForRemoteStream(chatId: chatId, target: target, tabId: tabId)
            },
            prepareSlotForRemoteControl: { [weak self] slot, makeVisibleForCGEvent in
                self?.prepareSlotForRemoteControl(slot: slot, makeVisibleForCGEvent: makeVisibleForCGEvent)
            },
            deminiaturizeMainWindowIfNeeded: { [weak self] in
                guard let self = self, let win = self.window, win.isMiniaturized, !self.isScreenLocked else {
                    return false
                }
                win.deminiaturize(nil)
                return true
            },
            normalizeRemoteURL: { [weak self] raw in
                self?.normalizeBrowserURL(raw, allowAbout: false)
            },
            onStreamingActiveChanged: { [weak self] active in
                self?.isRemoteStreamActive = active; self?.updateDynamicSleepAssertion(); self?.rescheduleAdaptivePollTimers(); self?.setRemoteControlBannerVisible(active)
            },
            onSoftLockCommand: { [weak self] action, style, autoLockMinutes in
                guard let self = self else { return }
                switch action {
                case "enter":
                    self.enterSoftLock(style: style, autoLockMinutes: autoLockMinutes)
                case "exit":
                    self.exitSoftLock()
                case "lock_mac", "lock":
                    self.lockMacNow(reason: "remote_soft_lock_command")
                default:
                    break
                }
            },
            onLockedUseCommand: { [weak self] type, payload in
                guard let self = self else { return }
                self.ensureLockScreenGuardian().handleCommand(type: type, dict: payload)
            },
            readLockedUseState: { [weak self] in
                self?.ensureLockScreenGuardian().statePayload()
            },
            onConnectionStateChanged: { [weak self] connected in
                self?.lockScreenGuardian?.handleBackendConnectionChanged(connected: connected)
            },
            onRemoteActivity: { [weak self] in
                self?.softLockCurtainController?.touchRemoteActivity()
                self?.lockScreenGuardian?.touchActivity()
            },
            setSoftLockCurtainsPassThrough: { [weak self] ignore in
                self?.softLockCurtainController?.setCurtainsIgnoreMouseEvents(ignore)
            },
            resetSoftLockCurtainsPassThrough: { [weak self] in
                self?.softLockCurtainController?.resetCurtainsIgnoreMouseEvents()
            },
            log: { [weak self] msg in
                self?.logNativeBrowser(msg)
            }
        )
        remoteViewportController = ctrl
        ctrl.start()
    }

    private func stopRemoteViewportStream() {
        remoteViewportController?.stop()
        remoteViewportController = nil
        setRemoteControlBannerVisible(false)
    }

    private func notifyRemoteDisplayStateChanged(force: Bool = false) {
        remoteViewportController?.notifyDisplayStateChanged(force: force)
    }

    private func resolveSlotForRemoteStream(
        chatId: String,
        target: BrowserSlotSource,
        tabId: String
    ) -> BrowserChatSlot? {
        let normChat = normalizedChatId(chatId)
        let normTab = normalizedTabId(tabId)

        if target == .background {
            if !normTab.isEmpty {
                return existingSlot(chatId: normChat, tabId: normTab, source: .background)
            }
            return existingSlot(chatId: normChat, tabId: "", source: .background)
        }

        if !normTab.isEmpty {
            if let exact = existingSlot(chatId: normChat, tabId: normTab, source: .foreground) {
                return exact
            }
            // Fall back to orphan slot for the same chat when no named foreground slot exists yet
            let hasNamedSlots = browserSlots.values.contains { $0.chatId == normChat && !$0.tabId.isEmpty }
            if !hasNamedSlots, let orphan = browserSlots[normChat] {
                return orphan
            }
            return nil
        }

        let resolvedTab = resolvedCommandTabId(
            from: [:],
            params: [:],
            chatId: normChat,
            target: .foreground,
            wantsNewTab: false
        )
        if !resolvedTab.isEmpty,
           let slot = existingSlot(chatId: normChat, tabId: resolvedTab, source: .foreground) {
            return slot
        }
        return browserSlots[normChat]
    }

    private func prepareSlotForRemoteControl(
        slot: BrowserChatSlot,
        makeVisibleForCGEvent: Bool
    ) -> NSWindow? {
        ensureSlotMountedWithNonZeroFrame(slot)
        guard let win = slot.webView.window ?? self.window else { return nil }

        if makeVisibleForCGEvent && !isScreenLocked {
            if win.isMiniaturized {
                win.deminiaturize(nil)
            }
            win.orderFrontRegardless()
            NSApp.activate(ignoringOtherApps: true)

            if let container = containerView, let mainWV = webView {
                let wv = slot.webView
                if wv.isHidden {
                    if let bg = wv as? BackgroundAutomationWebView {
                        bg.isInteractiveVisible = true
                    }
                    if mainWV.superview === container {
                        container.addSubview(wv, positioned: .above, relativeTo: mainWV)
                    }
                    wv.isHidden = false
                }
                bringRemoteControlBannerToFront()
            }
        }
        return win
    }

    private func setupRemoteControlBannerIfNeeded() {
        guard remoteControlBannerView == nil, let container = containerView else { return }
        let banner = RemoteControlBannerView(frame: NSRect(x: 0, y: 0, width: 224, height: 32))
        banner.isHidden = true
        banner.applyTheme(currentWindowTheme)
        banner.onDisconnect = { [weak self] in
            self?.disconnectRemoteViewportStreamByHost()
        }
        container.addSubview(banner, positioned: .above, relativeTo: nil)
        remoteControlBannerView = banner
        layoutRemoteControlBanner()
    }

    private func layoutRemoteControlBanner() {
        guard let container = containerView, let banner = remoteControlBannerView else { return }
        let bannerW: CGFloat = 224
        let bannerH: CGFloat = 32
        let minSafeX: CGFloat = 86
        let centeredX = round((container.bounds.width - bannerW) / 2.0)
        let x = max(minSafeX, min(centeredX, max(minSafeX, container.bounds.width - bannerW - 12)))
        let y = max(8, container.bounds.height - unifiedHeaderHeight + round((unifiedHeaderHeight - bannerH) / 2.0))
        banner.frame = NSRect(x: x, y: y, width: bannerW, height: bannerH)
    }

    private func bringRemoteControlBannerToFront() {
        guard let container = containerView,
              let banner = remoteControlBannerView,
              !banner.isHidden else {
            return
        }
        if banner.superview !== container {
            container.addSubview(banner, positioned: .above, relativeTo: nil)
        } else if container.subviews.last !== banner {
            container.addSubview(banner, positioned: .above, relativeTo: nil)
        }
        layoutRemoteControlBanner()
    }

    private func setRemoteControlBannerVisible(_ visible: Bool) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.setRemoteControlBannerVisible(visible)
            }
            return
        }
        setupRemoteControlBannerIfNeeded()
        guard let banner = remoteControlBannerView else { return }
        banner.isHidden = !visible
        if visible {
            banner.applyTheme(currentWindowTheme)
            bringRemoteControlBannerToFront()
        }
    }

    private func disconnectRemoteViewportStreamByHost() {
        remoteViewportController?.disconnectByHost()
    }

    private func setupTerminationSignalHandlers() {
        guard terminationSignalSources.isEmpty else { return }
        let guardianRef = lockScreenGuardian
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: terminationSignalQueue)
            source.setEventHandler { [weak self, weak guardianRef] in
                guard let self = self else {
                    Darwin._exit(128 + sig)
                }
                self.handleTerminationSignal(sig, guardian: guardianRef)
            }
            source.resume()
            terminationSignalSources.append(source)
        }
    }

    private func cancelTerminationSignalHandlers() {
        for source in terminationSignalSources {
            source.cancel()
        }
        terminationSignalSources.removeAll()
    }

    private func handleTerminationSignal(_ sig: Int32, guardian: LockScreenGuardian?) {
        guard !isHandlingTerminationSignal else { return }
        isHandlingTerminationSignal = true

        let reason = (sig == SIGINT) ? "signal_sigint" : "signal_sigterm"
        if let guardian = guardian {
            let result = guardian.emergencyRelockForTermination(reason: reason)
            if result.needed {
                fputs("[locked-use] termination signal \(reason) handled (confirmedLocked=\(result.confirmedLocked))\n", stderr)
                fflush(stderr)
            }
        }

        DispatchQueue.main.async {
            NSApp.terminate(nil)
        }
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.8) {
            Darwin._exit(128 + sig)
        }
    }

    private func enterSoftLock(style: String, autoLockMinutes: Int?) {
        if softLockCurtainController?.mode == .lockedUse || lockScreenGuardian?.isLockedUseActive == true {
            logNativeBrowser("rejected enterSoftLock while locked_use is active; refusing to downgrade locked_use curtain")
            notifyRemoteDisplayStateChanged(force: true)
            return
        }
        let ctrl = ensureSoftLockCurtainController()
        ctrl.enter(style: style, autoLockMinutes: autoLockMinutes)
    }

    private func exitSoftLock() {
        if softLockCurtainController?.mode == .lockedUse || lockScreenGuardian?.isLockedUseActive == true {
            logNativeBrowser("rejected exitSoftLock while locked_use is active; refusing to lower curtain without locking Mac")
            notifyRemoteDisplayStateChanged(force: true)
            return
        }
        softLockCurtainController?.exit(notify: true)
    }

    private func lockMacNow(reason: String) {
        let cooldownReason = LockedUseRelockPolicy.isHumanTakeoverRelockReason(reason) ? reason : "lock_mac"
        ensureLockScreenGuardian().activateHumanTakeoverCooldown(reason: cooldownReason, emit: true)
        let ctrl = ensureSoftLockCurtainController()
        ctrl.triggerImmediateSystemLock(reason: reason)
    }

    @objc private func enterSoftLockBlackFromMenu() {
        enterSoftLock(style: "black", autoLockMinutes: nil)
    }

    @objc private func enterSoftLockWallpaperFromMenu() {
        enterSoftLock(style: "wallpaper", autoLockMinutes: nil)
    }
}

let app = NSApplication.shared
let delegate = BridgeAdminAppDelegate()
app.delegate = delegate
app.run()
