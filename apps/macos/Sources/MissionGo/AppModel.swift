import AppKit
import Foundation
import MissionGoNodeCore
import ServiceManagement

/// Everything the menu shows and everything it does. Views read published
/// state and call methods; no view talks to the server, the Keychain or a
/// process directly.
@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()

    enum Phase: Equatable {
        /// Reading this app's credential and resolving known CLI locations.
        case starting
        case signedOut
        case signingIn
        case signedIn(NodeCredential)
    }

    struct RepoNotice: Equatable {
        enum Kind { case warning, error }
        let kind: Kind
        let text: String
    }

    struct LaunchAtLogin: Equatable {
        var enabled = false
        var requiresApproval = false
        var error: String?
    }

    /// Where this Mac is in updating its own client.
    ///
    /// `unavailable` is the answer for a build with no version to compare --
    /// `swift run`, mostly. It is not an error and gets no warning colour: the
    /// menu simply says nothing about updates.
    enum UpdateState: Equatable {
        case unavailable
        case current(String)
        case checking(String)
        case available(AppUpdater.Available)
        case downloading(AppUpdater.Available)
        case installing(AppUpdater.Available)
        case failed(current: String, reason: String)

        /// The running version, once it is known.
        var current: String? {
            switch self {
            case .unavailable: return nil
            case let .current(version), let .checking(version): return version
            case let .available(update), let .downloading(update), let .installing(update):
                return update.current
            case let .failed(current, _): return current
            }
        }

        /// True while an update is being fetched or written: the button has to
        /// stay out of reach, and a timer tick must not restart the check.
        var isBusy: Bool {
            switch self {
            case .downloading, .installing: return true
            case .unavailable, .current, .checking, .available, .failed: return false
            }
        }
    }

    private enum DefaultsKey {
        static let credentialUnavailable = "credentialUnavailable"
        static let pendingLoginCancelled = "pendingLoginCancelled"
        static let serverOverride = "serverURLOverride"
        static let revokedNotice = "lastSessionRevoked"
        /// AND-291: why the last session ended -- "revoked", "replaced", or
        /// "invalid". Anything else used to be reported as a console
        /// revocation, which sent whoever was debugging in the wrong
        /// direction.
        static let credentialEnd = "lastCredentialEnd"
        static let importedPath = "explicitlyImportedCLIPath"
    }

    /// Releases are days apart, and the check costs a request against the
    /// deployment this Mac is already heartbeating to every 30 seconds. Once at
    /// login is what actually catches most of them.
    static let updateCheckInterval: TimeInterval = 6 * 60 * 60
    static let dispatchRefreshInterval: TimeInterval = 30
    static let unreadRefreshInterval: TimeInterval = 60
    /// Opening and closing the menu quickly should not start a process each time.
    static let openRefreshThrottle: TimeInterval = 10

    // MARK: Published state

    @Published private(set) var phase: Phase = .starting
    @Published private(set) var loginError: String?
    @Published private(set) var deviceLogin: PendingDeviceLogin?
    @Published private(set) var loginStatus = "正在准备登录…"
    @Published private(set) var showsRevokedNotice: Bool
    /// AND-291: why the last session ended, when it ended against this
    /// Mac's will -- "revoked" (console), "replaced" (a newer sign-in on this
    /// machine rotated the credential), or "invalid" (anything else). The old
    /// single message claimed a console revocation for all three.
    @Published private(set) var credentialEndReason: String?
    @Published private(set) var serverOverride: String?
    @Published private(set) var connectionMode: ServerConnectionMode = .system
    @Published private(set) var diagnosingConnection = false
    @Published private(set) var connectionDiagnosis: ServerConnection.Diagnosis?
    @Published private(set) var loopState = NodeLoopState()
    @Published private(set) var profile: NodeProfile?
    @Published private(set) var profileError: String?
    @Published private(set) var savingNickname = false
    @Published private(set) var nicknameError: String?
    @Published private(set) var repos: [RepoMapping] = [] {
        didSet {
            candidates = RepoCandidates.mapped(repos)
            candidateSnapshot.update(repos)
        }
    }
    @Published private(set) var repoNotices: [String: RepoNotice] = [:]
    @Published private(set) var savingProductIds: Set<String> = []
    @Published private(set) var candidates: [RepoCandidate] = []
    /// The product list from whichever answer arrived last — the heartbeat every
    /// 30 seconds, or a profile refresh. nil until one of them has answered.
    @Published private var latestProducts: [NodeProfile.Product]?
    @Published private(set) var dispatches: [DispatchRecord] = []
    @Published private(set) var dispatchesError: String?
    @Published private(set) var unreadCount: Int? {
        didSet {
            NSApplication.shared.dockTile.badgeLabel = UnreadBadgeLabel.text(unreadCount)
        }
    }
    @Published private(set) var unreadSessions: [UnreadSessionPreview] = []
    @Published private(set) var unreadError: String?
    @Published private(set) var claude: ClaudeCodeStatus = .checking
    @Published private(set) var codex: CodexStatus = .checking
    @Published private(set) var skillSync: [String: AgentSkillSnapshot] = [:]
    private var skillSyncTracker = AgentSkillSync()
    @Published private(set) var integrationStates: [String: LocalIntegrations.State] = [:]
    @Published private(set) var detectedAgentVersions: [String: String] = [:]
    @Published private(set) var checkingIntegrations: Set<LocalAgent> = []
    @Published private(set) var checkingAllIntegrations = false
    @Published private(set) var importingPath = false
    @Published private(set) var launchAtLogin = LaunchAtLogin()
    /// The client's own version, and whether a newer one is published.
    @Published private(set) var updateState: UpdateState = .unavailable
    @Published private(set) var updateNotice: String?
    @Published private(set) var updateActivity: UpdateActivity?
    private var updateService: any ClientUpdateService = LiveClientUpdateService()
    private var updateTask: Task<Void, Never>?
    private var updateGeneration = 0
    private var installedUpdateBundle: URL?
    @Published private(set) var updateOffer: AppUpdater.Available?
    private var clientUpdateWindow: ClientUpdateWindowController?
    /// This build's version, for the menu to name; nil when run without a bundle.
    let appVersion: String? = AppUpdater.currentVersion()

    // MARK: Private state

    private let store = KeychainCredentialStore()
    private let credentialAccess = AsyncCredentialAccess()
    private var loginGeneration = 0
    @Published private(set) var codexConnection: CodexRecovery.State?
    private var recovery: CodexRecovery?
    private var connectionTask: Task<Void, Never>?
    private let integrations = LocalIntegrations()
    private let candidateSnapshot = MappedRepositorySnapshot()
    private let defaults = UserDefaults.standard
    private let bundleServerUrl = Bundle.main.object(forInfoDictionaryKey: "MissionGoServerURL") as? String
    private var repositoryProfileRevision = 0
    private var environment: ShellEnvironment?
    private var clientEnvironments: [LocalAgent: ShellEnvironment] = [:]
    private let sessionAdapters: [LocalAgent: RefreshingAgentAdapter.SessionCache] = [.claudeCode: .init(), .codex: .init()]
    private var started = false
    #if DEBUG
    private var isPreview = false
    #endif
    private var loginTask: Task<Void, Never>?
    private var loopTask: Task<Void, Never>?
    private var loopStatesTask: Task<Void, Never>?
    /// Bumped whenever a loop is started or stopped, so a stopped loop that is
    /// still winding down (it may finish a long poll first) cannot write into
    /// the state of the session that replaced it.
    private var loopGeneration = 0
    private var lastLoopRepos: [RepoMapping]?
    private var lastSeenLaunchId: String?
    @Published private var acknowledgedLaunchFailureId: String?
    private var updateTimer: Task<Void, Never>?
    private var lastPresentedUpdateVersion: String?
    private var menuTimer: Task<Void, Never>?
    private var lastOpenRefresh: Date?
    private var unreadTask: Task<Void, Never>?
    /// The loop of the current session, kept so the reconnect button can wake
    /// it. `nil` whenever no loop is running.
    private var loop: NodeLoop?

    private init() {
        showsRevokedNotice = UserDefaults.standard.bool(forKey: DefaultsKey.revokedNotice)
        credentialEndReason = UserDefaults.standard.string(forKey: DefaultsKey.credentialEnd)
            ?? (UserDefaults.standard.bool(forKey: DefaultsKey.revokedNotice) ? "revoked" : nil)
        serverOverride = UserDefaults.standard.string(forKey: DefaultsKey.serverOverride)
        connectionMode = ServerConnection.mode()
        refreshIntegrationStates()
    }

    #if DEBUG
    /// Offline login fixture for layout checks; nil previews the signed-out
    /// screen. No network or Keychain I/O.
    init(previewDeviceLogin: PendingDeviceLogin?) {
        isPreview = true
        showsRevokedNotice = false
        serverOverride = previewDeviceLogin?.serverUrl
        phase = previewDeviceLogin == nil ? .signedOut : .signingIn
        deviceLogin = previewDeviceLogin
        loginStatus = "等待浏览器授权…"
    }

    /// A read-only UI fixture. It never starts the node loop, reads credentials,
    /// or refreshes an integration; release builds do not include this path.
    init(previewCredential: NodeCredential, unread: UnreadSessionsSnapshot, agentVersions: [String: String],
         connectionDiagnosis: ServerConnection.Diagnosis? = nil,
         update: AppUpdater.Available? = nil, updateActivity: UpdateActivity? = nil,
         updateService: any ClientUpdateService = LiveClientUpdateService(),
         previewLoopTask: Task<Void, Never>? = nil,
         agentFailures: [LocalAgent: CLIProbeFailure] = [:]) {
        isPreview = true
        showsRevokedNotice = false
        serverOverride = nil
        self.connectionDiagnosis = connectionDiagnosis
        self.updateService = updateService
        self.updateActivity = updateActivity
        self.updateOffer = update
        loopTask = previewLoopTask
        if let update {
            if let updateActivity {
                switch updateActivity.stage {
                case .cancelled: updateState = .available(update)
                case .failed, .restartFailed: updateState = .failed(current: update.current, reason: updateActivity.stage.rawValue)
                default: updateState = updateActivity.stage.canCancel ? .downloading(update) : .installing(update)
                }
            } else { updateState = .available(update) }
        }
        phase = .signedIn(previewCredential)
        unreadCount = unread.totalUnread
        unreadSessions = unread.sessions
        detectedAgentVersions = agentVersions
        loopState.connection = .online
        loopState.expectedSkillVersion = "5.15.0"
        for (agent, version) in agentVersions {
            let state = ["attempt": UUID().uuidString, "version": version]
            if let data = try? JSONSerialization.data(withJSONObject: state),
               let integration = try? JSONDecoder().decode(LocalIntegrations.State.self, from: data) {
                integrationStates[agent] = integration
            }
            skillSync[agent] = AgentSkillSnapshot(localVersion: "5.15.0", expectedVersion: "5.15.0", syncState: "ready")
        }
        for (agent, failure) in agentFailures {
            if agent == .claudeCode { claude = .checkFailed(failure) }
            if agent == .codex { codex = .checkFailed(failure) }
            let command = agent == .claudeCode ? "claude" : "codex"
            let state = ["attempt": UUID().uuidString,
                         "issue": failure.summary + "。" + failure.hint(command: command)]
            if let data = try? JSONSerialization.data(withJSONObject: state),
               let integration = try? JSONDecoder().decode(LocalIntegrations.State.self, from: data) {
                integrationStates[agent.rawValue] = integration
            }
        }
    }
    #endif

    // MARK: Derived

    var credential: NodeCredential? {
        if case let .signedIn(credential) = phase { return credential }
        return nil
    }

    /// The address a new login goes to. Once signed in, the credential's own
    /// address is the one every request uses.
    var loginServerUrl: String? {
        return ServerAddress.effective(bundleValue: bundleServerUrl, override: serverOverride)
    }

    var consoleUrl: String? {
        return credential?.serverUrl ?? loginServerUrl
    }

    var menuBarSymbol: String {
        return MenuBarSymbol.name(signedIn: credential != nil, connection: credential == nil ? nil : loopState.connection)
    }

    var machineName: String {
        return profile?.node.name ?? credential?.name ?? MachineIdentity.defaultName()
    }

    var products: [NodeProfile.Product] {
        return (latestProducts ?? profile?.products ?? []).sorted { $0.keyPrefix < $1.keyPrefix }
    }

    func repoPath(for productId: String) -> String? {
        return repos.first { $0.productId == productId }?.repoPath
    }

    var recentDispatches: [DispatchRecord] {
        return Array(dispatches.prefix(DispatchPresentation.menuLimit))
    }

    /// The most recent launch this Mac attempted was not accepted. The local
    /// report carries the reason even when the server has already rewritten
    /// its dispatch error, so the window can show it without waiting for the
    /// next console refresh.
    var latestLaunchFailure: LocalLaunch? {
        guard let launch = loopState.recentLaunches.first,
              (launch.report.status != .launched || !launch.reported) else { return nil }
        return launch
    }

    /// The status item keeps warning until somebody opens the window. The
    /// dispatch row still carries the reason afterwards.
    var unacknowledgedLaunchFailure: LocalLaunch? {
        guard let launch = latestLaunchFailure,
              launch.dispatchId != acknowledgedLaunchFailureId else { return nil }
        return launch
    }

    // MARK: Lifecycle

    /// Called once at launch, before the menu is ever opened: a Mac that comes
    /// up at login has to go online without anyone clicking the icon.
    func start() {
        #if DEBUG
        guard !isPreview else { return }
        #endif
        guard !started else { return }
        started = true
        // Before any network call: the menu should be able to say which version
        // this is even when the check never gets to run.
        updateState = AppUpdater.currentVersion().map { .current($0) } ?? .unavailable
        refreshLaunchAtLogin()
        Task {
            // Do not run the user's shell profile as a startup side effect.
            let environment: ShellEnvironment
            if let path = defaults.string(forKey: DefaultsKey.importedPath), !path.isEmpty {
                environment = ShellEnvironment(path: path)
            } else {
                environment = ShellEnvironment.resolve()
            }
            self.environment = environment
            for agent in [LocalAgent.claudeCode, .codex] where integrations.state(for: agent)?.version != nil {
                do {
                    clientEnvironments[agent] = try await ClientLaunchSettings.load(agent).resolve(agent: agent, base: environment)
                } catch {
                    let attempt = integrations.begin(agent)
                    integrations.finish(agent, attempt: attempt, version: nil, issue: error.localizedDescription)
                }
            }
            let credential: NodeCredential?
            do {
                if defaults.bool(forKey: DefaultsKey.credentialUnavailable) {
                    credential = nil
                } else {
                    let store = self.store
                    credential = try await credentialAccess.restoreCredential { try store.loadCredential(allowInteraction: $0) }
                }
            } catch {
                credential = nil
                loginError = "未能恢复原有登录：\(error.localizedDescription)。点击登录可重试。"
            }
            if let credential {
                enterSignedIn(credential)
            } else {
                if loginError == nil, !defaults.bool(forKey: DefaultsKey.pendingLoginCancelled) {
                    let store = self.store
                    do {
                        if let pending = try await credentialAccess.run(operation: { try store.loadPendingLogin() }) {
                            if pending.isExpired || pending.serverUrl != loginServerUrl {
                                defaults.set(true, forKey: DefaultsKey.pendingLoginCancelled)
                                try await credentialAccess.run { try store.deletePendingLogin() }
                            } else {
                                phase = .signedOut
                                beginDeviceSignIn(resuming: pending)
                                return
                            }
                        }
                    } catch {
                        loginError = "未能恢复登录：\(error.localizedDescription)"
                    }
                }
                phase = .signedOut
            }
        }
    }

    private func enterSignedIn(_ credential: NodeCredential) {
        phase = .signedIn(credential)
        loginError = nil
        startUnreadUpdates(credential)
        startLoop(credential)
        startUpdateTimer(credential)
        refreshProfile()
        refreshDispatches()
    }

    private func leaveSignedIn(revoked: Bool, reason: String? = nil) {
        cancelUpdate()
        loginGeneration += 1
        loginTask?.cancel()
        loginTask = nil
        let generation = loginGeneration
        unreadTask?.cancel()
        unreadTask = nil
        unreadCount = nil
        unreadSessions = []
        unreadError = nil
        stopLoop()
        for agent in checkingIntegrations { integrations.disable(agent) }
        checkingIntegrations.removeAll()
        refreshIntegrationStates()
        updateTimer?.cancel()
        updateTimer = nil
        // Persist the signed-out intent before a possibly stuck delete. A late
        // completion or a restart must never resurrect this credential.
        defaults.set(true, forKey: DefaultsKey.credentialUnavailable)
        defaults.set(true, forKey: DefaultsKey.pendingLoginCancelled)
        let store = self.store
        let access = credentialAccess
        Task {
            do { try await access.run { try store.deleteCredential(); try store.deletePendingLogin() } }
            catch {
                if generation == loginGeneration { loginError = "已退出登录，但未能清理钥匙串：\(error.localizedDescription)" }
            }
        }
        showsRevokedNotice = revoked
        defaults.set(revoked, forKey: DefaultsKey.revokedNotice)
        // AND-291: keep the specific story with the state it explains.
        let endReason = reason ?? (revoked ? "revoked" : nil)
        credentialEndReason = endReason
        defaults.set(endReason, forKey: DefaultsKey.credentialEnd)
        phase = .signedOut
        loopState = NodeLoopState()
        profile = nil
        profileError = nil
        savingNickname = false
        nicknameError = nil
        repos = []
        repoNotices = [:]
        dispatches = []
        dispatchesError = nil
        claude = .checking
        codex = .checking
        skillSync = [:]
        skillSyncTracker = AgentSkillSync()
        updateNotice = nil
        // The version is a property of this build, not of the session, so it
        // stays; anything in flight does not.
        if !updateState.isBusy {
            updateOffer = nil
            updateActivity = nil
            lastPresentedUpdateVersion = nil
            updateState = AppUpdater.currentVersion().map { .current($0) } ?? .unavailable
        }
    }

    private func handleCredentialRevoked(_ error: Error?) {
        guard credential != nil else { return }
        // AND-291: say what actually happened. A console revocation is a
        // person's decision and the message repeats it; a credential replaced
        // by a newer sign-in on this same machine is routine and only needs a
        // fresh sign-in; everything else stays neutral instead of accusing
        // the console of something nobody did.
        let code: String?
        if case let .credentialRevoked(_, problemCode, _) = error as? APIError { code = problemCode } else { code = nil }
        let reason: String
        switch code {
        case "node_revoked": reason = "revoked"
        case "node_credential_replaced": reason = "replaced"
        default: reason = "invalid"
        }
        leaveSignedIn(revoked: reason == "revoked", reason: reason)
    }

    /// Any API failure goes through here: a refused credential ends the session,
    /// everything else is only a message.
    private func isRevoked(_ error: Error) -> Bool {
        if let apiError = error as? APIError, case .credentialRevoked = apiError {
            handleCredentialRevoked(apiError)
            return true
        }
        return false
    }

    private func startUnreadUpdates(_ credential: NodeCredential) {
        unreadTask?.cancel()
        unreadCount = nil
        unreadSessions = []
        unreadError = nil
        unreadTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.loadUnreadSessions(credential)
                try? await Task.sleep(nanoseconds: UInt64(Self.unreadRefreshInterval * 1_000_000_000))
            }
        }
    }

    func refreshUnreadSessions() {
        guard let credential else { return }
        Task { await loadUnreadSessions(credential) }
    }

    private func loadUnreadSessions(_ credential: NodeCredential) async {
        do {
            let snapshot = try await APIClient(
                serverUrl: credential.serverUrl, token: credential.token
            ).unreadSessions()
            guard !Task.isCancelled, self.credential == credential else { return }
            unreadSessions = snapshot.sessions
            unreadCount = snapshot.totalUnread
            unreadError = nil
        } catch {
            guard !Task.isCancelled, self.credential == credential else { return }
            unreadSessions = []
            unreadCount = nil
            unreadError = error.localizedDescription
            _ = isRevoked(error)
        }
    }

    // MARK: Node loop

    private func refreshingAdapter(_ agent: LocalAgent, base: ShellEnvironment, serverUrl: String) -> RefreshingAgentAdapter {
        let settings = ClientLaunchSettings.load(agent)
        // Session adapters retain their original workspace and approval channel across loop restarts.
        let recovery: @Sendable () async -> CodexRecovery? = { [weak self] in
            guard settings == ClientLaunchSettings.load(.codex) else { return nil }
            return await self?.recovery
        }
        let initial = clientEnvironments[agent] ?? base
        let access = integrations
        let make: @Sendable (ShellEnvironment, String?) -> any AgentAdapter = { environment, cwd in
            let runner = Commands.runner(environment: environment, directory: cwd ?? Paths.homeDirectory())
            if agent == .claudeCode { return SessionLauncher(environment: environment, run: runner) }
            return CodexLauncher(environment: environment, serverUrl: serverUrl, run: runner, recovery: recovery, stopJournal: .application)
        }
        return RefreshingAgentAdapter(base: make(initial, nil), sessions: sessionAdapters[agent] ?? .init()) { cwd in
            guard let attempt = access.state(for: agent)?.attempt else { throw LaunchError("客户端集成已停用。") }
            let resolved = try await settings.resolve(agent: agent, base: base, cwd: cwd)
            guard access.isCurrent(agent, attempt: attempt) else { throw LaunchError("客户端配置已变更或集成已停用，请重新检查。") }
            return make(resolved, cwd)
        }
    }

    func applyLaunchSettings(_ agent: LocalAgent, settings: ClientLaunchSettings) {
        guard checkingIntegrations.isEmpty else { return }
        let previous = ClientLaunchSettings.load(agent)
        if settings.automaticShell && (!previous.automaticShell || previous.setupScript != settings.setupScript) {
            let alert = NSAlert()
            alert.messageText = "允许自动复用终端环境？"
            alert.informativeText = "将为此客户端运行交互式登录 Shell（包括 .zshrc、.zprofile）及你指定的环境脚本。授权后启动、重新检查和派单会按需读取，心跳复用结果。Shell 配置中的自定义命令可能触发系统权限请求。仅保存授权及文件路径，认证值仅在内存中传给客户端。可随时关闭。"
            alert.addButton(withTitle: "允许")
            alert.addButton(withTitle: "取消")
            guard alert.runModal() == .alertFirstButtonReturn else { return }
        }
        settings.save(agent)
        clientEnvironments.removeValue(forKey: agent)
        // Pause before changing runtime configuration. A queued launch cannot
        // use the previous adapter while the explicit check is in progress.
        if integrations.state(for: agent) != nil { _ = integrations.begin(agent) }
        _ = checkIntegration(agent)
    }

    private func startLoop(_ credential: NodeCredential) {
        guard updateActivity?.stage != .waiting, updateActivity?.stage != .relaunching else { return }
        stopLoop()
        guard let environment else { return }
        loopGeneration += 1
        let generation = loopGeneration
        lastLoopRepos = nil
        latestProducts = nil
        lastSeenLaunchId = nil
        loopState = NodeLoopState()
        let skillTracker = AgentSkillSync()
        skillSyncTracker = skillTracker
        skillSync = [:]

        // A loop runs once; every login gets a fresh one.
        var timing = NodeLoop.Timing()
        // The consented adapters only read cached metadata. Do not cache it
        // again in the loop, otherwise disabling stays advertised for minutes.
        timing.agentDetectTTL = 0
        let snapshot = candidateSnapshot
        let access = integrations
        let codexEnvironment = clientEnvironments[.codex] ?? environment
        let codexHome = CodexLocation(environment: codexEnvironment).codexHome
        let recovery = CodexRecovery(access: access, api: APIClient(serverUrl: credential.serverUrl, token: credential.token))
        self.recovery = recovery
        connectionTask = Task { [weak self] in
            while !Task.isCancelled {
                guard self?.loopGeneration == generation else { return }
                if self?.loopState.lastHeartbeatAt == nil {
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    continue
                }
                let state = await recovery.check(environment: codexEnvironment)
                guard self?.loopGeneration == generation else { return }
                self?.codexConnection = state
                try? await Task.sleep(nanoseconds: state == .recovering || state == .checking ? 1_000_000_000 : 10_000_000_000)
            }
        }
        let claudeConfigDirectory = clientEnvironments[.claudeCode]?.environment["CLAUDE_CONFIG_DIR"]
        let loop = NodeLoop(
            api: APIClient(serverUrl: credential.serverUrl, token: credential.token),
            managedExecutionEnabled: ProcessInfo.processInfo.environment["MISSIONGO_MANAGED_EXECUTION"] == "1",
            adapters: [
                ConsentedAgentAdapter(agent: .claudeCode, base: refreshingAdapter(.claudeCode, base: environment, serverUrl: credential.serverUrl), access: integrations),
                ConsentedAgentAdapter(agent: .codex, base: refreshingAdapter(.codex, base: environment, serverUrl: credential.serverUrl), access: integrations),
                ConsentedAgentAdapter(agent: .openCode, base: OpenCodeLauncher(stopJournal: .application), access: integrations),
            ],
            fallbackNodeName: credential.name,
            detectRepoCandidates: { snapshot.candidates },
            timing: timing,
            skillReadiness: { agentKind, expectedVersion in
                guard let agent = LocalAgent(rawValue: agentKind),
                      let consent = access.state(for: agent), consent.version != nil else {
                    return AgentSkillSnapshot(expectedVersion: expectedVersion, syncState: "missing")
                }
                // A foreground retry owns its result until it finishes.
                if let current = skillTracker.snapshots[agentKind], current.syncState == "syncing" {
                    return current
                }
                let targets = SkillSync.targets(
                    for: agent, home: Paths.homeDirectory(), codexHome: codexHome, claudeConfigDirectory: claudeConfigDirectory
                )
                let localVersion = SkillSync.localVersion(at: targets.first ?? "")
                let attempt = skillTracker.begin(
                    agentKind, localVersion: localVersion, expectedVersion: expectedVersion
                )
                let result: AgentSkillSnapshot
                if let expectedVersion {
                    result = await SkillSync.check(
                        serverUrl: credential.serverUrl, targets: targets, expectedVersion: expectedVersion,
                        shouldApply: {
                            access.isCurrent(agent, attempt: consent.attempt)
                                && skillTracker.isCurrent(agentKind, attempt: attempt)
                        }
                    )
                } else {
                    result = AgentSkillSnapshot(localVersion: localVersion, syncState: "unknown")
                }
                guard access.isCurrent(agent, attempt: consent.attempt) else {
                    return skillTracker.finish(
                        agentKind, attempt: attempt,
                        snapshot: AgentSkillSnapshot(expectedVersion: expectedVersion, syncState: "missing")
                    )
                }
                return skillTracker.finish(agentKind, attempt: attempt, snapshot: result)
            }
        )
        loopStatesTask = Task { [weak self] in
            for await state in loop.states {
                guard let self, self.loopGeneration == generation else { return }
                self.apply(state)
            }
        }
        loopTask = Task { [weak self] in
            do {
                try await loop.run()
            } catch {
                guard let self, self.loopGeneration == generation else { return }
                _ = self.isRevoked(error)
            }
        }
        self.loop = loop
    }

    /// Cancelling ends the loop's sleeps at once; a claim or launch already
    /// under way finishes in the background and is ignored here. Sessions it
    /// started are never touched.
    private func stopLoop() {
        recovery?.invalidate()
        connectionTask?.cancel()
        codexConnection = nil
        loopGeneration += 1
        skillSyncTracker.invalidateAll()
        loop = nil
        loopTask?.cancel()
        loopTask = nil
        loopStatesTask?.cancel()
        loopStatesTask = nil
    }

    /// The reconnect button (AND-177): retry everything the menu shows a
    /// failure for now, rather than waiting out each refresh interval. The
    /// connection pool is replaced without restarting the loop or forgetting
    /// pending reply acknowledgements. In-flight requests drain normally.
    func reconnect() {
        guard credential != nil else { return }
        ServerConnection.reconnect()
        loop?.retryNow()
        refreshProfile()
        refreshDispatches()
        refreshUnreadSessions()
        checkForUpdates()
    }

    var canChangeConnectionMode: Bool {
        phase != .starting && phase != .signingIn && !updateState.isBusy && !diagnosingConnection
    }

    func setConnectionMode(_ mode: ServerConnectionMode) {
        guard canChangeConnectionMode, mode != connectionMode else { return }
        connectionMode = mode
        #if DEBUG
        if isPreview { return }
        #endif
        ServerConnection.setMode(mode, defaults: defaults)
        loginError = nil
        reconnect()
    }

    func diagnoseConnection() {
        guard let server = consoleUrl, !diagnosingConnection else { return }
        #if DEBUG
        if isPreview { return }
        #endif
        diagnosingConnection = true
        connectionDiagnosis = nil
        Task {
            let diagnosis = await ServerConnection.diagnose(serverUrl: server)
            diagnosingConnection = false
            guard consoleUrl == server else { return }
            connectionDiagnosis = diagnosis
        }
    }

    private func apply(_ state: NodeLoopState) {
        refreshIntegrationStates()
        loopState = state
        recovery?.observeNode(state)
        refreshSkillStates()
        // The heartbeat carries the mapping, so a change made in the console
        // shows up here within one beat. Only a changed snapshot is applied, so
        // an unchanged one cannot overwrite a save made from the menu since.
        if state.lastHeartbeatAt != nil, state.repos != lastLoopRepos {
            lastLoopRepos = state.repos
            repos = state.repos
        }
        // The same beat carries the product list, so a product created in the
        // console appears in the repository menu without waiting for the menu to
        // be opened. A server too old to send it leaves this nil and the list
        // stands as it was.
        if let products = state.products, products != latestProducts {
            latestProducts = products
        }
        if let launch = state.recentLaunches.first, launch.dispatchId != lastSeenLaunchId {
            lastSeenLaunchId = launch.dispatchId
            refreshDispatches()
        }
    }

    // MARK: Login

    func setServerOverride(_ input: String) -> String? {
        switch ServerAddress.validate(input) {
        case let .success(origin):
            serverOverride = origin
            connectionDiagnosis = nil
            defaults.set(origin, forKey: DefaultsKey.serverOverride)
            loginError = nil
            return nil
        case let .failure(error):
            return error.localizedDescription
        }
    }

    func clearServerOverride() {
        serverOverride = nil
        defaults.removeObject(forKey: DefaultsKey.serverOverride)
        connectionDiagnosis = nil
    }

    var hasBundledServer: Bool {
        return ServerAddress.effective(bundleValue: bundleServerUrl, override: nil) != nil
    }

    func signIn() {
        guard phase == .signedOut, loginServerUrl != nil else { return }
        beginDeviceSignIn(resuming: nil)
    }

    private func beginDeviceSignIn(resuming initial: PendingDeviceLogin?) {
        guard let serverUrl = loginServerUrl else { return }
        loginGeneration += 1
        let generation = loginGeneration
        loginTask?.cancel()
        loginError = nil
        loginStatus = "正在准备登录…"
        phase = .signingIn
        deviceLogin = nil
        let store = self.store
        let access = credentialAccess
        loginTask = Task {
            do {
                // A click can recover an existing credential after a startup
                // authorization was dismissed. Honor a previous sign-out.
                if initial == nil, !defaults.bool(forKey: DefaultsKey.credentialUnavailable) {
                    loginStatus = "正在恢复原有登录…"
                    let saved = try await access.run(timeout: 60) { try store.loadCredential() }
                    try Task.checkCancellation()
                    guard generation == loginGeneration else { return }
                    if let saved, saved.serverUrl == serverUrl {
                        loginTask = nil
                        enterSignedIn(saved)
                        return
                    }
                    loginStatus = "正在准备登录…"
                }
                let installationId = try await access.run { try store.installationId() }
                let login = DeviceLogin(serverUrl: serverUrl)
                var pending = initial
                if pending == nil, !defaults.bool(forKey: DefaultsKey.pendingLoginCancelled) {
                    pending = try await access.run { try store.loadPendingLogin(allowInteraction: true) }
                }
                if let candidate = pending, candidate.isExpired || candidate.serverUrl != serverUrl {
                    pending = nil
                }
                if pending == nil {
                    // Finish deleting any cancelled/expired request before storing
                    // its replacement. Keychain operations never overlap.
                    try await access.run { try store.deletePendingLogin() }
                    let started = try await login.begin()
                    try Task.checkCancellation()
                    try await access.run { try store.savePendingLogin(started) }
                    pending = started
                }
                try Task.checkCancellation()
                guard generation == loginGeneration else { return }
                defaults.set(false, forKey: DefaultsKey.pendingLoginCancelled)
                let current = pending!
                if current.accessToken == nil {
                    deviceLogin = current
                    loginStatus = "等待浏览器授权…"
                    reopenDeviceLogin()
                }
                let credential = try await login.complete(current, installationId: installationId,
                    name: MachineIdentity.defaultName(), hostname: MachineIdentity.hostname(), checkpoint: { pending in
                        try Task.checkCancellation()
                        try await access.run { try store.savePendingLogin(pending) }
                    }, status: { [weak self] message in
                        await self?.updateLoginStatus(message, generation: generation)
                    })
                try Task.checkCancellation()
                guard generation == loginGeneration else { return }
                // Suppress auto-login after a timed-out or cancelled save, even if
                // Security.framework writes the value after our deadline.
                defaults.set(true, forKey: DefaultsKey.credentialUnavailable)
                try await access.run { try store.saveCredential(credential) }
                try Task.checkCancellation()
                guard generation == loginGeneration else { return }
                defaults.set(false, forKey: DefaultsKey.credentialUnavailable)
                defaults.set(true, forKey: DefaultsKey.pendingLoginCancelled)
                showsRevokedNotice = false
                defaults.set(false, forKey: DefaultsKey.revokedNotice)
                credentialEndReason = nil
                defaults.removeObject(forKey: DefaultsKey.credentialEnd)
                deviceLogin = nil
                enterSignedIn(credential)
                // Best effort cleanup cannot turn a successful login into failure.
                do { try await access.run { try store.deletePendingLogin() } }
                catch {
                    if generation == loginGeneration { loginError = "已登录，但未能清理临时授权：\(error.localizedDescription)" }
                }
            } catch is CancellationError {
                if generation == loginGeneration, phase == .signingIn { phase = .signedOut }
            } catch {
                if generation == loginGeneration, phase == .signingIn {
                    phase = .signedOut
                    loginError = error.localizedDescription
                    deviceLogin = nil
                    // Terminal protocol failures need a new request. Network
                    // and Keychain failures keep the checkpoint for retry.
                    if error is OAuthLoginError {
                        defaults.set(true, forKey: DefaultsKey.pendingLoginCancelled)
                    } else if let apiError = error as? APIError,
                              case let .http(_, status, _) = apiError, status == 401 || status == 403 {
                        defaults.set(true, forKey: DefaultsKey.pendingLoginCancelled)
                    }
                }
            }
            if generation == loginGeneration { loginTask = nil }
        }
    }

    private func updateLoginStatus(_ message: String, generation: Int) {
        guard generation == loginGeneration else { return }
        loginStatus = message
    }

    func reopenDeviceLogin() {
        guard let pending = deviceLogin else { return }
        loginError = nil
        if !NSWorkspace.shared.open(pending.verificationUriComplete) {
            loginError = "无法打开默认浏览器。请在任意浏览器打开验证网址并输入验证码。"
        }
    }

    func cancelSignIn() {
        loginGeneration += 1
        loginTask?.cancel()
        loginTask = nil
        deviceLogin = nil
        defaults.set(true, forKey: DefaultsKey.pendingLoginCancelled)
        if phase == .signingIn { phase = .signedOut }
        // The durable cancelled flag prevents a late checkpoint being resumed.
        let store = self.store
        let access = credentialAccess
        Task { try? await access.run { try store.deletePendingLogin() } }
    }

    func confirmSignOut() {
        let alert = NSAlert()
        alert.messageText = "退出登录？"
        alert.informativeText = "这台 Mac 将不再接收派单，已经启动的会话不受影响。重新登录后，仓库映射和派单记录都还在。"
        alert.addButton(withTitle: "退出登录")
        alert.addButton(withTitle: "取消")
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn {
            leaveSignedIn(revoked: false)
        }
    }

    // MARK: Menu open / close

    func menuDidOpen() {
        #if DEBUG
        guard !isPreview else { return }
        #endif
        refreshLaunchAtLogin()
        guard credential != nil else { return }
        if let launch = latestLaunchFailure {
            acknowledgedLaunchFailureId = launch.dispatchId
        }
        refreshUnreadSessions()
        let now = Date()
        if let last = lastOpenRefresh, now.timeIntervalSince(last) < AppModel.openRefreshThrottle {
            startMenuTimer()
            return
        }
        lastOpenRefresh = now
        refreshIntegrationStates()
        refreshProfile()
        refreshDispatches()
        startMenuTimer()
    }

    func menuDidClose() {
        menuTimer?.cancel()
        menuTimer = nil
    }

    private func startMenuTimer() {
        menuTimer?.cancel()
        menuTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(AppModel.dispatchRefreshInterval * 1_000_000_000))
                guard !Task.isCancelled, let self else { return }
                self.refreshDispatches()
            }
        }
    }

    // MARK: Refreshing

    private func refreshIntegrationStates() {
        integrationStates = Dictionary(uniqueKeysWithValues: LocalAgent.allCases.compactMap { agent in
            integrations.state(for: agent).map { (agent.rawValue, $0) }
        })
    }

    /// Optional compatibility path for nvm/custom installations. Reading PATH
    /// by launching a login shell runs its profile, so never do this implicitly.
    func importShellPath() {
        guard !importingPath, checkingIntegrations.isEmpty else { return }
        let alert = NSAlert()
        alert.messageText = "从登录 Shell 导入命令路径？"
        alert.informativeText = "这会运行一次 zsh 登录配置（例如 .zprofile）；其中的自定义命令可能触发系统权限请求。只保存得到的 PATH，以后启动不会再次执行配置。仅在使用自定义 CLI 安装位置时需要。"
        alert.addButton(withTitle: "导入一次")
        alert.addButton(withTitle: "取消")
        NSApp.activate(ignoringOtherApps: true)
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        importingPath = true
        Task {
            defer { importingPath = false }
            let environment = await Task.detached { ShellEnvironment.resolve(loadLoginShell: true) }.value
            self.environment = environment
            defaults.set(environment.path, forKey: DefaultsKey.importedPath)
            if let credential { startLoop(credential) }
        }
    }

    func disableIntegration(_ agent: LocalAgent) {
        integrations.disable(agent)
        detectedAgentVersions.removeValue(forKey: agent.rawValue)
        skillSyncTracker.remove(agent.rawValue)
        refreshSkillStates()
        refreshIntegrationStates()
    }

    /// The only path that checks client login or enables an integration. A
    /// heartbeat may later refresh the Skill for enabled clients, but it never
    /// invokes this permission/login flow. Each client is independent.
    func checkAllIntegrations() {
        guard !checkingAllIntegrations, checkingIntegrations.isEmpty else { return }
        let enabled = LocalAgent.allCases.filter { integrations.state(for: $0) != nil }
        guard !enabled.isEmpty else { return }
        checkingAllIntegrations = true
        Task {
            defer { checkingAllIntegrations = false }
            for agent in enabled {
                if let check = checkIntegration(agent) { await check.value }
            }
        }
    }

    @discardableResult
    func checkIntegration(_ agent: LocalAgent) -> Task<Void, Never>? {
        guard let credential, let environment, checkingIntegrations.isEmpty, !importingPath else { return nil }
        if integrations.state(for: agent) == nil {
            let alert = NSAlert()
            if agent == .claudeCode {
                alert.messageText = "先为 MissionGo 授予完全磁盘访问权限"
                alert.informativeText = "这台无人值守执行机会由 Claude Code 访问映射仓库及任务明确要求的文件。请在「隐私与安全性 → 完全磁盘访问权限」中允许 MissionGo，再回来继续启用。该权限范围很大；ad-hoc 签名的更新仍可能要求重新授权。MissionGo 不会扫描历史项目。"
                alert.addButton(withTitle: "打开系统设置")
                alert.addButton(withTitle: "我已授权，继续")
                alert.addButton(withTitle: "取消")
            } else {
                alert.messageText = "启用 \(agent.title) 集成？"
                alert.informativeText = "将检查该客户端的安装和登录状态，并向它的 missiongo Skill 目录写入规则。收到派单后才访问映射的仓库，不会扫描历史项目。拒绝或失败后会暂停，只有点击重新检查才重试。"
                alert.addButton(withTitle: "启用并检查")
                alert.addButton(withTitle: "取消")
            }
            NSApp.activate(ignoringOtherApps: true)
            let response = alert.runModal()
            if agent == .claudeCode, response == .alertFirstButtonReturn {
                openFullDiskAccessSettings()
                return nil
            }
            let proceed: NSApplication.ModalResponse = agent == .claudeCode
                ? .alertSecondButtonReturn
                : .alertFirstButtonReturn
            guard response == proceed else { return nil }
        }
        let access = integrations
        let attempt = access.begin(agent)
        let skillTracker = skillSyncTracker
        skillTracker.remove(agent.rawValue)
        refreshSkillStates()
        checkingIntegrations.insert(agent)
        refreshIntegrationStates()
        return Task {
            defer {
                checkingIntegrations.remove(agent)
                refreshIntegrationStates()
            }
            let resolved: ShellEnvironment
            do {
                resolved = agent == .openCode ? environment : try await ClientLaunchSettings.load(agent).resolve(agent: agent, base: environment)
            } catch {
                access.finish(agent, attempt: attempt, version: nil, issue: error.localizedDescription)
                return
            }
            guard access.isCurrent(agent, attempt: attempt) else { return }
            clientEnvironments[agent] = resolved
            let environment = resolved
            let runner = Commands.runner(environment: environment, directory: Paths.homeDirectory())
            let run: CommandRunner = { file, args in
                guard access.isCurrent(agent, attempt: attempt) else {
                    return CommandResult(code: -1, stdout: "", stderr: "集成已停用")
                }
                return await runner(file, args)
            }
            let version: String
            let issue: String?
            switch agent {
            case .claudeCode:
                var status = await ClaudeCodeStatus.check(run: run, environment: environment.environment)
                if case .notLoggedIn = status {
                    for repo in repos where Paths.isDirectory(repo.repoPath) {
                        guard access.isCurrent(agent, attempt: attempt) else { return }
                        let projectRun = Commands.runner(environment: environment, directory: repo.repoPath)
                        let projectStatus = await ClaudeCodeStatus.check(run: projectRun, environment: environment.environment, repoPath: repo.repoPath)
                        if projectStatus.isReady { status = projectStatus; break }
                    }
                }
                guard access.isCurrent(agent, attempt: attempt) else { return }
                claude = status
                if case let .ready(value) = status { version = value; issue = nil }
                else { version = ""; issue = status.summary + "。" + (status.fixHint ?? "") }
            case .codex:
                var status = await CodexStatus.check(environment: environment, location: CodexLocation(environment: environment), run: run)
                switch status {
                case .notLoggedIn, .mcpMissing, .mcpNotLoggedIn:
                    for repo in repos where Paths.isDirectory(repo.repoPath) {
                        guard access.isCurrent(agent, attempt: attempt) else { return }
                        let projectRun = Commands.runner(environment: environment, directory: repo.repoPath)
                        let projectStatus = await CodexStatus.check(environment: environment, location: CodexLocation(environment: environment), run: projectRun, repoPath: repo.repoPath)
                        if projectStatus.isReady { status = projectStatus; break }
                    }
                default: break
                }
                guard access.isCurrent(agent, attempt: attempt) else { return }
                codex = status
                switch status {
                case let .ready(value), let .readyWithNotice(value, _): version = value; issue = nil
                default: version = ""; issue = status.summary + "。" + (status.fixHint ?? "")
                }
            case .openCode:
                do {
                    let control = OpenCodeHTTPControl()
                    let found = try await control.health()
                    let mcp = try await control.missionGoMcpStatus()
                    guard access.isCurrent(agent, attempt: attempt) else { return }
                    version = found
                    // AND-306: pair the service's verdict with what this
                    // machine can read of the token, so the advice names the
                    // actual problem instead of a generic re-login.
                    let localToken = McpAuthorizationHealth.openCodeToken()
                    let localSnapshot = McpAuthorizationHealth.report(token: localToken)
                    let localRead: OpenCodeProtocol.LocalAuthorizationRead
                    if let localToken {
                        localRead = localSnapshot?.state == "invalid" ? .dead : .alive
                    } else {
                        localRead = .absent
                    }
                    issue = OpenCodeProtocol.integrationIssue(for: mcp, localRead: localRead)
                } catch {
                    version = ""
                    issue = error.localizedDescription
                }
            }
            detectedAgentVersions[agent.rawValue] = version.isEmpty ? nil : version
            if let issue {
                access.finish(agent, attempt: attempt, version: nil, issue: issue)
                return
            }
            let targets = SkillSync.targets(
                for: agent, home: Paths.homeDirectory(),
                codexHome: CodexLocation(environment: environment).codexHome,
                claudeConfigDirectory: environment.environment["CLAUDE_CONFIG_DIR"]
            )
            let syncAttempt = skillTracker.begin(
                agent.rawValue, localVersion: SkillSync.localVersion(at: targets.first ?? ""),
                expectedVersion: loopState.expectedSkillVersion
            )
            refreshSkillStates()
            let result = await SkillSync.check(
                serverUrl: credential.serverUrl, targets: targets,
                expectedVersion: loopState.expectedSkillVersion,
                shouldApply: {
                    access.isCurrent(agent, attempt: attempt)
                        && skillTracker.isCurrent(agent.rawValue, attempt: syncAttempt)
                }
            )
            guard access.isCurrent(agent, attempt: attempt), self.credential == credential,
                  self.skillSyncTracker === skillTracker else {
                skillTracker.finish(agent.rawValue, attempt: syncAttempt, snapshot: AgentSkillSnapshot(syncState: "missing"))
                return
            }
            skillTracker.finish(agent.rawValue, attempt: syncAttempt, snapshot: result)
            refreshSkillStates()
            access.finish(agent, attempt: attempt, version: result.syncState == "ready" ? version : nil,
                          issue: result.reason)
            if result.syncState == "ready", agent != .openCode { startLoop(credential) }
        }
    }

    private func refreshSkillStates() {
        skillSync = skillSyncTracker.snapshots.filter { key, _ in
            LocalAgent(rawValue: key).flatMap { integrations.state(for: $0) } != nil
        }
    }

    /// Retry just the Skill for an enabled client; paused integrations retain
    /// the explicit foreground login/permission check.
    func retrySkill(_ agent: LocalAgent) {
        guard let credential, let environment, checkingIntegrations.isEmpty,
              skillSync[agent.rawValue]?.syncState != "syncing" else { return }
        guard let consent = integrations.state(for: agent), consent.version != nil else {
            checkIntegration(agent)
            return
        }
        let tracker = skillSyncTracker
        let resolved = clientEnvironments[agent] ?? environment
        let targets = SkillSync.targets(
            for: agent, home: Paths.homeDirectory(),
            codexHome: CodexLocation(environment: resolved).codexHome,
            claudeConfigDirectory: resolved.environment["CLAUDE_CONFIG_DIR"]
        )
        let attempt = tracker.begin(
            agent.rawValue, localVersion: SkillSync.localVersion(at: targets.first ?? ""),
            expectedVersion: loopState.expectedSkillVersion
        )
        refreshSkillStates()
        let access = integrations
        let expected = loopState.expectedSkillVersion
        Task {
            let result = await SkillSync.check(
                serverUrl: credential.serverUrl, targets: targets, expectedVersion: expected,
                shouldApply: {
                    access.isCurrent(agent, attempt: consent.attempt)
                        && tracker.isCurrent(agent.rawValue, attempt: attempt)
                }
            )
            guard self.credential == credential, self.skillSyncTracker === tracker,
                  access.isCurrent(agent, attempt: consent.attempt) else {
                tracker.finish(agent.rawValue, attempt: attempt, snapshot: AgentSkillSnapshot(syncState: "missing"))
                refreshSkillStates()
                return
            }
            tracker.finish(agent.rawValue, attempt: attempt, snapshot: result)
            refreshSkillStates()
            loop?.retryNow()
        }
    }

    func openFullDiskAccessSettings() {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles") else { return }
        NSWorkspace.shared.open(url)
    }

    private func startUpdateTimer(_ credential: NodeCredential) {
        updateTimer?.cancel()
        updateTimer = Task { [weak self] in
            while !Task.isCancelled {
                await self?.checkForUpdate(credential)
                try? await Task.sleep(nanoseconds: UInt64(AppModel.updateCheckInterval * 1_000_000_000))
            }
        }
    }

    /// Asks the server this Mac is signed in to whether a newer client is
    /// published. Shown, never fatal: a machine that cannot reach the manifest
    /// keeps taking dispatches on the build it has.
    func checkForUpdates() {
        guard let credential else { return }
        Task { await checkForUpdate(credential, manual: true) }
    }

    func showAvailableUpdate() {
        guard case let .available(update) = updateState else { return }
        presentUpdate(update, force: true)
    }

    private func checkForUpdate(_ credential: NodeCredential, manual: Bool = false) async {
        guard let current = AppUpdater.currentVersion() else {
            updateState = .unavailable
            return
        }
        // A download or an install already under way owns this state.
        guard !updateState.isBusy else { return }
        updateNotice = nil
        updateActivity = nil
        updateState = .checking(current)
        do {
            let found = try await AppUpdater.check(serverUrl: credential.serverUrl, currentVersion: current)
            guard self.credential == credential, !updateState.isBusy else { return }
            applyCheckedUpdate(found, current: current, manual: manual)
        } catch {
            guard self.credential == credential, !updateState.isBusy else { return }
            updateState = .failed(current: current, reason: error.localizedDescription)
        }
    }

    /// Synchronize persistent window data independently from automatic presentation.
    func applyCheckedUpdate(_ found: AppUpdater.Available?, current: String, manual: Bool) {
        if let found {
            updateState = .available(found)
            presentUpdate(found, force: manual)
        } else {
            updateOffer = nil
            lastPresentedUpdateVersion = nil
            updateState = .current(current)
            if manual { updateNotice = "当前已是最新版（\(current)）。" }
        }
    }

    /// Called from the menu. Downloading is automatic; this part is not, because
    /// it ends with the app quitting and coming back.
    func installUpdate() {
        guard case let .available(update) = updateState, let credential, updateTask == nil else { return }
        updateGeneration += 1
        let generation = updateGeneration
        updateNotice = nil
        updateActivity = UpdateActivity(version: update.version, size: update.manifest.size)
        updateState = .downloading(update)
        updateTask = Task {
            defer { if updateGeneration == generation { updateTask = nil } }
            do {
                guard let latest = try await updateService.check(
                    serverUrl: credential.serverUrl, currentVersion: update.current
                ) else {
                    try Task.checkCancellation()
                    guard updateGeneration == generation else { return }
                    updateState = .current(update.current)
                    updateOffer = nil
                    updateActivity = nil
                    updateNotice = "更新信息已变化，请重新检查。"
                    return
                }
                try Task.checkCancellation()
                guard updateGeneration == generation else { return }
                guard latest.manifest == update.manifest else {
                    updateState = .available(latest)
                    updateActivity = nil
                    updateTask = nil
                    presentUpdate(latest, force: true)
                    return
                }
                updateActivity?.move(to: .downloading)
                let zip = try await updateService.download(
                    latest.manifest, serverUrl: credential.serverUrl,
                    progress: { [weak self] received, total, elapsed in
                        Task { @MainActor in
                            guard let self, self.updateGeneration == generation else { return }
                            self.updateActivity?.downloadProgress(received: received, total: total, elapsed: elapsed)
                        }
                    },
                    stage: { [weak self] stage in
                        await self?.setUpdateStage(stage, generation: generation)
                    },
                    metrics: { [weak self] text in
                        Task { @MainActor in
                            guard let self, self.updateGeneration == generation else { return }
                            self.updateActivity?.record(text)
                        }
                    }
                )
                try Task.checkCancellation()
                guard updateGeneration == generation, self.credential == credential else { return }
                // Cancellation ends here: never interrupt a bundle replacement.
                updateState = .installing(latest)
                updateActivity?.move(to: .unpacking)
                let bundle = try await updateService.install(
                    zip: zip, manifest: latest.manifest,
                    stage: { [weak self] stage in await self?.setUpdateStage(stage, generation: generation) }
                )
                installedUpdateBundle = bundle
                updateActivity?.move(to: .waiting)
                await drainLoopForRelaunch()
                restartInstalledUpdate()
            } catch {
                guard updateGeneration == generation else { return }
                let stage = updateActivity?.stage.rawValue ?? "更新"
                if error is CancellationError {
                    updateActivity?.move(to: .cancelled)
                    updateState = .available(update)
                    updateNotice = "下载已取消，当前版本未改变，可重新更新。"
                } else {
                    updateActivity?.failed(error)
                    updateState = .failed(current: update.current, reason: "\(stage)失败：\(error.localizedDescription)")
                }
            }
        }
    }

    private func setUpdateStage(_ stage: UpdateActivity.Stage, generation: Int) {
        guard generation == updateGeneration else { return }
        updateActivity?.move(to: stage)
    }

    func cancelUpdate() {
        guard updateActivity?.stage.canCancel == true, case let .downloading(update) = updateState else { return }
        updateGeneration += 1
        updateTask?.cancel()
        updateTask = nil
        updateActivity?.move(to: .cancelled)
        updateState = .available(update)
        updateNotice = "下载已取消，当前版本未改变，可重新更新。"
    }

    private func presentUpdate(_ update: AppUpdater.Available, force: Bool) {
        updateOffer = update
        guard force || lastPresentedUpdateVersion != update.version else { return }
        lastPresentedUpdateVersion = update.version
        #if DEBUG
        // Offline fixtures may exercise a superseding manifest without opening
        // a modal dialog or allowing a real update on the test machine.
        if isPreview { return }
        #endif
        showClientUpdate()
    }

    func showClientUpdate() {
        if clientUpdateWindow == nil { clientUpdateWindow = ClientUpdateWindowController(model: self) }
        clientUpdateWindow?.show()
    }

    func closeClientUpdate() {
        guard !updateState.isBusy else { return }
        clientUpdateWindow?.window.close()
    }

    var canRetryClientUpdate: Bool {
        guard !updateState.isBusy, updateActivity?.stage != .restartFailed else { return false }
        switch updateState {
        case .available: return true
        case .failed: return updateOffer != nil
        default: return false
        }
    }

    func retryClientUpdate() {
        guard canRetryClientUpdate, let update = updateOffer else { return }
        updateState = .available(update)
        installUpdate()
    }

    /// Stop requesting new work, then wait for an already claimed dispatch to
    /// finish its launch/report sequence before this process exits.
    private func drainLoopForRelaunch() async {
        let running = loopTask
        stopLoop()
        if let running { await running.value }
    }

    func restartInstalledUpdate(immediately: Bool = false) {
        guard updateActivity?.stage == .waiting, let bundle = installedUpdateBundle else { return }
        // Either the safe wait or the user can take the installed bundle once.
        installedUpdateBundle = nil
        if immediately { updateActivity?.record("用户选择立即重启，跳过节点等待。") }
        updateActivity?.move(to: .relaunching)
        relaunch(bundle)
    }

    /// Hands the relaunch to a detached child and quits. Sessions this app
    /// started are in their own process groups and keep running throughout --
    /// see SessionLauncher, which relies on the same thing for quit and logout.
    private func relaunch(_ bundle: URL) {
        do {
            try updateService.relaunch(bundle)
        } catch {
            updateActivity?.move(to: .restartFailed)
            updateState = .failed(
                current: updateState.current ?? "",
                reason: "新版本已装好，但没能自动重启，请手动打开 MissionGo。"
            )
        }
    }

    func refreshProfile() {
        #if DEBUG
        guard !isPreview else { return }
        #endif
        guard let credential, savingProductIds.isEmpty, !savingNickname else { return }
        repositoryProfileRevision += 1
        let revision = repositoryProfileRevision
        Task {
            do {
                let profile = try await APIClient(serverUrl: credential.serverUrl, token: credential.token).me()
                guard self.credential == credential, repositoryProfileRevision == revision else { return }
                self.profile = profile
                self.repos = profile.repos
                self.latestProducts = profile.products
                self.profileError = nil
            } catch {
                guard self.credential == credential, repositoryProfileRevision == revision, !isRevoked(error) else { return }
                profileError = error.localizedDescription
            }
        }
    }

    func refreshDispatches() {
        #if DEBUG
        guard !isPreview else { return }
        #endif
        guard let credential else { return }
        Task {
            do {
                let records = try await APIClient(serverUrl: credential.serverUrl, token: credential.token).dispatches()
                guard self.credential == credential else { return }
                dispatches = records
                dispatchesError = nil
            } catch {
                guard self.credential == credential, !isRevoked(error) else { return }
                dispatchesError = error.localizedDescription
            }
        }
    }

    // MARK: Nickname

    /// Whether the server behind this login can store a nickname. One from
    /// before nicknames sends no `deviceName`, and offering an edit that server
    /// can only refuse is worse than not offering it.
    var canEditNickname: Bool {
        return profile?.node.deviceName != nil
    }

    func clearNicknameError() {
        nicknameError = nil
    }

    /// Validates, sends, and takes the answer as the new profile. `true` once
    /// the server has it, so the field can close; on `false` the reason is in
    /// `nicknameError`, next to the field.
    func saveNickname(_ input: String) async -> Bool {
        guard let credential, !savingNickname, savingProductIds.isEmpty else { return false }
        let nickname: String?
        switch NodeNickname.validate(input) {
        case let .success(value):
            nickname = value
        case let .failure(error):
            nicknameError = error.localizedDescription
            return false
        }
        // Nothing to change: close without a request.
        if nickname == profile?.node.nickname {
            nicknameError = nil
            return true
        }
        repositoryProfileRevision += 1
        savingNickname = true
        nicknameError = nil
        defer { savingNickname = false }
        do {
            // The PATCH answers with the whole profile, so it is applied as the
            // refreshed one instead of asking again.
            let updated = try await APIClient(serverUrl: credential.serverUrl, token: credential.token)
                .updateNickname(nickname)
            guard self.credential == credential else { return false }
            profile = updated
            repos = updated.repos
            latestProducts = updated.products
            profileError = nil
            return true
        } catch {
            guard self.credential == credential, !isRevoked(error) else { return false }
            nicknameError = error.localizedDescription
            return false
        }
    }

    // MARK: Repositories

    func registeredRepositories(for product: NodeProfile.Product) -> [DispatchRepository] {
        profile?.products.first(where: { $0.id == product.id })?.repositories ?? []
    }

    func saveCheckout(for product: NodeProfile.Product, repository: DispatchRepository, remove: Bool = false) {
        guard let credential, savingProductIds.isEmpty, !savingNickname else { return }
        let selectedPath: String?
        if remove {
            selectedPath = nil
        } else {
            NSApp.activate(ignoringOtherApps: true)
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.message = "选择 \(repository.name) 的 Git 根目录"
            if let path = repository.repoPath { panel.directoryURL = URL(fileURLWithPath: path, isDirectory: true) }
            guard panel.runModal() == .OK, let url = panel.url else { return }
            selectedPath = url.path
        }
        repositoryProfileRevision += 1
        savingProductIds.insert(product.id)
        repoNotices[product.id] = nil
        Task {
            defer { savingProductIds.remove(product.id) }
            do {
                var path: String?
                if let selectedPath {
                    let verdict = RepoFolderCheck.evaluate(path: selectedPath, claudeJson: nil, checkClaudeTrust: false)
                    if case let .rejected(reason) = verdict { throw LaunchError(reason) }
                    let checkoutEnvironment: ShellEnvironment
                    if let environment { checkoutEnvironment = environment }
                    else { checkoutEnvironment = await Task.detached { ShellEnvironment.resolve() }.value }
                    path = try await RegisteredCheckout.verify(path: selectedPath, repository: repository.repository,
                        run: Commands.runner(environment: checkoutEnvironment))
                }
                guard self.credential == credential else { return }
                let updated = try await APIClient(serverUrl: credential.serverUrl, token: credential.token)
                    .saveRepositoryPath(productId: product.id, repositoryId: repository.id, path: path)
                guard self.credential == credential else { return }
                profile = updated
                repos = updated.repos
                latestProducts = updated.products
            } catch {
                guard self.credential == credential, !isRevoked(error) else { return }
                repoNotices[product.id] = RepoNotice(kind: .error, text: error.localizedDescription)
                if !remove { showAlert(title: "没有保存这个目录", message: error.localizedDescription) }
            }
        }
    }

    func chooseFolder(for product: NodeProfile.Product) {
        // An accessory app's panel opens behind whatever app is in front unless
        // the app is activated first.
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.prompt = "选择"
        panel.message = "为 \(product.keyPrefix) · \(product.name) 选择本机的仓库目录"
        if let current = repoPath(for: product.id) {
            panel.directoryURL = URL(fileURLWithPath: current, isDirectory: true)
        }
        guard panel.runModal() == .OK, let url = panel.url else { return }
        assign(url.path, to: product)
    }

    func assign(_ path: String, to product: NodeProfile.Product) {
        // Picking a repository is not consent to inspect Claude's configuration.
        // The native adapter checks trust when an actual Claude dispatch starts.
        let verdict = RepoFolderCheck.evaluate(path: path, claudeJson: nil, checkClaudeTrust: false)
        switch verdict {
        case let .rejected(reason):
            repoNotices[product.id] = RepoNotice(kind: .error, text: reason)
            // The menu closes while the panel is up, so a refusal that only lived
            // inside it would go unseen.
            showAlert(title: "没有保存这个目录", message: reason)
        case .accepted, .acceptedUntrusted:
            let notice = verdict.message.map { RepoNotice(kind: .warning, text: $0) }
            save(RepoFolderCheck.assignments(from: repos, setting: product.id, to: path), for: product, notice: notice)
            if let warning = verdict.message {
                showAlert(title: "已保存，但派单暂时会失败", message: warning)
            }
        }
    }

    func clearFolder(for product: NodeProfile.Product) {
        save(RepoFolderCheck.assignments(from: repos, setting: product.id, to: nil), for: product, notice: nil)
    }

    private func save(_ assignments: [RepoAssignment], for product: NodeProfile.Product, notice: RepoNotice?) {
        guard let credential, !savingNickname, savingProductIds.isEmpty else { return }
        repositoryProfileRevision += 1
        savingProductIds.insert(product.id)
        repoNotices[product.id] = nil
        Task {
            defer { savingProductIds.remove(product.id) }
            do {
                let saved = try await APIClient(serverUrl: credential.serverUrl, token: credential.token)
                    .replaceRepos(assignments)
                guard self.credential == credential else { return }
                repos = saved
                repoNotices[product.id] = notice
            } catch {
                guard self.credential == credential, !isRevoked(error) else { return }
                repoNotices[product.id] = RepoNotice(kind: .error, text: error.localizedDescription)
            }
        }
    }

    private func showAlert(title: String, message: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    // MARK: Launch at login

    func refreshLaunchAtLogin() {
        let status = SMAppService.mainApp.status
        launchAtLogin.enabled = status == .enabled || status == .requiresApproval
        launchAtLogin.requiresApproval = status == .requiresApproval
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            launchAtLogin.error = nil
        } catch {
            launchAtLogin.error = "\(enabled ? "打开" : "关闭")开机自启失败：\(error.localizedDescription)"
        }
        refreshLaunchAtLogin()
    }

    func openLoginItemsSettings() {
        SMAppService.openSystemSettingsLoginItems()
    }

    // MARK: Small actions

    func open(_ urlString: String) {
        guard let url = URL(string: urlString) else { return }
        NSWorkspace.shared.open(url)
    }

    func openUnreadSession(_ session: UnreadSessionPreview) {
        guard let credential,
              let url = ConsoleDeepLink.session(
                serverUrl: credential.serverUrl,
                sessionId: session.sessionId,
                productId: session.linkProductId
              ) else { return }
        NSWorkspace.shared.open(url)
    }

    func openAllUnread() {
        guard let credential, let url = ConsoleDeepLink.unread(serverUrl: credential.serverUrl) else { return }
        NSWorkspace.shared.open(url)
    }

    func copyToClipboard(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func quit() {
        // Sessions run in their own processes and outlive the app.
        NSApp.terminate(nil)
    }
}
