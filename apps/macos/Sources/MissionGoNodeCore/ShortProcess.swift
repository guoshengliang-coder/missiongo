import Darwin
import Foundation

/// Owns only a short-lived probe/tool, never an Agent session or daemon.
/// Foundation reaps Process children itself. waitUntilExit() on a different
/// worker's run loop can wait forever even after the child is gone; moving that
/// wait to a global queue merely leaks a worker on every probe.
final class ShortProcess {
    let process: Process
    private let pipes: [Pipe]
    private static let cleanupQueue = DispatchQueue(label: "missiongo.short-process.cleanup")

    init(_ process: Process, pipes: [Pipe]) {
        self.process = process
        self.pipes = pipes
        // Install before launch. No blocking waiter and no captured owner cycle.
        process.terminationHandler = { _ in }
    }

    func close(grace: TimeInterval = 0.25) {
        for pipe in pipes {
            try? pipe.fileHandleForWriting.close()
            try? pipe.fileHandleForReading.close()
        }
        guard process.isRunning else { return }
        process.terminate()
        // A CLI may ignore TERM. One timer retains its exact Process until the
        // grace period ends, without parking a thread or waiting on an Agent.
        let process = process
        Self.cleanupQueue.asyncAfter(deadline: .now() + grace) {
            if process.isRunning { _ = kill(process.processIdentifier, SIGKILL) }
        }
    }

    /// A broken probe may stop reading stdin. Protocol writes must share the
    /// same deadline as reads, and EPIPE must be a probe failure, not SIGPIPE.
    static func write(_ data: Data, to handle: FileHandle, deadline: TimeInterval) -> Bool {
        let fd = handle.fileDescriptor
        let flags = fcntl(fd, F_GETFL)
        guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) >= 0,
              fcntl(fd, F_SETNOSIGPIPE, 1) >= 0 else { return false }
        return data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count, ProcessInfo.processInfo.systemUptime < deadline {
                var watched = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
                let ready = poll(&watched, 1, 20)
                if ready < 0 { if errno == EINTR { continue }; return false }
                if ready == 0 { continue }
                let count = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
                if count > 0 { offset += count }
                else if count < 0, errno == EAGAIN || errno == EINTR { continue }
                else { return false }
            }
            return offset == bytes.count
        }
    }

    /// Both streams are polled on the caller's bounded worker. A descendant
    /// retaining a pipe can neither leak a read-to-EOF worker nor hang cleanup.
    static func capture(_ process: Process, timeout: TimeInterval, outputLimit: Int = 16 * 1024 * 1024) -> CommandResult {
        let stdout = Pipe(), stderr = Pipe()
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = stdout
        process.standardError = stderr
        let owner = ShortProcess(process, pipes: [stdout, stderr])
        defer { owner.close() }
        let descriptors = [stdout.fileHandleForReading.fileDescriptor, stderr.fileHandleForReading.fileDescriptor]
        for fd in descriptors {
            let flags = fcntl(fd, F_GETFL)
            guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) >= 0 else {
                return CommandResult(code: -1, stdout: "", stderr: "无法读取命令输出", failure: .ioFailure)
            }
        }
        do { try process.run() } catch {
            return CommandResult(code: -1, stdout: "", stderr: error.localizedDescription, failure: .launchFailed)
        }
        try? stdout.fileHandleForWriting.close()
        try? stderr.fileHandleForWriting.close()
        var data = [Data(), Data()]
        var eof = [false, false]
        var buffer = [UInt8](repeating: 0, count: 16384)
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        var exitDeadline: TimeInterval?
        func result(_ failure: CommandFailure? = nil) -> CommandResult {
            CommandResult(code: failure == nil ? process.terminationStatus : -1,
                          stdout: String(decoding: data[0], as: UTF8.self),
                          stderr: String(decoding: data[1], as: UTF8.self), failure: failure)
        }
        while true {
            let now = ProcessInfo.processInfo.systemUptime
            if !process.isRunning {
                if eof.allSatisfy({ $0 }) { return result() }
                if exitDeadline == nil { exitDeadline = now + 0.2 }
                if now >= exitDeadline! { return result(.outputIncomplete) }
            } else if now >= deadline { return result(.timedOut) }
            var watched = descriptors.enumerated().map {
                pollfd(fd: eof[$0.offset] ? -1 : $0.element, events: Int16(POLLIN), revents: 0)
            }
            let ready = poll(&watched, nfds_t(watched.count), 20)
            if ready < 0 {
                if errno == EINTR { continue }
                return result(.ioFailure)
            }
            // One bounded read per stream per iteration keeps a noisy stream
            // from starving stderr, exit observation, or the deadline.
            for i in descriptors.indices where !eof[i] && watched[i].revents != 0 {
                let count = read(descriptors[i], &buffer, buffer.count)
                if count > 0 {
                    guard data[0].count + data[1].count + count <= outputLimit else { return result(.outputLimit) }
                    data[i].append(contentsOf: buffer.prefix(count))
                } else if count == 0 { eof[i] = true }
                else if errno != EAGAIN && errno != EINTR { return result(.ioFailure) }
            }
        }
    }
}
