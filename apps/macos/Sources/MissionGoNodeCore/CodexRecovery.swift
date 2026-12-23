import Foundation
import Darwin

/// Only the short, idempotent start operation is shared with dispatch and menu checks.
actor CodexStarts {
    static let shared = CodexStarts()
    private var tasks: [String: Task<CodexPreflight.DaemonStart, Never>] = [:]

    func join(_ path: String, start: @escaping @Sendable () async -> CodexPreflight.DaemonStart) async -> CodexPreflight.DaemonStart {
        if let existing = tasks[path] { return await existing.value }
        let task = Task { await start() }
        tasks[path] = task
        defer { tasks[path] = nil }
        return await task.value
    }
}

/// One recovery budget per listener. A poll only observes the current attempt.
public actor CodexRecovery {
    public enum State: String, Sendable { case ready, recovering, failed, credentials, blocked }
    private var states: [String: State] = [:]
    private var lastRequest: [String: String] = [:]
    private var tasks: [String: Task<Void, Never>] = [:]
    private let valid = Locked(true)
    private let access: LocalIntegrations
    private let authenticatedUntil = Locked(Date.distantPast)
    public nonisolated func observeNode(_ state: NodeLoopState) {
        let available = state.connection == .online || state.connection == .degraded
        authenticatedUntil.withLock {
            $0 = available ? state.lastHeartbeatAt?.addingTimeInterval(75) ?? .distantPast : .distantPast
        }
    }
    private let restore: @Sendable (ShellEnvironment, CodexLocation, @escaping @Sendable () -> Bool) async -> State
    public init(access: LocalIntegrations) {
        self.access = access
        restore = { await Self.restore($0, $1, $2) }
    }
    init(access: LocalIntegrations, runner: @escaping CommandRunner) {
        self.access = access
        restore = { await Self.restore($0, $1, $2, runner: runner, wait: 0) }
    }
    public nonisolated func invalidate() { valid.withLock { $0 = false } }

    static func probe(_ path: String) -> State {
        var info = stat()
        guard stat(path, &info) == 0 else { return errno == ENOENT ? .failed : .blocked }
        guard info.st_mode & S_IFMT == S_IFSOCK else { return .blocked }
        do {
            let socket = try UnixSocket(path: path, timeout: 1)
            socket.close()
            return .ready
        } catch CodexControlError.connect(_, let reason) {
            return [ENOENT, ECONNREFUSED].contains { String(cString: strerror($0)) == reason } ? .failed : .blocked
        } catch { return .blocked }
    }

    public func check(environment: ShellEnvironment, request: String? = nil) -> State {
        guard valid.current, authenticatedUntil.current > Date(), let consent = access.state(for: .codex), consent.version != nil else { return .blocked }
        let location = CodexLocation(environment: environment)
        let path = location.controlSocketPath
        if tasks[path] != nil { return .recovering }
        let current = Self.probe(path)
        if current == .ready { states[path] = nil; return .ready }
        guard current == .failed else { return .blocked }
        let manual = request != nil && lastRequest[path] != request
        if states[path] != nil && !manual { return states[path] ?? .failed }
        if let request { lastRequest[path] = request }
        let allowed: @Sendable () -> Bool = { [valid, access, authenticatedUntil] in
            valid.current && authenticatedUntil.current > Date() && access.isCurrent(.codex, attempt: consent.attempt)
        }
        tasks[path] = Task {
            let result = await restore(environment, location, allowed)
            tasks[path] = nil
            states[path] = allowed() && result != .ready ? result : nil
        }
        return .recovering
    }

    private static func restore(_ environment: ShellEnvironment, _ location: CodexLocation,
                                _ allowed: @escaping @Sendable () -> Bool, runner: CommandRunner? = nil, wait: TimeInterval = 5) async -> State {
        guard allowed(), let binary = CodexLocation.binary(environment: environment) else { return .blocked }
        let runner = runner ?? Commands.runner(environment: environment)
        let run: CommandRunner = { file, args in
            guard allowed() else { return CommandResult(code: -1, stdout: "", stderr: "") }
            return await runner(file, args)
        }
        for delay in [0, 2, 5] {
            if wait > 0, delay > 0 { try? await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000 + UInt64.random(in: 0...250_000_000)) }
            guard allowed() else { return .blocked }
            switch await CodexAuthentication.check(binary: binary, run: run, environment: environment, location: location) {
            case .signedIn, .apiKeyConfigured: break
            default: return .credentials
            }
            guard allowed() else { return .blocked }
            let state = probe(location.controlSocketPath)
            guard state == .failed else { return state }
            if case .failed = await CodexPreflight.ensureDaemon(binary: binary, location: location, run: run, wait: wait) { continue }
            return .ready
        }
        return .failed
    }
}
