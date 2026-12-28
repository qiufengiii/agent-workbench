import Cocoa
import WebKit

/// Shared browser slot types and native WKWebView resize-edge pass-through / cursor coordination.
internal final class PendingNavWaiter {
    let id = UUID()
    let onComplete: (Bool, String?) -> Void
    var timeoutWorkItem: DispatchWorkItem?
    var settleWorkItem: DispatchWorkItem?
    var completed = false

    init(onComplete: @escaping (Bool, String?) -> Void) {
        self.onComplete = onComplete
    }

    func cancelTimers() {
        timeoutWorkItem?.cancel()
        timeoutWorkItem = nil
        settleWorkItem?.cancel()
        settleWorkItem = nil
    }
}

internal enum BrowserSlotSource: String {
    case foreground = "foreground"
    case background = "background"
}

internal final class BrowserChatSlot {
    let chatId: String
    var tabId: String
    var slotKey: String
    let source: BrowserSlotSource
    let webView: WKWebView
    var kvoObservations: [NSKeyValueObservation] = []
    var inspectModeEnabled: Bool = false
    var hasAgentCursorOverlay: Bool = false
    var lastError: String = ""
    var lastEmittedNavSignature: String = ""
    var lastDirectNavSentSignature: String = ""
    var lastLoadedURL: String = ""
    var needsReloadAfterTermination: Bool = false
    var isRecoveringAfterTermination: Bool = false
    var pendingNavWaiters: [PendingNavWaiter] = []
    var activeAutomationCommandIds: Set<String> = []
    var lastActiveAt: TimeInterval = ProcessInfo.processInfo.systemUptime
    var lastActiveSeq: UInt64 = 0

    var isBackground: Bool { source == .background }

    init(
        chatId: String,
        tabId: String = "",
        slotKey: String? = nil,
        source: BrowserSlotSource = .foreground,
        webView: WKWebView
    ) {
        self.chatId = chatId
        self.tabId = tabId
        if let slotKey = slotKey {
            self.slotKey = slotKey
        } else {
            self.slotKey = !tabId.isEmpty ? "\(chatId)::\(tabId)" : chatId
        }
        self.source = source
        self.webView = webView
    }
}

internal enum ResizeEdgeZone: Equatable {
    case none
    case left
    case bottom
}

internal enum ResizeEdgePassThrough {
    // Matches CSS .wb-resizer right extension (8px) minus visual leftInset (1.0pt) = 7.0pt.
    static let leftWidth: CGFloat = 7.0
    // Matches CSS .wb-devtools-resizer top overhang (-4px) when the DevTools drawer is open.
    static let bottomHeight: CGFloat = 4.0
    static let minRemainingSpan: CGFloat = 10.0
}

internal func computeResizeEdgeZone(
    for view: NSView,
    localPoint: NSPoint,
    leftWidth: CGFloat,
    bottomHeight: CGFloat
) -> ResizeEdgeZone {
    let bounds = view.bounds
    guard bounds.contains(localPoint) else { return .none }
    if leftWidth > 0, bounds.width > leftWidth + ResizeEdgePassThrough.minRemainingSpan {
        let distanceFromLeft = localPoint.x - bounds.minX
        if distanceFromLeft >= 0 && distanceFromLeft < leftWidth {
            return .left
        }
    }
    if bottomHeight > 0, bounds.height > bottomHeight + ResizeEdgePassThrough.minRemainingSpan {
        let distanceFromBottom = view.isFlipped
            ? (bounds.maxY - localPoint.y)
            : (localPoint.y - bounds.minY)
        if distanceFromBottom >= 0 && distanceFromBottom < bottomHeight {
            return .bottom
        }
    }
    return .none
}

internal func registerResizeEdgeCursorRects(
    for view: NSView,
    leftWidth: CGFloat,
    bottomHeight: CGFloat
) {
    let bounds = view.bounds
    let hasLeft = leftWidth > 0 && bounds.width > leftWidth + ResizeEdgePassThrough.minRemainingSpan
    let hasBottom = bottomHeight > 0 && bounds.height > bottomHeight + ResizeEdgePassThrough.minRemainingSpan
    if hasLeft {
        let leftRect = NSRect(x: bounds.minX, y: bounds.minY, width: leftWidth, height: bounds.height)
        view.addCursorRect(leftRect, cursor: .resizeLeftRight)
    }
    if hasBottom {
        let insetLeft = hasLeft ? leftWidth : 0
        let bottomY = view.isFlipped ? (bounds.maxY - bottomHeight) : bounds.minY
        let bottomRect = NSRect(
            x: bounds.minX + insetLeft,
            y: bottomY,
            width: max(0, bounds.width - insetLeft),
            height: bottomHeight
        )
        view.addCursorRect(bottomRect, cursor: .resizeUpDown)
    }
}

internal protocol ResizeEdgePassThroughWebView: WKWebView {
    func setResizeEdgePassThrough(left: CGFloat, bottom: CGFloat)
    func resizeEdgeZone(forLocalPoint localPoint: NSPoint) -> ResizeEdgeZone
}

extension ResizeEdgePassThroughWebView {
    func resizeEdgeZone(forSuperviewPoint point: NSPoint) -> ResizeEdgeZone {
        resizeEdgeZone(forLocalPoint: convert(point, from: superview))
    }

    func resizeEdgeZone(forWindowPoint point: NSPoint) -> ResizeEdgeZone {
        resizeEdgeZone(forLocalPoint: convert(point, from: nil))
    }
}

internal struct ResizeEdgePassThroughState {
    private(set) var leftWidth: CGFloat = 0.0
    private(set) var bottomWidth: CGFloat = 0.0

    mutating func update(left: CGFloat, bottom: CGFloat, for view: NSView) {
        let nextLeft = left.isFinite ? max(0, left) : 0
        let nextBottom = bottom.isFinite ? max(0, bottom) : 0
        guard nextLeft != leftWidth || nextBottom != bottomWidth else {
            return
        }
        leftWidth = nextLeft
        bottomWidth = nextBottom
        view.window?.invalidateCursorRects(for: view)
    }

    func zone(in view: NSView, localPoint: NSPoint, isActive: Bool) -> ResizeEdgeZone {
        guard isActive else { return .none }
        return computeResizeEdgeZone(
            for: view,
            localPoint: localPoint,
            leftWidth: leftWidth,
            bottomHeight: bottomWidth
        )
    }

    func handleCursorUpdate(in view: ResizeEdgePassThroughWebView, event: NSEvent) -> Bool {
        switch view.resizeEdgeZone(forWindowPoint: event.locationInWindow) {
        case .left:
            NSCursor.resizeLeftRight.set()
            return true
        case .bottom:
            NSCursor.resizeUpDown.set()
            return true
        case .none:
            return false
        }
    }

    func registerCursorRects(in view: NSView, isActive: Bool) {
        guard isActive else { return }
        registerResizeEdgeCursorRects(
            for: view,
            leftWidth: leftWidth,
            bottomHeight: bottomWidth
        )
    }
}

internal final class ResizeEdgeCursorCoordinator {
    private var activeZone: ResizeEdgeZone = .none
    private weak var activeView: WKWebView?

    func update(in window: NSWindow, for event: NSEvent) {
        var matchedZone: ResizeEdgeZone = .none
        var matchedView: WKWebView? = nil
        if let root = window.contentView {
            for subview in root.subviews.reversed() {
                if let edgeWV = subview as? ResizeEdgePassThroughWebView {
                    let zone = edgeWV.resizeEdgeZone(forWindowPoint: event.locationInWindow)
                    if zone != .none {
                        matchedZone = zone
                        matchedView = edgeWV
                        break
                    }
                }
            }
        }
        switch matchedZone {
        case .left:
            activeZone = .left
            activeView = matchedView
            NSCursor.resizeLeftRight.set()
        case .bottom:
            activeZone = .bottom
            activeView = matchedView
            NSCursor.resizeUpDown.set()
        case .none:
            if activeZone != .none {
                let prevView = activeView
                activeZone = .none
                activeView = nil
                if let prevView = prevView {
                    window.invalidateCursorRects(for: prevView)
                }
                if let root = window.contentView {
                    for subview in root.subviews {
                        if let mainWV = subview as? WKWebView,
                           !(mainWV is ResizeEdgePassThroughWebView) {
                            window.invalidateCursorRects(for: mainWV)
                            break
                        }
                    }
                }
            }
        }
    }
}

internal final class ForegroundBrowserWebView: WKWebView, ResizeEdgePassThroughWebView {
    var passThroughMouseEvents: Bool = false
    private var resizeEdgeState = ResizeEdgePassThroughState()
    private var isResizeEdgeActive: Bool { !isHidden && !passThroughMouseEvents }

    func setResizeEdgePassThrough(left: CGFloat, bottom: CGFloat) {
        resizeEdgeState.update(left: left, bottom: bottom, for: self)
    }

    func resizeEdgeZone(forLocalPoint localPoint: NSPoint) -> ResizeEdgeZone {
        resizeEdgeState.zone(in: self, localPoint: localPoint, isActive: isResizeEdgeActive)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        if passThroughMouseEvents {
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
}
