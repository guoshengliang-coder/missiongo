import CryptoKit
import Foundation
import zlib

/// The node side of the dispatch protocol.
///
/// Every call is outbound: the machine opens no port for the server and accepts
/// no connection from it, so a developer machine never becomes reachable from
/// the network just because it can run dispatches. (The OAuth callback listener
/// is loopback-only and lives for one login.)

// MARK: - Wire types

public struct UnreadSessionPreview: Decodable, Equatable, Sendable, Identifiable {
    public struct Item: Decodable, Equatable, Sendable {
        public let key: String
        public let productId: String
        public let title: String?

        public var label: String {
            guard let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else { return key }
            return "\(key) · \(title)"
        }
    }

    public let sessionId: String
    public let agentKind: String
    public let nodeName: String
    public let activityAt: String
    public let title: String
    /// Present for a product conversation started from the console, which has
    /// no work items to carry one (AND-392); older servers never send it.
    public let productId: String?
    public let items: [Item]

    public var id: String { sessionId }

    /// The product to open this conversation in: the conversation's own, else
    /// the one its first work item belongs to.
    public var linkProductId: String? { productId ?? items.first?.productId }
}

public struct UnreadSessionsSnapshot: Decodable, Equatable, Sendable {
    public let totalUnread: Int
    public let sessions: [UnreadSessionPreview]

    public func validate() throws {
        guard totalUnread >= 0, totalUnread == sessions.count,
              Set(sessions.map(\.sessionId)).count == sessions.count,
              sessions.allSatisfy({ !$0.sessionId.isEmpty && $0.linkProductId != nil })
        else { throw APIError.invalidResponse("未读会话列表与数量不一致。") }
    }
}

public struct AgentSkillSnapshot: Codable, Equatable, Sendable {
    public let localVersion: String?
    public let expectedVersion: String?
    public let syncState: String
    public let checkedAt: String?
    public let reason: String?

    public init(localVersion: String? = nil, expectedVersion: String? = nil, syncState: String, checkedAt: String? = nil, reason: String? = nil) {
        self.localVersion = localVersion
        self.expectedVersion = expectedVersion
        self.syncState = syncState
        self.checkedAt = checkedAt
        self.reason = reason
    }
}

public struct AgentResourceSnapshot: Codable, Equatable, Sendable {
    public let pid: Int32?
    public let openFiles: Int?
    public let softLimit: Int?
    public let source: String?
    public let checkedAt: String?
    public let status: String
    public let reason: String?

    public init(
        pid: Int32? = nil, openFiles: Int? = nil, softLimit: Int? = nil, source: String? = nil,
        checkedAt: String? = nil, status: String, reason: String? = nil
    ) {
        self.pid = pid
        self.openFiles = openFiles
        self.softLimit = softLimit
        self.source = source
        self.checkedAt = checkedAt
        self.status = status
        self.reason = reason
    }
}

public struct DetectedAgent: Codable, Equatable, Sendable {
    public let repositoryScopeProtocol: Int?
    public let planApprovalProtocol: Int?
    public let modes: [AgentModeCapability]?
    public let kind: String
    public let version: String
    /// The models a dispatch may pick for this agent. Its presence, even as an
    /// empty list, is what tells the server this client understands model and
    /// effort selection and runtime settings; nil leaves the key out, which
    /// an older server ignored anyway.
    public let models: [AgentModelOption]?
    public let ready: Bool?
    public let unavailableReason: String?
    public let skill: AgentSkillSnapshot?
    public let resource: AgentResourceSnapshot?
    /// Whether this agent's MissionGo authorization still works (AND-289).
    /// Nil means the machine cannot tell; only state and expiry travel, never
    /// the token itself.
    public let mcpAuth: McpAuthSnapshot?

    public init(
        kind: String, version: String, models: [AgentModelOption]? = nil, modes: [AgentModeCapability]? = nil,
        ready: Bool? = nil, unavailableReason: String? = nil,
        skill: AgentSkillSnapshot? = nil, resource: AgentResourceSnapshot? = nil,
        mcpAuth: McpAuthSnapshot? = nil
    ) {
        self.planApprovalProtocol = 1
        self.repositoryScopeProtocol = kind == "codex" || kind == "claude_code"
            || kind == "opencode" && (try? OpenCodeRegistration.load().isLocal) == true ? 1 : nil
        self.modes = modes
        self.kind = kind
        self.version = version
        self.models = models
        self.ready = ready
        self.unavailableReason = unavailableReason
        self.skill = skill
        self.resource = resource
        self.mcpAuth = mcpAuth
    }
}

/// The health of one agent's MissionGo authorization, as reported with a
/// heartbeat (AND-289). Only the verdict and the expiry are sent.
///
/// Dates travel as ISO 8601 strings: the server's wire contract expects
/// strings, and Swift's default `Date` coding is a numeric double -- which
/// the 0.4.49 heartbeat answered with `400 expiresAt must be a string`,
/// cutting the node's heartbeat off entirely.
public struct McpAuthSnapshot: Codable, Equatable, Sendable {
    public let state: String
    public let expiresAt: Date?
    public let checkedAt: Date

    public init(state: String, expiresAt: Date? = nil, checkedAt: Date = Date()) {
        self.state = state
        self.expiresAt = expiresAt
        self.checkedAt = checkedAt
    }

    private enum CodingKeys: String, CodingKey {
        case state, expiresAt, checkedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        state = try container.decode(String.self, forKey: .state)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt).flatMap { try? Date($0, strategy: .iso8601) }
        checkedAt = try container.decodeIfPresent(String.self, forKey: .checkedAt).flatMap { try? Date($0, strategy: .iso8601) } ?? Date()
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(state, forKey: .state)
        try container.encodeIfPresent(expiresAt?.formatted(.iso8601), forKey: .expiresAt)
        try container.encode(checkedAt.formatted(.iso8601), forKey: .checkedAt)
    }
}

/**
 * Reads the local MissionGo token an agent type uses and reports whether it
 * still works, without any network call and without the token ever leaving
 * the machine (AND-289).
 *
 * The signed `mgai_` token is self-describing: its payload carries `exp`, so
 * the check is a base64url decode and a date comparison. A `mgpat_` personal
 * token stores only a hash server-side and carries no expiry to read — it is
 * judged by matching its SHA-256 against the authorization list the heartbeat
 * carries (AND-306), or reports nil when that list has not arrived yet.
 */
public enum McpAuthorizationHealth {
    /// How far out an authorization starts warning rather than just working.
    public static let expiringWindow: TimeInterval = 7 * 24 * 60 * 60

    public static func report(token: String?, now: Date = Date()) -> McpAuthSnapshot? {
        guard let token, token.hasPrefix("mgai_") else { return nil }
        let encoded = String(token.dropFirst("mgai_".count)).split(separator: ".").first.map(String.init) ?? ""
        guard let payload = Data(base64Encoded: padBase64(encoded)),
              let json = try? JSONSerialization.jsonObject(with: payload) as? [String: Any],
              let expiresAtMs = json["expiresAt"] as? Double
        else { return nil }
        let expiresAt = Date(timeIntervalSince1970: expiresAtMs)
        return verdict(expiresAt: expiresAt, now: now)
    }

    /// A `mgpat_` token as matched against the account's live authorizations
    /// (AND-306). The plaintext is hashed locally; only the digest is compared.
    public static func report(personalAccessToken token: String?, authorizations: [AiAuthorizationEntry]?, now: Date = Date()) -> McpAuthSnapshot? {
        guard let token, token.hasPrefix("mgpat_"), let authorizations else { return nil }
        let digest = SHA256.hash(data: Data(token.utf8)).map { String(format: "%02x", $0) }.joined()
        guard let match = authorizations.first(where: { $0.tokenHash == digest }) else { return nil }
        guard let expiresAt = match.expiresAt else { return nil }
        return verdict(expiresAt: expiresAt, now: now)
    }

    /// Whatever token OpenCode is currently configured with, without trusting
    /// the one injection path: the environment variable first, and then the
    /// config file an operator edits by hand (AND-306 — a `launchctl setenv`
    /// value dies with the next reboot while the inline header lives on).
    public static func openCodeToken(environment: [String: String] = ProcessInfo.processInfo.environment, home: String = NSString(string: "~").expandingTildeInPath, fileReader: (String) -> String? = { try? String(contentsOfFile: $0, encoding: .utf8) }) -> String? {
        if let fromEnvironment = environment["MISSIONGO_TOKEN"], !fromEnvironment.isEmpty, !fromEnvironment.hasPrefix("{env:") {
            return fromEnvironment
        }
        guard let text = fileReader("\(home)/.config/opencode/opencode.jsonc") else { return nil }
        guard let json = try? JSONSerialization.jsonObject(with: Data(strippedJsoncComments(text).utf8)) as? [String: Any],
              let servers = (json["mcp"] as? [String: Any])?["servers"] as? [String: Any],
              let missiongo = servers["missiongo"] as? [String: Any],
              let headers = missiongo["headers"] as? [String: Any],
              let authorization = headers["Authorization"] as? String
        else { return nil }
        // `{env:MISSIONGO_TOKEN}` placeholders cannot be resolved here; that is
        // the same missing-injection situation as an absent environment value.
        guard !authorization.contains("{env:") else { return nil }
        let token = authorization.hasPrefix("Bearer ") ? String(authorization.dropFirst("Bearer ".count)) : authorization
        return token.isEmpty ? nil : token
    }

    /// The judgment both token shapes share, so a PAT and a signed token warn
    /// on the same schedule.
    private static func verdict(expiresAt: Date, now: Date) -> McpAuthSnapshot {
        if expiresAt <= now {
            return McpAuthSnapshot(state: "invalid", expiresAt: expiresAt, checkedAt: now)
        }
        if expiresAt.timeIntervalSince(now) <= expiringWindow {
            return McpAuthSnapshot(state: "expiring", expiresAt: expiresAt, checkedAt: now)
        }
        return McpAuthSnapshot(state: "valid", expiresAt: expiresAt, checkedAt: now)
    }

    /// Best-effort `//` comment stripping for the JSONC config OpenCode ships.
    /// Values this app reads are base64url tokens and header names; a `//`
    /// inside a quoted string would be exotic here, and a failed parse simply
    /// yields no token rather than a wrong one.
    private static func strippedJsoncComments(_ text: String) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false)
            .map { line in
                guard let range = line.range(of: "//") else { return String(line) }
                // A URL like https:// inside a quoted value would be cut by a
                // naive split; only strip when the `//` sits outside quotes.
                let before = line[..<range.lowerBound]
                let quotes = before.filter { $0 == "\"" }.count
                return quotes % 2 == 0 ? String(before) : String(line)
            }
            .joined(separator: "\n")
    }

    private static func padBase64(_ value: String) -> String {
        let padding = (4 - value.count % 4) % 4
        return value.replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/") + String(repeating: "=", count: padding)
    }
}

/// One model an agent offers, as the console lists it.
public struct AgentModelOption: Codable, Equatable, Sendable {
    /// What goes back to the agent: `--model` for Claude Code, `model` for Codex.
    public let id: String
    public let label: String
    /// The vendor the agent lists the model under (OpenCode reports one group
    /// per provider). nil for agents without such a grouping.
    public let provider: String?
    /// Reasoning efforts the model accepts; empty when it takes none.
    public let efforts: [String]
    public let defaultEffort: String?
    public let isDefault: Bool?

    public init(
        id: String, label: String, provider: String? = nil, efforts: [String] = [], defaultEffort: String? = nil,
        isDefault: Bool? = nil
    ) {
        self.id = id
        self.label = label
        self.provider = provider
        self.efforts = efforts
        self.defaultEffort = defaultEffort
        self.isDefault = isDefault
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, provider, efforts, defaultEffort, isDefault
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        label = try values.decodeIfPresent(String.self, forKey: .label) ?? id
        provider = try values.decodeIfPresent(String.self, forKey: .provider)
        efforts = try values.decodeIfPresent([String].self, forKey: .efforts) ?? []
        defaultEffort = try values.decodeIfPresent(String.self, forKey: .defaultEffort)
        isDefault = try values.decodeIfPresent(Bool.self, forKey: .isDefault)
    }
}

/// The mode, model and effort a person wants a running session to use.
/// Each field left out means "leave this one as it is".
public struct AgentSessionSettings: Codable, Equatable, Sendable {
    /// Legacy phase/approval fields are decoded for wire compatibility only.
    /// Native permissions come exclusively from mode.
    public let planning: Bool?
    public let planApproved: Bool?
    /// Grows with every change a person makes; the node reports back the one
    /// it has applied, so a change is applied once however often it is sent.
    public let revision: Int
    public let mode: String?
    public let model: String?
    public let effort: String?

    public init(revision: Int, mode: String? = nil, model: String? = nil, effort: String? = nil, planApproved: Bool? = nil, planning: Bool? = nil) {
        self.planning = planning
        self.planApproved = planApproved
        self.revision = revision
        self.mode = mode
        self.model = model
        self.effort = effort
    }

    private enum CodingKeys: String, CodingKey {
        case revision, mode, model, effort, planApproved, planning
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        planning = try values.decodeIfPresent(Bool.self, forKey: .planning)
        planApproved = try values.decodeIfPresent(Bool.self, forKey: .planApproved)
        revision = try values.decodeIfPresent(Int.self, forKey: .revision) ?? 0
        mode = try values.decodeIfPresent(String.self, forKey: .mode)
        model = try values.decodeIfPresent(String.self, forKey: .model)
        effort = try values.decodeIfPresent(String.self, forKey: .effort)
    }

}

/// Model names and efforts arrive over the wire and end up in argv or an RPC
/// field. Arguments never pass through a shell, but a value starting with `-`
/// could still be read by the CLI as another flag, so the machine checks the
/// shape itself instead of trusting the server to have checked.
public enum AgentModelSettings {
    /// Covers `opus[1m]`, `claude-fable-5-1[1m]`, `gpt-5.1-codex`, `provider/model`.
    static let modelPattern = AnchoredPattern("[A-Za-z0-9][A-Za-z0-9._:/\\[\\]-]{0,127}")
    static let effortPattern = AnchoredPattern("[a-z][a-z0-9_-]{0,31}")

    public static func isValidModel(_ value: String) -> Bool {
        modelPattern.matches(value)
    }

    public static func isValidEffort(_ value: String) -> Bool {
        effortPattern.matches(value)
    }

    /// nil when both are acceptable (or absent), else the reason to refuse.
    public static func problem(model: String?, effort: String?) -> String? {
        if let model, !isValidModel(model) { return "不支持的模型名：\(JSONValues.quote(model))" }
        if let effort, !isValidEffort(effort) { return "不支持的推理强度：\(JSONValues.quote(effort))" }
        return nil
    }
}

public struct RepoMapping: Codable, Equatable, Sendable {
    public let productId: String
    public let productKey: String
    public let repoPath: String

    public init(productId: String, productKey: String, repoPath: String) {
        self.productId = productId
        self.productKey = productKey
        self.repoPath = repoPath
    }
}

/// One entry of `PUT /api/v1/node/repos`: the product key is the server's to
/// fill in, the machine only says which folder a product points at.
public struct RepoAssignment: Codable, Equatable, Sendable {
    public let productId: String
    public let repoPath: String

    public init(productId: String, repoPath: String) {
        self.productId = productId
        self.repoPath = repoPath
    }
}

public struct RegisteredNode: Codable, Equatable, Sendable {
    public let nodeId: String
    public let name: String
    public let token: String
}

public struct DispatchRepository: Codable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let repository: String
    public let responsibility: String
    public let repoPath: String?
}

public struct DispatchRequest: Codable, Equatable, Sendable {
    public let repositories: [DispatchRepository]?
    public let sessionTitle: String?
    public let freeSession: Bool?
    public let dispatchId: String
    public let itemKeys: [String]
    public let repoPath: String
    public let agentKind: String
    public let mode: String
    /// What the session is named after: the machine's nickname, or its device
    /// name when none is set. Optional because a server from before nicknames
    /// does not send it; the loop then falls back to the name stored at login.
    public let nodeName: String?
    /// Which session on these items this is (1 for the first). Optional, like
    /// `reworkItemKeys`, because a server from before rounds does not send it.
    public let round: Int?
    /// Items sent back after their work was handed over.
    public let reworkItemKeys: [String]?
    /// The model and reasoning effort picked for this dispatch. Absent means
    /// "follow this machine's own agent configuration", which is also all a
    /// server from before model selection can mean.
    public let model: String?
    public let effort: String?

    public init(
        dispatchId: String,
        itemKeys: [String],
        repoPath: String,
        agentKind: String,
        mode: String,
        nodeName: String? = nil,
        round: Int? = nil,
        reworkItemKeys: [String]? = nil,
        model: String? = nil,
        effort: String? = nil,
        freeSession: Bool? = nil,
        sessionTitle: String? = nil,
        repositories: [DispatchRepository]? = nil
    ) {
        self.repositories = repositories
        self.sessionTitle = sessionTitle
        self.freeSession = freeSession
        self.dispatchId = dispatchId
        self.itemKeys = itemKeys
        self.repoPath = repoPath
        self.agentKind = agentKind
        self.mode = mode
        self.nodeName = nodeName
        self.round = round
        self.reworkItemKeys = reworkItemKeys
        self.model = model
        self.effort = effort
    }
}

public struct DispatchReport: Codable, Equatable, Sendable {
    public enum Status: String, Codable, Sendable {
        case launched
        case failed
        /// The server returns this same dispatch to its queue after a bounded delay.
        case retry
        case cancelled
    }

    public let status: Status
    public let sessionName: String?
    public let sessionUrl: String?
    public let sessionRef: String?
    public let error: String?
    public let failureCode: String?
    public let failureStage: String?
    public let retryAfterSeconds: Int?
    public let diagnosticSnapshot: DispatchDiagnosticSnapshot?
    public let initialTurnId: String?

    public init(
        status: Status, sessionName: String? = nil, sessionUrl: String? = nil,
        sessionRef: String? = nil, error: String? = nil,
        failureCode: String? = nil, failureStage: String? = nil,
        retryAfterSeconds: Int? = nil, diagnosticSnapshot: DispatchDiagnosticSnapshot? = nil, initialTurnId: String? = nil
    ) {
        self.initialTurnId = initialTurnId
        self.status = status
        self.sessionName = sessionName
        self.sessionUrl = sessionUrl
        self.sessionRef = sessionRef
        self.error = error
        self.failureCode = failureCode
        self.failureStage = failureStage
        self.retryAfterSeconds = retryAfterSeconds
        self.diagnosticSnapshot = diagnosticSnapshot
    }
}

public struct DispatchMcpDiagnostic: Codable, Equatable, Sendable {
    public let threadId: String?
    public let name: String
    public let startupStatus: String?
    public let runtimeStatus: String?
    public let authStatus: String?
    public let error: String?
    public let failureReason: String?
    public let observedAt: String

    public init(
        threadId: String? = nil, name: String = "missiongo", startupStatus: String? = nil,
        runtimeStatus: String? = nil, authStatus: String? = nil, error: String? = nil,
        failureReason: String? = nil, observedAt: String = ISO8601DateFormatter().string(from: Date())
    ) {
        self.threadId = threadId
        self.name = name
        self.startupStatus = startupStatus
        self.runtimeStatus = runtimeStatus
        self.authStatus = authStatus
        self.error = error
        self.failureReason = failureReason
        self.observedAt = observedAt
    }
}

public struct DispatchDiagnosticSnapshot: Codable, Equatable, Sendable {
    public let mcp: DispatchMcpDiagnostic?

    public init(mcp: DispatchMcpDiagnostic? = nil) {
        self.mcp = mcp
    }
}

public struct AgentSessionAttachment: Codable, Equatable, Sendable {
    public let id: String
    public let filename: String
    public let kind: String
    public let contentType: String
    public let sizeBytes: Int
    public let sha256: String
    public let localPath: String?

    public init(id: String, filename: String, kind: String, contentType: String,
                sizeBytes: Int, sha256: String, localPath: String? = nil) {
        self.id = id
        self.filename = filename
        self.kind = kind
        self.contentType = contentType
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.localPath = localPath
    }
}

public struct AgentSessionCommand: Codable, Equatable, Sendable {
    public let planApprovalRevision: String?
    public let id: String
    /// Absent when talking to a server from before interrupt commands.
    public let kind: String?
    public let text: String
    public let attachments: [AgentSessionAttachment]?
    public let turnId: String?
    public let status: String
    public let error: String?
    public let createdAt: String
    public let deliveredAt: String?

    public init(id: String, kind: String? = nil, text: String, planApprovalRevision: String? = nil, turnId: String? = nil, status: String = "queued", error: String? = nil, createdAt: String = "", deliveredAt: String? = nil, attachments: [AgentSessionAttachment]? = nil) {
        self.id = id
        self.kind = kind
        self.planApprovalRevision = planApprovalRevision
        self.text = text
        self.attachments = attachments
        self.turnId = turnId
        self.status = status
        self.error = error
        self.createdAt = createdAt
        self.deliveredAt = deliveredAt
    }

    public var promptText: String {
        guard let attachments, !attachments.isEmpty else { return text }
        let lines = attachments.map { attachment in
            "- \(attachment.filename.debugDescription) (\(attachment.kind), \(attachment.sizeBytes) bytes): \(attachment.localPath ?? "file unavailable")"
        }
        return "\(text)\n\n[MissionGo attachment command \(id)]\nThe user attached these original files. Read them from the local paths as needed:\n\(lines.joined(separator: "\n"))"
    }
}

public enum SessionSyncPurpose: Sendable { case combined, observation, control }
public struct NodeControlChange: Decodable, Sendable {
    public let cursor: String
    public let protocolVersion: Int
    public let reservationProtocol: Int?
    private enum CodingKeys: String, CodingKey { case cursor, reservationProtocol; case protocolVersion = "protocol" }
    public init(cursor: String) { self.cursor = cursor; self.protocolVersion = 1; self.reservationProtocol = 1 }
}

public struct NodeAgentSession: Codable, Equatable, Sendable {
    // Local dispatch policy, deliberately excluded from the wire contract.
    public var syncPurpose: SessionSyncPurpose = .combined
    public var hasControlWork: Bool {
        command != nil || approvalDecision != nil || approvalRetry != nil || pendingSettings != nil
            || archiveInSource || restoreInSource || lifecycle == "close" || managedExecution?.stopRequested == true
    }
    public func forSync(_ purpose: SessionSyncPurpose) -> NodeAgentSession {
        var copy = NodeAgentSession(id: id, managedExecution: managedExecution, dispatchId: dispatchId,
            agentKind: agentKind, sessionRef: sessionRef, status: status,
            lifecycle: purpose == .observation ? "keep" : lifecycle, occupiesExecutionSlot: occupiesExecutionSlot,
            command: purpose == .observation ? nil : command,
            approvalDecision: purpose == .observation ? nil : approvalDecision,
            approvalRetry: purpose == .observation ? nil : approvalRetry, approvalReviewMode: approvalReviewMode,
            archiveInSource: purpose != .observation && archiveInSource,
            restoreInSource: purpose != .observation && restoreInSource,
            desiredSettings: purpose == .observation ? nil : desiredSettings,
            appliedSettingsRevision: appliedSettingsRevision,
            externalBindingGeneration: externalBindingGeneration, externalAutoConnect: externalAutoConnect)
        copy.syncPurpose = purpose
        return copy
    }

    public let externalAutoConnect: Bool
    /// Present only for an explicitly connected external conversation.
    public let externalBindingGeneration: Int?
    public let managedExecution: ManagedSessionBinding?
    public let id: String
    public let dispatchId: String?
    public let agentKind: String
    public let sessionRef: String
    public let status: String
    /// `close` means every item in this dispatch is done, so the node should
    /// release a Claude process without changing the
    /// work-item state. Older servers omit it and therefore keep the session.
    public let lifecycle: String
    /// The server's durable view of whether this conversation consumes one of
    /// the node's execution slots. A locally launched session is reserved until
    /// it appears in this list, closing the poll/snapshot race.
    public let occupiesExecutionSlot: Bool
    public let command: AgentSessionCommand?
    public let approvalDecision: CodexApprovalDecision?
    public let approvalRetry: CodexApprovalRetry?
    public let approvalReviewMode: String?
    /// MissionGo archived this conversation (its work finished, or a person
    /// archived it); archive the Codex thread at the source too (AND-129).
    /// Older servers omit it.
    public let archiveInSource: Bool
    /// A person restored it in MissionGo after its Codex thread was archived;
    /// restore the thread too, or the next read would archive it again.
    public let restoreInSource: Bool
    /// What a person asked this running session to switch to. Sent on every
    /// poll, not only once, so the node needs no memory of it between polls.
    public let desiredSettings: AgentSessionSettings?
    /// The revision the server has already heard the node apply (or fail to).
    /// A change is due only while `desiredSettings.revision` is past this.
    public let appliedSettingsRevision: Int

    public init(
        id: String,
        managedExecution: ManagedSessionBinding? = nil,
        dispatchId: String? = nil,
        agentKind: String = "codex",
        sessionRef: String,
        status: String,
        lifecycle: String = "keep",
        occupiesExecutionSlot: Bool? = nil,
        command: AgentSessionCommand? = nil,
        approvalDecision: CodexApprovalDecision? = nil,
        approvalRetry: CodexApprovalRetry? = nil,
        approvalReviewMode: String? = nil,
        archiveInSource: Bool = false,
        restoreInSource: Bool = false,
        desiredSettings: AgentSessionSettings? = nil,
        appliedSettingsRevision: Int = 0,
        externalBindingGeneration: Int? = nil,
        externalAutoConnect: Bool = false
    ) {
        self.managedExecution = managedExecution
        self.externalBindingGeneration = externalBindingGeneration
        self.externalAutoConnect = externalAutoConnect
        self.id = id
        self.dispatchId = dispatchId
        self.agentKind = agentKind
        self.sessionRef = sessionRef
        self.status = status
        self.lifecycle = lifecycle
        self.occupiesExecutionSlot = occupiesExecutionSlot ?? ["active", "stalled"].contains(status)
        self.command = command
        self.approvalDecision = approvalDecision
        self.approvalRetry = approvalRetry
        self.approvalReviewMode = approvalReviewMode
        self.archiveInSource = archiveInSource
        self.restoreInSource = restoreInSource
        self.desiredSettings = desiredSettings
        self.appliedSettingsRevision = appliedSettingsRevision
    }

    /// The settings still to apply, or nil when there is nothing new.
    public var pendingSettings: AgentSessionSettings? {
        guard let desiredSettings, desiredSettings.revision > appliedSettingsRevision else { return nil }
        return desiredSettings
    }

    private enum CodingKeys: String, CodingKey {
        case id, dispatchId, agentKind, sessionRef, status, lifecycle, occupiesExecutionSlot, command, archiveInSource
        case restoreInSource, desiredSettings, appliedSettingsRevision, managedExecution, approvalDecision, approvalRetry, approvalReviewMode, externalBindingGeneration, externalAutoConnect
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        managedExecution = try values.decodeIfPresent(ManagedSessionBinding.self, forKey: .managedExecution)
        externalBindingGeneration = try values.decodeIfPresent(Int.self, forKey: .externalBindingGeneration)
        externalAutoConnect = try values.decodeIfPresent(Bool.self, forKey: .externalAutoConnect) ?? false
        id = try values.decode(String.self, forKey: .id)
        dispatchId = try values.decodeIfPresent(String.self, forKey: .dispatchId)
        // A server from before Claude mirroring only ever lists Codex here.
        agentKind = try values.decodeIfPresent(String.self, forKey: .agentKind) ?? "codex"
        sessionRef = try values.decode(String.self, forKey: .sessionRef)
        status = try values.decode(String.self, forKey: .status)
        lifecycle = try values.decodeIfPresent(String.self, forKey: .lifecycle) ?? "keep"
        occupiesExecutionSlot = try values.decodeIfPresent(Bool.self, forKey: .occupiesExecutionSlot)
            ?? ["active", "stalled"].contains(status)
        command = try values.decodeIfPresent(AgentSessionCommand.self, forKey: .command)
        approvalDecision = try values.decodeIfPresent(CodexApprovalDecision.self, forKey: .approvalDecision)
        approvalRetry = try values.decodeIfPresent(CodexApprovalRetry.self, forKey: .approvalRetry)
        approvalReviewMode = try values.decodeIfPresent(String.self, forKey: .approvalReviewMode)
        archiveInSource = try values.decodeIfPresent(Bool.self, forKey: .archiveInSource) ?? false
        restoreInSource = try values.decodeIfPresent(Bool.self, forKey: .restoreInSource) ?? false
        // A server from before runtime settings sends neither.
        desiredSettings = try values.decodeIfPresent(AgentSessionSettings.self, forKey: .desiredSettings)
        appliedSettingsRevision = try values.decodeIfPresent(Int.self, forKey: .appliedSettingsRevision) ?? 0
    }
}

public struct CodexApprovalDecision: Codable, Equatable, Sendable {
    public let id: String
    public let choice: String
}

public struct CodexApprovalRetry: Codable, Equatable, Sendable {
    public let id: String
    public let reviewId: String
    public let status: String
}

public struct AgentSessionQuestion: Codable, Equatable, Sendable {
    /// A non-choice control for a form field. Absent means the question either
    /// offers `options` or is display-only, which is what Claude and Codex send.
    public enum Kind: String, Codable, Equatable, Sendable {
        case text, number, boolean
    }

    public let header: String?
    public let title: String
    /// The full question behind a short `title`. OpenCode's question tool keeps
    /// the real ask in a form field's description and only the header in its
    /// title; without this the console would show "确认" and no question.
    public let detail: String?
    public let options: [String]?
    public let multiSelect: Bool?
    /// The key a person's answer is matched on when it differs from `title`.
    /// OpenCode form fields reply by key; Claude and Codex reply by title.
    public let key: String?
    public let kind: Kind?
    public let placeholder: String?
    /// A form field that also takes free text: OpenCode's question tool adds a
    /// "type your own answer" choice on top of the listed options.
    public let custom: Bool?
    /// The option or text a person already answered with, once the reply this
    /// question waited on has been delivered. Absent while it is still open.
    /// The console uses it to keep the chosen option highlighted and the
    /// controls disabled, so a answered card no longer reads as a fresh ask.
    public let answered: String?
    public let withdrawn: Bool?

    public init(
        header: String? = nil,
        title: String,
        detail: String? = nil,
        options: [String]? = nil,
        multiSelect: Bool? = nil,
        key: String? = nil,
        kind: Kind? = nil,
        placeholder: String? = nil,
        custom: Bool? = nil,
        answered: String? = nil,
        withdrawn: Bool? = nil
    ) {
        self.withdrawn = withdrawn
        self.header = header
        self.title = title
        self.detail = detail
        self.options = options
        self.multiSelect = multiSelect
        self.key = key
        self.kind = kind
        self.placeholder = placeholder
        self.custom = custom
        self.answered = answered
    }
}

public struct AgentSessionActivity: Codable, Equatable, Sendable {
    public struct Wait: Codable, Equatable, Sendable {
        public let kind: String
        public let at: String?
        public let url: String?
        public let status: String?
        var sample: String? = nil
        enum CodingKeys: String, CodingKey { case kind, at, url, status }
    }

    public let id: String
    public let title: String
    public let detail: String?
    public let startedAt: String?
    public let wait: Wait?

    public init(id: String, title: String, detail: String? = nil, startedAt: String? = nil, wait: Wait? = nil) {
        self.id = id
        self.title = title
        self.detail = detail
        self.startedAt = startedAt
        self.wait = wait
    }
}

public struct AgentSessionMessage: Codable, Equatable, Sendable {
    public let sourceId: String
    public let clientMessageId: String?
    public let turnId: String?
    public let role: String
    public let phase: String?
    public let text: String
    public let occurredAt: String?
    public let questions: [AgentSessionQuestion]?

    public init(sourceId: String, turnId: String? = nil, role: String, phase: String? = nil, text: String, occurredAt: String? = nil, questions: [AgentSessionQuestion]? = nil, clientMessageId: String? = nil) {
        self.sourceId = sourceId
        self.clientMessageId = clientMessageId
        self.turnId = turnId
        self.role = role
        self.phase = phase
        self.text = text
        self.occurredAt = occurredAt
        self.questions = questions
    }
}

public struct AgentSessionReport: Codable, Equatable, Sendable {
    public var replyReadiness: CodexReplyReadiness?
    public func reportingReplyReadiness(_ readiness: CodexReplyReadiness) -> AgentSessionReport {
        var copy = self; copy.replyReadiness = readiness; return copy
    }
    public var developmentReviewRevision: Int?
    public var developmentReviewTaskId: String?
    public var developmentReviewRequired: Bool?
    public var developmentReviews: [DevelopmentReviewEvidence]?
    public func reportingDevelopmentReviews(_ reviews: [DevelopmentReviewEvidence]?, required: Bool? = nil, activeTaskId: String? = nil, ledgerRevision: Int? = nil) -> AgentSessionReport {
        var copy = self; copy.developmentReviews = reviews; copy.developmentReviewTaskId = activeTaskId; copy.developmentReviewRevision = ledgerRevision; copy.developmentReviewRequired = required; return copy
    }
    public private(set) var observedAt: String?
    public private(set) var lastProgressAt: String?
    /// Opaque digest of visible source execution metadata; never raw tool arguments or output.
    public private(set) var progressRevision: String?
    public let stopConfirmed: Bool?
    public private(set) var history: AgentHistoryMetadata?
    public let status: String
    public let messages: [AgentSessionMessage]
    public private(set) var activities: [AgentSessionActivity]
    public let turnActive: Bool?
    public private(set) var waitingForInput: Bool?
    public private(set) var turnStartedAt: String?
    public private(set) var lastOutputAt: String?
    public let thinkingStartedAt: String?
    public let thinkingTokens: Int?
    public let thinkingDurationSeconds: Int?
    public private(set) var failure: CodexSessionFailure?
    public private(set) var error: String?
    public let commandId: String?
    public let commandStatus: String?
    public let commandError: String?
    public let sourceArchived: Bool?
    /// The source archive MissionGo asked for failed; the server stops asking.
    public let sourceArchiveError: String?
    /// The Codex thread MissionGo asked to bring back was restored.
    public let sourceRestored: Bool?
    /// A resumed Claude session may receive a new Remote Control URL. The node
    /// reports the fresh, validated URL instead of leaving a dead link behind.
    public let sessionUrl: String?
    /// Clears a stale Remote Control URL when the resumed session uses local control.
    public let clearSessionUrl: Bool?
    /// Last activity timestamp from the source conversation, not this mirror poll.
    public let activityAt: String?
    /// The model and effort actually in use as far as this machine knows;
    /// nil when it does not know (an effort left to the agent's own default).
    public let mode: String?
    public let settingsSupport: [String]?
    public let model: String?
    public let effort: String?
    /// Host of the custom endpoint the agent's requests are routed to (AND-161).
    /// A proxy serving the official model ids leaves `model` looking official, so
    /// the endpoint is what says where the answers really come from. nil when no
    /// custom endpoint is configured.
    public let modelEndpoint: String?
    /// The desired-settings revision now applied. With `settingsError` it is
    /// the revision whose application failed, so the server stops asking.
    public let settingsRevision: Int?
    public let settingsError: String?
    public let approval: CodexApprovalSnapshot?
    public let approvalRetryId: String?
    public let approvalRetryStatus: String?
    public let approvalRetryError: String?

    public init(status: String, stopConfirmed: Bool? = nil, observedAt: String? = nil, lastProgressAt: String? = nil, progressRevision: String? = nil, replyReadiness: CodexReplyReadiness? = nil, messages: [AgentSessionMessage], activities: [AgentSessionActivity] = [], error: String? = nil, failure: CodexSessionFailure? = nil, commandId: String? = nil, commandStatus: String? = nil, commandError: String? = nil, sourceArchived: Bool? = nil, sourceArchiveError: String? = nil, sourceRestored: Bool? = nil, sessionUrl: String? = nil, clearSessionUrl: Bool? = nil, activityAt: String? = nil, mode: String? = nil, settingsSupport: [String]? = nil, model: String? = nil, effort: String? = nil, modelEndpoint: String? = nil, settingsRevision: Int? = nil, settingsError: String? = nil, turnActive: Bool? = nil, waitingForInput: Bool? = nil, turnStartedAt: String? = nil, lastOutputAt: String? = nil, thinkingStartedAt: String? = nil, thinkingTokens: Int? = nil, thinkingDurationSeconds: Int? = nil, approval: CodexApprovalSnapshot? = nil, approvalRetryId: String? = nil, approvalRetryStatus: String? = nil, approvalRetryError: String? = nil) {
        self.observedAt = observedAt
        self.lastProgressAt = lastProgressAt
        self.progressRevision = progressRevision
        self.replyReadiness = replyReadiness
        self.stopConfirmed = stopConfirmed
        self.status = status
        self.messages = messages
        self.activities = activities
        self.turnActive = turnActive
        self.waitingForInput = waitingForInput
        self.turnStartedAt = turnStartedAt
        self.lastOutputAt = lastOutputAt
        self.thinkingStartedAt = thinkingStartedAt
        self.thinkingTokens = thinkingTokens
        self.thinkingDurationSeconds = thinkingDurationSeconds
        self.error = error
        self.failure = failure
        self.commandId = commandId
        self.commandStatus = commandStatus
        self.commandError = commandError
        self.sourceArchived = sourceArchived
        self.sourceArchiveError = sourceArchiveError
        self.sourceRestored = sourceRestored
        self.sessionUrl = sessionUrl
        self.clearSessionUrl = clearSessionUrl
        self.activityAt = activityAt
        self.mode = mode
        self.settingsSupport = settingsSupport
        self.model = model
        self.effort = effort
        self.modelEndpoint = modelEndpoint
        self.settingsRevision = settingsRevision
        self.settingsError = settingsError
        self.approval = approval
        self.approvalRetryId = approvalRetryId
        self.approvalRetryStatus = approvalRetryStatus
        self.approvalRetryError = approvalRetryError
    }

    public func reportingExternalSettings(supportedFields: [String], mode: String? = nil) -> AgentSessionReport {
        AgentSessionReport(status: status, stopConfirmed: stopConfirmed, observedAt: observedAt, lastProgressAt: lastProgressAt, progressRevision: progressRevision, replyReadiness: replyReadiness,
            messages: messages, activities: activities, error: error, failure: failure,
            commandId: commandId, commandStatus: commandStatus, commandError: commandError,
            sourceArchived: sourceArchived, sourceArchiveError: sourceArchiveError, sourceRestored: sourceRestored,
            sessionUrl: sessionUrl, clearSessionUrl: clearSessionUrl, activityAt: activityAt,
            mode: mode ?? self.mode, settingsSupport: supportedFields,
            model: model, effort: effort, modelEndpoint: modelEndpoint, settingsRevision: settingsRevision, settingsError: settingsError,
            turnActive: turnActive, waitingForInput: waitingForInput, turnStartedAt: turnStartedAt, lastOutputAt: lastOutputAt,
            thinkingStartedAt: thinkingStartedAt, thinkingTokens: thinkingTokens, thinkingDurationSeconds: thinkingDurationSeconds,
            approval: approval, approvalRetryId: approvalRetryId, approvalRetryStatus: approvalRetryStatus, approvalRetryError: approvalRetryError)
    }

    public func reportingObservation(observedAt: String, lastProgressAt: String, activities: [AgentSessionActivity]? = nil) -> AgentSessionReport {
        var report = self
        report.observedAt = observedAt
        report.lastProgressAt = lastProgressAt
        if let activities { report.activities = activities }
        return report
    }

    public func reportingExecution(activities: [AgentSessionActivity], revision: String?, turnStartedAt: String?, lastOutputAt: String?, waitingForInput: Bool? = nil) -> AgentSessionReport {
        var report = self
        report.activities = ["active", "stalled"].contains(status) ? activities : []
        report.progressRevision = revision
        report.turnStartedAt = turnStartedAt
        report.lastOutputAt = lastOutputAt
        if let waitingForInput { report.waitingForInput = waitingForInput }
        return report
    }

    public func reportingFailure(_ failure: CodexSessionFailure?) -> AgentSessionReport {
        var report = self
        report.failure = status == "failed" ? failure : nil
        if let failure = report.failure { report.error = failure.detail ?? failure.code }
        return report
    }

    public func reportingHistory(_ history: AgentHistoryMetadata?) -> AgentSessionReport {
        var report = self; report.history = history; return report
    }

    public func reportingHistoryLimit() -> AgentSessionReport {
        var report = self
        // Reuse the existing diagnostic transport; this code is recognized as
        // a warning by both conversation views, without changing runtime state.
        if report.error == nil { report.error = "codex_history_limited: recent history or runtime metadata only" }
        return report
    }

    /// The same report carrying the session's settings. Kept apart so every
    /// branch that decides status and commands need not repeat them.
    public func reportingSettings(mode: String? = nil, model: String?, effort: String?, modelEndpoint: String? = nil, settingsRevision: Int?, settingsError: String?, clearSessionUrl: Bool? = nil) -> AgentSessionReport {
        AgentSessionReport(
            status: status, stopConfirmed: stopConfirmed, observedAt: observedAt, lastProgressAt: lastProgressAt, progressRevision: progressRevision, replyReadiness: replyReadiness, messages: messages, activities: activities, error: error, failure: failure,
            commandId: commandId, commandStatus: commandStatus, commandError: commandError,
            sourceArchived: sourceArchived, sourceArchiveError: sourceArchiveError, sourceRestored: sourceRestored,
            sessionUrl: sessionUrl, clearSessionUrl: clearSessionUrl, activityAt: activityAt,
            mode: mode ?? self.mode, settingsSupport: settingsSupport, model: model, effort: effort, modelEndpoint: modelEndpoint, settingsRevision: settingsRevision, settingsError: settingsError,
            turnActive: turnActive, waitingForInput: waitingForInput, turnStartedAt: turnStartedAt,
            lastOutputAt: lastOutputAt, thinkingStartedAt: thinkingStartedAt, thinkingTokens: thinkingTokens,
            thinkingDurationSeconds: thinkingDurationSeconds,
            approval: approval, approvalRetryId: approvalRetryId, approvalRetryStatus: approvalRetryStatus, approvalRetryError: approvalRetryError
        )
    }

    public func reportingApproval(_ approval: CodexApprovalSnapshot?, retryId: String? = nil,
                                  retryStatus: String? = nil, retryError: String? = nil) -> AgentSessionReport {
        AgentSessionReport(
            status: status, stopConfirmed: stopConfirmed, observedAt: observedAt, lastProgressAt: lastProgressAt, progressRevision: progressRevision, replyReadiness: replyReadiness, messages: messages, activities: activities, error: error, failure: failure,
            commandId: commandId, commandStatus: commandStatus, commandError: commandError,
            sourceArchived: sourceArchived, sourceArchiveError: sourceArchiveError, sourceRestored: sourceRestored,
            sessionUrl: sessionUrl, clearSessionUrl: clearSessionUrl, activityAt: activityAt,
            mode: mode, settingsSupport: settingsSupport, model: model, effort: effort, modelEndpoint: modelEndpoint,
            settingsRevision: settingsRevision, settingsError: settingsError,
            turnActive: turnActive, waitingForInput: waitingForInput, turnStartedAt: turnStartedAt,
            lastOutputAt: lastOutputAt, thinkingStartedAt: thinkingStartedAt,
            thinkingTokens: thinkingTokens, thinkingDurationSeconds: thinkingDurationSeconds,
            approval: approval, approvalRetryId: retryId, approvalRetryStatus: retryStatus,
            approvalRetryError: retryError
        )
    }

    /// The same report mirroring only `messages`, used when the upload budget
    /// forces the oldest history out (AND-181).
    public func replacingMessages(_ messages: [AgentSessionMessage]) -> AgentSessionReport {
        AgentSessionReport(
            status: status, stopConfirmed: stopConfirmed, observedAt: observedAt, lastProgressAt: lastProgressAt, progressRevision: progressRevision, replyReadiness: replyReadiness, messages: messages, activities: activities, error: error, failure: failure,
            commandId: commandId, commandStatus: commandStatus, commandError: commandError,
            sourceArchived: sourceArchived, sourceArchiveError: sourceArchiveError, sourceRestored: sourceRestored,
            sessionUrl: sessionUrl, clearSessionUrl: clearSessionUrl, activityAt: activityAt,
            mode: mode, settingsSupport: settingsSupport, model: model, effort: effort, modelEndpoint: modelEndpoint, settingsRevision: settingsRevision, settingsError: settingsError,
            turnActive: turnActive, waitingForInput: waitingForInput, turnStartedAt: turnStartedAt,
            lastOutputAt: lastOutputAt, thinkingStartedAt: thinkingStartedAt, thinkingTokens: thinkingTokens,
            thinkingDurationSeconds: thinkingDurationSeconds,
            approval: approval, approvalRetryId: approvalRetryId, approvalRetryStatus: approvalRetryStatus, approvalRetryError: approvalRetryError
        ).reportingHistory(history).reportingDevelopmentReviews(developmentReviews, required: developmentReviewRequired, activeTaskId: developmentReviewTaskId, ledgerRevision: developmentReviewRevision)
    }

    public func reportingTurn(_ state: ClaudeHostState) -> AgentSessionReport {
        let running = status == "active" || status == "stalled"
        return AgentSessionReport(
            status: status, stopConfirmed: stopConfirmed, observedAt: observedAt, lastProgressAt: lastProgressAt, progressRevision: progressRevision, replyReadiness: replyReadiness, messages: messages, activities: activities, error: error, failure: failure,
            commandId: commandId, commandStatus: commandStatus, commandError: commandError,
            sourceArchived: sourceArchived, sourceArchiveError: sourceArchiveError, sourceRestored: sourceRestored,
            sessionUrl: sessionUrl, clearSessionUrl: clearSessionUrl, activityAt: activityAt,
            mode: mode, settingsSupport: settingsSupport, model: model, effort: effort, modelEndpoint: modelEndpoint,
            settingsRevision: settingsRevision, settingsError: settingsError,
            turnActive: running && state.turnActive,
            waitingForInput: status == "idle" || running ? state.waitingForInput : false,
            turnStartedAt: running && state.turnActive ? state.turnStartedAt : nil,
            lastOutputAt: state.lastOutputAt,
            thinkingStartedAt: running && state.turnActive ? state.thinkingStartedAt : nil,
            thinkingTokens: running && state.turnActive ? state.thinkingTokens : nil,
            thinkingDurationSeconds: running && state.turnActive ? state.thinkingDurationSeconds : nil
        )
    }
}

public struct NodeProfile: Codable, Equatable, Sendable {
    public struct Node: Codable, Equatable, Sendable {
        public let id: String
        /// For display: the nickname when one is set, else the device name.
        public let name: String
        /// The name the machine registered with. Optional only so a server from
        /// before nicknames still decodes; its absence is also how the menu knows
        /// that server cannot store a nickname.
        public let deviceName: String?
        public let nickname: String?
        public let hostname: String?
        public let online: Bool
        public let lastSeenAt: String?
    }

    public struct Product: Codable, Equatable, Sendable {
        public let id: String
        public let keyPrefix: String
        public let name: String
        public let repositories: [DispatchRepository]?

        public init(id: String, keyPrefix: String, name: String, repositories: [DispatchRepository]? = nil) {
            self.id = id
            self.keyPrefix = keyPrefix
            self.name = name
            self.repositories = repositories
        }
    }

    public let node: Node
    public let repos: [RepoMapping]
    public let products: [Product]
}

/// What a heartbeat answers with: the mappings this machine has, and the
/// products it could be given one for.
///
/// `products` is nil against a server from before the heartbeat carried them;
/// the client then keeps whatever list it already had rather than emptying the
/// menu.
public struct HeartbeatReply: Equatable, Sendable {
    public let repos: [RepoMapping]
    public let products: [NodeProfile.Product]?
    public let expectedSkillVersion: String?
    public let supportsStatusChecks: Bool?
    /// The account's live AI authorizations (AND-306), so a node can learn the
    /// expiry of the token inside an agent config without that token ever
    /// travelling. nil against an older server.
    public let authorizations: [AiAuthorizationEntry]?

    public init(
        repos: [RepoMapping],
        products: [NodeProfile.Product]? = nil,
        expectedSkillVersion: String? = nil,
        supportsStatusChecks: Bool? = nil,
        authorizations: [AiAuthorizationEntry]? = nil
    ) {
        self.repos = repos
        self.products = products
        self.expectedSkillVersion = expectedSkillVersion
        self.supportsStatusChecks = supportsStatusChecks
        self.authorizations = authorizations
    }
}

/// One of the account's AI authorizations as the heartbeat lists it (AND-306).
/// `tokenHash` is the SHA-256 hex of a PAT's plaintext: the node hashes the
/// token it finds in an agent config locally and matches it here. The hash
/// cannot sign anything, so carrying it on the node's own channel leaks
/// nothing; OAuth authorizations have no hash to match.
public struct AiAuthorizationEntry: Equatable, Sendable {
    public let id: String
    public let expiresAt: Date?
    public let kind: String?
    public let name: String?
    public let tokenHash: String?

    public init(id: String, expiresAt: Date? = nil, kind: String? = nil, name: String? = nil, tokenHash: String? = nil) {
        self.id = id
        self.expiresAt = expiresAt
        self.kind = kind
        self.name = name
        self.tokenHash = tokenHash
    }
}

extension AiAuthorizationEntry: Decodable {
    private enum CodingKeys: String, CodingKey { case id, expiresAt, kind, name, tokenHash }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        expiresAt = try container.decodeIfPresent(String.self, forKey: .expiresAt).flatMap { try? Date($0, strategy: .iso8601) }
        kind = try container.decodeIfPresent(String.self, forKey: .kind)
        name = try container.decodeIfPresent(String.self, forKey: .name)
        tokenHash = try container.decodeIfPresent(String.self, forKey: .tokenHash)
    }
}

public struct DispatchRecord: Codable, Equatable, Sendable {
    public let id: String
    public let nodeName: String
    public let agentKind: String
    public let mode: String
    public let status: String
    public let itemKeys: [String]
    public let sessionName: String?
    public let sessionUrl: String?
    public let error: String?
    /// Why the launch failed. Unlike `error`, these survive a later dispatch
    /// replacing this one, so the menu can still say "MCP 未登录" after the
    /// server has rewritten the error to "已被重新派单取代".
    public let failureCode: String?
    public let failureStage: String?
    public let diagnosticSnapshot: DispatchDiagnosticSnapshot?
    public let createdAt: String
    public let completedAt: String?
}

// MARK: - Errors

public enum APIError: Error, Equatable, LocalizedError, Sendable {
    /// The credential is gone for good: revoked, the node deleted, or the login
    /// token refused. Unlike a network blip this never fixes itself, so the loop
    /// stops instead of hammering the server with a credential that will keep
    /// being refused, and the app goes back to "请登录".
    case credentialRevoked(status: Int, code: String?, detail: String?)
    /// The server answered, with something other than 2xx.
    case http(operation: String, status: Int, detail: String)
    /// Only the automatic native handshake can yield this expected conflict.
    /// Another console record keeps the existing conversation's input channel.
    case externalNativeAlreadyBound
    /// The request never got an answer.
    case network(NetworkFailure)
    /// The server answered 2xx with a body this client cannot use.
    case invalidResponse(String)

    public var errorDescription: String? {
        switch self {
        case let .credentialRevoked(status, code, detail):
            let suffix = detail.map { "（\($0)）" } ?? ""
            return "凭证已失效（HTTP \(status)\(code.map { " · \($0)" } ?? "")\(suffix)）：需要重新登录。"
        case let .http(operation, status, detail):
            return "\(operation) 失败（HTTP \(status)）：\(detail)"
        case .externalNativeAlreadyBound:
            return "原生会话已由另一条控制台记录连接，沿用已有连接。"
        case let .network(failure):
            return failure.description
        case let .invalidResponse(message):
            return message
        }
    }
}

/// A request that never reached the server, described concretely.
///
/// The first real pairing attempt on a second machine printed only "fetch
/// failed", which nobody could act on: it did not say which host, or whether
/// the name did not resolve, the port refused, or the connection hung. Host and
/// `URLError` code are what tell a wrong server address from a VPN that is down.
public struct NetworkFailure: Equatable, Sendable, CustomStringConvertible {
    public let host: String
    public let code: Int
    public let codeName: String
    public let reason: String

    public var isTimeout: Bool {
        return code == URLError.Code.timedOut.rawValue
    }

    public var description: String {
        if isTimeout {
            return "连接 \(host) 超时（URLError.\(codeName)）：\(reason)"
        }
        return "无法连接 \(host)（URLError.\(codeName)）：\(reason)"
    }

    init(host: String, error: URLError) {
        self.host = host
        code = error.code.rawValue
        codeName = NetworkFailure.name(of: error.code)
        switch error.code {
        case .secureConnectionFailed:
            reason = "TLS 安全连接失败。请在「服务器连接」中诊断代理和直连；若两种方式都失败，请检查 VPN、系统时间和服务器证书。"
        case .serverCertificateHasBadDate, .serverCertificateNotYetValid:
            reason = "服务器证书已过期或尚未生效。请检查这台 Mac 的日期与时间，以及服务器证书有效期。"
        case .serverCertificateUntrusted, .serverCertificateHasUnknownRoot:
            reason = "服务器证书不受信任。请检查服务器证书链，以及代理或 VPN 是否替换了证书。"
        case .timedOut:
            reason = "请求未在规定时间内完成。请检查网络，或在「服务器连接」中诊断代理和直连。"
        default:
            reason = error.localizedDescription
        }
    }

    init(host: String, other error: Error) {
        self.host = host
        code = 0
        codeName = "unknown"
        reason = (error as NSError).localizedDescription
    }

    static func name(of code: URLError.Code) -> String {
        switch code {
        case .timedOut: return "timedOut"
        case .cannotFindHost: return "cannotFindHost"
        case .cannotConnectToHost: return "cannotConnectToHost"
        case .networkConnectionLost: return "networkConnectionLost"
        case .dnsLookupFailed: return "dnsLookupFailed"
        case .notConnectedToInternet: return "notConnectedToInternet"
        case .badURL: return "badURL"
        case .unsupportedURL: return "unsupportedURL"
        case .badServerResponse: return "badServerResponse"
        case .cannotParseResponse: return "cannotParseResponse"
        case .secureConnectionFailed: return "secureConnectionFailed"
        case .serverCertificateUntrusted: return "serverCertificateUntrusted"
        case .serverCertificateHasBadDate: return "serverCertificateHasBadDate"
        case .serverCertificateHasUnknownRoot: return "serverCertificateHasUnknownRoot"
        case .serverCertificateNotYetValid: return "serverCertificateNotYetValid"
        case .clientCertificateRejected: return "clientCertificateRejected"
        case .appTransportSecurityRequiresSecureConnection: return "appTransportSecurityRequiresSecureConnection"
        case .internationalRoamingOff: return "internationalRoamingOff"
        case .callIsActive: return "callIsActive"
        case .dataNotAllowed: return "dataNotAllowed"
        case .cancelled: return "cancelled"
        case .resourceUnavailable: return "resourceUnavailable"
        case .httpTooManyRedirects: return "httpTooManyRedirects"
        case .redirectToNonExistentLocation: return "redirectToNonExistentLocation"
        case .zeroByteResource: return "zeroByteResource"
        default: return "code\(code.rawValue)"
        }
    }
}

// MARK: - Upload gzip

/// gzip for request bodies (AND-182). A mirrored transcript is re-uploaded
/// whole on every poll, so an uncompressed snapshot was most of the node's
/// traffic; the server answers with a matching decompressing hook. `windowBits`
/// of 31 in both directions asks zlib for the gzip wrapper rather than raw
/// deflate, so what goes over the wire is a standard gzip stream.
enum Gzip {
    /// Bodies below this stay plain: gzip would barely shrink them and costs a
    /// header, a trailer and a decompression pass on the server.
    static let minimumBodySize = 1024

    static func compress(_ data: Data) -> Data? {
        guard !data.isEmpty else { return nil }
        var stream = z_stream()
        guard deflateInit2_(
            &stream,
            6,
            Z_DEFLATED,
            31,
            8,
            Z_DEFAULT_STRATEGY,
            ZLIB_VERSION,
            Int32(MemoryLayout<z_stream>.size)
        ) == Z_OK else { return nil }
        defer { deflateEnd(&stream) }

        var output = Data()
        let chunkSize = 65_536
        var chunk = [UInt8](repeating: 0, count: chunkSize)
        let status = data.withUnsafeBytes { (input: UnsafeRawBufferPointer) -> Int32 in
            stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: Bytef.self).baseAddress)
            // uInt is 32-bit; a body that large cannot be built here, but be
            // explicit rather than truncating silently.
            stream.avail_in = uInt(truncatingIfNeeded: input.count)
            return chunk.withUnsafeMutableBytes { (sink: UnsafeMutableRawBufferPointer) -> Int32 in
                while true {
                    stream.next_out = sink.baseAddress?.assumingMemoryBound(to: Bytef.self)
                    stream.avail_out = uInt(sink.count)
                    let deflateStatus = deflate(&stream, Z_FINISH)
                    output.append(contentsOf: sink.prefix(chunkSize - Int(stream.avail_out)))
                    if deflateStatus == Z_STREAM_END || deflateStatus != Z_OK { return deflateStatus }
                }
            }
        }
        guard status == Z_STREAM_END else { return nil }
        return output
    }

    /// The inverse, for tests and for the fallback check: only used offline.
    static func decompress(_ data: Data) -> Data? {
        guard !data.isEmpty else { return nil }
        var stream = z_stream()
        guard inflateInit2_(&stream, 31, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)) == Z_OK else { return nil }
        defer { inflateEnd(&stream) }

        var output = Data()
        let chunkSize = 65_536
        var chunk = [UInt8](repeating: 0, count: chunkSize)
        let status = data.withUnsafeBytes { (input: UnsafeRawBufferPointer) -> Int32 in
            stream.next_in = UnsafeMutablePointer(mutating: input.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uInt(truncatingIfNeeded: input.count)
            return chunk.withUnsafeMutableBytes { (sink: UnsafeMutableRawBufferPointer) -> Int32 in
                while true {
                    stream.next_out = sink.baseAddress?.assumingMemoryBound(to: Bytef.self)
                    stream.avail_out = uInt(sink.count)
                    let inflateStatus = inflate(&stream, Z_NO_FLUSH)
                    output.append(contentsOf: sink.prefix(chunkSize - Int(stream.avail_out)))
                    if inflateStatus == Z_STREAM_END || inflateStatus != Z_OK { return inflateStatus }
                    if stream.avail_in == 0 { return Z_OK }  // truncated input
                }
            }
        }
        guard status == Z_STREAM_END else { return nil }
        return output
    }

    static func looksLikeGzip(_ data: Data) -> Bool {
        return data.count >= 2 && data[data.startIndex] == 0x1f && data[data.index(after: data.startIndex)] == 0x8b
    }
}

/// Whether uploads still go out compressed. `APIClient` is a value type shared
/// by copy, so the flag lives behind a lock: a fallback decided through one
/// copy (`withToken`) has to hold for the others too.
final class UploadCompression: @unchecked Sendable {
    private let disabled = Locked(false)

    var isDisabled: Bool {
        return disabled.current
    }

    func disable() {
        disabled.withLock { $0 = true }
    }
}

// MARK: - Transport

/// Drop trailing slashes from a server URL.
///
/// Every request path already starts with `/api` or `/oauth`, so a stored
/// trailing slash would produce `//api/...`, which some proxies answer with a
/// 404 instead of normalising.
public func normalizeServerUrl(_ value: String) -> String {
    var trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    while trimmed.hasSuffix("/") {
        trimmed.removeLast()
    }
    return trimmed
}

struct HTTPResponse {
    let status: Int
    let body: Data
    let commandReservationStatus: String?
    let retryReservationStatus: String?
    init(status: Int, body: Data, commandReservationStatus: String? = nil, retryReservationStatus: String? = nil) {
        self.status = status; self.body = body
        self.commandReservationStatus = commandReservationStatus; self.retryReservationStatus = retryReservationStatus
    }

    var text: String {
        return String(data: body, encoding: .utf8) ?? ""
    }
}

/// The one place requests go out, shared by the node API and the OAuth login so
/// both describe a failure the same way.
struct HTTPTransport: Sendable {
    /// An injected session stays fixed for tests/login; ordinary API clients
    /// resolve routing per request so a running node loop can change mode.
    let session: URLSession?

    func send(_ request: URLRequest) async throws -> HTTPResponse {
        let host = HTTPTransport.hostLabel(request.url)
        do {
            let (data, response) = try await ServerConnection.data(for: request, session: session)
            guard let http = response as? HTTPURLResponse else {
                throw APIError.invalidResponse("\(host) 返回的不是 HTTP 响应。")
            }
            return HTTPResponse(status: http.statusCode, body: data, commandReservationStatus: http.value(forHTTPHeaderField: "X-MissionGo-Command-Status"), retryReservationStatus: http.value(forHTTPHeaderField: "X-MissionGo-Retry-Status"))
        } catch let error as APIError {
            throw error
        } catch let error as URLError {
            // A cancelled task surfaces as URLError.cancelled; the caller asked for
            // that, so it is not a network failure worth reporting.
            if error.code == .cancelled, Task.isCancelled { throw CancellationError() }
            throw APIError.network(NetworkFailure(host: host, error: error))
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw APIError.network(NetworkFailure(host: host, other: error))
        }
    }

    /// `host:port` when a port is given, so a wrong port is as visible as a wrong host.
    static func hostLabel(_ url: URL?) -> String {
        guard let url, let host = url.host else { return url?.absoluteString ?? "（无地址）" }
        if let port = url.port { return "\(host):\(port)" }
        return host
    }

    /// The most useful line out of an error body: problem+json `title` from the
    /// API, `error_description`/`error` from the OAuth endpoints, else raw text.
    static func errorDetail(_ response: HTTPResponse) -> String {
        if let object = JSONValues.parse(response.text) as? [String: Any] {
            for field in ["title", "error_description", "error"] {
                if let value = object[field] as? String, !value.isEmpty { return value }
            }
        }
        let text = response.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return "无响应内容" }
        return text.count > 300 ? String(text.prefix(300)) + "…" : text
    }

    static func problemTitle(_ response: HTTPResponse) -> String? {
        guard let object = JSONValues.parse(response.text) as? [String: Any] else { return nil }
        return object["title"] as? String
    }

    /// The machine-readable problem code of an error response, e.g.
    /// "node_revoked". The 401/403 handling distinguishes stories that used to
    /// share one misleading message (AND-291).
    static func problemCode(_ response: HTTPResponse) -> String? {
        guard let object = JSONValues.parse(response.text) as? [String: Any] else { return nil }
        return object["code"] as? String
    }
}

/// Any 2xx is success. The TypeScript client once insisted on 200 and turned
/// the 201 from pairing and the 204 from result reporting into reported
/// failures — for pairing one that could never be retried.
func isSuccess(_ status: Int) -> Bool {
    return (200..<300).contains(status)
}

// MARK: - Client

public struct APIClient: Sendable {
    private let strictReservations = Locked(false)
    public static let requestTimeout: TimeInterval = 15
    public static let defaultClaimWaitMs = 25_000

    /// AND-181: the server's snapshot route caps a request body at 32 MiB, far
    /// above any real mirrored conversation. The client stays under it with
    /// room to spare so a large session uploads instead of being refused with a
    /// 413 the sync loop treats as a generic offline blip.
    static let snapshotUploadBudget = 30 * 1_024 * 1_024
    /// The server refuses one message longer than 4_000_000 UTF-16 code units
    /// (what its JavaScript `.length` counts), and the refusal rejects the
    /// whole snapshot with a 400.
    static let snapshotMessageTextLimit = 4_000_000
    /// The server refuses a snapshot carrying more than 2_000 messages.
    static let snapshotMessageCountLimit = 2_000
    /// AND-210: the server also refuses a message whose text is blank ("message
    /// text is required"), which used to fail the whole snapshot and leave the
    /// node offline on every 30-second retry. A message kept only for its
    /// questions shows this line where its text would go.
    static let questionOnlyMessagePlaceholder = "等待你的选择。"

    public let serverUrl: String
    /// The node credential (`mgn_`). Only `register` runs without it.
    public let token: String?
    let transport: HTTPTransport
    let uploadCompression: UploadCompression
    /// A restart changes this ID so an uncertain reply cannot be sent twice.
    let externalWorkerId = UUID().uuidString.lowercased()

    public init(serverUrl: String, token: String? = nil, session: URLSession? = nil) {
        self.serverUrl = normalizeServerUrl(serverUrl)
        self.token = token
        transport = HTTPTransport(session: session)
        uploadCompression = UploadCompression()
    }

    /// Keeps the compression flag across the copy: a server that could not take
    /// gzip uploads stays known as such after the credential changes.
    init(serverUrl: String, token: String?, session: URLSession?, uploadCompression: UploadCompression) {
        self.serverUrl = normalizeServerUrl(serverUrl)
        self.token = token
        transport = HTTPTransport(session: session)
        self.uploadCompression = uploadCompression
    }

    public func withToken(_ token: String) -> APIClient {
        return APIClient(serverUrl: serverUrl, token: token, session: transport.session, uploadCompression: uploadCompression)
    }

    // MARK: Endpoints

    /// Exchanges a login token (`mgai_`) for this machine's own credential.
    ///
    /// The login token is used for this one call and then dropped: it expires in
    /// 180 days and cannot be revoked on its own, while the node credential is
    /// long-lived and revocable from the console.
    public func register(
        accessToken: String,
        installationId: String,
        name: String,
        hostname: String
    ) async throws -> RegisteredNode {
        struct Body: Encodable {
            let installationId: String
            let name: String
            let hostname: String
        }
        let response = try await send(
            "POST", "/api/v1/node/register",
            body: Body(installationId: installationId, name: name, hostname: hostname),
            bearer: accessToken
        )
        try requireSuccess(response, operation: "登记本机")
        let node: RegisteredNode = try decode(response, operation: "登记本机")
        try requireNonEmpty(node.nodeId, field: "nodeId", operation: "登记本机")
        try requireNonEmpty(node.name, field: "name", operation: "登记本机")
        try requireNonEmpty(node.token, field: "token", operation: "登记本机")
        return node
    }

    public func releaseObservationJournalScope() throws -> String? {
        SHA256.hash(data: Data(try nodeToken().utf8)).map { String(format: "%02x", $0) }.joined()
    }
    public func uploadReleaseObservation(productId: String, repoPath: String, observation: ReleaseObservation) async throws {
        struct Body: Encodable { let productId: String; let repoPath: String; let observation: ReleaseObservation }
        let response = try await send("POST", "/api/v1/node/release-observations",
            body: Body(productId: productId, repoPath: repoPath, observation: observation), bearer: try nodeToken())
        try requireSuccess(response, operation: "上报发布凭据")
        struct Receipt: Decodable { let id: String; let accepted: Bool }
        let receipt: Receipt = try decode(response, operation: "上报发布凭据")
        guard receipt.accepted, receipt.id == observation.id else { throw APIError.invalidResponse("发布凭据回执不匹配。") }
    }
    public func heartbeat(agents: [DetectedAgent], repoCandidates: [RepoCandidate] = []) async throws -> HeartbeatReply {
        struct Body: Encodable {
            let agents: [DetectedAgent]
            let repoCandidates: [RepoCandidate]
            let clientVersion: String
            let supportsFreeSessions: Bool
            let supportsChatAttachments: Bool
        }
        struct Reply: Decodable {
            let repos: [RepoMapping]?
            let products: [NodeProfile.Product]?
            let expectedSkillVersion: String?
            let supportsStatusChecks: Bool?
            let authorizations: [AiAuthorizationEntry]?
        }
        let response = try await send(
            "POST", "/api/v1/node/heartbeat",
            body: Body(
                agents: agents,
                repoCandidates: repoCandidates,
                clientVersion: AppUpdater.currentVersion() ?? "development",
                supportsFreeSessions: true,
                supportsChatAttachments: true
            ),
            bearer: try nodeToken()
        )
        try requireSuccess(response, operation: "heartbeat")
        let reply: Reply = try decode(response, operation: "heartbeat")
        return HeartbeatReply(
            repos: reply.repos ?? [],
            products: reply.products,
            expectedSkillVersion: reply.expectedSkillVersion,
            supportsStatusChecks: reply.supportsStatusChecks,
            authorizations: reply.authorizations
        )
    }

    /// Long poll: `waitMs` asks the server to hold the request open until there
    /// is work. It answers 204 when the wait runs out, which is an idle poll, not
    /// an error — the loop simply asks again. `nil` means nothing was queued.
    public func managedJobs() async throws -> [ManagedExecutionJob] {
        struct Reply: Decodable { let jobs: [ManagedExecutionJob] }
        let response = try await send("GET", "/api/v1/node/managed-execution", body: Optional<String>.none, bearer: try nodeToken())
        let reply: Reply = try decode(response, operation: "managed jobs")
        for job in reply.jobs { try job.validate() }
        return reply.jobs
    }
    public func claimManaged(id: String, generation: Int) async throws -> ManagedExecutionIntent {
        struct Body: Encodable { let generation: Int }
        let response = try await send("POST", "/api/v1/node/managed-execution/\(APIClient.encodePathComponent(id))/claim",
            body: Body(generation: generation), bearer: try nodeToken())
        return try decode(response, operation: "managed claim")
    }
    public func permitManaged(id: String, generation: Int) async throws -> ManagedExecutionPermit {
        struct Body: Encodable { let generation: Int }
        let response = try await send("POST", "/api/v1/node/managed-execution/\(APIClient.encodePathComponent(id))/permit",
            body: Body(generation: generation), bearer: try nodeToken())
        return try decode(response, operation: "managed permit")
    }
    public func reportManaged(id: String, observation: ManagedExecutionObservation) async throws -> ManagedObservationReceipt {
        let response = try await send("POST", "/api/v1/node/managed-execution/\(APIClient.encodePathComponent(id))/report",
            body: observation, bearer: try nodeToken())
        return try decode(response, operation: "managed observation")
    }

    public func permitDispatchStart(dispatchId: String) async throws -> Bool {
        struct Reply: Decodable { let allowed: Bool }
        let path = "/api/v1/node/dispatches/\(APIClient.encodePathComponent(dispatchId))/permit-start"
        let response = try await send("POST", path, body: [String:String](), bearer: try nodeToken())
        try requireSuccess(response, operation: "确认派单启动")
        let reply: Reply = try decode(response, operation: "确认派单启动")
        return reply.allowed
    }

    public func claimNext(
        waitMs: Int = defaultClaimWaitMs,
        availableAgentKinds: [String]? = nil
    ) async throws -> DispatchRequest? {
        struct Body: Encodable {
            let waitMs: Int
            let availableAgentKinds: [String]?
        }
        // The client timeout has to outlast the wait the server was asked for, or
        // every long poll would abort locally just before the server answers:
        // 25s of waiting plus the usual 15s makes 40s.
        let timeout = waitMs > 0 ? TimeInterval(waitMs) / 1000 + APIClient.requestTimeout : APIClient.requestTimeout
        let response = try await send(
            "POST", "/api/v1/node/dispatches/claim-next",
            body: Body(waitMs: waitMs, availableAgentKinds: availableAgentKinds),
            bearer: try nodeToken(),
            timeout: timeout
        )
        if response.status == 204 { return nil }
        try requireSuccess(response, operation: "claim-next")
        let request: DispatchRequest = try decode(response, operation: "claim-next")
        try requireNonEmpty(request.dispatchId, field: "dispatchId", operation: "claim-next")
        try requireNonEmpty(request.repoPath, field: "repoPath", operation: "claim-next")
        try requireNonEmpty(request.agentKind, field: "agentKind", operation: "claim-next")
        try requireNonEmpty(request.mode, field: "mode", operation: "claim-next")
        return request
    }

    public func reportResult(dispatchId: String, report: DispatchReport) async throws {
        let path = "/api/v1/node/dispatches/\(APIClient.encodePathComponent(dispatchId))/result"
        let response = try await send("POST", path, body: report, bearer: try nodeToken())
        // The server answers 204 here; a 200-only check would make every launch
        // look like a failed hand-off and put the loop into a retry spiral.
        try requireSuccess(response, operation: "回报结果")
    }

    public func historyJobs() async throws -> [AgentHistoryJob] {
        struct Reply: Decodable { let jobs: [AgentHistoryJob] }
        let response = try await send("GET", "/api/v1/node/agent-history", body: Optional<String>.none, bearer: try nodeToken())
        if response.status == 404 { return [] }
        try requireSuccess(response, operation: "读取会话历史请求")
        let reply: Reply = try decode(response, operation: "读取会话历史请求")
        return reply.jobs
    }

    public func reportHistory(id: String, result: AgentHistoryResult) async throws {
        let validMessages = result.messages.count <= Self.snapshotMessageCountLimit
            && result.messages.allSatisfy { !$0.text.isEmpty && $0.text.utf16.count <= Self.snapshotMessageTextLimit }
        let bounded = try validMessages && APIClient.encoder.encode(result).count <= 30 * 1024 * 1024 ? result : AgentHistoryResult(error: "too_large")
        let response = try await send("POST", "/api/v1/node/agent-history/\(APIClient.encodePathComponent(id))",
            body: bounded, bearer: try nodeToken(), gzipBody: true)
        try requireSuccess(response, operation: "保存会话历史")
    }

    public func artifactJobs() async throws -> [AgentArtifactJob] {
        struct Reply: Decodable { let jobs: [AgentArtifactJob] }
        let response = try await send("GET", "/api/v1/node/agent-artifacts", body: Optional<String>.none, bearer: try nodeToken())
        if response.status == 404 { return [] }
        try requireSuccess(response, operation: "读取会话产物请求")
        let reply: Reply = try decode(response, operation: "读取会话产物请求")
        return reply.jobs
    }

    public func reportArtifact(id: String, result: AgentArtifactResult) async throws {
        let response = try await send("POST", "/api/v1/node/agent-artifacts/\(APIClient.encodePathComponent(id))",
            body: result, bearer: try nodeToken(), timeout: 120, gzipBody: true)
        try requireSuccess(response, operation: "保存会话产物")
    }

    public func waitForAgentControl(cursor: String?, waitMs: Int) async throws -> NodeControlChange? {
        let query = "?waitMs=\(max(0, min(waitMs, 25000)))" + (cursor.map { "&cursor=\(APIClient.encodePathComponent($0))" } ?? "")
        let response = try await send("GET", "/api/v1/node/control-changes" + query,
            body: Optional<String>.none, bearer: try nodeToken(), timeout: 35)
        if response.status == 404 { strictReservations.withLock { $0 = false }; return nil }
        try requireSuccess(response, operation: "等待节点控制请求")
        let change: NodeControlChange = try decode(response, operation: "等待节点控制请求")
        guard change.protocolVersion == 1 else { throw LaunchError("节点控制协议版本不受支持。") }
        strictReservations.withLock { $0 = change.reservationProtocol == 1 }
        return strictReservations.current ? change : nil
    }

    public func listAgentSessions() async throws -> [NodeAgentSession] {
        try await agentSessions(interruptsOnly: false)
    }

    public func listAgentInterrupts() async throws -> [NodeAgentSession] {
        // Old servers ignore this optional query. Filter their response locally;
        // polling it still remains independent of ordinary history reads.
        try await agentSessions(interruptsOnly: true).filter {
            $0.agentKind == "codex" && $0.managedExecution == nil && $0.command?.kind == "interrupt"
        }
    }

    private func agentSessions(interruptsOnly: Bool) async throws -> [NodeAgentSession] {
        struct Reply: Decodable { let sessions: [NodeAgentSession] }
        let response = try await send(
            "GET", "/api/v1/node/agent-sessions" + (interruptsOnly ? "?interruptsOnly=1" : ""), body: Optional<String>.none, bearer: try nodeToken(),
            extraHeaders: ["X-MissionGo-Chat-Attachments": "1", "X-MissionGo-External-Sessions": "1", "X-MissionGo-External-Settings": "1", "X-MissionGo-External-Attachments": "1", "X-MissionGo-External-Worker": externalWorkerId, "X-MissionGo-External-Auto-Connect": "1"]
        )
        // During a rolling update the Mac can reach a server from before
        // mirrored sessions. Dispatching must keep working until that server is
        // upgraded; a missing optional endpoint simply means there is nothing to sync.
        if response.status == 404 { return [] }
        try requireSuccess(response, operation: "读取 Agent 会话")
        let reply: Reply = try decode(response, operation: "读取 Agent 会话")
        return reply.sessions
    }

    public func downloadAgentSessionAttachment(sessionId: String, attachmentId: String) async throws -> Data {
        let path = "/api/v1/node/agent-sessions/\(APIClient.encodePathComponent(sessionId))/attachments/\(APIClient.encodePathComponent(attachmentId))/content"
        let response = try await send("GET", path, body: Optional<String>.none, bearer: try nodeToken(), timeout: 5 * 60,
            extraHeaders: ["X-MissionGo-External-Worker": externalWorkerId])
        try requireSuccess(response, operation: "下载聊天附件")
        return response.body
    }

    private func confirmReservation(_ response: HTTPResponse, report: AgentSessionReport) throws {
        if strictReservations.current && ((report.commandStatus == "delivering" && response.commandReservationStatus != "delivering")
            || (report.approvalRetryStatus == "delivering" && response.retryReservationStatus != "delivering")) {
            throw APIError.http(operation: "确认投递预约", status: 409, detail: "投递预约未确认，请刷新命令状态。")
        }
    }

    public func reportPerformance(sessionId: String, batch: ConsolePerformanceBatch) async throws {
        let path = "/api/v1/node/agent-sessions/\(APIClient.encodePathComponent(sessionId))/performance"
        let response = try await send("POST", path, body: batch, bearer: try nodeToken(), timeout: 3)
        try requireSuccess(response, operation: "上报性能指标")
    }

    public func reportAgentSession(sessionId: String, report: AgentSessionReport) async throws {
        let path = "/api/v1/node/agent-sessions/\(APIClient.encodePathComponent(sessionId))/snapshot"
        let response = try await send(
            "POST", path, body: try APIClient.uploadableSnapshot(report), bearer: try nodeToken(), gzipBody: true
        )
        try requireSuccess(response, operation: "同步 Agent 会话")
        try confirmReservation(response, report: report)
    }

    public func reportExternalAgentSession(sessionId: String, generation: Int, report: AgentSessionReport) async throws {
        let path = "/api/v1/node/agent-sessions/\(APIClient.encodePathComponent(sessionId))/snapshot"
        let response = try await send("POST", path, body: try APIClient.uploadableSnapshot(report), bearer: try nodeToken(), gzipBody: true,
            extraHeaders: ["X-MissionGo-External-Attachments": "1", "X-MissionGo-External-Generation": String(generation), "X-MissionGo-External-Worker": externalWorkerId])
        try requireSuccess(response, operation: "同步外部 Agent 会话")
        try confirmReservation(response, report: report)
    }

    public func reportAutomaticExternalSession(sessionId: String, generation: Int, nativeSessionRef: String, report: AgentSessionReport) async throws {
        let path = "/api/v1/node/agent-sessions/\(APIClient.encodePathComponent(sessionId))/snapshot"
        let response = try await send("POST", path, body: try APIClient.uploadableSnapshot(report), bearer: try nodeToken(), gzipBody: true,
            extraHeaders: ["X-MissionGo-External-Attachments": "1", "X-MissionGo-External-Generation": String(generation), "X-MissionGo-External-Worker": externalWorkerId,
                "X-MissionGo-External-Auto-Connect": "1", "X-MissionGo-External-Ref": nativeSessionRef])
        if response.status == 409,
           let problem = JSONValues.parse(response.text) as? [String: Any],
           problem["code"] as? String == "external_native_already_bound" {
            throw APIError.externalNativeAlreadyBound
        }
        try requireSuccess(response, operation: "自动连接外部 Agent 会话")
    }

    /// The report as it can go on the wire: no message longer than the server's
    /// per-message limit (oversized entries are reported as gaps, never clipped),
    /// no more messages than it accepts, and — when the
    /// encoded body still exceeds the upload budget — the oldest messages
    /// dropped until it fits. Every host funnels through here, so this one
    /// chokepoint keeps a session of any size syncing (AND-181). Without it a
    /// large session is refused with a 413 or 400 that the sync loop treats as
    /// a generic offline blip, and its transcript silently stops updating.
    static func uploadableSnapshot(
        _ report: AgentSessionReport,
        budget: Int = APIClient.snapshotUploadBudget
    ) throws -> AgentSessionReport {
        var messages = report.messages
            .suffix(APIClient.snapshotMessageCountLimit)
            .compactMap { message -> AgentSessionMessage? in
                guard message.text.utf16.count <= APIClient.snapshotMessageTextLimit else { return nil }
                let text = message.text
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        || !(message.questions?.isEmpty ?? true) else { return nil }
                return AgentSessionMessage(
                    sourceId: message.sourceId,
                    turnId: message.turnId,
                    role: message.role,
                    phase: message.phase,
                    // The server refuses blank text, and one blank message used to
                    // fail the whole snapshot (AND-210). A message that carries
                    // only questions still shows them behind a placeholder line.
                    text: text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? APIClient.questionOnlyMessagePlaceholder
                        : text,
                    occurredAt: message.occurredAt,
                    questions: message.questions,
                    clientMessageId: message.clientMessageId
                )
            }
        var uploadable = report.replacingMessages(messages)
        while messages.count > 1, try APIClient.encoder.encode(uploadable).count > budget {
            // Dropping a quarter at a time keeps a pathologically large session
            // from re-encoding the full body hundreds of times on the way down.
            messages.removeFirst(max(1, messages.count / 4))
            uploadable = report.replacingMessages(messages)
        }
        if uploadable.messages != report.messages {
            // Count/text/body caps must not turn a shortened upload into a
            // false claim that the native conversation is complete.
            uploadable = uploadable.reportingHistoryLimit()
            if let history = report.history {
                uploadable = uploadable.reportingHistory(AgentHistoryMetadata(cursor: history.cursor,
                    complete: false, error: "too_large"))
            }
        }
        return uploadable
    }

    public func me() async throws -> NodeProfile {
        let response = try await send("GET", "/api/v1/node/me", body: Optional<String>.none, bearer: try nodeToken())
        try requireSuccess(response, operation: "读取本机信息")
        return try decode(response, operation: "读取本机信息")
    }

    public func unreadCount() async throws -> Int {
        struct Reply: Decodable { let unread: Int?; let attention: Int? }
        let response = try await send(
            "GET", "/api/v1/node/attention-summary", body: Optional<String>.none, bearer: try nodeToken()
        )
        try requireSuccess(response, operation: "读取未读会话数量")
        let reply: Reply = try decode(response, operation: "读取未读会话数量")
        // An updated app can start before the server rollout. Older servers
        // supply only attention; use it until unread becomes available.
        guard let count = reply.unread ?? reply.attention, count >= 0 else {
            throw APIError.invalidResponse("未读会话数量不能为负数。")
        }
        return count
    }

    public func unreadSessions() async throws -> UnreadSessionsSnapshot {
        let response = try await send(
            "GET", "/api/v1/node/unread-sessions", body: Optional<String>.none, bearer: try nodeToken()
        )
        try requireSuccess(response, operation: "读取未读会话")
        let snapshot: UnreadSessionsSnapshot = try decode(response, operation: "读取未读会话")
        try snapshot.validate()
        return snapshot
    }

    /// Sets this machine's nickname, or clears it with `nil`. The server answers
    /// with the same body as `me()`, so the caller gets the updated profile
    /// without asking again.
    public func updateNickname(_ nickname: String?) async throws -> NodeProfile {
        struct Body: Encodable {
            let nickname: String?

            // Written out so a cleared nickname goes over the wire as an explicit
            // `null`; the synthesized encoder would leave the key out, and the
            // server refuses a body without it as neither a string nor null.
            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(nickname, forKey: .nickname)
            }

            enum CodingKeys: String, CodingKey {
                case nickname
            }
        }
        let response = try await send("PATCH", "/api/v1/node/me", body: Body(nickname: nickname), bearer: try nodeToken())
        try requireSuccess(response, operation: "保存昵称")
        return try decode(response, operation: "保存昵称")
    }

    public func saveRepositoryPath(productId: String, repositoryId: String, path: String?) async throws -> NodeProfile {
        struct Body: Encodable { let repoPath: String? }
        let response = try await send(
            "PUT", "/api/v1/node/products/\(productId)/repository-paths/\(repositoryId)",
            body: Body(repoPath: path), bearer: try nodeToken()
        )
        try requireSuccess(response, operation: "保存仓库映射")
        return try decode(response, operation: "保存仓库映射")
    }

    public func replaceRepos(_ repos: [RepoAssignment]) async throws -> [RepoMapping] {
        struct Body: Encodable {
            let repos: [RepoAssignment]
        }
        struct Reply: Decodable {
            let repos: [RepoMapping]
        }
        let response = try await send("PUT", "/api/v1/node/repos", body: Body(repos: repos), bearer: try nodeToken())
        try requireSuccess(response, operation: "保存仓库映射")
        let reply: Reply = try decode(response, operation: "保存仓库映射")
        return reply.repos
    }

    public func dispatches() async throws -> [DispatchRecord] {
        struct Reply: Decodable {
            let dispatches: [DispatchRecord]
        }
        let response = try await send(
            "GET", "/api/v1/node/dispatches", body: Optional<String>.none, bearer: try nodeToken()
        )
        try requireSuccess(response, operation: "读取派单记录")
        let reply: Reply = try decode(response, operation: "读取派单记录")
        return reply.dispatches
    }

    // MARK: Plumbing

    private func nodeToken() throws -> String {
        guard let token, !token.isEmpty else {
            throw APIError.credentialRevoked(status: 401, code: nil, detail: "本机还没有登录")
        }
        return token
    }

    private func send<Body: Encodable>(
        _ method: String,
        _ path: String,
        body: Body?,
        bearer: String,
        timeout: TimeInterval = APIClient.requestTimeout,
        gzipBody: Bool = false,
        extraHeaders: [String: String] = [:]
    ) async throws -> HTTPResponse {
        guard let url = URL(string: "\(serverUrl)\(path)") else {
            throw APIError.invalidResponse("服务地址不是合法的 URL：\(serverUrl)")
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        for (name, value) in extraHeaders { request.setValue(value, forHTTPHeaderField: name) }
        var plain: Data?
        var compressed: Data?
        if let body {
            plain = try APIClient.encoder.encode(body)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if gzipBody, !uploadCompression.isDisabled,
               let encoded = plain, encoded.count >= Gzip.minimumBodySize,
               let gzipped = Gzip.compress(encoded) {
                compressed = gzipped
            }
            request.httpBody = compressed ?? plain
            if compressed != nil {
                request.setValue("gzip", forHTTPHeaderField: "Content-Encoding")
            }
        }
        var response = try await transport.send(request)
        if response.status == 400, compressed != nil, let plain {
            // A server from before upload gzip (AND-182) parses the compressed
            // bytes as JSON and refuses them. Retry the same body uncompressed
            // and stop compressing uploads to this server for good; the worst
            // case is one extra round trip once per client run.
            uploadCompression.disable()
            request.httpBody = plain
            request.setValue(nil, forHTTPHeaderField: "Content-Encoding")
            response = try await transport.send(request)
        }
        if response.status == 401 || response.status == 403 {
            throw APIError.credentialRevoked(status: response.status, code: HTTPTransport.problemCode(response), detail: HTTPTransport.problemTitle(response))
        }
        return response
    }

    private func requireSuccess(_ response: HTTPResponse, operation: String) throws {
        guard isSuccess(response.status) else {
            throw APIError.http(operation: operation, status: response.status, detail: HTTPTransport.errorDetail(response))
        }
    }

    private func decode<Value: Decodable>(_ response: HTTPResponse, operation: String) throws -> Value {
        do {
            return try JSONDecoder().decode(Value.self, from: response.body)
        } catch {
            throw APIError.invalidResponse("\(operation) 返回了意外的响应体。")
        }
    }

    private func requireNonEmpty(_ value: String, field: String, operation: String) throws {
        if value.isEmpty {
            throw APIError.invalidResponse("\(operation) 的响应缺少字段 \(field)。")
        }
    }

    static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        return encoder
    }()

    /// `encodeURIComponent`: the id arrives over the wire and goes into a path.
    static func encodePathComponent(_ value: String) -> String {
        var allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
        allowed.insert(charactersIn: "-_.!~*'()")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }
}
