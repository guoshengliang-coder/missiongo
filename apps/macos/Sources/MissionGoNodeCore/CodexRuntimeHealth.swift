import Foundation
import Darwin

/// Share the restart exclusion across loop generations. Normal operations may overlap.
enum CodexActivity {
    private struct Entry {
        var count = 0
        var restarting = false
        var generation = 0
        var waiters: [CheckedContinuation<Void, Never>] = []
    }
    private static let entries = Locked<[String: Entry]>([:])

    static func enter(_ path: String, mutation: Bool = true) async -> @Sendable () -> Void {
        await withCheckedContinuation { continuation in
            let admitted = entries.withLock { values in
                var value = values[path] ?? Entry()
                value.count += 1
                if mutation { value.generation &+= 1 }
                if value.restarting { value.waiters.append(continuation) }
                values[path] = value
                return !value.restarting
            }
            if admitted { continuation.resume() }
        }
        return { entries.withLock { $0[path]?.count -= 1 } }
    }

    static func generation(_ path: String) -> Int { entries.withLock { $0[path]?.generation ?? 0 } }
    static func restarting(_ path: String) -> Bool { entries.withLock { $0[path]?.restarting == true } }
    static func reserve(_ path: String, generation: Int) -> Bool {
        entries.withLock { values in
            let value = values[path] ?? Entry()
            guard !value.restarting, value.generation == generation, value.count == 0 else { return false }
            values[path, default: Entry()].restarting = true
            return true
        }
    }
    static func release(_ path: String) {
        let waiters = entries.withLock { values in
            values[path]?.restarting = false
            let waiting = values[path]?.waiters ?? []
            values[path]?.waiters.removeAll()
            return waiting
        }
        for waiter in waiters { waiter.resume() }
    }
}

struct CodexRuntimeChecks: Sendable {
    enum Result { case responsive, timeout, unknown }
    var probe: @Sendable () async -> Result
    var nodeIdle: @Sendable () async -> Bool
    var idle: @Sendable () async -> Bool
    var identity: @Sendable () -> String?
    var authorized: @Sendable () async -> Bool
    var restart: @Sendable () async -> Bool

    // Management and health must use distinct connections. A transport error,
    // unsupported RPC or partial list never constitutes proof of idleness.
    static func query(_ path: String, loaded: Bool, timeout: TimeInterval = 2) async -> Result {
        await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                let result: Result
                do {
                    let channel = try JSONRPCWebSocket(socketPath: path, timeout: timeout)
                    defer { channel.close() }
                    _ = try channel.call("initialize", CodexProtocol.initializeParams())
                    try channel.notify("initialized")
                    let page = try channel.call(loaded ? "thread/loaded/list" : "thread/list", ["limit": 1])
                    if loaded {
                        let end = page["nextCursor"] == nil || page["nextCursor"] is NSNull
                        result = (page["data"] as? [String]) == [] && end ? .responsive : .unknown
                    } else {
                        result = page["data"] is [[String: Any]] ? .responsive : .unknown
                    }
                } catch CodexControlError.timedOut(let method) where method == "thread/list" {
                    result = .timeout
                } catch { result = .unknown }
                continuation.resume(returning: result)
            }
        }
    }

    static func live(_ environment: ShellEnvironment, api: APIClient) -> Self {
        let location = CodexLocation(environment: environment)
        let path = location.controlSocketPath
        let run = Commands.runner(environment: environment)
        let binary = CodexLocation.binary(environment: environment)
        return Self(probe: { await query(path, loaded: false) }, nodeIdle: {
            (try? await api.codexRestartIdle()) == true
        }, idle: {
            await query(path, loaded: true) == .responsive
        }, identity: {
            guard let pid = CodexFileDescriptorGuard.socketOwnerPID(path),
                  let exe = CodexFileDescriptorGuard.processExecutablePath(pid),
                  CodexFileDescriptorGuard.isPackageManagedCodex(exe, codexHome: location.codexHome)
            else { return nil }
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
                  info.pbi_uid == getuid(), info.pbi_start_tvsec > 0 else { return nil }
            return "\(pid):\(info.pbi_start_tvsec):\(info.pbi_start_tvusec)"
        }, authorized: {
            guard let binary else { return false }
            switch await CodexAuthentication.check(binary: binary, run: run, environment: environment, location: location) {
            case .signedIn, .apiKeyConfigured: return true
            default: return false
            }
        }, restart: {
            guard let binary else { return false }
            if case .failed = await CodexPreflight.restartDaemon(binary: binary, location: location, run: run) { return false }
            return true
        })
    }

    /// A single episode can use at most one restart. Only a repeatable
    /// service-wide timeout with a responsive management plane is eligible.
    func diagnose(path: String, mayRestart: Bool, current: @escaping @Sendable () -> Bool,
                  consume: @escaping @Sendable () -> Bool) async -> CodexRecovery.State {
        let generation = CodexActivity.generation(path)
        let owner = identity()
        let first = await probe()
        if first == .responsive { return .session }
        guard first == .timeout, mayRestart, let owner, current(), await authorized(),
              current(), await nodeIdle(), current(), await idle(), current(), identity() == owner else { return .unresponsive }
        let second = await probe()
        if second == .responsive { return .session }
        guard second == .timeout, current(), await authorized(),
              current(), await nodeIdle(), current(), await idle(), current(), identity() == owner,
              CodexActivity.reserve(path, generation: generation) else { return .unresponsive }
        defer { CodexActivity.release(path) }
        guard identity() == owner, current(), CodexActivity.generation(path) == generation, consume() else { return .unresponsive }
        guard await restart(), current(), await probe() == .responsive else { return .unresponsive }
        return .recovering
    }
}
