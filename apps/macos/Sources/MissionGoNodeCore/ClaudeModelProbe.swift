import Darwin
import Foundation

/// Ask the same local Claude CLI that runs dispatched work for its picker.
/// Safe mode disables hooks and other startup customizations while retaining
/// authentication and model selection. No user message or model request is sent.
enum ClaudeModelProbe {
    static let timeout: TimeInterval = 30
    static let arguments = [
        "--safe-mode", "--strict-mcp-config", "--no-chrome",
        "--output-format", "stream-json", "--verbose",
        "--input-format", "stream-json", "--permission-mode", "plan",
    ]

    static func options(fromLine line: Data, requestId: String) -> [AgentModelOption]? {
        guard let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              event["type"] as? String == "control_response",
              let response = event["response"] as? [String: Any],
              response["request_id"] as? String == requestId,
              response["subtype"] as? String == "success",
              let body = response["response"] as? [String: Any]
        else { return nil }
        return ClaudeModelCatalog.options(fromInitialize: body)
    }

    static func fetch(environment: ShellEnvironment, timeout: TimeInterval = ClaudeModelProbe.timeout) -> [AgentModelOption]? {
        guard let executable = environment.which("claude") else { return nil }
        let requestId = UUID().uuidString
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments + ["--session-id", UUID().uuidString]
        var childEnvironment = ClaudeProcessEnvironment.unattended(environment.environment)
        childEnvironment["CLAUDE_CODE_ENTRYPOINT"] = "sdk-ts"
        process.environment = childEnvironment
        let input = Pipe()
        let output = Pipe()
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        guard let request = try? JSONSerialization.data(withJSONObject: [
            "type": "control_request", "request_id": requestId,
            "request": ["subtype": "initialize"],
        ]) else { return nil }
        let owner = ShortProcess(process, pipes: [input, output])
        defer { owner.close() }
        do { try process.run() } catch { return nil }
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        guard ShortProcess.write(request + Data([0x0a]), to: input.fileHandleForWriting, deadline: deadline) else { return nil }

        let descriptor = output.fileHandleForReading.fileDescriptor
        let flags = fcntl(descriptor, F_GETFL)
        guard flags >= 0, fcntl(descriptor, F_SETFL, flags | O_NONBLOCK) >= 0 else { return nil }
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 8192)
        while ProcessInfo.processInfo.systemUptime < deadline && buffer.count < 1_000_000 {
            var watched = pollfd(fd: descriptor, events: Int16(POLLIN), revents: 0)
            let pollResult = poll(&watched, 1, 200)
            if pollResult < 0 { if errno == EINTR { continue }; return nil }
            if pollResult == 0 { continue }
            let count = read(descriptor, &chunk, chunk.count)
            if count < 0, errno == EAGAIN || errno == EINTR { continue }
            if count <= 0 { return nil }
            buffer.append(contentsOf: chunk.prefix(count))
            while let end = buffer.firstIndex(of: 0x0a) {
                let line = buffer.prefix(upTo: end)
                buffer.removeSubrange(...end)
                if let options = options(fromLine: Data(line), requestId: requestId) {
                    return options
                }
            }
        }
        return nil
    }
}
