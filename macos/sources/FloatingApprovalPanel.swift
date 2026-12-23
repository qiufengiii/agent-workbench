import AppKit
import Foundation

public final class NonactivatingFloatingPanel: NSPanel {
    public var allowKeyFocus: Bool = false
    public var onEscapeDuringLease: (() -> Void)?
    public var onResignKey: (() -> Void)?

    public init(contentRect: NSRect) {
        super.init(contentRect: contentRect, styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView], backing: .buffered, defer: false)
        isFloatingPanel = true; hidesOnDeactivate = false; becomesKeyOnlyIfNeeded = true
        level = NSWindow.Level(rawValue: NSWindow.Level.statusBar.rawValue + 1)
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        isOpaque = false; backgroundColor = .clear; hasShadow = true
        isMovableByWindowBackground = true; animationBehavior = .none
    }

    public override var canBecomeKey: Bool { allowKeyFocus }
    public override var canBecomeMain: Bool { false }
    public override func resignKey() { super.resignKey(); if allowKeyFocus { onResignKey?() } }
    public override func cancelOperation(_ sender: Any?) { if allowKeyFocus { onEscapeDuringLease?() } }
    public override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 && allowKeyFocus { onEscapeDuringLease?(); return }
        super.keyDown(with: event)
    }

    public override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard allowKeyFocus else { return false }
        if event.keyCode == 53 { onEscapeDuringLease?(); return true }
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
           let ch = event.charactersIgnoringModifiers?.lowercased(),
           let sel: Selector = ["c": #selector(NSText.copy(_:)), "v": #selector(NSText.paste(_:)), "x": #selector(NSText.cut(_:)), "a": #selector(NSText.selectAll(_:)), "z": Selector(("undo:"))][ch],
           NSApp.sendAction(sel, to: nil, from: self) { return true }
        return super.performKeyEquivalent(with: event)
    }
}

private final class LeaseTextField: NSTextField {
    var onRequestLease: ((NSTextField) -> Void)?
    override func mouseDown(with event: NSEvent) { onRequestLease?(self); super.mouseDown(with: event) }
}

private final class FloatingSurfaceView: NSVisualEffectView {
    var onAppearanceChange: (() -> Void)?
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); onAppearanceChange?() }
}

private final class FlatActionButton: NSButton {
    var onClick: (() -> Void)?
    private let isPrimary: Bool
    private let subtleBorder: Bool
    private var isHovered = false
    private var hoverArea: NSTrackingArea?

    override var isEnabled: Bool { didSet { updateStyle() } }

    init(title: String, primary: Bool = false, subtleBorder: Bool = true, height: CGFloat = 28) {
        self.isPrimary = primary; self.subtleBorder = subtleBorder
        super.init(frame: .zero)
        self.title = title; isBordered = false; wantsLayer = true; layer?.cornerRadius = 7
        font = .systemFont(ofSize: 12, weight: primary ? .semibold : .medium)
        translatesAutoresizingMaskIntoConstraints = false; heightAnchor.constraint(equalToConstant: height).isActive = true
        setContentHuggingPriority(.required, for: .horizontal); target = self; action = #selector(handleTap); updateStyle()
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); updateStyle() }
    override func mouseEntered(with event: NSEvent) { isHovered = true; updateStyle() }
    override func mouseExited(with event: NSEvent) { isHovered = false; updateStyle() }
    @objc private func handleTap() { if isEnabled { onClick?() } }
    override func updateTrackingAreas() {
        super.updateTrackingAreas(); if let a = hoverArea { removeTrackingArea(a) }
        hoverArea = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(hoverArea!)
    }
    func updateStyle() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let alpha: CGFloat = isEnabled ? (isHovered ? 0.92 : 1.0) : 0.42
            layer?.backgroundColor = (isPrimary ? NSColor.labelColor.withAlphaComponent(alpha) : NSColor.labelColor.withAlphaComponent(isHovered && isEnabled ? 0.095 : 0.055 * alpha)).cgColor
            layer?.borderWidth = (!isPrimary && subtleBorder) ? 1 : 0
            layer?.borderColor = (!isPrimary && subtleBorder) ? NSColor.labelColor.withAlphaComponent(0.10).cgColor : nil
            let fg = (isPrimary ? NSColor.windowBackgroundColor : NSColor.labelColor).withAlphaComponent(isEnabled ? 1.0 : 0.5)
            attributedTitle = NSAttributedString(string: title, attributes: [.foregroundColor: fg, .font: font ?? .systemFont(ofSize: 12)])
        }
    }
}

private final class OptionRowView: NSView {
    var onSelect: (() -> Void)?
    private let selected: Bool
    private var isHovered = false
    private var hoverArea: NSTrackingArea?

    init(option: FloatingQuestionOption, selected: Bool, multiSelect: Bool) {
        self.selected = selected
        super.init(frame: .zero)
        wantsLayer = true; layer?.cornerRadius = 7; translatesAutoresizingMaskIntoConstraints = false
        let mark = NSTextField(labelWithString: selected ? "✓" : (multiSelect ? "○" : "·"))
        mark.font = .systemFont(ofSize: 11, weight: selected ? .bold : .regular)
        mark.textColor = selected ? .labelColor : .tertiaryLabelColor
        mark.alignment = .center; mark.translatesAutoresizingMaskIntoConstraints = false
        mark.widthAnchor.constraint(equalToConstant: 14).isActive = true
        let label = NSTextField(wrappingLabelWithString: option.recommended ? "\(option.label) · 推荐" : option.label)
        label.font = .systemFont(ofSize: 12, weight: selected ? .semibold : .regular); label.textColor = .labelColor
        let row = NSStackView(views: [mark, label]); row.orientation = .horizontal; row.alignment = .firstBaseline
        row.spacing = 6; row.translatesAutoresizingMaskIntoConstraints = false; addSubview(row)
        NSLayoutConstraint.activate([
            row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 9), row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -9),
            row.topAnchor.constraint(equalTo: topAnchor, constant: 6), row.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -6),
        ])
        refreshColors()
    }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("init(coder:) not supported") }
    override func viewDidChangeEffectiveAppearance() { super.viewDidChangeEffectiveAppearance(); refreshColors() }
    override func mouseEntered(with event: NSEvent) { isHovered = true; refreshColors() }
    override func mouseExited(with event: NSEvent) { isHovered = false; refreshColors() }
    override func mouseUp(with event: NSEvent) { if bounds.contains(convert(event.locationInWindow, from: nil)) { onSelect?() } }
    override func updateTrackingAreas() {
        super.updateTrackingAreas(); if let a = hoverArea { removeTrackingArea(a) }
        hoverArea = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self)
        addTrackingArea(hoverArea!)
    }
    private func refreshColors() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(selected ? 0.11 : (isHovered ? 0.06 : 0.03)).cgColor
            layer?.borderWidth = selected ? 1 : 0
            layer?.borderColor = selected ? NSColor.labelColor.withAlphaComponent(0.20).cgColor : nil
        }
    }
}

public final class FloatingApprovalController: NSObject, NSTextFieldDelegate {
    private let baseURLProvider: () -> String
    private let onOpenChat: (String) -> Void
    private let urlSession: URLSession
    private let panelWidth: CGFloat = 352

    private var panel: NonactivatingFloatingPanel?
    private var surfaceView: FloatingSurfaceView?
    private var rootStack, headerStack, bodyStack, footerStack: NSStackView?
    private var dotView: NSView?
    private var headerTitleLabel, pagerLabel, statusLabel: NSTextField?
    private var prevBtn, nextBtn: FlatActionButton?
    private var activeCustomInput: LeaseTextField?

    private var enabled = true
    private var appearance: FloatingApprovalAppearance = .system
    private var items: [FloatingApprovalItem] = []
    private var currentIndex = 0, currentQuestionIndex = 0
    private var draftsByItemId: [String: [Int: FloatingQuestionDraft]] = [:]
    private var skippedIds: Set<String> = [], enrichInFlight: Set<String> = [], submittingItemIds: Set<String> = []
    private var enrichedCache: [String: FloatingApprovalItem] = [:]
    private var errorText = ""
    private var hasPlacedInitialFrame = false

    public init(baseURLProvider: @escaping () -> String, onOpenChat: @escaping (String) -> Void, urlSession: URLSession = .shared) {
        self.baseURLProvider = baseURLProvider; self.onOpenChat = onOpenChat; self.urlSession = urlSession
        super.init()
    }

    public var isEnabled: Bool { enabled }
    public var isVisible: Bool { panel?.isVisible ?? false }
    public var currentItemId: String? { visibleItems.indices.contains(currentIndex) ? visibleItems[currentIndex].id : nil }
    private var visibleItems: [FloatingApprovalItem] { items.filter { !skippedIds.contains($0.id) } }
    private var activeItem: FloatingApprovalItem? { let v = visibleItems; return v.indices.contains(currentIndex) ? v[currentIndex] : nil }

    public func setEnabled(_ enabled: Bool) { self.enabled = enabled; if enabled { syncVisibility() } else { hide() } }
    public func setAppearance(_ appearance: FloatingApprovalAppearance) { self.appearance = appearance; applyAppearance() }
    public func setAppearance(theme: String) { setAppearance(FloatingApprovalAppearance.from(theme: theme)) }
    public func updateFromInboxJSON(_ payload: [String: Any]) { updateItems(FloatingApprovalAPI.parseActionableItems(fromInboxJSON: payload)) }

    public func updateItems(_ nextItems: [FloatingApprovalItem]) {
        let prevId = currentItemId
        let liveIds = Set(nextItems.map(\.id))
        skippedIds.formIntersection(liveIds)
        draftsByItemId = draftsByItemId.filter { liveIds.contains($0.key) }
        enrichedCache = enrichedCache.filter { liveIds.contains($0.key) }
        submittingItemIds.formIntersection(liveIds)
        items = nextItems.map { $0.kind == .question ? (enrichedCache[$0.id] ?? $0) : $0 }

        let vis = visibleItems
        if let prevId, let found = vis.firstIndex(where: { $0.id == prevId }) {
            currentIndex = found
            if panel?.allowKeyFocus == true { updatePagerControls(totalCount: vis.count); return }
        } else {
            if panel?.allowKeyFocus == true { endTextInputLease() }
            currentIndex = min(currentIndex, max(0, vis.count - 1))
            currentQuestionIndex = 0
        }
        errorText = ""
        syncVisibility()
    }

    public func hide() { endTextInputLease(); panel?.orderOut(nil) }
    public func beginTextInputLease() { if let target = activeCustomInput { beginTextInputLease(for: target) } }

    private func beginTextInputLease(for field: NSTextField) {
        guard let p = panel else { return }
        p.allowKeyFocus = true; p.makeKey(); p.makeFirstResponder(field)
    }

    /// Releases the temporary keyboard focus lease and returns focus to the underlying foreground app.
    public func endTextInputLease() {
        guard let p = panel else { return }
        let hadLease = p.allowKeyFocus || p.isKeyWindow
        p.makeFirstResponder(nil); p.allowKeyFocus = false
        if hadLease && p.isVisible { p.orderOut(nil); p.orderFront(nil) }
    }

    // MARK: - NSTextFieldDelegate

    public func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField, let item = activeItem else { return }
        var perItem = draftsByItemId[item.id] ?? [:]
        var draft = perItem[currentQuestionIndex] ?? FloatingQuestionDraft()
        draft.otherText = field.stringValue
        perItem[currentQuestionIndex] = draft
        draftsByItemId[item.id] = perItem
        updateQuestionSubmitButtonState()
    }

    public func controlTextDidEndEditing(_ obj: Notification) { if panel?.allowKeyFocus == true { endTextInputLease() } }

    public func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) { endTextInputLease(); return true }
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            endTextInputLease(); if let item = activeItem, item.kind == .question { submitQuestionAnswer(item) }; return true
        }
        return false
    }

    // MARK: - Rendering

    private func syncVisibility() {
        guard enabled, let item = activeItem else { hide(); return }
        let p = ensurePanel()
        if item.kind == .question && !item.isEnriched { enrichQuestionIfNeeded(item) }
        renderCurrentItem(item, totalCount: visibleItems.count)
        applyAppearance()
        resizeAndPosition(p)
        if !p.isVisible { p.orderFront(nil) }
    }

    private func ensurePanel() -> NonactivatingFloatingPanel {
        if let existing = panel { return existing }
        let p = NonactivatingFloatingPanel(contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: 180))
        p.onEscapeDuringLease = { [weak self] in self?.endTextInputLease() }
        p.onResignKey = { [weak self] in self?.endTextInputLease() }

        let surface = FloatingSurfaceView(frame: p.contentRect(forFrameRect: p.frame))
        surface.material = .popover; surface.blendingMode = .behindWindow; surface.state = .active
        surface.wantsLayer = true; surface.layer?.cornerRadius = 12; surface.layer?.masksToBounds = true; surface.layer?.borderWidth = 1
        surface.onAppearanceChange = { [weak self] in self?.refreshBorderColors() }

        let root = NSStackView(); root.orientation = .vertical; root.alignment = .leading; root.spacing = 10
        root.edgeInsets = NSEdgeInsets(top: 12, left: 14, bottom: 12, right: 14)
        root.translatesAutoresizingMaskIntoConstraints = false
        let header = buildHeaderRow()
        let body = NSStackView(); body.orientation = .vertical; body.alignment = .leading; body.spacing = 7
        body.translatesAutoresizingMaskIntoConstraints = false
        let status = NSTextField(wrappingLabelWithString: "")
        status.font = .systemFont(ofSize: 11); status.textColor = .systemRed; status.isHidden = true
        status.translatesAutoresizingMaskIntoConstraints = false
        let footer = NSStackView(); footer.orientation = .horizontal; footer.alignment = .centerY; footer.spacing = 6
        footer.translatesAutoresizingMaskIntoConstraints = false

        [header, body, status, footer].forEach { root.addArrangedSubview($0) }
        surface.addSubview(root); p.contentView = surface
        NSLayoutConstraint.activate([
            root.leadingAnchor.constraint(equalTo: surface.leadingAnchor), root.trailingAnchor.constraint(equalTo: surface.trailingAnchor),
            root.topAnchor.constraint(equalTo: surface.topAnchor), root.bottomAnchor.constraint(equalTo: surface.bottomAnchor),
            header.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -28),
            body.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -28),
            status.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -28),
            footer.widthAnchor.constraint(equalTo: root.widthAnchor, constant: -28),
        ])
        panel = p; surfaceView = surface; rootStack = root; headerStack = header; bodyStack = body; statusLabel = status; footerStack = footer
        return p
    }

    private func buildHeaderRow() -> NSStackView {
        let dot = NSView(); dot.wantsLayer = true; dot.layer?.cornerRadius = 3; dot.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([dot.widthAnchor.constraint(equalToConstant: 6), dot.heightAnchor.constraint(equalToConstant: 6)])
        let title = NSTextField(labelWithString: ""); title.font = .systemFont(ofSize: 11.5, weight: .medium)
        title.textColor = .secondaryLabelColor; title.lineBreakMode = .byTruncatingTail
        title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let prev = FlatActionButton(title: "‹", subtleBorder: false, height: 20); prev.widthAnchor.constraint(equalToConstant: 20).isActive = true
        prev.onClick = { [weak self] in self?.stepItem(delta: -1) }
        let pager = NSTextField(labelWithString: ""); pager.font = .monospacedDigitSystemFont(ofSize: 11, weight: .regular); pager.textColor = .tertiaryLabelColor
        let next = FlatActionButton(title: "›", subtleBorder: false, height: 20); next.widthAnchor.constraint(equalToConstant: 20).isActive = true
        next.onClick = { [weak self] in self?.stepItem(delta: 1) }
        let openBtn = FlatActionButton(title: "打开", subtleBorder: false, height: 20)
        openBtn.onClick = { [weak self] in guard let self, let item = self.activeItem else { return }; self.endTextInputLease(); self.onOpenChat(item.chatId) }
        let skipBtn = FlatActionButton(title: "×", subtleBorder: false, height: 20); skipBtn.widthAnchor.constraint(equalToConstant: 20).isActive = true
        skipBtn.onClick = { [weak self] in guard let self, let item = self.activeItem else { return }; self.skipItem(item) }
        dotView = dot; headerTitleLabel = title; prevBtn = prev; pagerLabel = pager; nextBtn = next
        let row = NSStackView(views: [dot, title, NSView(), prev, pager, next, openBtn, skipBtn])
        row.orientation = .horizontal; row.alignment = .centerY; row.spacing = 4; row.translatesAutoresizingMaskIntoConstraints = false
        return row
    }

    private func updatePagerControls(totalCount: Int) {
        let show = totalCount > 1
        prevBtn?.isHidden = !show; nextBtn?.isHidden = !show; pagerLabel?.isHidden = !show
        pagerLabel?.stringValue = "\(currentIndex + 1)/\(totalCount)"
        prevBtn?.isEnabled = currentIndex > 0; nextBtn?.isEnabled = currentIndex + 1 < totalCount
    }

    private func renderCurrentItem(_ item: FloatingApprovalItem, totalCount: Int) {
        guard let body = bodyStack, let footer = footerStack else { return }
        let busy = submittingItemIds.contains(item.id)
        headerTitleLabel?.stringValue = item.chatTitle.isEmpty ? (item.kind == .approval ? "权限审批" : "待回答") : item.chatTitle
        updatePagerControls(totalCount: totalCount)
        body.arrangedSubviews.forEach { $0.removeFromSuperview() }
        footer.arrangedSubviews.forEach { $0.removeFromSuperview() }
        activeCustomInput = nil
        if item.kind == .approval { renderApproval(item, body: body, footer: footer, busy: busy) }
        else { renderQuestion(item, body: body, footer: footer, busy: busy) }
        statusLabel?.stringValue = errorText; statusLabel?.isHidden = errorText.isEmpty
    }

    private func renderApproval(_ item: FloatingApprovalItem, body: NSStackView, footer: NSStackView, busy: Bool) {
        let heading = NSTextField(wrappingLabelWithString: item.title.isEmpty ? "待审批：\(item.tool)" : item.title)
        heading.font = .systemFont(ofSize: 13, weight: .semibold); heading.textColor = .labelColor; body.addArrangedSubview(heading)
        let meta = [item.memberLabel.isEmpty ? nil : "@\(item.memberLabel)", item.risk.isEmpty ? nil : "风险 \(item.risk)"].compactMap { $0 }
        if !meta.isEmpty {
            let ml = NSTextField(labelWithString: meta.joined(separator: " · "))
            ml.font = .systemFont(ofSize: 11); ml.textColor = .secondaryLabelColor; body.addArrangedSubview(ml)
        }
        let detail = item.command.isEmpty ? (item.reason.isEmpty ? item.subtitle : item.reason) : item.command
        if !detail.isEmpty {
            let box = NSView(); box.wantsLayer = true; box.layer?.cornerRadius = 7; box.translatesAutoresizingMaskIntoConstraints = false
            box.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.045).cgColor
            let code = NSTextField(wrappingLabelWithString: String(detail.prefix(260)))
            code.font = .monospacedSystemFont(ofSize: 11, weight: .regular); code.textColor = .labelColor
            code.translatesAutoresizingMaskIntoConstraints = false; box.addSubview(code)
            NSLayoutConstraint.activate([
                code.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 8), code.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -8),
                code.topAnchor.constraint(equalTo: box.topAnchor, constant: 6), code.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -6),
            ])
            body.addArrangedSubview(box); box.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true
        }
        let denyBtn = FlatActionButton(title: "拒绝"); denyBtn.isEnabled = !busy
        denyBtn.onClick = { [weak self] in self?.decideApproval(item, decision: .deny) }
        let sessBtn = FlatActionButton(title: "本会话允许"); sessBtn.isEnabled = !busy
        sessBtn.onClick = { [weak self] in self?.decideApproval(item, decision: .allowSession) }
        let onceBtn = FlatActionButton(title: "允许一次", primary: true); onceBtn.isEnabled = !busy
        onceBtn.onClick = { [weak self] in self?.decideApproval(item, decision: .allowOnce) }
        [denyBtn, NSView(), sessBtn, onceBtn].forEach { footer.addArrangedSubview($0) }
    }

    private func renderQuestion(_ item: FloatingApprovalItem, body: NSStackView, footer: NSStackView, busy: Bool) {
        let qs = item.questions.isEmpty ? [FloatingQuestionPrompt(question: item.title.isEmpty ? "请回复问题" : item.title)] : item.questions
        currentQuestionIndex = min(currentQuestionIndex, qs.count - 1)
        let q = qs[currentQuestionIndex]
        let draft = draftsByItemId[item.id]?[currentQuestionIndex] ?? FloatingQuestionDraft()
        let heading = NSTextField(wrappingLabelWithString: qs.count > 1 ? "[\(currentQuestionIndex + 1)/\(qs.count)] \(q.question)" : q.question)
        heading.font = .systemFont(ofSize: 13, weight: .semibold); heading.textColor = .labelColor; body.addArrangedSubview(heading)

        for opt in q.options.prefix(6) {
            let row = OptionRowView(option: opt, selected: draft.selectedLabels.contains(opt.label), multiSelect: q.multiSelect)
            row.onSelect = { [weak self] in
                guard let self, !busy else { return }
                var perItem = self.draftsByItemId[item.id] ?? [:]
                var d = perItem[self.currentQuestionIndex] ?? FloatingQuestionDraft()
                d.toggleOption(label: opt.label, multiSelect: q.multiSelect)
                perItem[self.currentQuestionIndex] = d; self.draftsByItemId[item.id] = perItem
                self.errorText = ""; self.syncVisibility()
            }
            body.addArrangedSubview(row); row.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true
        }
        if q.options.count > 6 {
            let more = NSTextField(labelWithString: "另 \(q.options.count - 6) 个选项，点「打开」查看全部")
            more.font = .systemFont(ofSize: 11); more.textColor = .tertiaryLabelColor; body.addArrangedSubview(more)
        }
        if q.allowOther {
            let input = LeaseTextField(string: draft.otherText)
            input.placeholderString = q.otherPlaceholder; input.font = .systemFont(ofSize: 12)
            input.isBordered = true; input.isBezeled = true; input.bezelStyle = .roundedBezel; input.focusRingType = .none
            input.delegate = self; input.isEnabled = !busy
            input.onRequestLease = { [weak self] field in self?.beginTextInputLease(for: field) }
            body.addArrangedSubview(input); input.widthAnchor.constraint(equalTo: body.widthAnchor).isActive = true
            activeCustomInput = input
        }
        let dismissBtn = FlatActionButton(title: "忽略"); dismissBtn.isEnabled = !busy
        dismissBtn.onClick = { [weak self] in self?.dismissQuestion(item) }
        footer.addArrangedSubview(dismissBtn); footer.addArrangedSubview(NSView())
        if qs.count > 1 {
            let nav = FlatActionButton(title: currentQuestionIndex + 1 < qs.count ? "下一题" : "上一题"); nav.isEnabled = !busy
            nav.onClick = { [weak self] in guard let self else { return }; self.currentQuestionIndex = (self.currentQuestionIndex + 1) % qs.count; self.syncVisibility() }
            footer.addArrangedSubview(nav)
        }
        let submit = FlatActionButton(title: "提交", primary: true); submit.tag = 9001
        submit.isEnabled = !busy && qs.indices.allSatisfy { draftsByItemId[item.id]?[$0]?.isAnswered == true }
        submit.onClick = { [weak self] in self?.submitQuestionAnswer(item) }
        footer.addArrangedSubview(submit)
    }

    private func updateQuestionSubmitButtonState() {
        guard let item = activeItem, item.kind == .question,
              let btn = footerStack?.arrangedSubviews.compactMap({ $0 as? FlatActionButton }).first(where: { $0.tag == 9001 }) else { return }
        btn.isEnabled = !submittingItemIds.contains(item.id) && (0..<max(1, item.questions.count)).allSatisfy { draftsByItemId[item.id]?[$0]?.isAnswered == true }
    }

    private func stepItem(delta: Int) {
        let count = visibleItems.count; guard count > 1 else { return }
        endTextInputLease(); currentIndex = max(0, min(count - 1, currentIndex + delta)); currentQuestionIndex = 0; errorText = ""; syncVisibility()
    }

    private func skipItem(_ item: FloatingApprovalItem) {
        endTextInputLease(); skippedIds.insert(item.id); currentIndex = min(currentIndex, max(0, visibleItems.count - 1)); currentQuestionIndex = 0; errorText = ""; syncVisibility()
    }

    private func decideApproval(_ item: FloatingApprovalItem, decision: FloatingApprovalDecision) {
        if let req = FloatingApprovalAPI.buildPermissionDecisionRequest(baseURL: baseURLProvider(), chatId: item.chatId, requestId: item.approvalId, decision: decision) {
            performMutation(itemId: item.id, request: req)
        }
    }

    private func submitQuestionAnswer(_ item: FloatingApprovalItem) {
        endTextInputLease()
        let qs = item.questions.isEmpty ? [FloatingQuestionPrompt(question: item.title)] : item.questions
        if let req = FloatingApprovalAPI.buildQuestionAnswerRequest(baseURL: baseURLProvider(), chatId: item.chatId, questionId: item.questionId, questions: qs, drafts: draftsByItemId[item.id] ?? [:]) {
            performMutation(itemId: item.id, request: req)
        }
    }

    private func dismissQuestion(_ item: FloatingApprovalItem) {
        endTextInputLease()
        if let req = FloatingApprovalAPI.buildQuestionDismissRequest(baseURL: baseURLProvider(), chatId: item.chatId, questionId: item.questionId, reason: "floating_panel_dismiss") {
            performMutation(itemId: item.id, request: req)
        }
    }

    private func performMutation(itemId: String, request: URLRequest) {
        submittingItemIds.insert(itemId); errorText = ""; syncVisibility()
        urlSession.dataTask(with: request) { [weak self] data, response, err in
            DispatchQueue.main.async {
                guard let self else { return }
                self.submittingItemIds.remove(itemId)
                if err == nil && (200...299).contains((response as? HTTPURLResponse)?.statusCode ?? 0) {
                    self.items.removeAll { $0.id == itemId }; self.draftsByItemId.removeValue(forKey: itemId); self.enrichedCache.removeValue(forKey: itemId)
                    self.currentIndex = min(self.currentIndex, max(0, self.visibleItems.count - 1)); self.currentQuestionIndex = 0
                } else {
                    self.errorText = err?.localizedDescription ?? FloatingApprovalAPI.parseErrorMessage(data: data, response: response)
                }
                self.syncVisibility()
            }
        }.resume()
    }

    private func enrichQuestionIfNeeded(_ item: FloatingApprovalItem) {
        guard !enrichInFlight.contains(item.id), let req = FloatingApprovalAPI.buildChatDetailRequest(baseURL: baseURLProvider(), chatId: item.chatId) else { return }
        enrichInFlight.insert(item.id)
        urlSession.dataTask(with: req) { [weak self] data, response, err in
            DispatchQueue.main.async {
                guard let self else { return }
                self.enrichInFlight.remove(item.id)
                guard err == nil, (200...299).contains((response as? HTTPURLResponse)?.statusCode ?? 0),
                      let data, let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let chat = json["chat"] as? [String: Any], let pending = chat["pendingQuestions"] as? [[String: Any]] else { return }
                let enriched = item.enriched(withChatPendingQuestions: pending)
                guard enriched.isEnriched else { return }
                self.enrichedCache[item.id] = enriched
                if let idx = self.items.firstIndex(where: { $0.id == item.id }) { self.items[idx] = enriched }
                if self.currentItemId == item.id && self.panel?.allowKeyFocus == false { self.syncVisibility() }
            }
        }.resume()
    }

    private func applyAppearance() {
        let nsApp = appearance.resolveNSAppearance()
        panel?.appearance = nsApp; surfaceView?.appearance = nsApp; refreshBorderColors()
    }

    private func refreshBorderColors() {
        let eff = surfaceView?.effectiveAppearance ?? NSApp.effectiveAppearance
        eff.performAsCurrentDrawingAppearance {
            let isDark = eff.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            surfaceView?.layer?.borderColor = (isDark ? NSColor.white.withAlphaComponent(0.14) : NSColor.black.withAlphaComponent(0.10)).cgColor
            dotView?.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(activeItem?.priority == "critical" ? 0.85 : 0.55).cgColor
        }
        [headerStack, footerStack].forEach { $0?.arrangedSubviews.compactMap { $0 as? FlatActionButton }.forEach { $0.updateStyle() } }
    }

    private func resizeAndPosition(_ p: NonactivatingFloatingPanel) {
        guard let root = rootStack else { return }
        root.layoutSubtreeIfNeeded()
        let height = max(112, min(460, ceil(root.fittingSize.height)))
        if !hasPlacedInitialFrame {
            let mouse = NSEvent.mouseLocation
            let visible = (NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main)?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
            p.setFrame(NSRect(x: visible.maxX - panelWidth - 16, y: visible.maxY - height - 14, width: panelWidth, height: height), display: true)
            hasPlacedInitialFrame = true
        } else {
            p.setFrame(NSRect(x: p.frame.origin.x, y: p.frame.maxY - height, width: panelWidth, height: height), display: true)
        }
    }
}
