import Darwin
import Foundation

public protocol CodexResourceChecking: Sendable {
    func unavailableReason(socketPath: String) async -> String?
    func snapshot(socketPath: String) async -> AgentResourceSnapshot?
}

public extension CodexResourceChecking {
    func snapshot(socketPath: String) async -> AgentResourceSnapshot? { nil }
}

/// The app-server opens files, sockets and subprocess pipes for every active
/// thread. macOS commonly gives GUI processes only 256 descriptors; keeping a
/// reserve prevents the next MCP startup from crossing that hard boundary.
public struct CodexFileDescriptorGuard: CodexResourceChecking {
    public static let minimumReserve = 64
    /// The official managed daemon raises RLIMIT_NOFILE before exec and records
    /// its PID and startup time. Some CLI releases also include an executable
    /// digest. Never apply this contract to an unrelated process merely because
    /// it owns a similarly named socket.
    static let managedDaemonSoftLimit = 4096
    /// The names Codex has used for that record. The daemon package writes
    /// `daemon.pid`; older layouts wrote `app-server.pid`. Reading only the
    /// second left every current install unverifiable, and an unverifiable
    /// daemon is what paused Codex dispatch on a machine whose daemon was
    /// answering on the control socket the whole time.
    static let stateFileNames = ["daemon.pid", "app-server.pid"]

    private let run: CommandRunner
    /// Where the answer came from, for the snapshot. A directory: more than one
    /// file name can carry it.
    private let stateSource: String
    private let softLimit: @Sendable (Int32) -> Int?
    private let openFiles: @Sendable (Int32) -> Int?

    public init(
        environment: ShellEnvironment,
        location: CodexLocation? = nil,
        home: String = Paths.homeDirectory()
    ) {
        let resolvedLocation = location ?? CodexLocation(environment: environment, home: home)
        let stateDirectory = "\(resolvedLocation.codexHome)/app-server-daemon"
        let codexHome = resolvedLocation.codexHome
        self.init(
            run: Commands.runner(environment: environment),
            softLimit: { pid in
                Self.managedSoftLimit(ownerPID: pid, stateDirectory: stateDirectory, codexHome: codexHome)
            },
            openFiles: { Self.processOpenFileCount($0) },
            stateSource: stateDirectory
        )
    }

    init(
        run: @escaping CommandRunner,
        softLimit: @escaping @Sendable (Int32) -> Int?,
        openFiles: @escaping @Sendable (Int32) -> Int?,
        stateSource: String = "managed-daemon-state"
    ) {
        self.run = run
        self.softLimit = softLimit
        self.openFiles = openFiles
        self.stateSource = stateSource
    }

    public func unavailableReason(socketPath: String) async -> String? {
        let health = await snapshot(socketPath: socketPath)
        return health?.status == "unavailable" ? health?.reason : nil
    }

    public func snapshot(socketPath: String) async -> AgentResourceSnapshot? {
        let checkedAt = ISO8601DateFormatter().string(from: Date())
        guard let pid = await ownerPID(socketPath: socketPath) else {
            return AgentResourceSnapshot(
                source: stateSource, checkedAt: checkedAt, status: "unavailable",
                reason: "无法核实 Codex managed daemon 的当前进程；MissionGo 已暂停 Codex 派单。"
            )
        }
        guard let limit = softLimit(pid) else {
            return AgentResourceSnapshot(
                pid: pid, source: stateSource, checkedAt: checkedAt, status: "unavailable",
                reason: "控制 socket 的持有进程不是本机 Codex 的后台服务（状态凭据缺失、过期或与其 PID 不一致）；"
                    + "MissionGo 已暂停派单。在终端运行 codex app-server daemon restart 可重建该凭据。"
            )
        }
        guard let used = openFiles(pid) else {
            return AgentResourceSnapshot(
                pid: pid, softLimit: limit, source: stateSource, checkedAt: checkedAt, status: "unavailable",
                reason: "无法读取 Codex managed daemon 的文件描述符数量；MissionGo 已暂停派单。"
            )
        }
        let reason = Self.unavailableReason(openFiles: used, softLimit: limit)
        return AgentResourceSnapshot(
            pid: pid, openFiles: used, softLimit: limit, source: stateSource, checkedAt: checkedAt,
            status: reason == nil ? "ready" : "unavailable", reason: reason
        )
    }

    static func unavailableReason(openFiles: Int, softLimit: Int) -> String? {
        guard softLimit > minimumReserve,
              openFiles >= softLimit - minimumReserve else { return nil }
        return "Codex 后台服务文件描述符余量不足（已用 \(openFiles)/\(softLimit)，需保留至少 \(minimumReserve) 个）。"
            + "MissionGo 已将派单留在队列、不会启动失败；请先关闭不再使用的会话，"
            + "或在确认没有任务运行后执行 codex app-server daemon restart；恢复后会自动继续领取。"
    }

    static func ownerPID(fromLsof output: String) -> Int32? {
        for line in output.split(whereSeparator: \.isNewline) where line.first == "p" {
            if let pid = Int32(line.dropFirst()) { return pid }
        }
        return nil
    }

    private func ownerPID(socketPath: String) async -> Int32? {
        if let pid = Self.socketOwnerPID(socketPath) { return pid }
        // Keep lsof as a compatibility fallback. It is not the primary probe:
        // resolving Codex's symlinked socket path can be denied from a GUI app
        // even while the socket itself is reachable.
        let result = await run("/usr/sbin/lsof", ["-n", "-a", "-U", "-Fpc", "--", socketPath])
        guard result.code == 0 else { return nil }
        return Self.ownerPID(fromLsof: result.stdout)
    }

    static func socketOwnerPID(_ path: String) -> Int32? {
        guard let socket = try? UnixSocket(path: path, timeout: 1) else { return nil }
        defer { socket.close() }
        return socket.peerPID()
    }

    /// The soft limit of the managed daemon that owns the control socket.
    ///
    /// Codex's own record is preferred, because it proves the PID, the start
    /// time and — when present — the executable. When no record answers, the
    /// socket owner's executable is the one identity left: that control socket
    /// belongs to this Codex home's package-managed daemon, and refusing to
    /// dispatch into a daemon that plainly answers traded a descriptor shortage
    /// that may never happen for a dispatch pause that never lifts. A binary
    /// from anywhere else is still refused, so a foreign process that happens
    /// to own a similarly named socket is not trusted.
    static func managedSoftLimit(
        ownerPID: Int32,
        stateDirectory: String,
        codexHome: String,
        executable: (Int32) -> String? = processExecutablePath
    ) -> Int? {
        for name in stateFileNames {
            guard let data = FileManager.default.contents(atPath: "\(stateDirectory)/\(name)") else { continue }
            if let limit = verifiedManagedSoftLimit(ownerPID: ownerPID, stateData: data) { return limit }
        }
        guard let path = executable(ownerPID), isPackageManagedCodex(path, codexHome: codexHome) else { return nil }
        return managedDaemonSoftLimit
    }

    /// `<CODEX_HOME>/packages/…/bin/codex`: the binary a package-managed Codex
    /// installs and runs, which is what `codex app-server daemon` starts.
    static func isPackageManagedCodex(_ executable: String, codexHome: String) -> Bool {
        guard executable.hasPrefix("\(codexHome)/packages/") else { return false }
        return executable.hasSuffix("/bin/codex")
    }

    /// What a running process was started from. Unlike Codex's record this
    /// cannot be renamed or dropped by a release, and unlike the CLI on PATH it
    /// is the process actually holding the socket.
    static func processExecutablePath(_ pid: Int32) -> String? {
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
        guard length > 0 else { return nil }
        return String(cString: buffer)
    }

    static func verifiedManagedSoftLimit(ownerPID: Int32, stateData: Data) -> Int? {
        guard let object = try? JSONSerialization.jsonObject(with: stateData) as? [String: Any],
              let number = object["pid"] as? NSNumber,
              number.int64Value == Int64(ownerPID),
              let started = object["processStartTime"] as? String, !started.isEmpty
        else { return nil }

        // Codex CLI 0.154 no longer writes executableIdentity. The matched PID
        // still proves that this managed daemon owns the control socket. When
        // an older daemon does provide an identity, reject a malformed one.
        if let rawIdentity = object["executableIdentity"] {
            guard let identity = rawIdentity as? [String: Any],
                  let digest = identity["digest"] as? [Any], !digest.isEmpty
            else { return nil }
        }
        return managedDaemonSoftLimit
    }

    private static func processOpenFileCount(_ pid: Int32) -> Int? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
        return Int(info.pbi_nfiles)
    }
}

/// Where Codex keeps its state on this machine, and how to reach it.
public struct CodexLocation: Equatable, Sendable {
    /// `$CODEX_HOME`, or `~/.codex`.
    public let codexHome: String

    public init(environment: ShellEnvironment, home: String = Paths.homeDirectory()) {
        let configured = environment.environment["CODEX_HOME"]?.trimmingCharacters(in: .whitespaces) ?? ""
        codexHome = configured.isEmpty ? "\(home)/.codex" : configured
    }

    public init(codexHome: String) {
        self.codexHome = codexHome
    }

    /// Created by `codex app-server daemon`, which is what MissionGo talks to.
    /// The ChatGPT app does not create it: it runs its own app-server over
    /// stdio, so an open app says nothing about this socket.
    public var controlSocketPath: String {
        return "\(codexHome)/app-server-control/app-server-control.sock"
    }

    public var skillPath: String {
        return "\(codexHome)/skills/missiongo/SKILL.md"
    }

    /// The CLI the ChatGPT app ships. A `codex` on PATH is preferred: it is the
    /// one the operator runs themselves, and it reads the same `CODEX_HOME`.
    public static let bundledBinary = "/Applications/ChatGPT.app/Contents/Resources/codex"

    public static func binary(environment: ShellEnvironment) -> String? {
        if let onPath = environment.which("codex") { return onPath }
        return FileManager.default.isExecutableFile(atPath: bundledBinary) ? bundledBinary : nil
    }

    public static func isSocket(_ path: String) -> Bool {
        var info = stat()
        // stat, not lstat: the path may be a symlink to the real socket, and
        // lstat would answer "this is a symlink" and be read as "not running".
        guard stat(path, &info) == 0 else { return false }
        return (info.st_mode & S_IFMT) == S_IFSOCK
    }

    /// Whether the Codex app-server is actually listening there.
    ///
    /// The file being present is not the answer in either direction: a socket
    /// file outlives the app that made it, so the menu would say ready and the
    /// dispatch would fail. The only honest check is to connect and hang up.
    public static func controlChannelIsUp(_ path: String) -> Bool {
        guard isSocket(path) else { return false }
        guard let socket = try? UnixSocket(path: path, timeout: 1) else { return false }
        socket.close()
        return true
    }
}

/// Everything that has to be true before a Codex thread can start — the Codex
/// counterpart of `Preflight`, with the same rule: say what is missing and how
/// to fix it, because nobody is at the machine to see it go wrong.
public enum CodexPreflight {
    public enum Result: Equatable, Sendable {
        case ok(version: String)
        case failed(LaunchError)
    }
    public enum McpState: Equatable, Sendable {
        case ready
        case missing
        case disabled
        /// Configured, but Codex holds no login for it.
        case notLoggedIn
        case unreadable
    }

    /// Parse `codex mcp list --json`: an array of servers with `name`,
    /// `enabled` and `auth_status`.
    public static func parseMcpList(_ raw: String) -> McpState {
        guard let start = raw.firstIndex(of: "["), let end = raw.lastIndex(of: "]"), start < end,
              let servers = JSONValues.parse(String(raw[start...end])) as? [[String: Any]]
        else { return .unreadable }
        guard let server = servers.first(where: { $0["name"] as? String == "missiongo" }) else { return .missing }
        if JSONValues.bool(server["enabled"]) == false { return .disabled }
        if server["auth_status"] as? String == "not_logged_in" { return .notLoggedIn }
        return .ready
    }

    public static func version(binary: String, run: CommandRunner) async -> String? {
        await CLIVersionCheck.check(binary: binary, run: run).version
    }

    /// Never send probe output: it can contain local paths or credentials.
    static func detectionReport(binary: String?, run: CommandRunner) async -> DetectedAgent? {
        guard let binary else { return nil }
        switch await CLIVersionCheck.check(binary: binary, run: run) {
        case let .available(version):
            return DetectedAgent(kind: "codex", version: version)
        case .failed(.notFound): return nil
        case let .failed(reason):
            return DetectedAgent(kind: "codex", version: "", ready: false,
                unavailableReason: "Codex \(reason.summary)。将自动复查，确认恢复前不能派单。")
        }
    }

    public static func mcpState(binary: String, run: CommandRunner) async -> McpState {
        let result = await run(binary, ["mcp", "list", "--json"])
        guard result.code == 0 else { return .unreadable }
        return parseMcpList(result.stdout)
    }

    /// Dispatch needs both OAuth scopes; a configured MCP entry alone is not authorization.
    public static let mcpLoginCommand = "codex mcp login missiongo --scopes missiongo:read,missiongo:write"

    /// The commands that connect Codex to this MissionGo server's MCP endpoint.
    public static func mcpSetupCommand(serverUrl: String?) -> String {
        let url = serverUrl.map { "\($0)/mcp" } ?? "<MissionGo 地址>/mcp"
        return "codex mcp add missiongo --url \(url) && \(mcpLoginCommand)"
    }

    /// What starts the app-server whose control socket a dispatch needs.
    public static let daemonStartCommand = "codex app-server daemon start"

    public static func restartDaemon(
        binary: String, location: CodexLocation, run: CommandRunner,
        wait: TimeInterval = 5, pollInterval: TimeInterval = 0.2
    ) async -> DaemonStart {
        let result = await run(binary, ["app-server", "daemon", "restart"])
        let deadline = Date().addingTimeInterval(wait)
        while true {
            if CodexLocation.controlChannelIsUp(location.controlSocketPath) { return .started }
            if Date() >= deadline { break }
            try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
        }
        let output = (result.stdout + "\n" + result.stderr).trimmingCharacters(in: .whitespacesAndNewlines)
        return .failed(output: "退出码 \(result.code)" + (output.isEmpty ? "，没有输出" : "：\(String(output.prefix(500)))"))
    }

    public enum DaemonStart: Equatable, Sendable {
        case alreadyUp
        case started
        /// Still nothing on the socket after the start command; what it said.
        case failed(output: String)
    }

    /// Start the daemon when nothing answers on the control socket.
    ///
    /// Nothing starts it after a reboot, and a dispatch arrives when nobody is
    /// at the machine to run the command, so a stopped daemon failed every
    /// Codex dispatch until someone came along. `daemon start` is safe to run
    /// here: it only starts a user process, answers `alreadyRunning` when there
    /// is one, and installs nothing — `daemon bootstrap`, which does install a
    /// launch agent, is left to the operator.
    ///
    /// Dispatch, explicit checks and authorized recovery share this start. Never a heartbeat.
    public static func ensureDaemon(
        binary: String,
        location: CodexLocation,
        run: @escaping CommandRunner,
        wait: TimeInterval = 5,
        pollInterval: TimeInterval = 0.2
    ) async -> DaemonStart {
        let leave = await CodexActivity.enter(location.controlSocketPath)
        defer { leave() }
        return await CodexStarts.shared.join(location.controlSocketPath) {
            let path = location.controlSocketPath
            if CodexLocation.controlChannelIsUp(path) { return .alreadyUp }
            let result = await run(binary, ["app-server", "daemon", "start"])
            // The command usually returns once the socket is up, but it is not
            // documented to, so give the listener a moment either way.
            let deadline = Date().addingTimeInterval(wait)
            while true {
                if CodexLocation.controlChannelIsUp(path) { return .started }
                if Date() >= deadline { break }
                try? await Task.sleep(nanoseconds: UInt64(pollInterval * 1_000_000_000))
            }
            let output = (result.stdout + "\n" + result.stderr).trimmingCharacters(in: .whitespacesAndNewlines)
            return .failed(output: "退出码 \(result.code)" + (output.isEmpty ? "，没有输出" : "：\(String(output.prefix(500)))"))
        }
    }

    public static func check(
        repoPath: String,
        environment: ShellEnvironment,
        location: CodexLocation,
        serverUrl: String?,
        run: @escaping CommandRunner,
        daemonWait: TimeInterval = 5
    ) async -> Result {
        guard let binary = CodexLocation.binary(environment: environment) else {
            return .failed(LaunchError(CLIProbeFailure.notFound.hint(command: "codex"),
                                      failureCode: "cli_missing", failureStage: "preflight"))
        }
        let version: String
        switch await CLIVersionCheck.check(binary: binary, run: run) {
        case let .available(value): version = value
        case let .failed(reason):
            return .failed(LaunchError(reason.summary + "。" + reason.hint(command: "codex"),
                                      failureCode: reason.failureCode, failureStage: "preflight"))
        }
        switch await CodexAuthentication.check(binary: binary, run: run, environment: environment, location: location, repoPath: repoPath) {
        case .signedIn, .apiKeyConfigured: break
        case .missing: return .failed(LaunchError(
            "Codex 未登录且未配置当前 provider 的 API Key／网关认证：配置客户端认证，或运行 codex login 后重试。",
            failureCode: "agent_auth_invalid", failureStage: "preflight"
        ))
        case .unreadable: return .failed(LaunchError(
            "无法确认 Codex 认证配置：检查 config.toml、auth.json 和 codex login status。",
            failureCode: "agent_auth_invalid", failureStage: "preflight"
        ))
        }
        if let problem = Preflight.repositoryProblem(repoPath) {
            return .failed(LaunchError(problem, failureStage: "preflight"))
        }
        if case let .failed(output) = await ensureDaemon(binary: binary, location: location, run: run, wait: daemonWait) {
            return .failed(LaunchError(
                "连不上 Codex 的控制通道（\(location.controlSocketPath)）：它由 codex app-server daemon 提供，MissionGo 自动运行 \(daemonStartCommand) 后仍然没有连上（\(output)）。在本机终端运行这条命令查看原因。",
                failureCode: "daemon_down", failureStage: "daemon"
            ))
        }
        // Environment equality cannot establish whether a request will succeed.
        // Actual control-channel, MCP and thread/turn failures remain authoritative.
        switch await mcpState(binary: binary, run: run) {
        case .ready: break
        case .missing:
            return .failed(LaunchError(
                "Codex 还没有配置 missiongo MCP：在终端运行 \(mcpSetupCommand(serverUrl: serverUrl))",
                failureCode: "mcp_auth", failureStage: "mcp"
            ))
        case .disabled:
            return .failed(LaunchError(
                "Codex 的 missiongo MCP 处于停用状态：在 ~/.codex/config.toml 里启用它。",
                failureCode: "mcp_auth", failureStage: "mcp"
            ))
        case .notLoggedIn:
            return .failed(LaunchError(
                "Codex 的 missiongo MCP 还没有登录：在本机终端运行 \(mcpLoginCommand)，在浏览器授予读写权限后重新检查。",
                failureCode: "mcp_auth", failureStage: "mcp"
            ))
        case .unreadable:
            return .failed(LaunchError(
                "无法读取 codex mcp list 的输出，无法确认 missiongo MCP 是否已配置。",
                failureCode: "mcp_auth", failureStage: "mcp"
            ))
        }
        guard Paths.exists(location.skillPath) else {
            return .failed(LaunchError(
                "Codex 里还没有 missiongo Skill（\(location.skillPath)）：MissionGo 会自动同步，稍后再派单。",
                failureCode: "skill_stale", failureStage: "readiness"
            ))
        }
        return .ok(version: version)
    }
}

/// The Codex adapter: starts one thread per dispatch in the ChatGPT app's
/// Codex, where the operator follows it from a Mac or the phone.
///
/// Like the Claude Code adapter, its job ends once the session is up: the
/// items move through MCP, not through this app.
public struct CodexLauncher: AgentAdapter {
    public let kind = "codex"

    let environment: ShellEnvironment
    let run: CommandRunner
    let location: CodexLocation
    // Failed-turn recovery and limited-history reads cannot prove an old
    // delivery was absent. Only a local, single-use reservation may send it.
    private let failureReplyReservations = Locked<[String: String]>([:])
    public func discardCommandReservation(sessionId: String, commandId: String) {
        failureReplyReservations.withLock { if $0[sessionId] == commandId { $0.removeValue(forKey: sessionId) } }
    }
    private let approvalRetryReservations = Locked<[String: String]>([:])
    let control: CodexControl
    let resources: CodexResourceChecking
    /// The MissionGo server this machine is logged in to, for the MCP hint.
    let serverUrl: String?
    /// How long a dispatch waits for a daemon it just started.
    let daemonWait: TimeInterval
    let modelCache: ModelListCache
    let recovery: @Sendable () async -> CodexRecovery?
    let stopJournal: StopCommandJournal?
    public init(
        environment: ShellEnvironment,
        serverUrl: String?,
        run: CommandRunner? = nil,
        location: CodexLocation? = nil,
        control: CodexControl = CodexAppServerControl(),
        resources: CodexResourceChecking? = nil,
        daemonWait: TimeInterval = 5,
        modelCacheTTL: TimeInterval = 10 * 60,
        recovery: @escaping @Sendable () async -> CodexRecovery? = { nil },
        stopJournal: StopCommandJournal? = nil
    ) {
        self.recovery = recovery
        self.stopJournal = stopJournal
        self.environment = environment
        self.daemonWait = daemonWait
        self.modelCache = ModelListCache(ttl: modelCacheTTL)
        self.serverUrl = serverUrl
        self.run = run ?? Commands.runner(environment: environment)
        let resolvedLocation = location ?? CodexLocation(environment: environment)
        self.location = resolvedLocation
        self.control = control
        self.resources = resources ?? CodexFileDescriptorGuard(environment: environment, location: resolvedLocation)
    }

    public func detect() async -> String? {
        guard let binary = CodexLocation.binary(environment: environment) else { return nil }
        return await CodexPreflight.version(binary: binary, run: run)
    }

    public func detectionReport() async -> DetectedAgent? {
        return await CodexPreflight.detectionReport(binary: CodexLocation.binary(environment: environment), run: run)
    }

    /// From the app-server's own `model/list`. Only asked when the control
    /// channel is already up: a heartbeat must never start the daemon. Any
    /// failure reuses the last list, else reports none rather than guessing.
    public func availableModels() async -> [AgentModelOption]? {
        if let fresh = modelCache.fresh() { return fresh }
        let socketPath = location.controlSocketPath
        guard CodexLocation.controlChannelIsUp(socketPath) else { return modelCache.last ?? [] }
        do {
            let models = try await control.listModels(socketPath: socketPath)
            modelCache.store(models)
            return models
        } catch {
            return modelCache.last ?? []
        }
    }

    public func dispatchAvailability() async -> AgentDispatchAvailability {
        if let reason = await resources.unavailableReason(socketPath: location.controlSocketPath) {
            return .unavailable(reason: reason)
        }
        return .ready
    }

    public func resourceSnapshot() async -> AgentResourceSnapshot? {
        return await resources.snapshot(socketPath: location.controlSocketPath)
    }

    public func launch(_ job: DispatchJob) async throws -> LaunchResult {
        let leave = await CodexActivity.enter(location.controlSocketPath)
        defer { leave() }
        guard let settings = CodexModes.threadSettings(for: job.mode) else {
            throw LaunchError("不支持的 Codex 模式：\(JSONValues.quote(job.mode))")
        }
        if let problem = AgentModelSettings.problem(model: job.model, effort: job.effort) {
            throw LaunchError(problem)
        }
        if case let .failed(error) = await CodexPreflight.check(
            repoPath: job.repoPath, environment: environment, location: location, serverUrl: serverUrl, run: run,
            daemonWait: daemonWait
        ) {
            throw error
        }
        if case let .unavailable(reason) = await dispatchAvailability() {
            throw LaunchError(reason, failureCode: "resource_exhausted", failureStage: "readiness")
        }

        let scoped = try await DispatchRepositoryWorkspace.verify(job, run: run)
        let worktreePath = try scoped == nil ? CodexWorkspace.worktreePath(repoPath: job.repoPath, dispatchId: job.dispatchId) : nil
        let cwd = scoped?.cwd ?? job.repoPath
        let workspaceRoots = scoped?.workspaceRoots ?? worktreePath.map { [cwd, $0] } ?? []
        let scope = scoped?.prompt
        guard let skill = try? String(contentsOfFile: location.skillPath, encoding: .utf8),
              let skillVersion = SkillSync.version(ofSkill: skill) else {
            throw LaunchError(
                "无法读取 Codex 的 MissionGo Skill 版本，请等待 Skill 同步完成再派单。",
                failureCode: "skill_stale", failureStage: "readiness"
            )
        }
        let prompt = try LaunchPrompt.build(
            itemKeys: job.itemKeys, dispatchId: job.dispatchId, mode: job.mode, reworkItemKeys: job.reworkItemKeys,
            client: .codex, worktreePath: worktreePath, freeSession: job.freeSession, repositoryScope: scope
        )
        let sessionName = SessionLauncher.sessionName(for: job)
        let request = CodexThreadRequest(
            socketPath: location.controlSocketPath,
            cwd: cwd,
            settings: settings,
            name: sessionName,
            prompt: prompt,
            workspaceRoots: workspaceRoots,
            skillVersion: skillVersion,
            model: job.model,
            effort: job.effort
        )
        let threadId: String
        do {
            threadId = try await control.startThread(request)
        } catch let error as CodexControlError {
            guard case let .mcpStartup(diagnostic) = error else {
                throw CodexFailure.launchError(error)
            }
            // Authentication is not transient: retrying starts the same thread
            // with the same unusable credential, so the console only ever sees
            // "starting" and nobody learns that `codex mcp login` is needed.
            // Fail it now and let the integration pause with the fix command.
            if CodexFailure.isAuthenticationFailure(diagnostic) {
                throw CodexFailure.authenticationError(error, diagnostic: diagnostic)
            }
            // A restart is destructive to every loaded conversation. If the
            // app-server cannot prove there are none, return this same dispatch
            // to the node queue and let the active work finish first.
            let hasLoadedThreads = (try? await control.hasLoadedThreads(socketPath: location.controlSocketPath)) ?? true
            if hasLoadedThreads {
                throw CodexFailure.retryableMcpError(error, diagnostic: diagnostic)
            }
            guard let binary = CodexLocation.binary(environment: environment) else {
                throw CodexFailure.retryableMcpError(error, diagnostic: diagnostic)
            }
            switch await CodexPreflight.restartDaemon(
                binary: binary, location: location, run: run, wait: daemonWait
            ) {
            case .started, .alreadyUp:
                do {
                    threadId = try await control.startThread(request)
                } catch {
                    throw CodexFailure.launchError(error)
                }
            case let .failed(output):
                throw LaunchError(
                    "Codex 的 MissionGo MCP 启动异常；安全重启 daemon 失败（\(output)）。任务将稍后重试。",
                    failureCode: "daemon_down", failureStage: "daemon", retryAfterSeconds: 30,
                    diagnosticSnapshot: DispatchDiagnosticSnapshot(mcp: diagnostic)
                )
            }
        } catch {
            throw CodexFailure.launchError(error)
        }
        return LaunchResult(
            sessionName: sessionName,
            sessionUrl: CodexProtocol.threadLink(threadId),
            sessionRef: threadId,
            logPath: nil, initialTurnId: control.initialTurnId(threadId: threadId)
        )
    }

    public func launchManaged(_ job: ManagedExecutionJob) async throws -> ManagedRuntimeReceipt {
        let leave = await CodexActivity.enter(location.controlSocketPath)
        defer { leave() }
        try job.validate()
        guard job.enabled, !job.intent.stopRequested, job.intent.state == "starting" else {
            throw LaunchError("Managed execution has no permission to start.")
        }
        // No MissionGo MCP/Skill preflight and no daemon restart on this path.
        guard CodexLocation.controlChannelIsUp(location.controlSocketPath) else {
            throw LaunchError("Managed execution requires an already available native Codex daemon.")
        }
        if let reason = await resources.unavailableReason(socketPath: location.controlSocketPath) { throw LaunchError(reason) }
        let b = job.intent.binding
        let path = try CodexWorkspace.worktreePath(repoPath: job.repoPath, dispatchId: "managed-" + job.intent.id)
        let commit = await run("git", ["-C", job.repoPath, "rev-parse", "--verify", b.inputCommit + "^{commit}"])
        guard commit.code == 0, commit.stdout.trimmingCharacters(in: .whitespacesAndNewlines) == b.inputCommit else {
            throw LaunchError("Managed input commit is unavailable.")
        }
        let prepared = await run("git", ["-C", job.repoPath, "worktree", "add", "--detach", path, b.inputCommit])
        guard prepared.code == 0 else { throw LaunchError("Managed dedicated directory could not be prepared; reconciliation required.") }
        let policy = try ManagedExecutionPolicy(role: b.role)
        return try await control.startManagedThread(CodexThreadRequest(socketPath: location.controlSocketPath,
            cwd: path, settings: policy.settings, name: "Managed " + b.role + " " + job.intent.id,
            prompt: policy.prompt(context: job.taskContext, inputCommit: b.inputCommit), workspaceRoots: [path]))
    }

    public func startManagedTurn(_ job: ManagedExecutionJob, receipt: ManagedRuntimeReceipt) async throws {
        let leave = await CodexActivity.enter(location.controlSocketPath)
        defer { leave() }
        try job.validate()
        let policy = try ManagedExecutionPolicy(role: job.intent.binding.role)
        try await control.sendMessage(socketPath: location.controlSocketPath, threadId: receipt.sessionRef,
            text: policy.prompt(context: job.taskContext, inputCommit: job.intent.binding.inputCommit),
            clientUserMessageId: "managed-" + job.intent.id,
            overrides: CodexTurnOverrides(settings: policy.settings, managed: true, managedContext: try receipt.resumeContext()))
    }

    private func readSnapshot(_ session: NodeAgentSession) async throws -> CodexThreadSnapshot {
        if session.syncPurpose == .control {
            return try await control.readControlStatus(socketPath: location.controlSocketPath, threadId: session.sessionRef)
        }
        if session.externalBindingGeneration != nil {
            return try await control.readExternalThread(socketPath: location.controlSocketPath, threadId: session.sessionRef)
        }
        if session.managedExecution != nil {
            return try await control.readManagedThread(socketPath: location.controlSocketPath, threadId: session.sessionRef)
        }
        do {
            let snapshot = try await control.readThread(socketPath: location.controlSocketPath, threadId: session.sessionRef)
            await recovery()?.observed(path: location.controlSocketPath, session: session.id)
            return snapshot
        } catch {
            if !(error is CodexReadFailure) {
                await recovery()?.interrupted(path: location.controlSocketPath, session: session.id)
            }
            throw error
        }
    }

    private func approvalSnapshot(_ session: NodeAgentSession, observing: Bool = false) -> CodexApprovalSnapshot? {
        // The observer resumes a thread to subscribe. External conversations
        // retain the original client's approval channel, including read-only probes.
        guard session.externalBindingGeneration == nil else { return nil }
        if observing || ["active", "stalled"].contains(session.status) || session.command != nil || session.approvalDecision != nil {
            return control.approvalSnapshot(socketPath: location.controlSocketPath, threadId: session.sessionRef)
        }
        return control.existingApprovalSnapshot(socketPath: location.controlSocketPath, threadId: session.sessionRef)
    }

    public func historyPage(sessionRef: String, cursor: String) async throws -> AgentHistoryResult {
        try await control.readHistoryPage(socketPath: location.controlSocketPath, threadId: sessionRef, cursor: cursor)
    }

    public func artifactMessages(sessionRef: String, sourceId: String) async throws -> [AgentSessionMessage] {
        let recent = try await control.readArtifactThread(socketPath: location.controlSocketPath, threadId: sessionRef)
        if recent.messages.contains(where: { $0.sourceId == sourceId }) { return recent.messages }
        var cursor = recent.history?.cursor
        var seen = Set<String>()
        let started = Date()
        for _ in 0..<64 {
            guard let next = cursor, seen.insert(next).inserted, Date().timeIntervalSince(started) < 30 else { break }
            let page = try await historyPage(sessionRef: sessionRef, cursor: next)
            if page.messages.contains(where: { $0.sourceId == sourceId }) { return page.messages }
            cursor = page.nextCursor
        }
        throw AgentArtifactError.referenceMissing
    }

    public func artifactMessages(sessionRef: String) async throws -> [AgentSessionMessage] {
        try await control.readArtifactThread(socketPath: location.controlSocketPath, threadId: sessionRef).messages
    }

    public func synchronize(_ session: NodeAgentSession) async throws -> AgentSessionReport {
        let leave = await CodexActivity.enter(location.controlSocketPath, mutation: session.hasControlWork)
        defer { leave() }
        if session.syncPurpose == .observation {
            let snapshot: CodexThreadSnapshot
            do { snapshot = try await readSnapshot(session) }
            catch let failure as CodexReadFailure {
                guard session.externalBindingGeneration == nil, session.managedExecution == nil,
                      let recovery = await recovery() else { throw failure }
                let state = await recovery.failedRead(environment: environment, session: session.id, request: session.reconnectId)
                if state == .session, let status = try? await control.readThreadStatus(
                    socketPath: location.controlSocketPath, threadId: session.sessionRef) {
                    return AgentSessionReport(status: status.status, messages: [], activityAt: status.activityAt,
                        turnActive: status.status == "active").reportingHistoryLimit()
                }
                var report = AgentSessionReport(status: "unavailable", messages: [], error: failure.localizedDescription)
                report.codexRecovery = state.rawValue
                return report
            }
            let observing = snapshot.status == "active" || snapshot.waitingOnApproval || snapshot.waitingOnUserInput
            var approval = session.externalBindingGeneration == nil
                ? control.existingApprovalSnapshot(socketPath: location.controlSocketPath, threadId: session.sessionRef) : nil
            if observing { approval = approvalSnapshot(session, observing: true) }
            else if session.externalBindingGeneration == nil && !["pending", "inProgress", "reconnecting"].contains(approval?.status ?? "") {
                control.stopObservingApprovals(threadId: session.sessionRef)
            }
            let unloaded = session.externalBindingGeneration != nil && snapshot.runtimeStatus == "notLoaded"
            return AgentSessionReport(status: unloaded ? "unavailable" : snapshot.status, messages: snapshot.messages,
                error: unloaded ? "原生历史已同步；当前控制通道未加载此会话，请在原 Codex 客户端打开后重试。" : nil,
                sourceArchived: snapshot.archived, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active", waitingForInput: snapshot.waitingOnApproval || snapshot.waitingOnUserInput)
                .reportingExecution(activities: snapshot.execution.activities, revision: snapshot.execution.revision,
                    turnStartedAt: snapshot.execution.turnStartedAt, lastOutputAt: snapshot.execution.lastOutputAt)
                .reportingApproval(approval).reportingHistory(snapshot.history)
                .reportingFailure(snapshot.failure).reportingSettings(model: snapshot.model, effort: snapshot.reasoningEffort,
                    settingsRevision: nil, settingsError: nil).reportingReplyReadiness(replyReadiness(session, snapshot))
        }
        failureReplyReservations.withLock { reservations in
            if reservations[session.id] != session.command?.id { reservations[session.id] = nil }
        }
        approvalRetryReservations.withLock { reservations in
            if reservations[session.id] != session.approvalRetry?.id { reservations[session.id] = nil }
        }
        if session.command?.kind == "interrupt" {
            return await synchronizeInterrupt(session)
        }
        // Approval answers use the observer's original socket, independently
        // of transcript reads. A slow history must not prevent a human answer.
        var approval = approvalSnapshot(session)
        if let decision = session.approvalDecision, approval?.id == decision.id,
           approval?.status == "pending" {
            try? control.answerApproval(threadId: session.sessionRef, approvalId: decision.id,
                decision: decision.choice)
        }
        let snapshot: CodexThreadSnapshot
        do {
            snapshot = try await readSnapshot(session)
        } catch {
            if session.command?.status == "delivering" { throw error }
            let command = session.command
            var unavailable = AgentSessionReport(status: "unavailable", messages: [],
                error: CodexSessionFailure.redact(error.localizedDescription),
                commandId: command?.status == "queued" ? command?.id : nil,
                commandStatus: command?.status == "queued" ? "failed" : nil,
                commandError: command?.status == "queued"
                    ? "回复未发送：无法读取原 Codex 会话，请检查 Mac 连接或在来源客户端恢复。" : nil
            ).reportingApproval(approvalSnapshot(session))
            if session.syncPurpose == .combined, session.externalBindingGeneration == nil,
               session.managedExecution == nil, error is CodexReadFailure,
               let recovery = await recovery() {
                let state = await recovery.failedRead(environment: environment, session: session.id, request: session.reconnectId)
                if state != .ready { unavailable.codexRecovery = state.rawValue }
            }
            return unavailable
        }
        // A completed, idle conversation is a read-only mirror. Subscribing
        // resumes Codex and may persist settings even without a user action.
        let observing = snapshot.status == "active" || snapshot.waitingOnApproval || snapshot.waitingOnUserInput
        if observing { approval = approvalSnapshot(session, observing: true) }
        else if !["pending", "inProgress", "reconnecting"].contains(approval?.status ?? "") {
            control.stopObservingApprovals(threadId: session.sessionRef)
        }
        var model = snapshot.model
        var effort = snapshot.reasoningEffort
        var settingsRevision: Int?
        var actualMode: String?
        var settingsError: String?
        // Settings change only between turns: a running turn keeps what it
        // started with, so an active thread gets the change at a later idle poll.
        if session.externalBindingGeneration == nil, session.managedExecution == nil, let desired = session.pendingSettings, !session.archiveInSource, !snapshot.archived,
           snapshot.status == "idle" {
            settingsRevision = desired.revision
            do {
                let overrides = try CodexTurnOverrides(desired: desired)
                let applied = try await control.applySettings(
                    socketPath: location.controlSocketPath, threadId: session.sessionRef, overrides: overrides
                )
                actualMode = desired.mode.map(CodexModes.normalized)
                model = applied.model ?? desired.model ?? model
                effort = applied.reasoningEffort ?? effort
            } catch {
                settingsError = CodexFailure.explain(error)
            }
        }
        var report = try await synchronize(session, snapshot: snapshot).reportingExecution(
            activities: snapshot.execution.activities, revision: snapshot.execution.revision,
            turnStartedAt: snapshot.execution.turnStartedAt, lastOutputAt: snapshot.execution.lastOutputAt,
            waitingForInput: snapshot.waitingOnApproval || snapshot.waitingOnUserInput || ["pending", "inProgress"].contains(approval?.status ?? "")
        )
        report = report.reportingSettings(mode: actualMode, model: report.model ?? model, effort: report.effort ?? effort,
            settingsRevision: report.settingsRevision ?? settingsRevision, settingsError: report.settingsError ?? settingsError)
        if session.externalBindingGeneration != nil {
            report = report.reportingExternalSettings(supportedFields: ["model", "effort"])
        }
        var retryStatus: String?
        var retryError: String?
        if let retry = session.approvalRetry, session.command == nil {
            if retry.status == "queued", approval?.kind == "auto",
               approval?.status == "denied", approval?.id == retry.reviewId {
                // Reserve before turn/start, as with an ordinary reply.
                approvalRetryReservations.withLock { $0[session.id] = retry.id }
                retryStatus = "delivering"
            } else if retry.status == "delivering"
                && snapshot.messages.contains(where: { $0.role == "user" && $0.sourceId == retry.id }) {
                retryStatus = "delivered"
            } else if retry.status == "delivering" && snapshot.status == "idle",
                      approval?.status != "pending", approval?.status != "inProgress" {
                let reserved = approvalRetryReservations.withLock { $0.removeValue(forKey: session.id) == retry.id }
                if snapshot.historyLimited && !reserved {
                    retryStatus = "failed"
                    retryError = "人工审批重试的送达结果无法确认；请在原 Codex 会话核实，不会自动重发。"
                } else {
                    do {
                        try await control.sendMessage(
                            socketPath: location.controlSocketPath, threadId: session.sessionRef,
                            text: "用户已在 MissionGo 控制台明确要求对刚被自动审查拒绝的操作发起一次人工审批重试。请重新评估该操作；若仍需执行，只尝试一次，并把实际授权请求交给人审查。不要自动重复其他操作。",
                            clientUserMessageId: retry.id,
                            overrides: CodexTurnOverrides(settings: CodexModes.threadSettings(for: "default"))
                        )
                        retryStatus = "delivered"
                        let deliveredMessages = ((try? await control.readThread(
                            socketPath: location.controlSocketPath, threadId: session.sessionRef
                        ))?.messages) ?? report.messages
                        report = AgentSessionReport(status: "active", messages: report.messages,
                            activityAt: report.activityAt, model: model, effort: effort, turnActive: true)
                            .replacingMessages(deliveredMessages)
                    } catch {
                        // A turn/start transport failure cannot prove whether the
                        // new turn began. The stable message id is checked next poll.
                        retryError = CodexFailure.explain(error)
                        retryStatus = "delivering"
                    }
                }
            } else if retry.status == "delivered" && snapshot.status == "idle" {
                if let originalMode = session.approvalReviewMode,
                   let settings = CodexModes.threadSettings(for: originalMode) {
                    do {
                        _ = try await control.applySettings(socketPath: location.controlSocketPath,
                            threadId: session.sessionRef, overrides: CodexTurnOverrides(settings: settings))
                        retryStatus = "restored"
                    } catch {
                        retryStatus = "delivered"
                        retryError = CodexFailure.explain(error)
                    }
                } else {
                    retryStatus = "restored"
                }
            }
        }
        if snapshot.history?.error != nil { report = report.reportingHistoryLimit() }
        return report.reportingApproval(approval, retryId: retryStatus == nil ? nil : session.approvalRetry?.id,
            retryStatus: retryStatus, retryError: retryError).reportingFailure(report.status == "failed" ? snapshot.failure : nil).reportingHistory(snapshot.history)
            .reportingReplyReadiness(replyReadiness(session, snapshot))
    }

    private func replyReadiness(_ session: NodeAgentSession, _ snapshot: CodexThreadSnapshot) -> CodexReplyReadiness {
        let state = session.externalBindingGeneration == nil && session.pendingSettings == nil
            ? CodexWriterProbe.state(codexHome: location.codexHome, threadId: session.sessionRef, runtimeStatus: snapshot.runtimeStatus, archived: snapshot.archived) : "unknown"
        return CodexReplyReadiness(state: state)
    }

    /// What a person chose for this thread, passed on every turn MissionGo
    /// starts. The server sends the desired settings on every poll, so this
    /// needs no memory of its own. A malformed value was already reported as
    /// a failed revision; the turn then goes ahead without it.
    private func turnOverrides(_ session: NodeAgentSession) -> CodexTurnOverrides? {
        if let managed = session.managedExecution, let policy = try? ManagedExecutionPolicy(role: managed.role) {
            return CodexTurnOverrides(settings: policy.settings, managed: true, managedContext: managed.resumeContext)
        }
        guard let desired = session.desiredSettings else { return nil }
        return try? CodexTurnOverrides(desired: desired)
    }

    /// A stop is scoped to the exact turn already attached to the command.
    /// Never require the complete history and never infer stop from an RPC ack.
    private func synchronizeInterrupt(_ session: NodeAgentSession) async -> AgentSessionReport {
        guard let command = session.command else { return AgentSessionReport(status: "unavailable", messages: []) }
        guard let turnId = command.turnId, !turnId.isEmpty, turnId != "startup" else {
            return AgentSessionReport(status: "unavailable", messages: [], commandId: command.id,
                commandStatus: "failed", commandError: "终止未发送：缺少原回合标识，请在来源客户端核实。")
        }
        // Send the exact-turn interrupt before any observation. A slow status
        // read must not postpone the user's stop. The RPC cannot target a newer turn.
        control.cancelApprovals(threadId: session.sessionRef, turnId: turnId)
        var interruptError: String?
        do {
            if try stopJournal?.reserve(sessionRef: session.sessionRef, commandId: command.id) ?? true {
                try await control.interruptTurn(socketPath: location.controlSocketPath,
                    threadId: session.sessionRef, turnId: turnId)
            }
        } catch {
            interruptError = CodexSessionFailure.redact(error.localizedDescription)
        }
        let after: CodexThreadSnapshot?
        var observationError: String?
        do {
            let deadline = Date().addingTimeInterval(2)
            var observed = try await control.readThreadStatus(socketPath: location.controlSocketPath, threadId: session.sessionRef)
            // An interrupt ACK can precede the terminal event. Give the source
            // a short confirmation window without ever sending the stop again.
            while observed.status == "active", Date() < deadline {
                try await Task.sleep(nanoseconds: 200_000_000)
                observed = try await control.readThreadStatus(socketPath: location.controlSocketPath, threadId: session.sessionRef)
            }
            after = observed
        } catch {
            after = nil
            observationError = CodexSessionFailure.redact(error.localizedDescription)
        }
        if let after, after.status == "idle" {
            return AgentSessionReport(status: "idle", stopConfirmed: true, messages: after.messages, commandId: command.id,
                commandStatus: "delivered", activityAt: after.activityAt, turnActive: false)
        }
        // Release the command queue without claiming the runtime stopped.
        // Retrying requires a person's next action; no stop/input is replayed.
        return AgentSessionReport(status: after?.status ?? "unavailable", messages: after?.messages ?? [],
            error: observationError, commandId: command.id, commandStatus: "failed",
            commandError: "终止尚未确认：\(interruptError ?? observationError ?? "来源仍未报告回合结束") 请在来源客户端核实，或恢复同步后重试终止。",
            activityAt: after?.activityAt, turnActive: after.map { $0.status == "active" },
            waitingForInput: after?.waitingOnApproval)
    }

    private func synchronize(_ session: NodeAgentSession, snapshot: CodexThreadSnapshot) async throws -> AgentSessionReport {
        var snapshot = snapshot
        if session.externalBindingGeneration != nil, snapshot.runtimeStatus == "notLoaded" {
            return AgentSessionReport(status: "unavailable", messages: snapshot.messages,
                error: "原生历史已同步；当前控制通道未加载此会话，请在原 Codex 客户端打开后重试。",
                commandId: session.command?.id, commandStatus: session.command == nil ? nil : "failed",
                commandError: session.command == nil ? nil : "原运行时不可用，未发送回复。",
                activityAt: snapshot.activityAt, turnActive: false).reportingHistory(snapshot.history)
        }
        if let managed = session.managedExecution {
            _ = try ManagedExecutionPolicy(role: managed.role)
            if managed.stopRequested {
                if let turnId = snapshot.activeTurnId {
                    try await control.interruptTurn(socketPath: location.controlSocketPath, threadId: session.sessionRef, turnId: turnId)
                    snapshot = try await readSnapshot(session)
                }
                return AgentSessionReport(status: snapshot.status, messages: snapshot.messages,
                    activityAt: snapshot.activityAt, turnActive: snapshot.status == "active")
            }
        }
        if session.restoreInSource {
            // Restored in MissionGo: bring the thread back in Codex first, then
            // carry on with the fresh read so a queued reply can still go out.
            // A failure throws and is retried on the next poll.
            if snapshot.archived {
                try await control.unarchiveThread(socketPath: location.controlSocketPath, threadId: session.sessionRef)
                snapshot = try await control.readThread(socketPath: location.controlSocketPath, threadId: session.sessionRef)
            }
            let report = try await synchronize(
                NodeAgentSession(
                    id: session.id, managedExecution: session.managedExecution, dispatchId: session.dispatchId, agentKind: session.agentKind,
                    sessionRef: session.sessionRef, status: session.status, lifecycle: session.lifecycle,
                    occupiesExecutionSlot: session.occupiesExecutionSlot, command: session.command,
                    desiredSettings: session.desiredSettings, appliedSettingsRevision: session.appliedSettingsRevision
                ),
                snapshot: snapshot
            )
            return AgentSessionReport(
                status: report.status, messages: report.messages, activities: report.activities, error: report.error,
                commandId: report.commandId, commandStatus: report.commandStatus, commandError: report.commandError,
                sourceArchived: report.sourceArchived, sourceRestored: true,
                sessionUrl: report.sessionUrl, activityAt: report.activityAt,
                turnActive: report.turnActive
            )
        }
        if session.archiveInSource {
            // MissionGo archived this finished conversation; follow it at the
            // source. Report the thread as it was, without the "restore it in
            // Codex" error below: nobody is waiting on this conversation.
            if !snapshot.archived {
                do {
                    try await control.archiveThread(socketPath: location.controlSocketPath, threadId: session.sessionRef)
                } catch {
                    return AgentSessionReport(
                        status: snapshot.status, messages: snapshot.messages,
                        sourceArchiveError: CodexFailure.explain(error), activityAt: snapshot.activityAt
                    )
                }
            }
            return AgentSessionReport(
                status: snapshot.archived ? "idle" : snapshot.status, messages: snapshot.messages,
                sourceArchived: true, activityAt: snapshot.activityAt
            )
        }
        if snapshot.archived {
            let alreadySent = session.command.map { command in
                command.kind != "interrupt"
                    && snapshot.messages.contains(where: { $0.role == "user" && ($0.sourceId == command.id || $0.clientMessageId == command.id) })
            } ?? false
            return AgentSessionReport(
                status: "unavailable",
                messages: snapshot.messages,
                error: "Codex 会话已在来源端归档；请在 Codex 中恢复后继续。",
                commandId: session.command?.id,
                commandStatus: session.command == nil ? nil : alreadySent ? "delivered" : "failed",
                commandError: session.command == nil || alreadySent ? nil : "Codex 会话已归档，命令未发送。",
                sourceArchived: true,
                activityAt: snapshot.activityAt
            )
        }
        guard let command = session.command else {
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                sourceArchived: false, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active",
                waitingForInput: snapshot.waitingOnApproval || approvalSnapshot(session)?.status == "pending"
            )
        }
        if command.kind != "interrupt", snapshot.waitingOnApproval
            || approvalSnapshot(session).map({ $0.status == "pending" || $0.status == "inProgress" }) == true {
            // Codex cannot accept same-turn steering while the turn is blocked
            // at a permission prompt. Keep the reply queued until it resumes.
            return AgentSessionReport(status: snapshot.status, messages: snapshot.messages,
                sourceArchived: false, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active", waitingForInput: true)
        }
        // Codex can accept a turn while the HTTP report back to MissionGo is
        // lost. The stable client message id lets a restarted node recognize
        // that reply in the source transcript instead of starting it twice.
        if command.kind != "interrupt",
           snapshot.messages.contains(where: { $0.role == "user" && ($0.sourceId == command.id || $0.clientMessageId == command.id) }) {
            failureReplyReservations.withLock { $0[session.id] = nil }
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                commandId: command.id, commandStatus: "delivered",
                sourceArchived: false, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active"
            )
        }
        // An active ordinary turn accepts same-turn steering. Older app-server
        // snapshots that do not identify the active turn keep the reply queued
        // and fall back to turn/start once the thread becomes idle.
        let recovering = session.managedExecution == nil && snapshot.canContinueAfterFailure
            && (session.externalBindingGeneration == nil || snapshot.runtimeStatus == "idle")
        if ["failed", "unavailable"].contains(snapshot.status), command.status == "queued", !recovering {
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                commandId: command.id, commandStatus: "failed",
                commandError: "回复未发送：原 Codex 会话当前无法继续，请根据错误提示在来源客户端恢复后再发送。",
                sourceArchived: false, activityAt: snapshot.activityAt, turnActive: false
            )
        }
        let canDeliver = snapshot.status == "idle" || recovering
            || (session.managedExecution == nil && snapshot.status == "active" && snapshot.activeTurnId != nil)
        guard canDeliver else {
            if command.status == "delivering" && (snapshot.status == "unavailable" || snapshot.status == "failed") {
                return AgentSessionReport(
                    status: snapshot.status, messages: snapshot.messages,
                    commandId: command.id, commandStatus: "delivery_unknown",
                    commandError: "无法确认 Codex 是否收到回复，请在 Codex 会话核实后手动确认；不会自动重发。",
                    sourceArchived: false, activityAt: snapshot.activityAt,
                    turnActive: snapshot.status == "active"
                )
            }
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                sourceArchived: false, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active"
            )
        }
        // Reserve the queued reply on the server before sending it. A person can
        // cancel only while it is still queued; once this acknowledgement wins,
        // the console says it is being delivered and no longer promises a
        // cancellation that could race the actual turn/start call below.
        if command.status == "queued" {
            // Reserve ordinary replies too: history can become oversized
            // between the queued observation and the delivering observation.
            failureReplyReservations.withLock { $0[session.id] = command.id }
            return AgentSessionReport(
                status: snapshot.status,
                messages: snapshot.messages,
                commandId: command.id,
                commandStatus: "delivering",
                sourceArchived: false,
                activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active"
            )
        }
        guard command.status == "delivering" else {
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                sourceArchived: false, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active"
            )
        }
        // Consume atomically before the first input await, so concurrent polls
        // cannot both use the same permission to deliver a limited-history reply.
        let reserved = failureReplyReservations.withLock { $0.removeValue(forKey: session.id) == command.id }
        if (recovering || snapshot.historyLimited), !reserved {
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                commandId: command.id, commandStatus: "delivery_unknown",
                commandError: "无法确认 Codex 是否收到回复，请核实后手动确认；不会自动重发。",
                sourceArchived: false, activityAt: snapshot.activityAt, turnActive: snapshot.status == "active"
            )
        }
        // Send browser-readable images as native vision input; the prompt also
        // retains local references for documents, video and other image formats.
        let imagePaths = session.externalBindingGeneration == nil ? [] : (command.attachments ?? [])
            .filter { $0.kind == "image" && ["image/png", "image/jpeg", "image/webp", "image/gif"].contains($0.contentType) }
            .compactMap(\.localPath)
        do {
            if let activeTurnId = snapshot.activeTurnId, snapshot.status == "active" {
                try await control.steerMessage(
                    socketPath: location.controlSocketPath,
                    threadId: session.sessionRef,
                    turnId: activeTurnId,
                    text: command.promptText,
                    clientUserMessageId: command.id, imagePaths: imagePaths
                )
            } else if session.externalBindingGeneration != nil {
                try await control.sendExternalMessage(socketPath: location.controlSocketPath, threadId: session.sessionRef,
                    text: command.promptText, clientUserMessageId: command.id, imagePaths: imagePaths,
                    overrides: try session.pendingSettings.map { try CodexTurnOverrides(desired: $0) })
            } else {
                try await control.sendMessage(
                    socketPath: location.controlSocketPath,
                    threadId: session.sessionRef,
                    text: command.promptText,
                    clientUserMessageId: command.id,
                    overrides: turnOverrides(session)
                )
            }
        } catch let CodexControlError.messageNotSent(reason) {
            return AgentSessionReport(
                status: snapshot.status, messages: snapshot.messages,
                commandId: command.id, commandStatus: "failed",
                commandError: "回复未发送：\(reason)",
                sourceArchived: false, activityAt: snapshot.activityAt,
                turnActive: snapshot.status == "active"
            )
        }
        // The delivered report used to carry the pre-delivery read, so the
        // console hid the outgoing bubble before the mirrored message existed
        // (AND-219). Re-read for the messages so the reply itself travels with
        // the delivery confirmation. The status keeps its contracts — a send
        // means the turn has begun, a steer keeps the active turn it joined —
        // because a re-read racing the turn's own start would say idle.
        let deliveredMessages = session.syncPurpose == .control ? snapshot.messages
            : ((try? await readSnapshot(session))?.messages) ?? snapshot.messages
        return AgentSessionReport(
            status: "active",
            messages: deliveredMessages,
            commandId: command.id,
            commandStatus: "delivered",
            sourceArchived: false,
            activityAt: snapshot.activityAt,
            turnActive: true
        ).reportingSettings(
            model: session.externalBindingGeneration != nil ? session.pendingSettings?.model : nil,
            effort: session.externalBindingGeneration != nil ? session.pendingSettings?.effort : nil,
            settingsRevision: session.externalBindingGeneration != nil ? session.pendingSettings?.revision : nil,
            settingsError: nil
        )
    }
}

enum CodexFailure {
    static func retryableMcpError(
        _ error: CodexControlError, diagnostic: DispatchMcpDiagnostic
    ) -> LaunchError {
        return LaunchError(
            explain(error), failureCode: mcpFailureCode(diagnostic), failureStage: "mcp",
            retryAfterSeconds: 30, diagnosticSnapshot: DispatchDiagnosticSnapshot(mcp: diagnostic)
        )
    }

    /// The MCP server is configured but will not accept the credential. This is
    /// terminal: no amount of requeueing makes `codex mcp login missiongo` happen,
    /// and a retry loop hides the only useful fact from the person at the Mac.
    static func authenticationError(
        _ error: CodexControlError, diagnostic: DispatchMcpDiagnostic
    ) -> LaunchError {
        let detail = explain(error)
        return LaunchError(
            "Codex 的 missiongo MCP 未登录或授权已失效：在这台 Mac 的图形界面终端运行 "
                + "\(CodexPreflight.mcpLoginCommand)，在浏览器授予读写权限，然后重启 Codex 后台服务（codex app-server daemon restart）并重新检查。"
                + "详情：\(detail)",
            failureCode: "mcp_auth", failureStage: "mcp",
            diagnosticSnapshot: DispatchDiagnosticSnapshot(mcp: diagnostic)
        )
    }

    static func isAuthenticationFailure(_ diagnostic: DispatchMcpDiagnostic) -> Bool {
        return diagnostic.failureReason == "reauthenticationRequired"
            || diagnostic.runtimeStatus == "authenticationRequired"
            || diagnostic.authStatus == "notLoggedIn"
            || diagnostic.authStatus == "not_logged_in"
    }

    private static func mcpFailureCode(_ diagnostic: DispatchMcpDiagnostic) -> String {
        return isAuthenticationFailure(diagnostic) ? "mcp_auth" : "mcp_timeout"
    }

    static func launchError(_ error: Error) -> LaunchError {
        let message = explain(error)
        guard let control = error as? CodexControlError else {
            return LaunchError(message, failureStage: "thread_start")
        }
        switch control {
        case let .mcpStartup(diagnostic):
            return isAuthenticationFailure(diagnostic)
                ? authenticationError(control, diagnostic: diagnostic)
                : retryableMcpError(control, diagnostic: diagnostic)
        case .skillStale:
            return LaunchError(message, failureCode: "skill_stale", failureStage: "readiness")
        case .mcpAuthorization:
            return LaunchError(message, failureCode: "mcp_auth", failureStage: "mcp")
        case let .timedOut(method) where method == "mcpServer/tool/call":
            return LaunchError(message, failureCode: "mcp_timeout", failureStage: "mcp")
        case let .rpc(method, _) where method == "mcpServer/tool/call":
            return LaunchError(
                message,
                failureCode: isMissionGoStartupTimeout(control) ? "mcp_timeout" : "mcp_auth",
                failureStage: "mcp"
            )
        case .connect, .handshake, .closed:
            return LaunchError(message, failureCode: "daemon_down", failureStage: "daemon")
        default:
            return LaunchError(message, failureCode: "unknown", failureStage: "thread_start")
        }
    }

    private static func isMissionGoStartupTimeout(_ error: CodexControlError) -> Bool {
        guard case let .rpc(method, message) = error, method == "mcpServer/tool/call" else { return false }
        let normalized = message.lowercased()
        return normalized.contains("mcp startup failed") && normalized.contains("timed out")
    }

    static func explain(_ error: Error) -> String {
        let message = error.localizedDescription
        let lower = message.lowercased()
        if lower.contains("too many open files") {
            return "Codex 后台服务的文件描述符已经耗尽，任务尚未启动。请先关闭不再使用的会话，"
                + "或在确认没有任务运行后执行 codex app-server daemon restart。"
        }
        if lower.contains("mcp startup") && lower.contains("timed out") {
            return "Codex 的 MissionGo MCP 启动超时，任务尚未启动。请先运行 codex app-server daemon restart；"
                + "若仍出现，请检查 ~/.codex/app-server-control/app-server.log 与 MCP 登录状态。"
        }
        return message
    }
}
