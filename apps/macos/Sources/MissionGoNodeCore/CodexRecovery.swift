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
    public enum State: String, Sendable { case ready, recovering, failed, credentials, blocked, checking, unresponsive, session }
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
    private let api: APIClient?
    private final class Episode: Sendable {
        let current = Locked(true)
        let restarted: Locked<Bool>
        init(restarted: Locked<Bool> = Locked(false)) { self.restarted = restarted }
    }
    private var episodes: [String: Episode] = [:]
    private var failures: [String: Set<String>] = [:]
    private var diagnostic: [String: State] = [:]
    private var nextProbe: [String: Date] = [:]
    private var probing: Set<String> = []

    public init(access: LocalIntegrations, api: APIClient? = nil) {
        self.api = api
        self.access = access
        restore = { await Self.restore($0, $1, $2) }
    }
    init(access: LocalIntegrations, runner: @escaping CommandRunner) {
        api = nil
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

    func observed(path: String, session: String) {
        failures[path]?.remove(session)
        episodes.removeValue(forKey: path)?.current.withLock { $0 = false }
        // A fresh reply disproves an outage, but does not fix another thread.
        let others = failures[path]?.isEmpty == false
        diagnostic[path] = others ? .session : nil
        nextProbe[path] = others ? Date().addingTimeInterval(10) : nil
        probing.remove(path)
    }

    // A business error breaks the streak but does not prove recovery.
    func interrupted(path: String, session: String? = nil) {
        if let session {
            guard failures[path]?.remove(session) != nil else { return }
        } else {
            failures[path] = nil
        }
        if let episode = episodes[path] {
            episode.current.withLock { $0 = false }
            episodes[path] = Episode(restarted: episode.restarted)
            probing.remove(path)
            diagnostic[path] = episode.restarted.current ? .unresponsive : nil
        }
    }

    func failedRead(environment: ShellEnvironment, session: String, request: String?,
                    checks: CodexRuntimeChecks? = nil, now: Date = Date()) -> State {
        let path = CodexLocation(environment: environment).controlSocketPath
        let status = check(environment: environment, request: request)
        guard [.ready, .checking, .unresponsive].contains(status),
              let attempt = access.state(for: .codex)?.attempt else { return status }
        // Polling serializes reads per session. Distinct sessions failing in
        // the same poll cannot count as two failures of one conversation.
        let first = failures[path, default: []].insert(session).inserted
        let manual = request != nil && request != lastRequest[path]
        if first && !manual { return .checking }
        if probing.contains(path) { return .checking }
        if !manual, let next = nextProbe[path], next > now { return diagnostic[path] ?? .checking }
        guard let checks = checks ?? api.map({ CodexRuntimeChecks.live(environment, api: $0) }) else { return .blocked }
        if let request { lastRequest[path] = request }
        let episode = episodes[path] ?? Episode()
        episodes[path] = episode
        probing.insert(path)
        diagnostic[path] = .checking
        let current: @Sendable () -> Bool = { [valid, access, authenticatedUntil] in
            valid.current && authenticatedUntil.current > Date() && episode.current.current
                && access.isCurrent(.codex, attempt: attempt)
        }
        Task {
            let result = await checks.diagnose(path: path, mayRestart: request == nil && !episode.restarted.current,
                current: current, consume: {
                    episode.restarted.withLock { used in
                        guard !used else { return false }
                        used = true
                        return true
                    }
                })
            guard episodes[path] === episode else { return }
            probing.remove(path)
            diagnostic[path] = current() ? result : nil
            nextProbe[path] = Date().addingTimeInterval(result == .session ? 10 : 30)
        }
        return .checking
    }

    public func check(environment: ShellEnvironment, request: String? = nil) -> State {
        guard valid.current, authenticatedUntil.current > Date(), let consent = access.state(for: .codex), consent.version != nil else { return .blocked }
        let location = CodexLocation(environment: environment)
        let path = location.controlSocketPath
        if tasks[path] != nil || CodexActivity.restarting(path) { return .recovering }
        let current = Self.probe(path)
        if current == .ready {
            states[path] = nil
            switch diagnostic[path] {
            case .unresponsive: return .unresponsive
            case .checking, .recovering: return .checking
            default: return .ready
            }
        }
        interrupted(path: path)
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
