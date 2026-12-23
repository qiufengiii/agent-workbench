import AppKit
import Foundation

public enum FloatingApprovalKind: String {
    case approval = "pending_approval"
    case question = "pending_question"
}

public enum FloatingApprovalDecision: String {
    case allowOnce = "allow_once"
    case allowSession = "allow_session"
    case deny = "deny"
}

public enum FloatingApprovalAppearance: String {
    case system, light, dark

    public static func from(theme: String) -> FloatingApprovalAppearance {
        switch theme.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "light", "aqua": return .light
        case "dark", "darkaqua": return .dark
        default: return .system
        }
    }

    public func resolveNSAppearance() -> NSAppearance? {
        switch self {
        case .system: return nil
        case .light: return NSAppearance(named: .aqua)
        case .dark: return NSAppearance(named: .darkAqua)
        }
    }
}

public struct FloatingQuestionOption: Equatable {
    public let id, label, description: String
    public let recommended: Bool

    public init(id: String = "", label: String, description: String = "", recommended: Bool = false) {
        self.id = id; self.label = label; self.description = description; self.recommended = recommended
    }
}

public struct FloatingQuestionPrompt: Equatable {
    /// Real sub-question ID from `GET /api/chats/:chatId` when enriched; nil when built from `questionsPreview`.
    public let id: String?
    public let header, question, otherPlaceholder: String
    public let multiSelect, allowOther: Bool
    public let options: [FloatingQuestionOption]

    public init(
        id: String? = nil, header: String = "", question: String, multiSelect: Bool = false,
        allowOther: Bool = true, otherPlaceholder: String = "输入自定义回答…", options: [FloatingQuestionOption] = []
    ) {
        self.id = id; self.header = header; self.question = question; self.multiSelect = multiSelect
        self.allowOther = options.isEmpty ? true : allowOther
        self.otherPlaceholder = otherPlaceholder.isEmpty ? "输入自定义回答…" : otherPlaceholder
        self.options = options
    }
}

public struct FloatingQuestionDraft: Equatable {
    public var selectedLabels: [String]
    public var otherText: String

    public init(selectedLabels: [String] = [], otherText: String = "") {
        self.selectedLabels = selectedLabels; self.otherText = otherText
    }

    public mutating func toggleOption(label: String, multiSelect: Bool) {
        if let idx = selectedLabels.firstIndex(of: label) { selectedLabels.remove(at: idx) }
        else if multiSelect { selectedLabels.append(label) }
        else { selectedLabels = [label] }
    }

    public var isAnswered: Bool {
        !selectedLabels.isEmpty || !otherText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Matches `normalizeAskUserAnswers` in `src/ask-user-question.mjs`; omits `questionId` when nil for positional match.
    public func toAnswerDictionary(questionId: String?) -> [String: Any] {
        var dict: [String: Any] = ["selectedLabels": selectedLabels, "otherText": otherText.trimmingCharacters(in: .whitespacesAndNewlines)]
        if let qid = questionId, !qid.isEmpty { dict["questionId"] = qid }
        return dict
    }
}

public struct FloatingApprovalItem: Equatable {
    public let id, priority, chatId, chatTitle, title, subtitle, actionLabel, memberLabel: String
    public let kind: FloatingApprovalKind
    public let timestamp: Double
    public let approvalId, tool, risk, command, reason: String
    public let questionId: String
    public let questionCount: Int
    public let questions: [FloatingQuestionPrompt]
    public let isEnriched: Bool

    public init(
        id: String, kind: FloatingApprovalKind, priority: String = "critical", chatId: String, chatTitle: String,
        title: String, subtitle: String = "", timestamp: Double = 0, actionLabel: String = "", memberLabel: String = "",
        approvalId: String = "", tool: String = "", risk: String = "", command: String = "", reason: String = "",
        questionId: String = "", questionCount: Int = 0, questions: [FloatingQuestionPrompt] = [], isEnriched: Bool = false
    ) {
        self.id = id; self.kind = kind; self.priority = priority; self.chatId = chatId; self.chatTitle = chatTitle
        self.title = title; self.subtitle = subtitle; self.timestamp = timestamp; self.actionLabel = actionLabel
        self.memberLabel = memberLabel; self.approvalId = approvalId; self.tool = tool; self.risk = risk
        self.command = command; self.reason = reason; self.questionId = questionId
        self.questionCount = questionCount; self.questions = questions; self.isEnriched = isEnriched
    }

    /// Parses `GET /api/inbox` items; returns nil for non-approval/non-question types.
    public init?(inboxItem raw: [String: Any]) {
        guard let rawType = raw["type"] as? String, let kind = FloatingApprovalKind(rawValue: rawType) else { return nil }
        let meta = raw["meta"] as? [String: Any] ?? [:]
        let trim: (Any?) -> String = { ($0 as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines) }
        let itemId = trim(raw["id"])
        let chatId = trim(raw["chatId"]).isEmpty ? trim(meta["chatId"]) : trim(raw["chatId"])
        guard !itemId.isEmpty, !chatId.isEmpty else { return nil }

        self.id = itemId; self.kind = kind; self.priority = (trim(raw["priority"]).isEmpty ? "critical" : trim(raw["priority"])).lowercased()
        self.chatId = chatId; self.chatTitle = trim(raw["chatTitle"]); self.title = trim(raw["title"])
        self.subtitle = trim(raw["subtitle"]); self.actionLabel = trim(raw["actionLabel"]); self.memberLabel = trim(meta["memberLabel"])
        self.timestamp = (raw["ts"] as? NSNumber)?.doubleValue ?? (raw["createdAt"] as? NSNumber)?.doubleValue ?? 0

        if kind == .approval {
            let metaId = trim(meta["approvalId"])
            self.approvalId = metaId.isEmpty && itemId.hasPrefix("approval:") ? String(itemId.dropFirst(9)) : metaId
            self.tool = trim(meta["tool"]); self.risk = trim(meta["risk"]).lowercased()
            self.command = trim(meta["command"]); self.reason = trim(meta["reason"])
            self.questionId = ""; self.questionCount = 0; self.questions = []; self.isEnriched = true
            guard !self.approvalId.isEmpty else { return nil }
        } else {
            let metaQid = trim(meta["questionId"])
            let prefix = "question:\(chatId):"
            self.questionId = metaQid.isEmpty && itemId.hasPrefix(prefix) ? String(itemId.dropFirst(prefix.count)) : metaQid
            self.approvalId = ""; self.tool = ""; self.risk = ""; self.command = ""; self.reason = ""
            let previews = Self.parseQuestionPreviews(meta["questionsPreview"])
            self.questions = previews
            self.questionCount = max((meta["questionCount"] as? NSNumber)?.intValue ?? 0, previews.count)
            self.isEnriched = false
            guard !self.questionId.isEmpty else { return nil }
        }
    }

    public func enriched(withChatPendingQuestions pending: [[String: Any]]) -> FloatingApprovalItem {
        guard kind == .question,
              let match = pending.first(where: { ($0["id"] as? String) == questionId }),
              let rawQs = match["questions"] as? [[String: Any]], !rawQs.isEmpty else { return self }
        let parsed = Self.parseFullQuestions(rawQs)
        guard !parsed.isEmpty else { return self }
        return FloatingApprovalItem(
            id: id, kind: kind, priority: priority, chatId: chatId, chatTitle: chatTitle, title: title,
            subtitle: subtitle, timestamp: timestamp, actionLabel: actionLabel, memberLabel: memberLabel,
            questionId: questionId, questionCount: parsed.count, questions: parsed, isEnriched: true
        )
    }

    private static func parseQuestionPreviews(_ raw: Any?) -> [FloatingQuestionPrompt] {
        (raw as? [[String: Any]] ?? []).compactMap { entry in
            let question = (entry["question"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let header = (entry["header"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let options = (entry["options"] as? [String] ?? []).enumerated().compactMap { idx, str -> FloatingQuestionOption? in
                let label = str.trimmingCharacters(in: .whitespacesAndNewlines)
                return label.isEmpty ? nil : FloatingQuestionOption(id: "opt_\(idx + 1)", label: label)
            }
            guard !question.isEmpty || !header.isEmpty || !options.isEmpty else { return nil }
            return FloatingQuestionPrompt(header: header, question: question.isEmpty ? header : question, options: options)
        }
    }

    private static func parseFullQuestions(_ list: [[String: Any]]) -> [FloatingQuestionPrompt] {
        list.compactMap { q in
            let text = (q["question"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            let options = (q["options"] as? [[String: Any]] ?? []).compactMap { o -> FloatingQuestionOption? in
                let label = (o["label"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !label.isEmpty else { return nil }
                return FloatingQuestionOption(id: o["id"] as? String ?? "", label: label, description: o["description"] as? String ?? "", recommended: (o["recommended"] as? Bool) ?? false)
            }
            return FloatingQuestionPrompt(
                id: q["id"] as? String, header: q["header"] as? String ?? "", question: text,
                multiSelect: (q["multiSelect"] as? Bool) ?? false, allowOther: (q["allowOther"] as? Bool) ?? true,
                otherPlaceholder: q["otherPlaceholder"] as? String ?? "输入自定义回答…", options: options
            )
        }
    }
}

public enum FloatingApprovalAPI {
    private static let segmentAllowed: CharacterSet = {
        var set = CharacterSet.alphanumerics; set.insert(charactersIn: "-._~"); return set
    }()

    public static func encodePathSegment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: segmentAllowed) ?? value
    }

    public static func normalizedBaseURL(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while s.hasSuffix("/") { s.removeLast() }
        return s
    }

    public static func buildInboxRequest(baseURL: String) -> URLRequest? {
        makeGet("\(normalizedBaseURL(baseURL))/api/inbox")
    }

    public static func buildChatDetailRequest(baseURL: String, chatId: String) -> URLRequest? {
        makeGet("\(normalizedBaseURL(baseURL))/api/chats/\(encodePathSegment(chatId))")
    }

    public static func buildPermissionDecisionRequest(
        baseURL: String, chatId: String, requestId: String, decision: FloatingApprovalDecision,
        rememberRule: Any? = nil, decidedBy: String = "user"
    ) -> URLRequest? {
        let path = "/api/chats/\(encodePathSegment(chatId))/permissions/\(encodePathSegment(requestId))/decide"
        var body: [String: Any] = ["decision": decision.rawValue, "decidedBy": decidedBy]
        if let rule = rememberRule { body["rememberRule"] = rule }
        return makePost("\(normalizedBaseURL(baseURL))\(path)", body: body)
    }

    public static func buildQuestionAnswerRequest(
        baseURL: String, chatId: String, questionId: String, questions: [FloatingQuestionPrompt],
        drafts: [Int: FloatingQuestionDraft], note: String = ""
    ) -> URLRequest? {
        let path = "/api/chats/\(encodePathSegment(chatId))/questions/\(encodePathSegment(questionId))/answer"
        let answers = questions.enumerated().map { idx, q in (drafts[idx] ?? FloatingQuestionDraft()).toAnswerDictionary(questionId: q.id) }
        var body: [String: Any] = ["answers": answers]
        let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanNote.isEmpty { body["note"] = cleanNote }
        return makePost("\(normalizedBaseURL(baseURL))\(path)", body: body)
    }

    public static func buildQuestionDismissRequest(baseURL: String, chatId: String, questionId: String, reason: String = "") -> URLRequest? {
        let path = "/api/chats/\(encodePathSegment(chatId))/questions/\(encodePathSegment(questionId))/dismiss"
        return makePost("\(normalizedBaseURL(baseURL))\(path)", body: ["reason": reason])
    }

    public static func parseErrorMessage(data: Data?, response: URLResponse?) -> String {
        if let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let err = obj["error"] as? String, !err.isEmpty { return err }
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) { return "HTTP \(http.statusCode)" }
        return "请求失败"
    }

    public static func parseActionableItems(fromInboxJSON json: [String: Any]) -> [FloatingApprovalItem] {
        (json["items"] as? [[String: Any]] ?? []).compactMap { FloatingApprovalItem(inboxItem: $0) }
    }

    private static func makeGet(_ urlString: String) -> URLRequest? {
        guard let url = URL(string: urlString) else { return nil }
        var req = URLRequest(url: url); req.httpMethod = "GET"; req.timeoutInterval = 8; return req
    }

    private static func makePost(_ urlString: String, body: [String: Any]) -> URLRequest? {
        guard let url = URL(string: urlString), let data = try? JSONSerialization.data(withJSONObject: body) else { return nil }
        var req = URLRequest(url: url); req.httpMethod = "POST"; req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Content-Type"); req.httpBody = data; return req
    }
}
