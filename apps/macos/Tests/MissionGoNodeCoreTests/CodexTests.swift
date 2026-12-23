import XCTest
@testable import MissionGoNodeCore

private func ok(_ stdout: String) -> CommandResult {
    return CommandResult(code: 0, stdout: stdout, stderr: "")
}

private let mcpReady = #"[{"name":"missiongo","enabled":true,"disabled_reason":null,"transport":{"type":"streamable_http","url":"https://missiongo.test/mcp"},"auth_status":"o_auth"}]"#

/// Stands in for `codex app-server daemon start`: counts the calls and, when
/// given a path, starts listening there the way the real daemon does.
private final class FakeDaemon: @unchecked Sendable {
    let starts = Locked(0)
    private let listener = Locked<Int32?>(nil)
    private let socketPath: String?

    init(bringsUp socketPath: String? = nil) {
        self.socketPath = socketPath
    }

    func start() -> CommandResult {
        starts.withLock { $0 += 1 }
        guard let socketPath else { return CommandResult(code: 1, stdout: "", stderr: "daemon refused to start\n") }
        listener.withLock { current in
            if current == nil { current = try? listeningSocket(at: socketPath) }
        }
        return ok(#"{"status":"started","backend":"pid"}"#)
    }

    func stop() {
        listener.withLock { descriptor in
            if let open = descriptor { _ = close(open) }
            descriptor = nil
        }
    }

    deinit {
        listener.current.map { _ = close($0) }
    }
}

/// A `codex` that answers the commands the preflight runs.
private func fakeCodex(
    login: CommandResult = CommandResult(code: 0, stdout: "", stderr: "Logged in using ChatGPT\n"),
    mcp: CommandResult = ok(mcpReady),
    daemon: FakeDaemon = FakeDaemon()
) -> CommandRunner {
    return { file, args in
        precondition(file.hasSuffix("codex"), "unexpected command: \(file)")
        switch args.first {
        case "--version": return ok("codex-cli 0.154.0\n")
        case "login": return login
        case "mcp": return mcp
        case "app-server":
            precondition(args == ["app-server", "daemon", "start"], "unexpected args: \(args)")
            return daemon.start()
        default: preconditionFailure("unexpected args: \(args)")
        }
    }
}

/// A PATH holding an executable `codex`, so binary lookup finds one.
private func codexOnPath() throws -> ShellEnvironment {
    let bin = FileManager.default.temporaryDirectory.appendingPathComponent("mg-codex-bin-\(UUID().uuidString)").path
    try FileManager.default.createDirectory(atPath: bin, withIntermediateDirectories: true)
    try Data("#!/bin/sh\nexit 0\n".utf8).write(to: URL(fileURLWithPath: "\(bin)/codex"))
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: "\(bin)/codex")
    return ShellEnvironment(path: "\(bin):/usr/bin:/bin", base: [:])
}

/// A short temporary directory: a Unix socket path must fit in 104 bytes.
func shortTemporaryDirectory() throws -> String {
    let path = "/tmp/mg-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
    return path
}

/// A listening Unix socket at `path`, so the path is a socket and not a file.
func listeningSocket(at path: String) throws -> Int32 {
    let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(path.utf8)) }
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    let bound = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    guard bound == 0, listen(descriptor, 4) == 0 else {
        throw NSError(domain: "test", code: Int(errno), userInfo: [NSLocalizedDescriptionKey: String(cString: strerror(errno))])
    }
    return descriptor
}

/// Stands in for the app-server: one connection, the WebSocket handshake, then
/// a scripted answer for each request it receives.
final class FakeAppServer: @unchecked Sendable {
    let path: String
    private let listener: Int32
    let received = Locked<[String]>([])
    let clientClosed = Locked(false)
    private let connected = Locked<Int32?>(nil)
    private let finished = DispatchSemaphore(value: 0)

    /// Given a request, the messages to send back, in order.
    init(path: String? = nil, connections: Int = 1,
         rawRespond: (@Sendable ([String: Any]) -> [UInt8]?)? = nil,
         respond: @escaping @Sendable ([String: Any]) -> [[String: Any]]) throws {
        self.path = try path ?? shortTemporaryDirectory() + "/c.sock"
        listener = try listeningSocket(at: self.path)
        let listener = self.listener
        DispatchQueue.global().async { [self] in
            defer { finished.signal() }
            func serve(_ connection: Int32) {
                connected.withLock { $0 = connection }
                defer { connected.withLock { $0 = nil; close(connection) } }
                var buffer: [UInt8] = []
                func readMore() -> Bool {
                    var chunk = [UInt8](repeating: 0, count: 65_536)
                    let count = recv(connection, &chunk, chunk.count, 0)
                    guard count > 0 else { return false }
                    buffer += chunk[..<count]
                    return true
                }
                func send(_ bytes: [UInt8]) {
                    bytes.withUnsafeBytes { raw in
                        var offset = 0
                        while offset < raw.count {
                            let count = Darwin.send(connection, raw.baseAddress!.advanced(by: offset), raw.count - offset, 0)
                            guard count > 0 else { return }
                            offset += count
                        }
                    }
                }
                let terminator = Array("\r\n\r\n".utf8)
                while buffer.firstRange(of: terminator) == nil {
                    guard readMore() else { return }
                }
                let end = buffer.firstRange(of: terminator)!
                let head = String(decoding: buffer[..<end.lowerBound], as: UTF8.self)
                buffer.removeSubrange(..<end.upperBound)
                let key = head.components(separatedBy: "\r\n")
                    .first { $0.lowercased().hasPrefix("sec-websocket-key:") }?
                    .split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces) ?? ""
                send(Array("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(WebSocketFrame.acceptValue(key: key))\r\n\r\n".utf8))
                while true {
                    guard let frame = try? WebSocketFrame.decode(&buffer) else {
                        guard readMore() else { return }
                        continue
                    }
                    if frame.opcode == WebSocketFrame.close {
                        clientClosed.withLock { $0 = true }
                        return
                    }
                    let text = String(decoding: frame.payload, as: UTF8.self)
                    received.withLock { $0.append(text) }
                    guard let message = try? JSONSerialization.jsonObject(with: Data(frame.payload)) as? [String: Any] else { continue }
                    if let bytes = rawRespond?(message) { send(bytes); continue }
                    for answer in respond(message) {
                        let data = try! JSONSerialization.data(withJSONObject: answer)
                        send(WebSocketFrame.encode(opcode: WebSocketFrame.text, payload: Array(data), mask: nil))
                    }
                }
            }
            for _ in 0..<connections {
                let connection = accept(listener, nil, nil)
                guard connection >= 0 else { return }
                serve(connection)
            }
        }
    }

    func disconnectClient() {
        connected.withLock { if let descriptor = $0 { _ = shutdown(descriptor, SHUT_RDWR) } }
    }

    func waitUntilDone() {
        _ = finished.wait(timeout: .now() + 5)
        close(listener)
    }

    var methods: [String] {
        return received.current.compactMap { text in
            (try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])?["method"] as? String
        }
    }

    func params(of method: String) -> [String: Any]? {
        for text in received.current {
            guard let message = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
                  message["method"] as? String == method
            else { continue }
            return message["params"] as? [String: Any]
        }
        return nil
    }

    /// Answers every request the way the real app-server did in the spike.
    static func happy(
        threadId: String = "01a09f35-d6fa-7eb2-9d90-1352cf2fb661",
        accountResult: [String: Any]? = nil,
        accountStartupFailures: Int = 0
    ) throws -> FakeAppServer {
        let remainingAccountFailures = Locked(accountStartupFailures)
        return try FakeAppServer { message in
            guard let id = message["id"], let method = message["method"] as? String else { return [] }
            switch method {
            case "thread/start":
                let params = message["params"] as? [String: Any] ?? [:]
                let cwd = params["cwd"] as? String ?? "/repo"
                let roots = params["runtimeWorkspaceRoots"] as? [String] ?? [cwd]
                return [
                    // Notifications and a server request arrive before the answer.
                    ["jsonrpc": "2.0", "method": "thread/started", "params": ["thread": ["id": threadId]]],
                    ["jsonrpc": "2.0", "id": 900, "method": "item/commandExecution/requestApproval", "params": [:]],
                    ["jsonrpc": "2.0", "id": id, "result": [
                        "thread": ["id": threadId], "cwd": cwd,
                        "approvalsReviewer": params["approvalsReviewer"] ?? "user",
                        "approvalPolicy": "on-request", "runtimeWorkspaceRoots": roots,
                        "sandbox": ["type": "workspaceWrite", "writableRoots": roots.filter { $0 != cwd }],
                    ]],
                ]
            case "mcpServer/tool/call":
                let shouldFail = remainingAccountFailures.withLock { remaining in
                    guard remaining > 0 else { return false }
                    remaining -= 1
                    return true
                }
                if shouldFail {
                    return [["id": id, "error": [
                        "code": -32603,
                        "message": "failed to get client: MCP startup failed: MCP client startup timed out after 30s",
                    ]]]
                }
                if let accountResult { return [["id": id, "result": accountResult]] }
                return [["id": id, "result": ["structuredContent": [
                    "capabilities": ["canComment": true, "writeTools": ["append_comment", "claim_item"]],
                    "skill": ["expectedVersion": "5.8.0"],
                ]]]]
            case "turn/start":
                return [["jsonrpc": "2.0", "id": id, "result": ["turn": ["id": "turn-1"]]]]
            default:
                return [["jsonrpc": "2.0", "id": id, "result": [:]]]
            }
        }
    }
}

final class CodexModesTests: XCTestCase {
    func testEveryModeKeepsTheSandboxAndOnRequestApprovals() {
        XCTAssertEqual(CodexModes.allowed, ["default", "auto", "read-only", "full-access"])
        for mode in CodexModes.allowed.filter({ $0 != "full-access" }) {
            let settings = CodexModes.threadSettings(for: mode)
            XCTAssertEqual(settings?.sandbox, mode == "read-only" ? "read-only" : "workspace-write", mode)
            XCTAssertEqual(settings?.approvalPolicy, "on-request", mode)
        }
        XCTAssertEqual(CodexModes.threadSettings(for: "plan")?.approvalsReviewer, "auto_review")
        XCTAssertEqual(CodexModes.threadSettings(for: "default")?.approvalsReviewer, "user")
        XCTAssertEqual(CodexModes.threadSettings(for: "auto")?.approvalsReviewer, "auto_review")
    }

    func testRefusesEverythingElse() {
        for mode in ["full-access", "never", "danger-full-access", "bypassPermissions", "acceptEdits", "", "plan "] {
            XCTAssertNil(CodexModes.threadSettings(for: mode), mode)
        }
    }

    func testTheModeListIsOneLiteralLineForTheRepositoryCheck() throws {
        // scripts compare this line against CODEX_MODES in packages/domain.
        let source = try String(contentsOfFile: #filePath.replacingOccurrences(
            of: "Tests/MissionGoNodeCoreTests/CodexTests.swift", with: "Sources/MissionGoNodeCore/CodexModes.swift"
        ))
        XCTAssertTrue(source.contains(#"["default", "auto", "read-only", "full-access"]"#))
    }
}

final class PlanPromptTests: XCTestCase {
    func testClientsHonorSingleApprovalWithoutForcingNativePlanMode() throws {
        for client in [LaunchPrompt.Client.claudeCode, .codex, .openCode] {
            let prompt = try LaunchPrompt.build(itemKeys: ["HG-8"], dispatchId: "abc", mode: "plan", client: client)
            XCTAssertTrue(prompt.contains("领取记录任务归属，不要求方案批准"))
            XCTAssertTrue(prompt.contains("同一方案与范围只批准一次，原生或 MissionGo 任一入口的明确人工批准均有效"))
            XCTAssertTrue(prompt.contains("将已批准的固定文档及摘要作为计划评论和附件"))
            XCTAssertTrue(prompt.contains("先完整读取条目并调查可核查事实，再集中澄清必要取舍"))
            XCTAssertEqual(prompt.contains("仅当明确选择了原生"), client != .codex)
            XCTAssertEqual(prompt.contains("方案审批不切换"), client != .codex)
            XCTAssertEqual(prompt.contains("自动审查仅处理技术权限请求"), client == .codex)
        }
    }

    func testEveryModeKeepsClaimingIndependentOfApproval() throws {
        for mode in ["default", "auto", "acceptEdits"] {
            XCTAssertTrue(try LaunchPrompt.build(itemKeys: ["HG-8"], dispatchId: "abc", mode: mode).contains("领取记录任务归属，不要求方案批准"), mode)
        }
    }
}

final class CodexProtocolTests: XCTestCase {
    func testThreadStartCarriesTheRepositoryAndTheModeSettings() throws {
        let plan = CodexProtocol.threadStartParams(cwd: "/repo", settings: CodexModes.threadSettings(for: "plan")!)
        XCTAssertEqual(plan["cwd"] as? String, "/repo")
        XCTAssertEqual(plan["sandbox"] as? String, "workspace-write")
        XCTAssertEqual(plan["approvalPolicy"] as? String, "on-request")
        XCTAssertEqual(plan["approvalsReviewer"] as? String, "auto_review")
        XCTAssertEqual(plan["runtimeWorkspaceRoots"] as? [String], ["/repo"])

        let auto = CodexProtocol.threadStartParams(cwd: "/repo", settings: CodexModes.threadSettings(for: "auto")!)
        XCTAssertEqual(auto["approvalsReviewer"] as? String, "auto_review")
        let manual = CodexProtocol.threadStartParams(cwd: "/repo", settings: CodexModes.threadSettings(for: "default")!)
        XCTAssertEqual(manual["approvalsReviewer"] as? String, "user")
    }

    func testTurnStartSendsThePromptAsOneTextInput() throws {
        let params = CodexProtocol.turnStartParams(threadId: "t1", prompt: "do it")
        XCTAssertEqual(params["threadId"] as? String, "t1")
        let input = params["input"] as? [[String: Any]]
        XCTAssertEqual(input?.count, 1)
        XCTAssertEqual(input?.first?["type"] as? String, "text")
        XCTAssertEqual(input?.first?["text"] as? String, "do it")
        XCTAssertNil(params["clientUserMessageId"])
        XCTAssertEqual(
            CodexProtocol.turnStartParams(threadId: "t1", prompt: "do it", clientUserMessageId: "command-1")["clientUserMessageId"] as? String,
            "command-1"
        )
    }

    func testTurnSteerPinsTheActiveTurnAndClientMessage() throws {
        let params = CodexProtocol.turnSteerParams(
            threadId: "t1", turnId: "turn-1", prompt: "focus here", clientUserMessageId: "command-1", imagePaths: ["/synthetic/reference.png"]
        )
        XCTAssertEqual(params["threadId"] as? String, "t1")
        XCTAssertEqual(params["expectedTurnId"] as? String, "turn-1")
        XCTAssertEqual(params["clientUserMessageId"] as? String, "command-1")
        let input = params["input"] as? [[String: Any]]
        XCTAssertEqual(input?.first?["type"] as? String, "text")
        XCTAssertEqual(input?.first?["text"] as? String, "focus here")
        XCTAssertEqual(input?.last?["type"] as? String, "localImage")
        XCTAssertEqual(input?.last?["path"] as? String, "/synthetic/reference.png")
    }

    func testReadsOnlyUserVisibleThreadItems() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: [
            "thread": [
                "status": ["type": "idle"],
                "updatedAt": 1_797_808_200_123 as NSNumber,
                "turns": [[
                    "id": "turn-1",
                    "items": [
                        [
                            "id": "u1", "type": "userMessage", "createdAt": "2026-09-22T01:02:03.000Z",
                            "content": [["type": "text", "text": "Please continue"]],
                        ],
                        ["id": "r1", "type": "reasoning", "summary": ["private reasoning"]],
                        ["id": "p1", "type": "plan", "created_at": 1_797_808_201 as NSNumber, "text": "1. Inspect\n2. Fix"],
                        [
                            "id": "a1", "type": "agentMessage", "text": "Choose a scope", "phase": "commentary",
                            "questions": [["title": "Scope", "options": ["small", "complete"]]],
                        ],
                    ],
                ]],
            ],
        ])

        XCTAssertEqual(snapshot.status, "idle")
        XCTAssertEqual(snapshot.messages.map(\.sourceId), ["u1", "p1", "a1"])
        XCTAssertEqual(snapshot.messages.map(\.role), ["user", "plan", "agent"])
        XCTAssertEqual(snapshot.messages[0].occurredAt, "2026-09-22T01:02:03.000Z")
        XCTAssertEqual(snapshot.messages[1].occurredAt, "2026-12-20T23:10:01.000Z")
        XCTAssertEqual(snapshot.messages.last?.questions, [AgentSessionQuestion(title: "Scope", options: ["small", "complete"])])
        XCTAssertEqual(snapshot.activityAt, "2026-12-20T23:10:01.000Z")
    }

    func testGeneratedImageBecomesAnExplicitPreviewReferenceWithoutToolPayloads() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"], "turns": [["id": "turn", "items": [
                ["id": "image", "type": "imageGeneration", "status": "completed", "savedPath": "/tmp/fixture-output/my image.png", "result": "private-base64", "revisedPrompt": "private prompt"],
                ["id": "pending", "type": "imageGeneration", "status": "inProgress", "savedPath": "/tmp/fixture-output/pending.png"],
                ["id": "failure", "type": "imageGeneration", "status": "completed", "failure": ["type": "error"], "savedPath": "/tmp/fixture-output/failed.png"],
                ["id": "other", "type": "imageGeneration", "status": "completed", "savedPath": "/tmp/fixture-output/private.txt"],
                ["id": "view", "type": "imageView", "path": "/tmp/fixture-output/input.png"]
            ]]]
        ]])
        XCTAssertEqual(snapshot.messages.count, 1)
        XCTAssertEqual(snapshot.messages.first?.sourceId, "image")
        XCTAssertEqual(snapshot.messages.first?.turnId, "turn")
        XCTAssertEqual(snapshot.messages.first?.text, "![image](<file:///tmp/fixture-output/my%20image.png>)")
        XCTAssertFalse(snapshot.messages[0].text.contains("private"))
    }

    func testThreadReadRestoresAnsweredQuestionFromExistingTranscript() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"],
            "turns": [["id": "turn-1", "items": [
                ["id": "q1", "type": "agentMessage", "text": "Choose",
                 "questions": [["title": "Scope", "options": ["Small", "Full"]]]],
                ["id": "a1", "type": "userMessage", "content": [["type": "text", "text": "Full"]]],
            ]]],
        ]])
        XCTAssertEqual(snapshot.messages[0].questions?.first?.answered, "Full")
    }

    func testNormalizesCodexSourceActivityTimestamps() {
        XCTAssertEqual(
            CodexProtocol.sourceActivityTimestamp("2026-09-21T05:30:00Z"),
            "2026-09-21T05:30:00.000Z"
        )
        XCTAssertNil(CodexProtocol.sourceActivityTimestamp("not-a-date"))
    }

    func testReadsTheActiveTurnIdForSameTurnSteering() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: [
            "thread": [
                "status": ["type": "active"],
                "turns": [
                    ["id": "turn-1", "status": "completed", "items": []],
                    ["id": "turn-2", "status": "inProgress", "items": []],
                ],
            ],
        ])

        XCTAssertEqual(snapshot.status, "active")
        XCTAssertEqual(snapshot.activeTurnId, "turn-2")
    }

    func testTreatsAnUnloadedThreadAsIdleBecauseReplyResumesIt() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: [
            "thread": ["status": ["type": "notLoaded"], "turns": []],
        ])

        XCTAssertEqual(snapshot.status, "idle")
    }

    func testReadAndResumeParametersKeepTheNativeThreadId() {
        XCTAssertEqual(CodexProtocol.threadReadParams(threadId: "t1")["includeTurns"] as? Bool, true)
        XCTAssertEqual(CodexProtocol.threadReadParams(threadId: "t1")["threadId"] as? String, "t1")
        XCTAssertEqual(CodexProtocol.threadResumeParams(threadId: "t1")["threadId"] as? String, "t1")
        XCTAssertEqual(CodexProtocol.turnInterruptParams(threadId: "t1", turnId: "r1")["turnId"] as? String, "r1")
    }

    func testArchivedThreadListingIncludesAppServerThreadsAndParsesPagination() throws {
        let params = CodexProtocol.archivedThreadListParams(cursor: "next-page")
        XCTAssertEqual(params["archived"] as? Bool, true)
        XCTAssertEqual(params["cursor"] as? String, "next-page")
        XCTAssertTrue((params["sourceKinds"] as? [String])?.contains("appServer") == true)
        let page = try CodexProtocol.threadListPage([
            "data": [["id": "thread-1"], ["id": "thread-2"]],
            "nextCursor": "page-2",
        ])
        XCTAssertEqual(page.ids, Set(["thread-1", "thread-2"]))
        XCTAssertEqual(page.nextCursor, "page-2")
    }

    func testOnlyAPlainIdBecomesALink() {
        XCTAssertEqual(
            CodexProtocol.threadLink("01a09f35-d6fa-7eb2-9d90-1352cf2fb661"),
            "codex://threads/01a09f35-d6fa-7eb2-9d90-1352cf2fb661"
        )
        for id in ["", "a/b", "a?b", "a b", "a\n", String(repeating: "a", count: 101)] {
            XCTAssertNil(CodexProtocol.threadLink(id), id)
        }
    }
}

final class WebSocketFrameTests: XCTestCase {
    func testComputesTheAcceptValueFromTheRFCExample() {
        XCTAssertEqual(WebSocketFrame.acceptValue(key: "dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    }

    func testRefusesAServerThatDidNotSwitchOrAnsweredTheWrongKey() {
        let key = "dGhlIHNhbXBsZSBub25jZQ=="
        XCTAssertNil(WebSocketFrame.handshakeProblem(
            response: "HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", key: key
        ))
        XCTAssertEqual(WebSocketFrame.handshakeProblem(response: "HTTP/1.1 404 Not Found", key: key), "HTTP/1.1 404 Not Found")
        XCTAssertNotNil(WebSocketFrame.handshakeProblem(response: "HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: nope", key: key))
    }

    func testRoundTripsMaskedFramesOfEveryLengthEncoding() throws {
        for size in [0, 5, 125, 126, 65_535, 65_536] {
            let payload = (0..<size).map { UInt8($0 % 251) }
            var buffer = WebSocketFrame.encode(opcode: WebSocketFrame.text, payload: payload, mask: [1, 2, 3, 4])
            let frame = try WebSocketFrame.decode(&buffer)
            XCTAssertEqual(frame, WebSocketFrame.Frame(fin: true, opcode: WebSocketFrame.text, payload: payload), "\(size)")
            XCTAssertTrue(buffer.isEmpty)
        }
    }

    func testWaitsForAFrameThatHasNotFullyArrived() throws {
        let whole = WebSocketFrame.encode(opcode: WebSocketFrame.text, payload: Array("hello".utf8), mask: nil)
        var partial = Array(whole.dropLast())
        XCTAssertNil(try WebSocketFrame.decode(&partial))
        XCTAssertEqual(partial.count, whole.count - 1)
    }

    func testRefusesAnAbsurdLength() {
        var buffer: [UInt8] = [0x81, 127, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]
        XCTAssertThrowsError(try WebSocketFrame.decode(&buffer))
    }
}

final class CodexAppServerControlTests: XCTestCase {
    func testConversationExcludesToolPayloadsButKeepsOriginalText() throws {
        let tools = ["commandExecution", "mcpToolCall", "dynamicToolCall", "webSearch", "fileChange", "reasoning"]
        let items: [[String: Any]] = tools.map { ["id": $0, "type": $0, "text": "private"] } + [
            ["id": "reply", "type": "agentMessage", "text": "  {\"result\": true}  ", "phase": "commentary"]
        ]
        let input: [String: Any] = ["thread": ["status": ["type": "idle"], "turns": [["id": "turn", "items": items]]]]
        XCTAssertEqual(try CodexProtocol.threadSnapshot(fromRead: input).messages.map(\.text), ["  {\"result\": true}  "])
        XCTAssertEqual(try CodexProtocol.threadSnapshot(fromRead: input, includeExecutionItems: true).messages.count, 7)
    }

    func testExplicitLiveSourceRestoresVisibleMessagesWithoutNativeInput() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let socket = env["MISSIONGO_TEST_CODEX_SOCKET"], let thread = env["MISSIONGO_TEST_CODEX_THREAD"] else {
            throw XCTSkip("Requires an explicitly selected read-only native source")
        }
        let snapshot = try await CodexAppServerControl().readThread(socketPath: socket, threadId: thread)
        XCTAssertEqual(snapshot.messages.filter { $0.role == "agent" }.count, 6)
        XCTAssertEqual(snapshot.messages.filter { $0.role == "plan" }.count, 1)
        XCTAssertEqual(snapshot.messages.filter { $0.role == "user" }.count, 1)
        XCTAssertEqual(snapshot.history?.complete, true)
    }
    func testItemReadFailureNeverPublishesTurnSummaryAsConversation() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            switch message["method"] as? String {
            case "thread/read":
                return [["id": id, "result": ["thread": ["id": "thread", "status": ["type": "idle"]]]]]
            case "thread/turns/list":
                return [["id": id, "result": ["data": [["id": "turn", "status": "completed", "items": [
                    ["id": "summary", "type": "agentMessage", "text": "Summary must never become the transcript"]]]]]]]
            case "thread/items/list":
                return [["id": id, "error": ["code": -32603, "message": "Unavailable"]]]
            default: return [["id": id, "result": [:]]]
            }
        }
        let snapshot = try await CodexAppServerControl().readThread(socketPath: server.path, threadId: "thread")
        server.waitUntilDone()
        XCTAssertTrue(snapshot.messages.isEmpty)
        XCTAssertEqual(snapshot.history?.complete, false)
        XCTAssertEqual(snapshot.history?.error, "unavailable")
        XCTAssertEqual(snapshot.status, "idle")
    }

    func testItemHistoryRestoresCommentaryAndPlanMissingFromTurnSummary() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            var result: [String: Any] = ["data": []]
            switch message["method"] as? String {
            case "thread/read": result = ["thread": ["id": "thread", "status": ["type": "idle"]]]
            case "thread/turns/list": result = ["data": [["id": "turn", "status": "completed", "items": [
                ["id": "user", "type": "userMessage", "content": [["type": "text", "text": "Start"]]]]]]]
            case "thread/items/list":
                let items: [[String: Any]] = [["id": "user", "type": "userMessage", "content": [["type": "text", "text": "Start"]]]]
                    + (1...6).map { ["id": "comment-\($0)", "type": "agentMessage", "phase": "commentary", "text": "Progress \($0)"] }
                    + [["id": "plan", "type": "plan", "text": "Reviewed plan"]]
                result = ["data": items.reversed().map { ["turnId": "turn", "item": $0, "startedAtMs": 1_793_851_200_000] }]
            default: break
            }
            return [["id": id, "result": result]]
        }
        let snapshot = try await CodexAppServerControl().readThread(socketPath: server.path, threadId: "thread")
        server.waitUntilDone()
        XCTAssertEqual(snapshot.messages.map(\.role), ["user"] + Array(repeating: "agent", count: 6) + ["plan"])
        XCTAssertEqual(snapshot.messages.last?.text, "Reviewed plan")
        XCTAssertEqual(snapshot.history?.complete, true)
        XCTAssertNotNil(snapshot.messages.first?.occurredAt)
        XCTAssertFalse(server.methods.contains("thread/resume"))
        XCTAssertEqual(server.params(of: "thread/read")?["includeTurns"] as? Bool, false)
    }

    func testOversizedHistoryOnOldServerRetainsLiveMetadata() async throws {
        let server = try FakeAppServer(connections: 1, rawRespond: { message in
            if (message["params"] as? [String: Any])?["includeTurns"] as? Bool == true {
                return [0x81, 127, 0, 0, 0, 0, 1, 0, 0, 1]
            }
            return nil
        }) { message in
            guard let id = message["id"] else { return [] }
            switch message["method"] as? String {
            case "thread/read": return [["id": id, "result": ["thread": ["id": "long-thread", "status": ["type": "idle"]]]]]
            case "thread/turns/list": return [["id": id, "error": ["code": -32601, "message": "Method not found"]]]
            default: return [["id": id, "result": ["data": []]]]
            }
        }
        let snapshot = try await CodexAppServerControl().readThread(socketPath: server.path, threadId: "long-thread")
        server.waitUntilDone()
        XCTAssertTrue(snapshot.historyLimited)
        XCTAssertEqual(snapshot.status, "idle")
        XCTAssertTrue(snapshot.messages.isEmpty)
    }

    func testOversizedSingleSummaryKeepsRuntimeActiveWithoutInventingATurn() async throws {
        let server = try FakeAppServer(connections: 1, rawRespond: { message in
            if (message["params"] as? [String: Any])?["includeTurns"] as? Bool == true
                || message["method"] as? String == "thread/turns/list" {
                return [0x81, 127, 0, 0, 0, 0, 1, 0, 0, 1]
            }
            return nil
        }) { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "long-thread", "status": ["type": "active"]]] : ["data": []]
            return [["id": id, "result": result]]
        }
        let snapshot = try await CodexAppServerControl().readThread(socketPath: server.path, threadId: "long-thread")
        server.waitUntilDone()
        XCTAssertTrue(snapshot.historyLimited)
        XCTAssertEqual(snapshot.status, "active")
        XCTAssertNil(snapshot.activeTurnId)
    }

    func testReplyRecoversUsingOnlyTheLatestFailedTurnAfterMetadataOnlyResume() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            var result: [String: Any] = [:]
            if message["method"] as? String == "thread/resume" {
                result = ["thread": ["id": "thread-1", "status": ["type": "systemError"], "turns": []]]
            } else if message["method"] as? String == "thread/turns/list" {
                result = ["data": [["id": "failed-turn", "status": "failed", "items": [],
                    "error": ["codexErrorInfo": "serverOverloaded"]]]]
            }
            return [["id": id, "result": result]]
        }
        try await CodexAppServerControl().sendMessage(socketPath: server.path, threadId: "thread-1", text: "Continue",
            clientUserMessageId: "reply", overrides: nil)
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "thread/turns/list", "turn/start"])
        XCTAssertEqual(server.params(of: "thread/resume")?["excludeTurns"] as? Bool, true)
        XCTAssertEqual(server.params(of: "thread/turns/list")?["limit"] as? Int, 1)
    }

    func testRecentAndHistoricalItemPagesKeepSourceOrderInsideOneLongTurn() async throws {
        let server = try FakeAppServer(connections: 2) { message in
            guard let id = message["id"] else { return [] }
            var result: [String: Any] = ["data": []]
            if message["method"] as? String == "thread/read" {
                result = ["thread": ["id": "thread", "status": ["type": "active"]]]
            } else if message["method"] as? String == "thread/turns/list" {
                result = ["data": [["id": "live", "status": "inProgress", "items": []]]]
            } else if message["method"] as? String == "thread/items/list" {
                let n = Int((message["params"] as? [String: Any])?["cursor"] as? String ?? "0")!
                result = ["data": (n..<n+50).map { index in ["turnId": "live", "startedAtMs": 1_793_851_200_000,
                    "item": ["id": "message-\(index)", "type": "agentMessage", "text": "Progress \(index)"]] }, "nextCursor": String(n+50)]
            }
            return [["id": id, "result": result]]
        }
        let control = CodexAppServerControl()
        let recent = try await control.readThread(socketPath: server.path, threadId: "thread")
        XCTAssertEqual(recent.messages.map(\.sourceId), (0..<50).reversed().map { "message-\($0)" })
        XCTAssertEqual(recent.history?.cursor, "items-v1:50")
        XCTAssertEqual(recent.history?.complete, false)
        XCTAssertEqual(recent.activeTurnId, "live")
        let older = try await control.readHistoryPage(socketPath: server.path, threadId: "thread", cursor: "items-v1:50")
        XCTAssertEqual(older.messages.map(\.sourceId), (50..<100).reversed().map { "message-\($0)" })
        XCTAssertEqual(older.nextCursor, "items-v1:100")
        server.waitUntilDone()
        XCTAssertFalse(server.methods.contains("thread/resume"))
    }

    func testOlderItemPageFailureKeepsConfirmedMessagesAndRetryCursor() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            var result: [String: Any] = ["data": []]
            if message["method"] as? String == "thread/items/list" {
                if (message["params"] as? [String: Any])?["cursor"] != nil {
                    return [["id": id, "error": ["code": -32603, "message": "Older page unavailable"]]]
                }
                result = ["data": [["turnId": "live", "item": ["id": "answer", "type": "agentMessage", "text": "Latest"]]], "nextCursor": "older"]
            } else if message["method"] as? String == "thread/turns/list" {
                result = ["data": [["id": "live", "status": "inProgress", "items": []]]]
            } else if message["method"] as? String == "thread/read" {
                result = ["thread": ["id": "thread", "status": ["type": "active"]]]
            }
            return [["id": id, "result": result]]
        }
        let snapshot = try await CodexAppServerControl().readThread(socketPath: server.path, threadId: "thread")
        server.waitUntilDone()
        XCTAssertEqual(snapshot.messages.map(\.text), ["Latest"])
        XCTAssertEqual(snapshot.activeTurnId, "live")
        XCTAssertEqual(snapshot.history?.cursor, "items-v1:older")
        XCTAssertEqual(snapshot.history?.error, "unavailable")
    }

    func testHistoricalCursorCyclesFailInsteadOfRepeatingTheSamePage() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "paged-thread", "status": ["type": "idle"]]]
                : ["data": [], "nextCursor": "same"]
            return [["id": id, "result": result]]
        }
        do {
            _ = try await CodexAppServerControl().readHistoryPage(socketPath: server.path, threadId: "paged-thread", cursor: "items-v1:same")
            XCTFail("Expected a repeated cursor to be rejected")
        } catch { XCTAssertTrue(error is CodexControlError) }
        server.waitUntilDone()
    }

    func testFragmentedMessageCannotBypassThePayloadBudget() throws {
        let server = try FakeAppServer(rawRespond: { message in
            guard message["id"] != nil else { return nil }
            let payload = [UInt8](repeating: 32, count: WebSocketFrame.maxPayload / 2 + 1)
            var first = WebSocketFrame.encode(opcode: WebSocketFrame.text, payload: payload, mask: nil)
            first[0] = WebSocketFrame.text // FIN unset
            return first + WebSocketFrame.encode(opcode: WebSocketFrame.continuation, payload: payload, mask: nil)
        }) { _ in [] }
        let channel = try JSONRPCWebSocket(socketPath: server.path, timeout: 5)
        XCTAssertThrowsError(try channel.call("initialize", [:])) { XCTAssertTrue($0 is WebSocketFrame.FrameTooLarge) }
        channel.close()
        server.waitUntilDone()
    }

    func testStopStateReadExcludesHistoryAndNeverResumesOrLists() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "stop-exact", "status": ["type": "active"]]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        let snapshot = try await CodexAppServerControl().readThreadStatus(socketPath: server.path, threadId: "stop-exact")
        server.waitUntilDone()
        XCTAssertEqual(snapshot.status, "active")
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read"])
        XCTAssertEqual(server.params(of: "thread/read")?["includeTurns"] as? Bool, false)
        XCTAssertEqual(server.params(of: "thread/read")?["threadId"] as? String, "stop-exact")
    }

    func testReadTimeoutReportsOnlyTransportMetadata() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], message["method"] as? String != "thread/read" else { return [] }
            return [["jsonrpc": "2.0", "id": id, "result": [:]]]
        }
        do {
            _ = try await CodexAppServerControl(readTimeout: 0.1).readThreadStatus(socketPath: server.path, threadId: "private-thread-id")
            XCTFail("Expected a read timeout")
        } catch let error as CodexReadFailure {
            XCTAssertEqual(error.stage, "thread/read")
            XCTAssertFalse(error.includesHistory)
            XCTAssertGreaterThanOrEqual(error.elapsedMilliseconds, 90)
            XCTAssertGreaterThan(error.receivedBytes, 0)
            XCTAssertFalse(error.localizedDescription.contains(server.path))
            XCTAssertFalse(error.localizedDescription.contains("private-thread-id"))
            XCTAssertTrue(error.localizedDescription.contains("尚不能确认原任务是否停止"))
        }
        server.waitUntilDone()
    }

    func testApprovalObserverAnswersTheLiveRequestOnItsOwnSocket() throws {
        let server = try FakeAppServer { message in
            guard let method = message["method"] as? String, let id = message["id"] else { return [] }
            let response: [String: Any] = ["jsonrpc": "2.0", "id": id, "result": [:]]
            if method != "thread/resume" { return [response] }
            return [response, ["jsonrpc": "2.0", "id": 900,
                "method": "item/commandExecution/requestApproval", "params": [
                    "threadId": "thread-1", "turnId": "turn-1", "itemId": "item-1",
                    "startedAtMs": 123, "command": "echo fixture"]]]
        }
        let monitor = CodexApprovalMonitor()
        monitor.watch(socketPath: server.path, threadId: "thread-1")
        defer { monitor.stop(threadId: "thread-1"); server.waitUntilDone() }
        let deadline = Date().addingTimeInterval(3)
        while monitor.snapshot(threadId: "thread-1")?.status != "pending" && Date() < deadline {
            usleep(10_000)
        }
        let approval = try XCTUnwrap(monitor.snapshot(threadId: "thread-1"))
        XCTAssertEqual(approval.action, "echo fixture")
        try monitor.answer(threadId: "thread-1", approvalId: approval.id, decision: "accept")
        while monitor.snapshot(threadId: "thread-1")?.status != "approved" && Date() < deadline {
            usleep(10_000)
        }
        XCTAssertEqual(monitor.snapshot(threadId: "thread-1")?.status, "approved")
        func serverReceivedAnswer() -> Bool {
            server.received.current.contains { text in
                guard let message = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { return false }
                return (message["id"] as? Int) == 900
                    && (message["result"] as? [String: String])?["decision"] == "accept"
            }
        }
        let deliveryDeadline = Date().addingTimeInterval(3)
        while !serverReceivedAnswer() && Date() < deliveryDeadline {
            usleep(10_000)
        }
        XCTAssertTrue(serverReceivedAnswer())
    }

    private func request(socketPath: String) -> CodexThreadRequest {
        return CodexThreadRequest(
            socketPath: socketPath, cwd: "/Users/dev/repo",
            settings: CodexModes.threadSettings(for: "plan")!, name: "Mac mini-AND-1", prompt: "使用 missiongo skill"
        )
    }

    func testStartsANamedThreadSendsTheTurnAndDisconnects() async throws {
        let server = try FakeAppServer.happy()
        let control = CodexAppServerControl(timeout: 5)
        let threadId = try await control.startThread(request(socketPath: server.path))
        server.waitUntilDone()

        XCTAssertEqual(threadId, "01a09f35-d6fa-7eb2-9d90-1352cf2fb661")
        XCTAssertEqual(server.methods, [
            "initialize", "initialized", "thread/start", "mcpServerStatus/list", "mcpServer/tool/call",
            "thread/name/set", "turn/start", "thread/unsubscribe",
        ])
        XCTAssertEqual(server.params(of: "mcpServer/tool/call")?["tool"] as? String, "get_current_account")
        XCTAssertEqual(server.params(of: "thread/start")?["cwd"] as? String, "/Users/dev/repo")
        XCTAssertEqual(server.params(of: "thread/name/set")?["name"] as? String, "Mac mini-AND-1")
        XCTAssertEqual(server.params(of: "thread/name/set")?["threadId"] as? String, threadId)
        XCTAssertEqual(server.params(of: "turn/start")?["threadId"] as? String, threadId)
        XCTAssertEqual(control.initialTurnId(threadId: threadId), "turn-1")
        // The approval request the server sent was left for the apps to answer.
        XCTAssertFalse(server.received.current.contains { $0.contains("\"id\":900") })
        XCTAssertTrue(server.clientClosed.current)
    }

    func testReportsARefusedThreadWithTheServersMessage() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], let method = message["method"] as? String else { return [] }
            if method == "thread/start" {
                return [["jsonrpc": "2.0", "id": id, "error": ["code": -32600, "message": "cwd does not exist"]]]
            }
            return [["jsonrpc": "2.0", "id": id, "result": [:]]]
        }
        do {
            _ = try await CodexAppServerControl(timeout: 5).startThread(request(socketPath: server.path))
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(error as? CodexControlError, .rpc(method: "thread/start", message: "cwd does not exist"))
        }
        server.waitUntilDone()
        XCTAssertFalse(server.methods.contains("turn/start"))
    }

    func testStartupTimeoutIsDiagnosedWithoutBlindlyRetryingTheToolCall() async throws {
        let server = try FakeAppServer.happy(accountStartupFailures: 1)
        do {
            _ = try await CodexAppServerControl(timeout: 5).startThread(request(socketPath: server.path))
            XCTFail("expected a failure")
        } catch let CodexControlError.mcpStartup(diagnostic) {
            XCTAssertEqual(diagnostic.name, "missiongo")
            XCTAssertEqual(diagnostic.threadId, "01a09f35-d6fa-7eb2-9d90-1352cf2fb661")
            XCTAssertTrue(diagnostic.error?.contains("startup timed out") == true)
        }
        server.waitUntilDone()

        XCTAssertEqual(server.methods.filter { $0 == "mcpServer/tool/call" }.count, 1)
        XCTAssertFalse(server.methods.contains("turn/start"))
        XCTAssertTrue(server.methods.contains("thread/archive"))
        XCTAssertTrue(server.methods.contains("thread/unsubscribe"))
    }

    func testStartupTimeoutCarriesAStableMcpFailureInsteadOfASecondProbe() async throws {
        let server = try FakeAppServer.happy(accountStartupFailures: 2)
        do {
            _ = try await CodexAppServerControl(timeout: 5).startThread(request(socketPath: server.path))
            XCTFail("expected a failure")
        } catch {
            guard case let CodexControlError.mcpStartup(diagnostic) = error else {
                return XCTFail("unexpected error: \(error)")
            }
            XCTAssertEqual(diagnostic.name, "missiongo")
            XCTAssertTrue(diagnostic.error?.contains("startup timed out") == true)
        }
        server.waitUntilDone()
        XCTAssertEqual(server.methods.filter { $0 == "mcpServer/tool/call" }.count, 1)
        XCTAssertFalse(server.methods.contains("turn/start"))
    }

    func testInterruptsTheExactActiveTurn() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            return [["jsonrpc": "2.0", "id": id, "result": [:]]]
        }
        try await CodexAppServerControl(timeout: 5).interruptTurn(
            socketPath: server.path,
            threadId: "thread-1",
            turnId: "turn-9"
        )
        server.waitUntilDone()

        XCTAssertEqual(server.methods, ["initialize", "initialized", "turn/interrupt"])
        XCTAssertEqual(server.params(of: "turn/interrupt")?["threadId"] as? String, "thread-1")
        XCTAssertEqual(server.params(of: "turn/interrupt")?["turnId"] as? String, "turn-9")
    }

    func testSteersTheExactActiveTurnWithAStableClientMessageId() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            return [["jsonrpc": "2.0", "id": id, "result": ["turnId": "turn-9"]]]
        }
        try await CodexAppServerControl(timeout: 5).steerMessage(
            socketPath: server.path,
            threadId: "thread-1",
            turnId: "turn-9",
            text: "Focus on the failing test",
            clientUserMessageId: "command-1"
        )
        server.waitUntilDone()

        XCTAssertEqual(server.methods, ["initialize", "initialized", "turn/steer"])
        let params = server.params(of: "turn/steer")
        XCTAssertEqual(params?["threadId"] as? String, "thread-1")
        XCTAssertEqual(params?["expectedTurnId"] as? String, "turn-9")
        XCTAssertEqual(params?["clientUserMessageId"] as? String, "command-1")
        let input = params?["input"] as? [[String: Any]]
        XCTAssertEqual(input?.first?["text"] as? String, "Focus on the failing test")
    }

    func testExternalThreadReadUsesOnlyTheExactIdWithoutListingOtherConversations() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], let method = message["method"] as? String else { return [] }
            let result: [String: Any] = method == "thread/read"
                ? ["thread": ["id": "external-exact", "status": ["type": "idle"], "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        let snapshot = try await CodexAppServerControl(timeout: 5).readExternalThread(socketPath: server.path, threadId: "external-exact")
        server.waitUntilDone()
        XCTAssertEqual(snapshot.status, "idle")
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read", "thread/turns/list"])
        XCTAssertEqual(server.params(of: "thread/read")?["threadId"] as? String, "external-exact")
    }

    func testArtifactReadAcceptsExactUnloadedHistoryWithoutResumingOrListing() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "artifact-exact", "status": ["type": "notLoaded"], "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        _ = try await CodexAppServerControl(timeout: 5).readArtifactThread(socketPath: server.path, threadId: "artifact-exact")
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read", "thread/turns/list"])
        XCTAssertEqual(server.params(of: "thread/read")?["threadId"] as? String, "artifact-exact")
    }

    func testExternalReadAllowsUnloadedHistoryWithoutResumingIt() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "external-exact", "status": ["type": "notLoaded"], "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        let snapshot = try await CodexAppServerControl(timeout: 5).readExternalThread(socketPath: server.path, threadId: "external-exact")
        XCTAssertEqual(snapshot.runtimeStatus, "notLoaded")
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read", "thread/turns/list"])
    }

    func testExternalReplyStartsInTheLoadedRuntimeWithoutResumeOrConfigurationOverrides() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "external-exact", "status": ["type": "idle"], "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        try await CodexAppServerControl(timeout: 5).sendExternalMessage(socketPath: server.path,
            threadId: "external-exact", text: "Continue", clientUserMessageId: "reply-exact", imagePaths: ["/synthetic/reference.png"])
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read", "turn/start"])
        let params = server.params(of: "turn/start")
        let input = params?["input"] as? [[String: String]]
        XCTAssertEqual(input?.last, ["type": "localImage", "path": "/synthetic/reference.png"])
        XCTAssertEqual(params?["threadId"] as? String, "external-exact")
        XCTAssertEqual(params?["clientUserMessageId"] as? String, "reply-exact")
        for key in ["model", "effort", "approvalPolicy", "approvalsReviewer", "sandbox"] { XCTAssertNil(params?[key]) }
    }

    func testExternalReplyRejectsModeOverridesBeforeTouchingTheRuntime() async throws {
        do {
            try await CodexAppServerControl(timeout: 1).sendExternalMessage(socketPath: "/synthetic/missing.sock",
                threadId: "external", text: "Continue", clientUserMessageId: "reply", imagePaths: [],
                overrides: CodexTurnOverrides(settings: CodexModes.threadSettings(for: "plan")))
            XCTFail("An external mode cannot be represented faithfully by turn/start")
        } catch let CodexControlError.messageNotSent(reason) {
            XCTAssertTrue(reason.contains("模式请在原客户端"))
        }
    }

    func testExternalReplyCarriesOnlyExplicitChoicesWithoutResumingTheSource() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "external-exact", "status": ["type": "idle"], "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        try await CodexAppServerControl(timeout: 5).sendExternalMessage(socketPath: server.path,
            threadId: "external-exact", text: "Continue", clientUserMessageId: "reply-exact", imagePaths: [],
            overrides: CodexTurnOverrides(model: "picked-model", effort: "high"))
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read", "turn/start"])
        let params = server.params(of: "turn/start")
        XCTAssertEqual(params?["model"] as? String, "picked-model")
        XCTAssertEqual(params?["effort"] as? String, "high")
        for key in ["approvalPolicy", "approvalsReviewer", "sandbox"] { XCTAssertNil(params?[key]) }
    }

    func testExternalReplyRejectsAThreadUnloadedAfterTheFirstSyncWithoutSendingInput() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/read"
                ? ["thread": ["id": "external-exact", "status": ["type": "notLoaded"], "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        do {
            try await CodexAppServerControl(timeout: 5).sendExternalMessage(socketPath: server.path,
                threadId: "external-exact", text: "Continue", clientUserMessageId: "reply-exact")
            XCTFail("An unloaded original runtime cannot receive an external reply")
        } catch { XCTAssertTrue(error.localizedDescription.contains("未在当前 Codex")) }
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/read"])
    }

    func testExternalThreadReadRejectsAResponseForAnotherNativeConversation() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], let method = message["method"] as? String else { return [] }
            let result: [String: Any] = method == "thread/read" ? ["thread": ["id": "another-thread", "turns": []]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        do {
            _ = try await CodexAppServerControl(timeout: 5).readExternalThread(socketPath: server.path, threadId: "external-exact")
            XCTFail("A response for another conversation must not open a native connection")
        } catch { XCTAssertEqual(error as? CodexControlError, .invalidResponse(method: "thread/read identity")) }
        server.waitUntilDone()
        XCTAssertFalse(server.methods.contains("thread/list"))
    }

    func testDetectsAnArchivedThreadWithoutTryingToReadItAsActive() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], let method = message["method"] as? String else { return [] }
            if method == "thread/list" {
                return [["jsonrpc": "2.0", "id": id, "result": [
                    "data": [["id": "thread-archived"]],
                ]]]
            }
            return [["jsonrpc": "2.0", "id": id, "result": [:]]]
        }
        let snapshot = try await CodexAppServerControl(timeout: 5).readThread(
            socketPath: server.path,
            threadId: "thread-archived"
        )
        server.waitUntilDone()

        XCTAssertTrue(snapshot.archived)
        XCTAssertEqual(snapshot.status, "unavailable")
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/list"])
    }

    func testPassesTheModelToThreadStartAndTheEffortToTheFirstTurn() async throws {
        let server = try FakeAppServer.happy()
        let base = request(socketPath: server.path)
        _ = try await CodexAppServerControl(timeout: 5).startThread(CodexThreadRequest(
            socketPath: base.socketPath, cwd: base.cwd, settings: base.settings, name: base.name, prompt: base.prompt,
            model: "gpt-5.1-codex", effort: "xhigh"
        ))
        server.waitUntilDone()
        XCTAssertEqual(server.params(of: "thread/start")?["model"] as? String, "gpt-5.1-codex")
        XCTAssertNil(server.params(of: "thread/start")?["effort"])
        XCTAssertEqual(server.params(of: "turn/start")?["model"] as? String, "gpt-5.1-codex")
        XCTAssertEqual(server.params(of: "turn/start")?["effort"] as? String, "xhigh")
    }

    func testLeavesModelAndEffortOutWhenTheDispatchFollowsLocalConfig() async throws {
        let server = try FakeAppServer.happy()
        _ = try await CodexAppServerControl(timeout: 5).startThread(request(socketPath: server.path))
        server.waitUntilDone()
        XCTAssertNil(server.params(of: "thread/start")?["model"])
        XCTAssertNil(server.params(of: "turn/start")?["model"])
        XCTAssertNil(server.params(of: "turn/start")?["effort"])
    }

    func testListsModelsAcrossPagesAndSkipsHiddenOnes() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], let method = message["method"] as? String else { return [] }
            guard method == "model/list" else { return [["jsonrpc": "2.0", "id": id, "result": [:]]] }
            let cursor = (message["params"] as? [String: Any])?["cursor"] as? String
            if cursor == nil {
                return [["jsonrpc": "2.0", "id": id, "result": [
                    "data": [
                        ["id": "m1", "model": "gpt-5.1-codex", "displayName": "GPT-5.1 Codex", "hidden": false, "isDefault": true,
                         "defaultReasoningEffort": "medium",
                         "supportedReasoningEfforts": [["reasoningEffort": "low", "description": ""], ["reasoningEffort": "medium", "description": ""]]],
                        ["id": "secret", "model": "internal", "displayName": "Internal", "hidden": true],
                    ],
                    "nextCursor": "page-2",
                ]]]
            }
            return [["jsonrpc": "2.0", "id": id, "result": [
                "data": [["id": "gpt-5-mini", "displayName": "GPT-5 mini", "hidden": false, "isDefault": false,
                          "supportedReasoningEfforts": []]],
            ]]]
        }
        let models = try await CodexAppServerControl(timeout: 5).listModels(socketPath: server.path)
        server.waitUntilDone()

        XCTAssertEqual(models, [
            AgentModelOption(id: "gpt-5.1-codex", label: "GPT-5.1 Codex", efforts: ["low", "medium"], defaultEffort: "medium", isDefault: true),
            AgentModelOption(id: "gpt-5-mini", label: "GPT-5 mini", efforts: [], isDefault: false),
        ])
        XCTAssertEqual(server.methods, ["initialize", "initialized", "model/list", "model/list"])
        XCTAssertEqual(server.params(of: "model/list")?["includeHidden"] as? Bool, false)
    }

    func testAppliesSettingsThroughThreadResume() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            if message["method"] as? String == "thread/resume" {
                return [["jsonrpc": "2.0", "id": id, "result": ["model": "gpt-5.1-codex", "reasoningEffort": "high", "approvalPolicy": "on-request", "approvalsReviewer": "user", "sandbox": ["type": "workspaceWrite"], "thread": ["id": "thread-1"]]]]
            }
            return [["jsonrpc": "2.0", "id": id, "result": [:]]]
        }
        let applied = try await CodexAppServerControl(timeout: 5).applySettings(
            socketPath: server.path, threadId: "thread-1",
            overrides: CodexTurnOverrides(model: "gpt-5.1-codex", effort: "high", settings: CodexModes.threadSettings(for: "default"))
        )
        server.waitUntilDone()

        XCTAssertEqual(applied, CodexAppliedSettings(model: "gpt-5.1-codex", reasoningEffort: "high"))
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume"])
        let params = server.params(of: "thread/resume")
        XCTAssertEqual(params?["threadId"] as? String, "thread-1")
        XCTAssertEqual(params?["model"] as? String, "gpt-5.1-codex")
        XCTAssertEqual(params?["approvalPolicy"] as? String, "on-request")
        XCTAssertEqual(params?["approvalsReviewer"] as? String, "user")
        XCTAssertEqual(params?["sandbox"] as? String, "workspace-write")
        // thread/resume takes no effort; it rides on the next turn/start.
        XCTAssertNil(params?["effort"])
    }

    func testAReplyResumesAndStartsTheTurnWithTheOverrides() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/resume"
                ? ["approvalPolicy": "on-request", "approvalsReviewer": "auto_review", "sandbox": ["type": "workspaceWrite"], "thread": ["id": "thread-1", "status": ["type": "idle"]]] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        try await CodexAppServerControl(timeout: 5).sendMessage(
            socketPath: server.path, threadId: "thread-1", text: "Continue", clientUserMessageId: "command-1",
            overrides: CodexTurnOverrides(model: "gpt-5.1-codex", effort: "low", settings: CodexModes.threadSettings(for: "auto"))
        )
        server.waitUntilDone()

        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "turn/start"])
        XCTAssertEqual(server.params(of: "thread/resume")?["excludeTurns"] as? Bool, true)
        XCTAssertEqual(server.params(of: "thread/resume")?["model"] as? String, "gpt-5.1-codex")
        let turn = server.params(of: "turn/start")
        XCTAssertEqual(turn?["model"] as? String, "gpt-5.1-codex")
        XCTAssertEqual(turn?["effort"] as? String, "low")
        XCTAssertEqual(turn?["approvalPolicy"] as? String, "on-request")
        XCTAssertEqual(turn?["approvalsReviewer"] as? String, "auto_review")
        XCTAssertEqual(turn?["clientUserMessageId"] as? String, "command-1")
    }

    func testReplyUpdatesLoadedThreadWhenResumeKeepsPreviousPermissions() async throws {
        for mode in ["read-only", "auto"] {
            let updated = Locked(false)
            let settings = try XCTUnwrap(CodexModes.threadSettings(for: mode))
            let server = try FakeAppServer { message in
                guard let id = message["id"] else { return [] }
                let method = message["method"] as? String
                if method == "thread/settings/update" { updated.withLock { $0 = true } }
                let result: [String: Any] = method == "thread/resume" ? [
                    "cwd": "/synthetic/repo", "runtimeWorkspaceRoots": ["/synthetic/repo", "/synthetic/worktree"],
                    "model": "test-model", "approvalPolicy": updated.current ? "on-request" : "never",
                    "approvalsReviewer": updated.current ? settings.approvalsReviewer : "user",
                    "sandbox": ["type": updated.current ? (mode == "read-only" ? "readOnly" : "workspaceWrite") : "dangerFullAccess"],
                    "thread": ["id": "thread-1", "status": ["type": "idle"]],
                ] : [:]
                return [["jsonrpc": "2.0", "id": id, "result": result]]
            }
            try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path, threadId: "thread-1",
                text: "Continue", clientUserMessageId: "command-1", overrides: CodexTurnOverrides(settings: settings))
            server.waitUntilDone()
            XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "thread/settings/update", "thread/resume", "turn/start"])
            let params = try XCTUnwrap(server.params(of: "thread/settings/update"))
            XCTAssertEqual(params["approvalPolicy"] as? String, "on-request")
            XCTAssertEqual(params["approvalsReviewer"] as? String, settings.approvalsReviewer)
            XCTAssertNil(params["sandbox"], "The live-update method takes sandboxPolicy, not sandbox")
            let policy = try XCTUnwrap(params["sandboxPolicy"] as? [String: Any])
            XCTAssertEqual(policy["type"] as? String, mode == "read-only" ? "readOnly" : "workspaceWrite")
            XCTAssertEqual(policy["networkAccess"] as? Bool, false)
            if mode == "auto" {
                XCTAssertEqual(policy["writableRoots"] as? [String], ["/synthetic/repo", "/synthetic/worktree"])
            }
            XCTAssertEqual(server.params(of: "turn/start")?["clientUserMessageId"] as? String, "command-1")
        }
    }

    func testUpdateAcknowledgementAloneCannotAllowAReply() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let result: [String: Any] = message["method"] as? String == "thread/resume" ? [
                "approvalPolicy": "never", "approvalsReviewer": "user", "sandbox": ["type": "dangerFullAccess"],
                "thread": ["id": "thread-1", "status": ["type": "idle"]],
            ] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        do {
            try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path, threadId: "thread-1",
                text: "Must not arrive", clientUserMessageId: "command-1", overrides: CodexTurnOverrides(settings: CodexModes.threadSettings(for: "read-only")))
            XCTFail("An update acknowledgement must not count as effective permissions")
        } catch let error as CodexControlError {
            guard case .messageNotSent(let detail) = error else { return XCTFail("Unexpected error: \(error)") }
            XCTAssertTrue(detail.contains("approvalPolicy: never，期望 on-request"))
            XCTAssertTrue(detail.contains("sandbox.type: dangerFullAccess，期望 readOnly"))
        }
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "thread/settings/update", "thread/resume"])
    }

    func testUnsupportedLiveUpdateDoesNotSendOrRestartTheThread() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            if message["method"] as? String == "thread/settings/update" {
                return [["jsonrpc": "2.0", "id": id, "error": ["code": -32601, "message": "Method not found"]]]
            }
            let result: [String: Any] = message["method"] as? String == "thread/resume" ? [
                "approvalPolicy": "never", "approvalsReviewer": "user", "sandbox": ["type": "dangerFullAccess"],
                "thread": ["id": "thread-1", "status": ["type": "idle"]],
            ] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        do {
            try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path, threadId: "thread-1",
                text: "Must not arrive", clientUserMessageId: "command-1", overrides: CodexTurnOverrides(settings: CodexModes.threadSettings(for: "read-only")))
            XCTFail("Unsupported live updates must fail closed")
        } catch let error as CodexControlError {
            guard case .messageNotSent = error else { return XCTFail("Unexpected error: \(error)") }
        }
        server.waitUntilDone()
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "thread/settings/update"])
    }

    func testApplySettingsVerifiesTheLiveUpdateBeforeReportingSuccess() async throws {
        let updated = Locked(false)
        let server = try FakeAppServer { message in
            guard let id = message["id"] else { return [] }
            let method = message["method"] as? String
            if method == "thread/settings/update" { updated.withLock { $0 = true } }
            let result: [String: Any] = method == "thread/resume" ? [
                "model": updated.current ? "test-model" : "old-model", "reasoningEffort": updated.current ? "high" : "low",
                "approvalPolicy": updated.current ? "on-request" : "never", "approvalsReviewer": "user",
                "sandbox": ["type": updated.current ? "readOnly" : "dangerFullAccess"], "thread": ["id": "thread-1"],
            ] : [:]
            return [["jsonrpc": "2.0", "id": id, "result": result]]
        }
        let result = try await CodexAppServerControl(timeout: 5).applySettings(socketPath: server.path, threadId: "thread-1",
            overrides: CodexTurnOverrides(model: "test-model", effort: "high", settings: CodexModes.threadSettings(for: "read-only")))
        server.waitUntilDone()
        XCTAssertEqual(result, CodexAppliedSettings(model: "test-model", reasoningEffort: "high"))
        XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "thread/settings/update", "thread/resume"])
        XCTAssertEqual(server.params(of: "thread/settings/update")?["effort"] as? String, "high")
    }

    func testPermissionRecoveryRejectsWrongIdentityBusyThreadAndUnknownWorkspace() async throws {
        for problem in ["identity", "busy", "workspace"] {
            let server = try FakeAppServer { message in
                guard let id = message["id"] else { return [] }
                let result: [String: Any] = message["method"] as? String == "thread/resume" ? [
                    "approvalPolicy": "never", "approvalsReviewer": "user", "sandbox": ["type": "dangerFullAccess"],
                    "thread": ["id": problem == "identity" ? "another-thread" : "thread-1",
                               "status": ["type": problem == "busy" ? "active" : "idle"]],
                ] : [:]
                return [["jsonrpc": "2.0", "id": id, "result": result]]
            }
            do {
                try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path, threadId: "thread-1",
                    text: "Must not arrive", clientUserMessageId: "command-1", overrides: CodexTurnOverrides(settings: CodexModes.threadSettings(for: "auto")))
                XCTFail("Must reject unsafe permission recovery: \(problem)")
            } catch let error as CodexControlError {
                guard case .messageNotSent = error else { return XCTFail("Unexpected error: \(error)") }
            }
            server.waitUntilDone()
            XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume"], problem)
        }
    }

    func testReplyContinuesAfterTransientSystemErrorFromResume() async throws {
        for info in ["serverOverloaded", "internalServerError", "httpConnectionFailed", "rateLimitExceeded"] {
            // Codex 0.163.0 reports a provider HTTP 503 in this object form.
            let errorInfo: Any = info == "httpConnectionFailed" ? [info: ["httpStatusCode": 503]] : info
            let server = try FakeAppServer { message in
                guard let requestId = message["id"] else { return [] }
                let result: [String: Any] = message["method"] as? String == "thread/resume"
                    ? ["thread": ["id": "thread-1", "status": ["type": "systemError"], "turns": [
                        ["id": "old-turn", "status": "failed", "items": [],
                         "error": ["codexErrorInfo": errorInfo]]
                    ]]] : [:]
                return [["jsonrpc": "2.0", "id": requestId, "result": result]]
            }
            do {
                try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path,
                    threadId: "thread-1", text: "Continue", clientUserMessageId: "reply-1",
                    overrides: CodexTurnOverrides(model: "gpt-5-mini"))
            } catch {
                XCTFail("A transient error is cleared by the next turn: \(info): \(error)")
            }
            server.waitUntilDone()
            XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume", "turn/start"], info)
            XCTAssertEqual(server.params(of: "turn/start")?["threadId"] as? String, "thread-1")
            XCTAssertEqual(server.params(of: "turn/start")?["clientUserMessageId"] as? String, "reply-1")
            XCTAssertEqual(server.params(of: "turn/start")?["model"] as? String, "gpt-5-mini")
        }
    }

    func testReplyDoesNotStartUntilResumeConfirmsTheSameReadyThread() async throws {
        let failed: [String: Any] = ["id": "old-turn", "status": "failed", "items": [],
                                     "error": ["codexErrorInfo": "serverOverloaded"]]
        let blocked: [[String: Any]] = [
            ["id": "thread-1", "status": ["type": "systemError"]],
            ["id": "thread-1", "status": ["type": "active"], "turns": [failed]],
            ["id": "other", "status": ["type": "idle"]],
            ["id": "other", "status": ["type": "systemError"], "turns": [failed]],
            ["id": "thread-1", "status": ["type": "notLoaded"], "turns": [failed]],
            ["id": "thread-1", "status": ["type": "futureState"], "turns": [failed]],
            ["id": "thread-1", "status": ["type": "idle"], "turns": [["id": "running", "status": "inProgress"]]],
            ["id": "thread-1", "status": ["type": "systemError"], "turns": [["status": "inProgress"], failed]],
            ["id": "thread-1", "status": ["type": "systemError"], "turns": [failed, ["id": "new", "status": "completed"]]],
        ]
        for thread in blocked {
            let server = try FakeAppServer { message in
                guard let requestId = message["id"] else { return [] }
                let result: [String: Any] = message["method"] as? String == "thread/resume"
                    ? ["thread": thread] : [:]
                return [["jsonrpc": "2.0", "id": requestId, "result": result]]
            }
            do {
                try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path,
                    threadId: "thread-1", text: "Continue", clientUserMessageId: "reply-1", overrides: nil)
                XCTFail("A reply needs a ready original thread")
            } catch {
                guard case .messageNotSent = error as? CodexControlError else { return XCTFail("\(error)") }
                XCTAssertFalse(error.localizedDescription.contains("Codex 拒绝了 thread/resume"),
                    "A local readiness check is not a Codex RPC rejection")
            }
            server.waitUntilDone()
            let expected = thread["id"] as? String == "thread-1"
                && (thread["status"] as? [String: Any])?["type"] as? String == "systemError"
                && (thread["turns"] as? [[String: Any]] ?? []).isEmpty
                ? ["initialize", "initialized", "thread/resume", "thread/turns/list"]
                : ["initialize", "initialized", "thread/resume"]
            XCTAssertEqual(server.methods, expected)
        }
    }

    func testReplyDoesNotRecoverSystemErrorsThatNeedUserAction() async throws {
        for info in ["contextWindowExceeded", "sessionBudgetExceeded", "usageLimitExceeded", "unauthorized", "badRequest", "sandboxError", "futureError"] {
            let server = try FakeAppServer { message in
                guard let requestId = message["id"] else { return [] }
                let result: [String: Any] = message["method"] as? String == "thread/resume"
                    ? ["thread": ["id": "thread-1", "status": ["type": "systemError"], "turns": [
                        ["id": "old-turn", "status": "failed", "items": [], "error": ["codexErrorInfo": info]]
                    ]]] : [:]
                return [["jsonrpc": "2.0", "id": requestId, "result": result]]
            }
            do {
                try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path,
                    threadId: "thread-1", text: "Continue", clientUserMessageId: "reply-1", overrides: nil)
                XCTFail("Needs user action: \(info)")
            } catch {
                guard case .messageNotSent = error as? CodexControlError else { return XCTFail("\(error)") }
            }
            server.waitUntilDone()
            XCTAssertEqual(server.methods, ["initialize", "initialized", "thread/resume"], info)
        }
    }

    func testResumeFailureIsDefinitelyUnsentButTurnStartFailureIsUncertain() async throws {
        for failedMethod in ["thread/resume", "turn/start"] {
            let server = try FakeAppServer { message in
                guard let id = message["id"] else { return [] }
                if message["method"] as? String == failedMethod {
                    return [["jsonrpc": "2.0", "id": id, "error": ["code": -32603, "message": "Unavailable token=private-value"]]]
                }
                let result: [String: Any] = message["method"] as? String == "thread/resume"
                    ? ["thread": ["id": "thread-1", "status": ["type": "idle"]]] : [:]
                return [["jsonrpc": "2.0", "id": id, "result": result]]
            }
            do {
                try await CodexAppServerControl(timeout: 5).sendMessage(socketPath: server.path,
                    threadId: "thread-1", text: "Continue", clientUserMessageId: "reply-1", overrides: nil)
                XCTFail("The fixture refuses the request")
            } catch {
                if failedMethod == "thread/resume" {
                    guard case .messageNotSent = error as? CodexControlError else { return XCTFail("\(error)") }
                    XCTAssertFalse(error.localizedDescription.contains("private-value"))
                } else {
                    guard case .rpc(method: "turn/start", message: _) = error as? CodexControlError else { return XCTFail("\(error)") }
                }
            }
            server.waitUntilDone()
            XCTAssertEqual(server.methods.contains("turn/start"), failedMethod == "turn/start")
        }
    }

    func testReadsTheThreadsModelAndEffort() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: [
            "thread": ["status": ["type": "idle"], "turns": [], "model": "gpt-5.1-codex", "reasoningEffort": "high"],
        ])
        XCTAssertEqual(snapshot.model, "gpt-5.1-codex")
        XCTAssertEqual(snapshot.reasoningEffort, "high")
    }

    func testFailureMetadataAndPrivateDetailsAreBoundedBeforeUpload() throws {
        let snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"], "turns": [["id": "turn-1", "status": "failed", "items": [],
            "error": ["message": "Provider failed token=private-value https://example.invalid/private /Users/fixture/private.log user@example.invalid",
                      "codexErrorInfo": ["httpConnectionFailed": ["httpStatusCode": 401]],
                      "additionalDetails": "Never upload this request body"]]]
        ]])
        XCTAssertEqual(snapshot.failure?.code, "codex_unauthorized")
        XCTAssertEqual(snapshot.failure?.httpStatusCode, 401)
        XCTAssertEqual(snapshot.failure?.turnId, "turn-1")
        let detail = try XCTUnwrap(snapshot.failure?.detail)
        for privateValue in ["private-value", "example.invalid", "/Users/", "request body"] {
            XCTAssertFalse(detail.contains(privateValue), detail)
        }
        XCTAssertEqual(CodexSessionFailure.redact(String(repeating: "x", count: 3000)).count, 2000)
        XCTAssertFalse(CodexSessionFailure.redact(#""Cookie":"session=fixture-secret""#).contains("fixture-secret"))
    }

    func testHistoricalFailuresDoNotPoisonNewerTurns() throws {
        let failed: [String: Any] = ["id": "old", "status": "failed", "items": [],
            "error": ["message": "Old failure", "codexErrorInfo": "usageLimitExceeded"]]
        for (threadStatus, turnStatus) in [("active", "inProgress"), ("idle", "completed"), ("notLoaded", "completed"), ("idle", "interrupted")] {
            let snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
                "status": ["type": threadStatus], "turns": [failed, ["id": "new", "status": turnStatus, "items": []]]
            ]])
            XCTAssertNil(snapshot.failure)
            XCTAssertNotEqual(snapshot.status, "failed")
        }
        let noReason = try CodexProtocol.threadSnapshot(fromRead: ["thread": ["status": ["type": "systemError"], "turns": []]])
        XCTAssertEqual(noReason.failure?.code, "codex_turn_failed")
        XCTAssertNil(noReason.failure?.detail)
    }

    func testStructuredCodexTypesChooseRecoveryWithoutGuessingFromMessageText() {
        let mappings = ["contextWindowExceeded": "codex_context_window_exceeded", "sessionBudgetExceeded": "codex_session_budget_exceeded",
            "usageLimitExceeded": "codex_usage_limit_exceeded", "rateLimitExceeded": "codex_rate_limit_exceeded",
            "internalServerError": "codex_server_error", "unauthorized": "codex_unauthorized",
            "badRequest": "codex_bad_request", "sandboxError": "codex_sandbox_error", "tooManyDenials": "codex_policy_denied",
            "other": "codex_turn_failed", "futureType": "codex_turn_failed"]
        for (info, code) in mappings {
            XCTAssertEqual(CodexSessionFailure.fromTurn(["error": ["message": "network quota auth", "codexErrorInfo": info]]).code, code)
        }
        for info in ["httpConnectionFailed", "responseStreamConnectionFailed", "responseStreamDisconnected", "responseTooManyFailedAttempts"] {
            XCTAssertEqual(CodexSessionFailure.fromTurn(["error": ["codexErrorInfo": [info: ["httpStatusCode": 502]]]]).code, "codex_server_error")
            XCTAssertEqual(CodexSessionFailure.fromTurn(["error": ["codexErrorInfo": [info: ["httpStatusCode": 429]]]]).code, "codex_rate_limit_exceeded")
            XCTAssertEqual(CodexSessionFailure.fromTurn(["error": ["codexErrorInfo": [info: [:]]]]).code, "codex_connection_failed")
        }
    }

    func testFailedLatestTurnIsNotLostWhenCodexThreadIsIdle() throws {
        for status in ["idle", "notLoaded", "systemError"] {
            let snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
                "status": ["type": status],
                "turns": [["id": "turn-failed", "status": "failed", "items": [],
                           "error": ["message": "Context limit", "codexErrorInfo": "contextWindowExceeded"]]]
            ]])
            XCTAssertEqual(snapshot.status, "failed", status)
        }
    }

    func testSaysTheChatGPTAppIsNotRunningWhenNothingListens() async throws {
        let path = try shortTemporaryDirectory() + "/missing.sock"
        do {
            _ = try await CodexAppServerControl(timeout: 2).startThread(request(socketPath: path))
            XCTFail("expected a failure")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("ChatGPT App"), error.localizedDescription)
        }
    }

    func testTimesOutOnAServerThatNeverAnswers() async throws {
        let server = try FakeAppServer { _ in [] }
        let started = Date()
        do {
            _ = try await CodexAppServerControl(timeout: 1).startThread(request(socketPath: server.path))
            XCTFail("expected a failure")
        } catch {
            XCTAssertEqual(error as? CodexControlError, .timedOut(method: "initialize"))
        }
        XCTAssertLessThan(Date().timeIntervalSince(started), 4)
        server.waitUntilDone()
    }
}

final class CodexPreflightTests: XCTestCase {
    func testAbsentCodexIsMissingRatherThanAnUnconfirmedInstalledAgent() async {
        let report = await CodexPreflight.detectionReport(binary: nil, run: { _, _ in
            XCTFail("An absent executable must not start a command")
            return ok("")
        })
        XCTAssertNil(report)
    }

    func testInstalledCodexProbeFailureIsUnreadyWithoutLeakingOutput() async throws {
        let failures: [(Int32, CommandFailure?, String)] = [
            (-1, .timedOut, "检测超时"), (-1, .launchFailed, "命令无法启动"),
            (-1, .ioFailure, "无法完整读取检测结果"), (2, nil, "退出码 2"), (0, nil, "无法识别版本"),
        ]
        for (code, failure, classification) in failures {
            let candidate = await CodexPreflight.detectionReport(binary: "fixture-codex", run: { _, args in
                XCTAssertEqual(args, ["--version"])
                return CommandResult(code: code, stdout: "private-output", stderr: "private-diagnostic", failure: failure)
            })
            let report = try XCTUnwrap(candidate)
            XCTAssertEqual(report.kind, "codex")
            XCTAssertEqual(report.version, "")
            XCTAssertEqual(report.ready, false)
            XCTAssertTrue(report.unavailableReason?.contains(classification) == true)
            XCTAssertFalse(report.unavailableReason?.contains("private-") == true)
            XCTAssertNil(report.models)
            XCTAssertNil(report.modes)
        }
        let recovered = await CodexPreflight.detectionReport(binary: "fixture-codex", run: { _, _ in ok("codex-cli 0.154.0") })
        XCTAssertEqual(recovered?.version, "0.154.0")
        XCTAssertNil(recovered?.ready)
        XCTAssertNil(recovered?.unavailableReason)
    }

    func testReadsTheMissionGoServerFromTheMcpList() {
        XCTAssertEqual(CodexPreflight.parseMcpList(mcpReady), .ready)
        XCTAssertEqual(CodexPreflight.parseMcpList(#"[{"name":"other","enabled":true}]"#), .missing)
        XCTAssertEqual(CodexPreflight.parseMcpList(#"[{"name":"missiongo","enabled":false}]"#), .disabled)
        XCTAssertEqual(CodexPreflight.parseMcpList(#"[{"name":"missiongo","enabled":true,"auth_status":"not_logged_in"}]"#), .notLoggedIn)
        XCTAssertEqual(CodexPreflight.parseMcpList("warning: something\n" + mcpReady), .ready)
        XCTAssertEqual(CodexPreflight.parseMcpList("not json"), .unreadable)
    }

    func testTheMcpHintPointsAtTheLoggedInServer() {
        XCTAssertEqual(
            CodexPreflight.mcpSetupCommand(serverUrl: "https://missiongo.test"),
            "codex mcp add missiongo --url https://missiongo.test/mcp && codex mcp login missiongo --scopes missiongo:read,missiongo:write"
        )
    }

    func testFollowsASymlinkToTheRealSocket() throws {
        // lstat would call this a symlink and the menu would say the app is not
        // running while it plainly is.
        let root = try shortTemporaryDirectory()
        let real = "\(root)/real.sock"
        let link = "\(root)/link.sock"
        let listener = try listeningSocket(at: real)
        defer { _ = close(listener) }
        try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: real)
        XCTAssertTrue(CodexLocation.isSocket(link))
        XCTAssertTrue(CodexLocation.controlChannelIsUp(link))
    }

    func testASocketFileNobodyListensOnIsNotAChannel() throws {
        // The app leaves its socket file behind when it quits. Taking the file
        // for an answer made the menu say ready and the dispatch fail.
        let root = try shortTemporaryDirectory()
        let path = "\(root)/dead.sock"
        let listener = try listeningSocket(at: path)
        _ = close(listener)
        XCTAssertTrue(CodexLocation.isSocket(path), "the file outlives the listener")
        XCTAssertFalse(CodexLocation.controlChannelIsUp(path))
    }

    func testTheMenuBlamesTheDaemonRatherThanTheApp() async throws {
        // The socket belongs to `codex app-server daemon`; the ChatGPT app never
        // creates one, so "the app is open" must not read as "ready", and the
        // fix has to be the command that starts the daemon.
        let environment = try codexOnPath()
        let root = try shortTemporaryDirectory()
        let codexHome = "\(root)/codex"
        try FileManager.default.createDirectory(atPath: "\(codexHome)/app-server-control", withIntermediateDirectories: true)
        let location = CodexLocation(codexHome: codexHome)

        let daemon = FakeDaemon()
        let down = await CodexStatus.check(environment: environment, location: location, run: fakeCodex(daemon: daemon), daemonWait: 0.2)
        XCTAssertEqual(down, .daemonNotRunning(version: "0.154.0", path: location.controlSocketPath))
        XCTAssertEqual(daemon.starts.current, 1, "the check tries the start itself before asking anybody")
        XCTAssertEqual(down.summary, "后台服务未运行")
        // The path is in the hint: without it there is nothing to go and look at.
        XCTAssertEqual(down.fixHint?.contains(location.controlSocketPath), true)
        XCTAssertEqual(down.fixCommand(serverUrl: "https://missiongo.test"), "codex app-server daemon start")
        XCTAssertTrue(down.needsAttention)
        XCTAssertFalse(down.isReady)
    }

    func testTheMenuSaysReadyOnlyWhenSomethingAnswersOnTheSocket() async throws {
        let environment = try codexOnPath()
        let root = try shortTemporaryDirectory()
        let codexHome = "\(root)/codex"
        try FileManager.default.createDirectory(atPath: "\(codexHome)/app-server-control", withIntermediateDirectories: true)
        let location = CodexLocation(codexHome: codexHome)
        let listener = try listeningSocket(at: location.controlSocketPath)
        defer { _ = close(listener) }

        let daemon = FakeDaemon()
        let ready = await CodexStatus.check(environment: environment, location: location, run: fakeCodex(daemon: daemon))
        XCTAssertEqual(ready, .ready(version: "0.154.0"))
        XCTAssertEqual(ready.summary, "0.154.0")
        XCTAssertFalse(ready.needsAttention)
        XCTAssertEqual(daemon.starts.current, 0, "a daemon that answers is left alone")
    }

    func testUnverifiableDaemonEnvironmentDoesNotBlockOrRestartButMcpStillBlocks() async throws {
        let installed = try codexOnPath()
        let environment = ShellEnvironment(path: installed.path, base: ["MISSIONGO_CHECK_DAEMON_ENV": "1", "HTTPS_PROXY": "https://fixture-proxy.example"])
        let root = try shortTemporaryDirectory()
        defer { try? FileManager.default.removeItem(atPath: root) }
        let location = CodexLocation(codexHome: "\(root)/codex")
        try FileManager.default.createDirectory(atPath: "\(location.codexHome)/app-server-control", withIntermediateDirectories: true)
        let listener = try listeningSocket(at: location.controlSocketPath)
        defer { _ = close(listener) }
        // Repeated health checks connect without exchanging protocol messages.
        // Keep this passive fixture's accept queue from filling between checks.
        XCTAssertEqual(listen(listener, 32), 0)
        try FileManager.default.createDirectory(atPath: URL(fileURLWithPath: location.skillPath).deletingLastPathComponent().path, withIntermediateDirectories: true)
        try Data("fixture".utf8).write(to: URL(fileURLWithPath: location.skillPath))
        let daemon = FakeDaemon()
        try FileManager.default.createDirectory(atPath: "\(root)/.git", withIntermediateDirectories: true)
        // The fixture cannot answer config/read. Unknown environment comparison
        // must not mask a working socket, login and MCP, or trigger a restart.
        let status = await CodexStatus.check(environment: environment, location: location, run: fakeCodex(daemon: daemon))
        XCTAssertTrue(status.isReady)
        XCTAssertFalse(status.needsAttention)
        XCTAssertNotNil(status.advisory)
        let allowed = await CodexPreflight.check(repoPath: root, environment: environment, location: location, serverUrl: nil, run: fakeCodex(daemon: daemon))
        XCTAssertEqual(allowed, .ok(version: "0.154.0"))
        XCTAssertEqual(daemon.starts.current, 0)

        let missingMcp = fakeCodex(mcp: ok("[]"), daemon: daemon)
        let blockedStatus = await CodexStatus.check(environment: environment, location: location, run: missingMcp)
        XCTAssertEqual(blockedStatus, .mcpMissing(version: "0.154.0"))
        let blocked = await CodexPreflight.check(repoPath: root, environment: environment, location: location, serverUrl: nil, run: missingMcp)
        guard case let .failed(error) = blocked else { return XCTFail("unavailable MCP must still block dispatch") }
        XCTAssertEqual(error.failureCode, "mcp_auth")
        XCTAssertEqual(daemon.starts.current, 0)
    }

    func testTheMenuStartsAStoppedDaemonAndSaysReady() async throws {
        // Nothing starts the daemon after a reboot; the check the operator asks
        // for starts it instead of sending them to a terminal.
        let environment = try codexOnPath()
        let root = try shortTemporaryDirectory()
        let codexHome = "\(root)/codex"
        try FileManager.default.createDirectory(atPath: "\(codexHome)/app-server-control", withIntermediateDirectories: true)
        let location = CodexLocation(codexHome: codexHome)
        let daemon = FakeDaemon(bringsUp: location.controlSocketPath)

        let status = await CodexStatus.check(environment: environment, location: location, run: fakeCodex(daemon: daemon))
        XCTAssertEqual(status, .ready(version: "0.154.0"))
        XCTAssertEqual(daemon.starts.current, 1)
    }

    func testAStartThatBringsNothingUpReportsWhatTheCommandSaid() async throws {
        let root = try shortTemporaryDirectory()
        let location = CodexLocation(codexHome: "\(root)/codex")
        let daemon = FakeDaemon()
        let started = Date()
        let outcome = await CodexPreflight.ensureDaemon(
            binary: "/usr/local/bin/codex", location: location, run: fakeCodex(daemon: daemon), wait: 0.3, pollInterval: 0.05
        )
        XCTAssertEqual(outcome, .failed(output: "退出码 1：daemon refused to start"))
        XCTAssertEqual(daemon.starts.current, 1, "one start per check, not one per poll")
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
    }

    func testFindsCodexHomeFromTheEnvironment() {
        XCTAssertEqual(CodexLocation(environment: ShellEnvironment(path: "/bin", base: [:]), home: "/Users/dev").codexHome, "/Users/dev/.codex")
        XCTAssertEqual(
            CodexLocation(environment: ShellEnvironment(path: "/bin", base: ["CODEX_HOME": "/opt/codex"]), home: "/Users/dev").controlSocketPath,
            "/opt/codex/app-server-control/app-server-control.sock"
        )
    }
}

final class CodexFileDescriptorGuardTests: XCTestCase {
    func testReadsTheOwnerDirectlyFromAConnectedUnixSocket() throws {
        let path = try shortTemporaryDirectory() + "/owner.sock"
        let listener = try listeningSocket(at: path)
        defer { _ = close(listener) }

        XCTAssertEqual(CodexFileDescriptorGuard.socketOwnerPID(path), getpid())
    }

    func testParsesTheProcessThatOwnsTheControlSocket() {
        XCTAssertEqual(CodexFileDescriptorGuard.ownerPID(fromLsof: "p2809\nccodex\nf12\n"), 2809)
        XCTAssertNil(CodexFileDescriptorGuard.ownerPID(fromLsof: "ccodex\nf12\n"))
    }

    func testKeepsSixtyFourDescriptorsInReserve() {
        XCTAssertNil(CodexFileDescriptorGuard.unavailableReason(openFiles: 191, softLimit: 256))
        let reason = CodexFileDescriptorGuard.unavailableReason(openFiles: 192, softLimit: 256)
        XCTAssertTrue(reason?.contains("192/256") == true)
        XCTAssertTrue(reason?.contains("留在队列") == true)
        XCTAssertTrue(reason?.contains("daemon restart") == true)
    }

    func testTrustsOnlyTheCurrentManagedDaemonState() throws {
        let data = Data(#"{"pid":68039,"processStartTime":"2026-09-22T12:00:00Z","executableIdentity":{"digest":[1,2,3]}}"#.utf8)
        XCTAssertEqual(CodexFileDescriptorGuard.verifiedManagedSoftLimit(ownerPID: 68039, stateData: data), 4096)
        XCTAssertNil(CodexFileDescriptorGuard.verifiedManagedSoftLimit(ownerPID: 68040, stateData: data))
        // Codex CLI 0.154 writes this current state shape without an identity.
        XCTAssertEqual(CodexFileDescriptorGuard.verifiedManagedSoftLimit(
            ownerPID: 68039,
            stateData: Data(#"{"pid":68039,"processStartTime":"Wed Sep 23 22:09:56 2026"}"#.utf8)
        ), 4096)
        XCTAssertNil(CodexFileDescriptorGuard.verifiedManagedSoftLimit(
            ownerPID: 68039,
            stateData: Data(#"{"pid":68039,"processStartTime":"","executableIdentity":{"digest":[]}}"#.utf8)
        ))
        XCTAssertNil(CodexFileDescriptorGuard.verifiedManagedSoftLimit(
            ownerPID: 68039,
            stateData: Data(#"{"pid":68039,"processStartTime":"2026-09-22T12:00:00Z","executableIdentity":{"digest":[]}}"#.utf8)
        ))
    }

    func testRaisedDaemonLimitDoesNotUseMissionGoProcessLimit() async {
        let guardrail = CodexFileDescriptorGuard(
            run: { _, _ in CommandResult(code: 0, stdout: "p68039\nccodex\n", stderr: "") },
            softLimit: { pid in pid == 68039 ? 4096 : nil },
            openFiles: { _ in 194 }
        )
        let reason = await guardrail.unavailableReason(socketPath: "/tmp/app-server.sock")
        XCTAssertNil(reason)
    }

    func testProbeFailuresFailClosedAndExposeTheSource() async {
        let guardrail = CodexFileDescriptorGuard(
            run: { _, _ in CommandResult(code: 1, stdout: "", stderr: "not permitted") },
            softLimit: { _ in 256 }, openFiles: { _ in 255 }, stateSource: "/managed/app-server-daemon"
        )
        let snapshot = await guardrail.snapshot(socketPath: "/tmp/missing.sock")
        XCTAssertEqual(snapshot?.status, "unavailable")
        XCTAssertEqual(snapshot?.source, "/managed/app-server-daemon")
        XCTAssertNotNil(snapshot?.checkedAt)
        XCTAssertTrue(snapshot?.reason?.contains("暂停") == true)
    }

    /// The socket owner is known but nothing proves what it is: that is the one
    /// state the operator has to be sent to a fix for, and the reason has to
    /// name the command that rebuilds the record.
    func testAnUnverifiableOwnerNamesTheRestartThatRebuildsTheRecord() async {
        let guardrail = CodexFileDescriptorGuard(
            run: { _, _ in CommandResult(code: 0, stdout: "p68039\nccodex\n", stderr: "") },
            softLimit: { _ in nil }, openFiles: { _ in 70 }
        )
        let snapshot = await guardrail.snapshot(socketPath: "/tmp/app-server.sock")
        XCTAssertEqual(snapshot?.status, "unavailable")
        XCTAssertEqual(snapshot?.pid, 68039)
        XCTAssertTrue(snapshot?.reason?.contains("daemon restart") == true, snapshot?.reason ?? "")
        XCTAssertTrue(snapshot?.reason?.contains("暂停") == true, snapshot?.reason ?? "")
    }

    func testReadsTheCurrentDaemonRecordAndTheLegacyOne() throws {
        let root = try shortTemporaryDirectory()
        let stateDirectory = "\(root)/app-server-daemon"
        try FileManager.default.createDirectory(atPath: stateDirectory, withIntermediateDirectories: true)
        let codexHome = "\(root)/codex"
        let record = #"{"pid":68039,"processStartTime":"Tue Oct 13 22:55:00 2026","executableIdentity":{"digest":[1,2,3]}}"#

        // A daemon package writes daemon.pid; the older layout wrote app-server.pid.
        for name in ["daemon.pid", "app-server.pid"] {
            try record.write(toFile: "\(stateDirectory)/\(name)", atomically: true, encoding: .utf8)
            XCTAssertEqual(
                CodexFileDescriptorGuard.managedSoftLimit(
                    ownerPID: 68039, stateDirectory: stateDirectory, codexHome: codexHome, executable: { _ in nil }
                ),
                4096,
                name
            )
            try FileManager.default.removeItem(atPath: "\(stateDirectory)/\(name)")
        }
    }

    func testFallsBackToTheCodexHomeBinaryRatherThanPausingForever() throws {
        let root = try shortTemporaryDirectory()
        let stateDirectory = "\(root)/app-server-daemon"
        try FileManager.default.createDirectory(atPath: stateDirectory, withIntermediateDirectories: true)
        let packages = "\(root)/packages/standalone/releases/0.160.1-aarch64-apple-darwin/bin/codex"

        // No record at all, but the socket owner is this Codex home's own daemon.
        XCTAssertEqual(
            CodexFileDescriptorGuard.managedSoftLimit(
                ownerPID: 1976, stateDirectory: stateDirectory, codexHome: root, executable: { _ in packages }
            ),
            4096
        )
        // A record for another process does not make an unrelated binary the daemon.
        try #"{"pid":1,"processStartTime":"Tue Oct 13 22:55:00 2026"}"#
            .write(toFile: "\(stateDirectory)/daemon.pid", atomically: true, encoding: .utf8)
        XCTAssertEqual(
            CodexFileDescriptorGuard.managedSoftLimit(
                ownerPID: 1976, stateDirectory: stateDirectory, codexHome: root, executable: { _ in packages }
            ),
            4096,
            "the record is stale, the binary still is the daemon"
        )
        // Anything outside this Codex home's packages stays refused.
        for path in ["/usr/local/bin/codex", "\(root)/bin/codex", "\(root)/packages/standalone/bin/claude"] {
            XCTAssertNil(
                CodexFileDescriptorGuard.managedSoftLimit(
                    ownerPID: 1976, stateDirectory: stateDirectory, codexHome: root, executable: { _ in path }
                ),
                path
            )
        }
        XCTAssertNil(
            CodexFileDescriptorGuard.managedSoftLimit(
                ownerPID: 1976, stateDirectory: stateDirectory, codexHome: root, executable: { _ in nil }
            )
        )
    }

    func testMakesDescriptorExhaustionAndMcpTimeoutActionable() {
        XCTAssertTrue(CodexFailure.explain(CodexControlError.rpc(
            method: "thread/start", message: "Too many open files (os error 24)"
        )).contains("daemon restart"))
        XCTAssertTrue(CodexFailure.explain(CodexControlError.rpc(
            method: "mcpServer/tool/call", message: "MCP startup timed out after 30s"
        )).contains("MCP 启动超时"))
    }
}

private struct FixedCodexResources: CodexResourceChecking {
    let reason: String?
    func unavailableReason(socketPath: String) async -> String? { reason }
}

private final class RecordingControl: CodexControl, @unchecked Sendable {
    let requests = Locked<[CodexThreadRequest]>([])
    let replies = Locked<[(String, String)]>([])
    let externalReplies = Locked<[(String, String)]>([])
    let externalImagePaths = Locked<[[String]]>([])
    let externalOverrides = Locked<[CodexTurnOverrides?]>([])
    let approvalReads = Locked(0)
    var pendingApproval: CodexApprovalSnapshot?
    let approvalAnswers = Locked<[String]>([])
    func answerApproval(threadId: String, approvalId: String, decision: String) throws {
        approvalAnswers.withLock { $0.append(approvalId + ":" + decision) }
    }
    let cancelledApprovals = Locked<[String]>([])
    var interruptError: Error?
    var afterInterrupt: CodexThreadSnapshot?
    func approvalSnapshot(socketPath: String, threadId: String) -> CodexApprovalSnapshot? {
        approvalReads.withLock { $0 += 1 }; return pendingApproval
    }
    func existingApprovalSnapshot(socketPath: String, threadId: String) -> CodexApprovalSnapshot? { pendingApproval }
    func cancelApprovals(threadId: String, turnId: String) {
        cancelledApprovals.withLock { $0.append(turnId) }
    }
    func sendExternalMessage(socketPath: String, threadId: String, text: String, clientUserMessageId: String, imagePaths: [String], overrides: CodexTurnOverrides?) async throws {
        externalOverrides.withLock { $0.append(overrides) }
        if let replyError { throw replyError }
        try await sendExternalMessage(socketPath: socketPath, threadId: threadId, text: text, clientUserMessageId: clientUserMessageId, imagePaths: imagePaths)
    }
    func sendExternalMessage(socketPath: String, threadId: String, text: String, clientUserMessageId: String, imagePaths: [String]) async throws {
        externalImagePaths.withLock { $0.append(imagePaths) }
        try await sendExternalMessage(socketPath: socketPath, threadId: threadId, text: text, clientUserMessageId: clientUserMessageId)
    }
    func sendExternalMessage(socketPath: String, threadId: String, text: String, clientUserMessageId: String) async throws {
        externalReplies.withLock { $0.append((clientUserMessageId, text)) }
        mirrorDeliveredReply(clientUserMessageId: clientUserMessageId, text: text)
    }
    let steerings = Locked<[(String, String, String)]>([])
    let interruptions = Locked<[(String, String)]>([])
    let archived = Locked<[String]>([])
    var archiveError: Error?
    var readError: Error?
    var statusReadError: Error?
    let historyReads = Locked(0)
    let statusReads = Locked(0)
    let statusReadsAtInterrupt = Locked<[Int]>([])
    let statusSnapshots = Locked<[CodexThreadSnapshot]>([])
    var replyError: Error?
    let replyOverrides = Locked<[CodexTurnOverrides?]>([])
    let appliedSettings = Locked<[(String, CodexTurnOverrides)]>([])
    var applyError: Error?
    var applyResult = CodexAppliedSettings()
    let modelLists = Locked(0)
    var modelListResult: Result<[AgentModelOption], Error> = .success([])
    let startupFailures = Locked(0)
    var startupError: Error?
    var loadedThreads = true
    let threadId: String
    var snapshot = CodexThreadSnapshot(status: "idle", messages: [])

    init(threadId: String = "01a09f35-d6fa-7eb2-9d90-1352cf2fb661") {
        self.threadId = threadId
    }

    func startThread(_ request: CodexThreadRequest) async throws -> String {
        requests.withLock { $0.append(request) }
        if let startupError {
            let shouldFail = startupFailures.withLock { remaining -> Bool in
                guard remaining > 0 else { return false }
                remaining -= 1
                return true
            }
            if shouldFail { throw startupError }
        }
        return threadId
    }

    func hasLoadedThreads(socketPath: String) async throws -> Bool { loadedThreads }

    func readThread(socketPath: String, threadId: String) async throws -> CodexThreadSnapshot {
        historyReads.withLock { $0 += 1 }
        if let readError { throw readError }
        return snapshot
    }

    func readThreadStatus(socketPath: String, threadId: String) async throws -> CodexThreadSnapshot {
        statusReads.withLock { $0 += 1 }
        if let statusReadError { throw statusReadError }
        if let next = statusSnapshots.withLock({ $0.isEmpty ? nil : $0.removeFirst() }) { return next }
        return snapshot
    }

    func sendMessage(socketPath: String, threadId: String, text: String, clientUserMessageId: String, overrides: CodexTurnOverrides?) async throws {
        if let replyError { throw replyError }
        replies.withLock { $0.append((clientUserMessageId, text)) }
        replyOverrides.withLock { $0.append(overrides) }
        mirrorDeliveredReply(clientUserMessageId: clientUserMessageId, text: text)
    }

    /// When set, a delivered reply appears in the thread: the next readThread
    /// mirrors it the way the real app-server does once a turn starts.
    var mirrorDeliveredReplies = false

    private func mirrorDeliveredReply(clientUserMessageId: String, text: String) {
        guard mirrorDeliveredReplies else { return }
        snapshot = CodexThreadSnapshot(
            status: "active",
            messages: snapshot.messages + [AgentSessionMessage(
                sourceId: clientUserMessageId, role: "user", text: text,
                occurredAt: "2026-09-26T00:00:01.000Z"
            )],
            activityAt: snapshot.activityAt
        )
    }

    func applySettings(socketPath: String, threadId: String, overrides: CodexTurnOverrides) async throws -> CodexAppliedSettings {
        if let applyError { throw applyError }
        appliedSettings.withLock { $0.append((threadId, overrides)) }
        return applyResult
    }

    func listModels(socketPath: String) async throws -> [AgentModelOption] {
        modelLists.withLock { $0 += 1 }
        return try modelListResult.get()
    }

    func steerMessage(socketPath: String, threadId: String, turnId: String, text: String, clientUserMessageId: String) async throws {
        steerings.withLock { $0.append((clientUserMessageId, turnId, text)) }
        mirrorDeliveredReply(clientUserMessageId: clientUserMessageId, text: text)
    }

    func interruptTurn(socketPath: String, threadId: String, turnId: String) async throws {
        statusReadsAtInterrupt.withLock { $0.append(statusReads.current) }
        interruptions.withLock { $0.append((threadId, turnId)) }
        if let afterInterrupt { snapshot = afterInterrupt }
        if let interruptError { throw interruptError }
    }

    func archiveThread(socketPath: String, threadId: String) async throws {
        if let archiveError { throw archiveError }
        archived.withLock { $0.append(threadId) }
    }

    let unarchived = Locked<[String]>([])
    var snapshotAfterUnarchive: CodexThreadSnapshot?

    func unarchiveThread(socketPath: String, threadId: String) async throws {
        unarchived.withLock { $0.append(threadId) }
        if let snapshotAfterUnarchive { snapshot = snapshotAfterUnarchive }
    }
}

final class CodexLauncherTests: XCTestCase {
    func testIdleMirrorDoesNotResumeForApprovalObservation() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [AgentSessionMessage(sourceId: "old", role: "agent", text: "Yesterday")])
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        for _ in 0..<2 {
            _ = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "idle"))
        }
        XCTAssertEqual(control.approvalReads.current, 0)
        control.snapshot = CodexThreadSnapshot(status: "active", messages: [], waitingOnApproval: true)
        _ = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "idle"))
        XCTAssertGreaterThan(control.approvalReads.current, 0)
    }

    func testUnloadedExternalHistoryIsReportedWithoutSendingAQueuedReply() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [AgentSessionMessage(sourceId: "answer", role: "agent", text: "History")], runtimeStatus: "notLoaded")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(), location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "idle", command: AgentSessionCommand(id: "reply", text: "Continue"), externalBindingGeneration: 1))
        XCTAssertEqual(report.status, "unavailable")
        XCTAssertEqual(report.messages.first?.text, "History")
        XCTAssertEqual(report.commandStatus, "failed")
        let observed = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "idle",
            externalBindingGeneration: 1).forSync(.observation))
        XCTAssertEqual(observed.status, "unavailable")
        XCTAssertEqual(observed.messages.first?.text, "History")
        XCTAssertNil(observed.commandId)
    }

    func testRestartNeverReplaysAJournaledExactTurnStop() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let journal = StopCommandJournal(root: root)
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "active", messages: [])
        let session = NodeAgentSession(id: "s", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "stop-once", kind: "interrupt", text: "stop", turnId: "exact-old-turn"))
        for _ in 0..<2 {
            let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
                location: CodexLocation(codexHome: "/tmp/codex"), control: control, stopJournal: journal)
            let report = try await launcher.synchronize(session)
            XCTAssertEqual(report.commandStatus, "failed")
        }
        XCTAssertEqual(control.interruptions.current.count, 1)
        XCTAssertEqual(control.interruptions.current.first?.1, "exact-old-turn")
    }

    func testStopDoesNotReadHistoryAndConfirmsTheResult() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.readError = CodexControlError.timedOut(method: "thread/read")
        control.snapshot = CodexThreadSnapshot(status: "active", messages: [])
        control.afterInterrupt = CodexThreadSnapshot(status: "idle", messages: [])
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "unavailable",
            command: AgentSessionCommand(id: "stop", kind: "interrupt", text: "停止", turnId: "exact-turn")))
        XCTAssertEqual(control.historyReads.current, 0)
        XCTAssertEqual(control.statusReads.current, 1)
        XCTAssertEqual(control.statusReadsAtInterrupt.current, [0], "send the stop before any potentially slow status read")
        XCTAssertEqual(control.interruptions.current.map { [$0.0, $0.1] }, [["thread-1", "exact-turn"]])
        XCTAssertEqual(report.status, "idle")
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertEqual(report.turnActive, false)
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testStopAckWithoutReadableStateReleasesQueueWithoutClaimingStopped() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.statusReadError = CodexControlError.timedOut(method: "thread/read")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "stop", kind: "interrupt", text: "停止", turnId: "exact-turn")))
        XCTAssertEqual(control.interruptions.current.count, 1)
        XCTAssertEqual(report.commandId, "stop")
        XCTAssertEqual(report.commandStatus, "failed")
        XCTAssertEqual(report.status, "unavailable")
        XCTAssertNil(report.turnActive)
        XCTAssertNil(report.observedAt)
        XCTAssertTrue(report.commandError?.contains("终止尚未确认") == true)
        // A subsequent mirror poll cannot replay the failed stop or send input.
        control.statusReadError = nil
        _ = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "unavailable"))
        XCTAssertEqual(control.interruptions.current.count, 1)
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testStopWaitsForNativeEndWithoutRepeatingInterrupt() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.statusSnapshots.withLock { $0 = [CodexThreadSnapshot(status: "active", messages: []), CodexThreadSnapshot(status: "idle", messages: [])] }
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "stop", kind: "interrupt", text: "stop", turnId: "exact-turn")))
        XCTAssertEqual(report.stopConfirmed, true)
        XCTAssertEqual(control.statusReads.current, 2)
        XCTAssertEqual(control.interruptions.current.count, 1)
        XCTAssertEqual(control.statusReadsAtInterrupt.current, [0])
    }

    func testHumanApprovalAnswerSurvivesHistoryReadFailure() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.readError = CodexControlError.timedOut(method: "thread/read")
        control.pendingApproval = CodexApprovalSnapshot(id: "approval", kind: "manual", status: "pending",
            turnId: "turn-1", action: "test action", startedAtMs: 1)
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "s", sessionRef: "thread-1", status: "active",
            approvalDecision: CodexApprovalDecision(id: "approval", choice: "accept")))
        XCTAssertEqual(control.approvalAnswers.current, ["approval:accept"])
        XCTAssertEqual(report.status, "unavailable")
        XCTAssertEqual(report.approval?.id, "approval")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    /// A Codex home with the control socket listening and the Skill installed,
    /// and a git repository to work in.
    private func machine(skill: Bool = true, socket: Bool = true) throws -> (location: CodexLocation, repoPath: String, listener: Int32?) {
        let root = try shortTemporaryDirectory()
        let codexHome = "\(root)/codex"
        try FileManager.default.createDirectory(atPath: "\(codexHome)/app-server-control", withIntermediateDirectories: true)
        let location = CodexLocation(codexHome: codexHome)
        if skill {
            try FileManager.default.createDirectory(atPath: "\(codexHome)/skills/missiongo", withIntermediateDirectories: true)
            try Data("---\nname: missiongo\nversion: 5.3.0\n---\n".utf8).write(to: URL(fileURLWithPath: location.skillPath))
        }
        let repoPath = "\(root)/repo"
        try FileManager.default.createDirectory(atPath: "\(repoPath)/.git", withIntermediateDirectories: true)
        let listener = socket ? try listeningSocket(at: location.controlSocketPath) : nil
        if socket {
            let daemonDirectory = "\(codexHome)/app-server-daemon"
            try FileManager.default.createDirectory(atPath: daemonDirectory, withIntermediateDirectories: true)
            try Data("""
            {"pid":\(getpid()),"processStartTime":"test-process","executableIdentity":{"digest":[1]}}
            """.utf8).write(to: URL(fileURLWithPath: "\(daemonDirectory)/app-server.pid"))
        }
        return (location, repoPath, listener)
    }

    private func job(mode: String = "plan", repoPath: String, round: Int = 1, rework: [String] = []) -> DispatchJob {
        return DispatchJob(
            dispatchId: "d-1", itemKeys: ["AND-42"], repoPath: repoPath, mode: mode, nodeName: "Mac mini",
            round: round, reworkItemKeys: rework
        )
    }

    func testNamesProjectThreadWithTheSharedTitleBeforeSendingInput() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: "https://missiongo.test",
                                     run: fakeCodex(), location: machine.location, control: control)
        let result = try await launcher.launch(DispatchJob(dispatchId: "project", itemKeys: [], repoPath: machine.repoPath,
            mode: "plan", nodeName: "M4", freeSession: true, sessionTitle: "修复登录 · 12345678"))
        XCTAssertEqual(result.sessionName, "M4-修复登录 · 12345678")
        XCTAssertEqual(control.requests.current.first?.name, result.sessionName)
        XCTAssertFalse(control.requests.current.first?.prompt.contains("修复登录") ?? true)
    }

    func testNamesASecondThreadByRoundAndTellsItAboutTheRework() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: "https://missiongo.test",
            run: fakeCodex(), location: machine.location, control: control
        )
        let result = try await launcher.launch(job(repoPath: machine.repoPath, round: 2, rework: ["AND-42"]))

        XCTAssertEqual(result.sessionName, "Mac mini-AND-42 第2轮")
        let sent = try XCTUnwrap(control.requests.current.first)
        XCTAssertEqual(sent.name, "Mac mini-AND-42 第2轮")
        XCTAssertEqual(
            sent.prompt,
            try LaunchPrompt.build(
                itemKeys: ["AND-42"], dispatchId: "d-1", mode: "plan", reworkItemKeys: ["AND-42"],
                client: .codex, worktreePath: CodexWorkspace.worktreePath(repoPath: machine.repoPath, dispatchId: "d-1")
            )
        )
        XCTAssertTrue(sent.prompt.contains("返工"))
    }

    func testADispatchStartsAStoppedDaemonAndGoesAhead() async throws {
        // A dispatch arrives when nobody is at the machine: failing it with a
        // command to run left every Codex dispatch failed until someone came by.
        let machine = try machine(socket: false)
        let daemon = FakeDaemon(bringsUp: machine.location.controlSocketPath)
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: "https://missiongo.test",
            run: fakeCodex(daemon: daemon), location: machine.location, control: control,
            resources: FixedCodexResources(reason: nil)
        )
        _ = try await launcher.launch(job(repoPath: machine.repoPath))

        XCTAssertEqual(daemon.starts.current, 1)
        XCTAssertEqual(control.requests.current.count, 1)
    }

    func testStartsAThreadInTheRepositoryAndReportsItsLink() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: "https://missiongo.test",
            run: fakeCodex(), location: machine.location, control: control
        )
        let result = try await launcher.launch(job(repoPath: machine.repoPath))

        XCTAssertEqual(result.sessionName, "Mac mini-AND-42")
        XCTAssertEqual(result.sessionUrl, "codex://threads/01a09f35-d6fa-7eb2-9d90-1352cf2fb661")
        XCTAssertEqual(result.sessionRef, "01a09f35-d6fa-7eb2-9d90-1352cf2fb661")
        XCTAssertNil(result.logPath)
        let sent = try XCTUnwrap(control.requests.current.first)
        XCTAssertEqual(sent.socketPath, machine.location.controlSocketPath)
        XCTAssertEqual(sent.cwd, machine.repoPath)
        XCTAssertEqual(sent.name, "Mac mini-AND-42")
        XCTAssertEqual(sent.settings, CodexModes.threadSettings(for: "plan"))
        let path = try CodexWorkspace.worktreePath(repoPath: machine.repoPath, dispatchId: "d-1")
        XCTAssertEqual(sent.workspaceRoots, [machine.repoPath, path])
        XCTAssertFalse(FileManager.default.fileExists(atPath: path), "Plan dispatch must not create the worktree")
        XCTAssertEqual(sent.prompt, try LaunchPrompt.build(
            itemKeys: ["AND-42"], dispatchId: "d-1", mode: "plan", client: .codex, worktreePath: path
        ))
    }

    func testProjectAndItemSessionsStartInTheirSelectedPermissionMode() async throws {
        for (free, mode) in [(true, "auto"), (true, "read-only"), (false, "auto"), (false, "default"), (false, "read-only")] {
            let machine = try machine()
            defer { machine.listener.map { _ = close($0) } }
            let control = RecordingControl()
            let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: "https://missiongo.test",
                run: fakeCodex(), location: machine.location, control: control)
            _ = try await launcher.launch(DispatchJob(dispatchId: "free-\(mode)", itemKeys: free ? [] : ["AND-42"], repoPath: machine.repoPath,
                mode: mode, nodeName: "Fixture", freeSession: free))
            let sent = try XCTUnwrap(control.requests.current.first)
            XCTAssertEqual(sent.settings, CodexModes.threadSettings(for: mode))
            XCTAssertFalse(sent.settings.planning)
        }
    }

    func testProjectPermissionRetryRestoresOrdinaryPhaseWithoutAnImplementationApproval() async throws {
        let control = RecordingControl(threadId: "thread-1")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let settings = AgentSessionSettings(revision: 1, mode: "auto", planning: false)
        XCTAssertNil(settings.planApproved)
        _ = try await launcher.synchronize(NodeAgentSession(id: "free", sessionRef: "thread-1", status: "idle",
            approvalRetry: CodexApprovalRetry(id: "retry", reviewId: "review", status: "delivered"), approvalReviewMode: "auto",
            desiredSettings: settings, appliedSettingsRevision: 1))
        let restored = try XCTUnwrap(control.appliedSettings.current.last?.1.settings)
        XCTAssertFalse(restored.planning)
        XCTAssertEqual(restored.approvalsReviewer, "auto_review")
        XCTAssertEqual(restored.sandbox, "workspace-write")
    }

    func testMcpTimeoutWithLoadedThreadsRequeuesWithoutRestartingTheDaemon() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let diagnostic = DispatchMcpDiagnostic(
            threadId: "thread-empty", startupStatus: "failed", runtimeStatus: "starting",
            error: "MCP client startup timed out"
        )
        control.startupError = CodexControlError.mcpStartup(diagnostic)
        control.startupFailures.withLock { $0 = 1 }
        control.loadedThreads = true
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: machine.location, control: control
        )

        do {
            _ = try await launcher.launch(job(repoPath: machine.repoPath))
            XCTFail("expected a retry")
        } catch let error as LaunchError {
            XCTAssertEqual(error.retryAfterSeconds, 30)
            XCTAssertEqual(error.failureCode, "mcp_timeout")
            XCTAssertEqual(error.diagnosticSnapshot?.mcp, diagnostic)
        }
        XCTAssertEqual(control.requests.current.count, 1)
    }

    func testMcpAuthenticationFailureIsTerminalAndDoesNotRestartTheDaemon() async throws {
        // `authenticationRequired` is not transient. Requeueing the same
        // dispatch starts the same thread with the same unusable credential,
        // which is why the console used to sit at "starting" forever.
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let diagnostic = DispatchMcpDiagnostic(
            threadId: "thread-auth", startupStatus: "failed",
            runtimeStatus: "authenticationRequired", authStatus: "notLoggedIn",
            error: "MCP client startup failed: authentication required"
        )
        control.startupError = CodexControlError.mcpStartup(diagnostic)
        control.startupFailures.withLock { $0 = 1 }
        control.loadedThreads = false
        let restarts = Locked(0)
        let base = fakeCodex()
        let run: CommandRunner = { file, args in
            if args == ["app-server", "daemon", "restart"] { restarts.withLock { $0 += 1 } }
            return await base(file, args)
        }
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: run,
            location: machine.location, control: control
        )

        do {
            _ = try await launcher.launch(job(repoPath: machine.repoPath))
            XCTFail("expected a terminal authentication failure")
        } catch let error as LaunchError {
            XCTAssertNil(error.retryAfterSeconds)
            XCTAssertEqual(error.failureCode, "mcp_auth")
            XCTAssertEqual(error.failureStage, "mcp")
            XCTAssertTrue(error.message.contains("codex mcp login missiongo --scopes missiongo:read,missiongo:write"))
            XCTAssertEqual(error.diagnosticSnapshot?.mcp, diagnostic)
        }
        XCTAssertEqual(control.requests.current.count, 1)
        XCTAssertEqual(restarts.current, 0)
    }

    func testMcpTimeoutRestartsOnceOnlyAfterTheDaemonIsProvenIdle() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let diagnostic = DispatchMcpDiagnostic(
            threadId: "thread-empty", startupStatus: "failed", error: "MCP client startup timed out"
        )
        control.startupError = CodexControlError.mcpStartup(diagnostic)
        control.startupFailures.withLock { $0 = 1 }
        control.loadedThreads = false
        let restarts = Locked(0)
        let base = fakeCodex()
        let run: CommandRunner = { file, args in
            if args == ["app-server", "daemon", "restart"] {
                restarts.withLock { $0 += 1 }
                return ok(#"{"status":"restarted"}"#)
            }
            return await base(file, args)
        }
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: run,
            location: machine.location, control: control
        )

        let result = try await launcher.launch(job(repoPath: machine.repoPath))
        XCTAssertEqual(result.sessionRef, control.threadId)
        XCTAssertEqual(control.requests.current.count, 2)
        XCTAssertEqual(restarts.current, 1)
    }

    func testResourcePressureStopsBeforeCreatingAThread() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: "https://missiongo.test",
            run: fakeCodex(), location: machine.location, control: control,
            resources: FixedCodexResources(reason: "Codex 后台服务文件描述符余量不足")
        )

        do {
            _ = try await launcher.launch(job(repoPath: machine.repoPath))
            XCTFail("expected resource pressure")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("文件描述符余量不足"))
        }
        XCTAssertTrue(control.requests.current.isEmpty)
    }

    func testRefusesAModeOutsideTheListBeforeTouchingAnything() async throws {
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/nonexistent"), control: control
        )
        do {
            _ = try await launcher.launch(job(mode: "danger-full-access", repoPath: "/nonexistent"))
            XCTFail("expected a failure")
        } catch {
            XCTAssertTrue(error.localizedDescription.hasPrefix("不支持的 Codex 模式"), error.localizedDescription)
        }
        XCTAssertTrue(control.requests.current.isEmpty)
    }

    func testEachMissingPieceNamesItsFixAndStartsNothing() async throws {
        let environment = try codexOnPath()
        let cases: [(String, CommandRunner, Bool, Bool, String)] = [
            ("not logged in", fakeCodex(login: CommandResult(code: 1, stdout: "", stderr: "Not logged in\n")), true, true, "Codex 未登录"),
            // Nothing listening: the daemon is what provides that socket, so the
            // failure names the command that starts it.
            ("channel down", fakeCodex(), true, false, "codex app-server daemon start"),
            ("channel down, start says why", fakeCodex(), true, false, "daemon refused to start"),
            ("no mcp", fakeCodex(mcp: ok("[]")), true, true, "codex mcp add missiongo --url https://missiongo.test/mcp"),
            ("mcp logged out", fakeCodex(mcp: ok(#"[{"name":"missiongo","enabled":true,"auth_status":"not_logged_in"}]"#)), true, true, "codex mcp login missiongo --scopes missiongo:read,missiongo:write"),
            ("no skill", fakeCodex(), false, true, "missiongo Skill"),
        ]
        for (label, run, skill, socket, expected) in cases {
            let machine = try machine(skill: skill, socket: socket)
            defer { machine.listener.map { _ = close($0) } }
            let control = RecordingControl()
            let launcher = CodexLauncher(
                environment: environment, serverUrl: "https://missiongo.test",
                run: run, location: machine.location, control: control, daemonWait: 0.2
            )
            do {
                _ = try await launcher.launch(job(repoPath: machine.repoPath))
                XCTFail("expected a failure: \(label)")
            } catch {
                XCTAssertTrue(error.localizedDescription.contains(expected), "\(label): \(error.localizedDescription)")
            }
            XCTAssertTrue(control.requests.current.isEmpty, label)
        }
    }

    func testAnUnlinkableThreadIdStillCountsAsLaunched() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: machine.location, control: RecordingControl(threadId: "odd/id")
        )
        let result = try await launcher.launch(job(repoPath: machine.repoPath))
        XCTAssertNil(result.sessionUrl)
        XCTAssertEqual(result.sessionName, "Mac mini-AND-42")
    }

    func testLimitedHistorySendsFreshReplyOnceAndNeverReplaysUnconfirmedDelivery() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot.historyLimited = true
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        func session(_ status: String) -> NodeAgentSession {
            NodeAgentSession(id: "long-session", sessionRef: "thread-1", status: "idle",
                command: AgentSessionCommand(id: "reply", text: "Continue", status: status))
        }
        let queued = try await launcher.synchronize(session("queued"))
        XCTAssertEqual(queued.commandStatus, "delivering")
        XCTAssertNil(queued.error) // An intentional recent window is not a synchronization failure.
        let delivered = try await launcher.synchronize(session("delivering"))
        XCTAssertEqual(delivered.commandStatus, "delivered")
        // Simulate a lost report; no mirrored user message can prove delivery.
        let uncertain = try await launcher.synchronize(session("delivering"))
        XCTAssertEqual(uncertain.commandStatus, "delivery_unknown")
        XCTAssertEqual(control.replies.current.count, 1)
        let restarted = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let afterRestart = try await restarted.synchronize(session("delivering"))
        XCTAssertEqual(afterRestart.commandStatus, "delivery_unknown")
        XCTAssertEqual(control.replies.current.count, 1)
    }

    func testLimitedHistoryConcurrentPollsConsumeOneDeliveryReservation() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot.historyLimited = true
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        _ = try await launcher.synchronize(NodeAgentSession(id: "long-session", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "reply", text: "Continue")))
        let session = NodeAgentSession(id: "long-session", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "reply", text: "Continue", status: "delivering"))
        let reports = try await withThrowingTaskGroup(of: AgentSessionReport.self) { group in
            for _ in 0..<8 { group.addTask { try await launcher.synchronize(session) } }
            var reports: [AgentSessionReport] = []
            for try await report in group { reports.append(report) }
            return reports
        }
        XCTAssertEqual(control.replies.current.count, 1)
        XCTAssertEqual(reports.filter { $0.commandStatus == "delivered" }.count, 1)
        XCTAssertEqual(reports.filter { $0.commandStatus == "delivery_unknown" }.count, 7)
    }

    func testRestoringPermissionReviewIsIndependentOfPlanApproval() async throws {
        for approved in [false, true] {
            let control = RecordingControl(threadId: "thread-1")
            let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
                location: CodexLocation(codexHome: "/tmp/codex"), control: control)
            let report = try await launcher.synchronize(NodeAgentSession(id: "restore-session", sessionRef: "thread-1", status: "idle",
                approvalRetry: CodexApprovalRetry(id: "retry", reviewId: "review", status: "delivered"), approvalReviewMode: "auto",
                desiredSettings: AgentSessionSettings(revision: 0, mode: "auto", planApproved: approved)))
            XCTAssertEqual(report.approvalRetryStatus, "restored")
            let restored = try XCTUnwrap(control.appliedSettings.current.last?.1.settings)
            XCTAssertEqual(restored.sandbox, "workspace-write")
            XCTAssertFalse(restored.planning)
        }
    }

    func testApprovalRetrySnapshotOmitsFieldsUntilThereIsAStatusToReport() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.pendingApproval = CodexApprovalSnapshot(id: "new-review", kind: "auto", status: "approved",
            turnId: "new-turn", action: "Synthetic review", startedAtMs: 2)
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let queued = NodeAgentSession(id: "retry-session", sessionRef: "thread-1", status: "idle",
            approvalRetry: CodexApprovalRetry(id: "retry", reviewId: "old-review", status: "queued"))
        let report = try await launcher.synchronize(queued)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(report)) as? [String: Any])
        XCTAssertNil(json["approvalRetryId"])
        XCTAssertNil(json["approvalRetryStatus"])
        XCTAssertEqual(report.approval?.id, "new-review")

        control.pendingApproval = CodexApprovalSnapshot(id: "old-review", kind: "auto", status: "denied",
            turnId: "old-turn", action: "Synthetic review", startedAtMs: 1)
        let reservation = try await launcher.synchronize(queued)
        XCTAssertEqual(reservation.approvalRetryId, "retry")
        XCTAssertEqual(reservation.approvalRetryStatus, "delivering")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testLimitedHistoryNeverReplaysAnUnreservedApprovalRetry() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot.historyLimited = true
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "long-session", sessionRef: "thread-1", status: "idle",
            approvalRetry: CodexApprovalRetry(id: "retry", reviewId: "review", status: "delivering")))
        XCTAssertEqual(report.approvalRetryStatus, "failed")
        XCTAssertTrue(report.approvalRetryError?.contains("不会自动重发") == true)
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testLimitedHistoryAcknowledgesMirroredReplyAndPreservesApprovalWait() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "active", activeTurnId: "turn-1",
            messages: [AgentSessionMessage(sourceId: "reply", role: "user", text: "Continue")])
        control.snapshot.historyLimited = true
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let delivered = try await launcher.synchronize(NodeAgentSession(id: "long-session", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "reply", text: "Continue", status: "delivering")))
        XCTAssertEqual(delivered.commandStatus, "delivered")
        XCTAssertTrue(control.replies.current.isEmpty)
        control.snapshot = CodexThreadSnapshot(status: "active", activeTurnId: "turn-1", messages: [], waitingOnApproval: true)
        control.snapshot.historyLimited = true
        let waiting = try await launcher.synchronize(NodeAgentSession(id: "long-session", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "next", text: "Continue")))
        XCTAssertNil(waiting.commandStatus)
        XCTAssertTrue(control.steerings.current.isEmpty)
    }

    func testRejectedReservationCannotAuthorizeLimitedHistoryInput() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        control.snapshot.historyLimited = true
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let queued = NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "queued"))
        let reservation = try await launcher.synchronize(queued)
        XCTAssertEqual(reservation.commandStatus, "delivering")
        launcher.discardCommandReservation(sessionId: "s1", commandId: "new")
        let result = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "delivering")))
        XCTAssertEqual(result.commandStatus, "delivery_unknown")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testAnIdleThreadReservesThenDeliversTheQueuedWebReply() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(
            status: "idle",
            messages: [AgentSessionMessage(sourceId: "a1", role: "agent", text: "Ready")],
            activityAt: "2026-09-21T05:30:00.000Z"
        )
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let reserved = try await launcher.synchronize(NodeAgentSession(
            id: "session-1",
            sessionRef: "thread-1",
            status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue")
        ))

        XCTAssertTrue(control.replies.current.isEmpty)
        XCTAssertEqual(reserved.status, "idle")
        XCTAssertEqual(reserved.commandId, "command-1")
        XCTAssertEqual(reserved.commandStatus, "delivering")

        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1",
            sessionRef: "thread-1",
            status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering")
        ))
        XCTAssertEqual(control.replies.current.map { [$0.0, $0.1] }, [["command-1", "Continue"]])
        XCTAssertEqual(report.status, "active")
        XCTAssertEqual(report.commandId, "command-1")
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertEqual(report.messages.map(\.sourceId), ["a1"])
        XCTAssertEqual(report.activityAt, "2026-09-21T05:30:00.000Z")
    }

    func testExternalSynchronizationKeepsOriginalApprovalOwnershipAndUsesDirectInput() async throws {
        let control = RecordingControl(threadId: "external-exact")
        control.mirrorDeliveredReplies = true
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        _ = try await launcher.synchronize(NodeAgentSession(id: "external", sessionRef: "external-exact", status: "idle",
            externalBindingGeneration: 0, externalAutoConnect: true))
        XCTAssertEqual(control.approvalReads.current, 0)
        let report = try await launcher.synchronize(NodeAgentSession(id: "external", sessionRef: "external-exact", status: "idle",
            command: AgentSessionCommand(id: "reply", text: "Continue", status: "delivering"), externalBindingGeneration: 1))
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertEqual(report.messages.last?.sourceId, "reply")
        XCTAssertEqual(control.approvalReads.current, 0)
        XCTAssertTrue(control.replies.current.isEmpty)
        XCTAssertEqual(control.externalReplies.current.map { [$0.0, $0.1] }, [["reply", "Continue"]])
    }

    func testExternalSettingsWaitForExplicitReplyAndAcknowledgeOnlyAfterAcceptedTurn() async throws {
        let control = RecordingControl(threadId: "external-exact")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let desired = AgentSessionSettings(revision: 2, model: "model-choice", effort: "high")
        let pending = NodeAgentSession(id: "external", sessionRef: "external-exact", status: "idle",
            desiredSettings: desired, appliedSettingsRevision: 1, externalBindingGeneration: 1)
        let waiting = try await launcher.synchronize(pending)
        XCTAssertNil(waiting.settingsRevision)
        XCTAssertTrue(control.appliedSettings.current.isEmpty)
        XCTAssertTrue(control.externalReplies.current.isEmpty)
        let delivered = try await launcher.synchronize(NodeAgentSession(id: "external", sessionRef: "external-exact", status: "idle",
            command: AgentSessionCommand(id: "reply", text: "Continue", status: "delivering"),
            desiredSettings: desired, appliedSettingsRevision: 1, externalBindingGeneration: 1))
        XCTAssertEqual(delivered.commandStatus, "delivered")
        XCTAssertEqual(delivered.settingsRevision, 2)
        XCTAssertEqual(delivered.model, "model-choice")
        XCTAssertEqual(delivered.effort, "high")
        XCTAssertNil(delivered.mode)
        XCTAssertEqual(control.externalOverrides.current.first!, try CodexTurnOverrides(desired: desired))
        XCTAssertTrue(control.appliedSettings.current.isEmpty)
        XCTAssertTrue(control.replies.current.isEmpty)
        XCTAssertEqual(control.approvalReads.current, 0)
        let trimmed = try APIClient.uploadableSnapshot(delivered)
        XCTAssertEqual(trimmed.settingsSupport, ["model", "effort"])
        XCTAssertNil(trimmed.mode)
    }

    func testRejectedExternalReplyDoesNotAcknowledgeSettings() async throws {
        let control = RecordingControl(threadId: "external-exact")
        control.replyError = CodexControlError.messageNotSent("source unavailable")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let report = try await launcher.synchronize(NodeAgentSession(id: "external", sessionRef: "external-exact", status: "idle",
            command: AgentSessionCommand(id: "reply", text: "Continue", status: "delivering"),
            desiredSettings: AgentSessionSettings(revision: 1, model: "choice"), externalBindingGeneration: 1))
        XCTAssertEqual(report.commandStatus, "failed")
        XCTAssertNil(report.settingsRevision)
    }

    func testExternalImagesUseNativeVisionAndKeepOtherOriginalFileReferences() async throws {
        let control = RecordingControl(threadId: "external-exact")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let image = AgentSessionAttachment(id: "image", filename: "reference.png", kind: "image", contentType: "image/png",
            sizeBytes: 10, sha256: "fixture", localPath: "/synthetic/reference.png")
        let document = AgentSessionAttachment(id: "pdf", filename: "reference.pdf", kind: "document", contentType: "application/pdf",
            sizeBytes: 10, sha256: "fixture", localPath: "/synthetic/reference.pdf")
        let command = AgentSessionCommand(id: "files", text: "", status: "delivering", attachments: [image, document])
        let report = try await launcher.synchronize(NodeAgentSession(id: "external", sessionRef: "external-exact", status: "idle",
            command: command, externalBindingGeneration: 1))
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertEqual(control.externalImagePaths.current, [["/synthetic/reference.png"]])
        XCTAssertEqual(control.externalReplies.current.first?.1, command.promptText)
        XCTAssertTrue(control.externalReplies.current.first?.1.contains("/synthetic/reference.pdf") == true)
        XCTAssertEqual(control.approvalReads.current, 0)
    }

    func testAnAlreadyMirroredCodexReplyIsAcknowledgedWithoutSendingAgain() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [
            AgentSessionMessage(sourceId: "command-1", role: "user", text: "Continue")
        ])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering")
        ))
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    /// AND-527: a different native item ID still acknowledges the already
    /// received client input without issuing another turn/start.
    func testClientIdentifiedCodexReplyIsAcknowledgedWithoutSendingAgain() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [
            AgentSessionMessage(sourceId: "native-different", role: "user", text: "Continue", clientMessageId: "command-1")
        ])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering")
        ))
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    /// AND-219: the delivered report re-reads the thread, so the reply it just
    /// delivered travels with the delivery confirmation instead of arriving
    /// one poll later.
    func testADeliveredReplyCarriesItsMirrorInTheSameReport() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(
            status: "idle",
            messages: [AgentSessionMessage(sourceId: "a1", role: "agent", text: "Ready")]
        )
        control.mirrorDeliveredReplies = true
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering")
        ))
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertEqual(report.messages.map(\.sourceId), ["a1", "command-1"])
        XCTAssertEqual(report.status, "active")
        XCTAssertEqual(report.turnActive, true)
    }

    func testFailedCodexTurnReportsReasonAndKeepsDeliveryUnknown() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "systemError"], "turns": [["id": "turn-failed", "status": "failed", "items": [],
                "error": ["message": "Context limit token=private-value", "codexErrorInfo": "contextWindowExceeded"]]]
        ]])
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        for command in [nil, AgentSessionCommand(id: "pending", text: "Continue", status: "queued"),
                        AgentSessionCommand(id: "unknown", text: "Continue", status: "delivering")] {
            let report = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed", command: command))
            XCTAssertEqual(report.failure?.code, "codex_context_window_exceeded")
            XCTAssertFalse(report.error?.contains("private-value") == true)
            XCTAssertTrue(control.replies.current.isEmpty)
            if command?.status == "delivering" { XCTAssertEqual(report.commandStatus, "delivery_unknown") }
            if command?.status == "queued" { XCTAssertEqual(report.commandStatus, "failed") }
            let decoded = try JSONDecoder().decode(AgentSessionReport.self, from: JSONEncoder().encode(report.replacingMessages([])))
            XCTAssertEqual(decoded.failure, report.failure)
        }
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        let recovered = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed"))
        XCTAssertNil(recovered.failure)
        XCTAssertNil(recovered.error)
    }

    func testManualReplyAfterTransientFailureReservesAndSendsOnce() async throws {
        for (state, info) in [("idle", "internalServerError"), ("notLoaded", "httpConnectionFailed"), ("systemError", "rateLimitExceeded")] {
            let control = RecordingControl(threadId: "thread-1")
            control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
                "status": ["type": state], "turns": [["id": "old", "status": "failed", "items": [],
                    "error": ["codexErrorInfo": info]]]
            ]])
            let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
                location: CodexLocation(codexHome: "/tmp/codex"), control: control)
            let noReply = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed"))
            XCTAssertNotNil(noReply.failure)
            XCTAssertTrue(control.replies.current.isEmpty, "Polling never retries the failed turn")
            let reserved = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
                command: AgentSessionCommand(id: "new", text: "Continue", status: "queued")))
            XCTAssertEqual(reserved.commandStatus, "delivering")
            XCTAssertTrue(control.replies.current.isEmpty)
            control.mirrorDeliveredReplies = true
            let session = NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
                command: AgentSessionCommand(id: "new", text: "Continue", status: "delivering"))
            let sent = try await launcher.synchronize(session)
            XCTAssertEqual(sent.commandStatus, "delivered")
            XCTAssertEqual(sent.status, "active")
            XCTAssertNil(sent.failure)
            XCTAssertTrue(sent.messages.contains { $0.sourceId == "new" })
            _ = try await launcher.synchronize(session)
            XCTAssertEqual(control.replies.current.map { $0.0 }, ["new"])
        }
    }

    func testUnmirroredDeliveryBesideAFailedTurnIsNeverReplayed() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"], "turns": [["status": "failed", "items": [],
                "error": ["codexErrorInfo": "internalServerError"]]]
        ]])
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        for status in ["delivering", "delivery_unknown", "failed"] {
            let report = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
                command: AgentSessionCommand(id: "old", text: "Old reply", status: status)))
            if status == "delivering" { XCTAssertEqual(report.commandStatus, "delivery_unknown") }
            XCTAssertTrue(control.replies.current.isEmpty)
        }
    }

    func testFailedRecoveryEndsTheNewReplyInsteadOfLeavingItQueued() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"], "turns": [["status": "failed", "items": [],
                "error": ["codexErrorInfo": "internalServerError"]]]
        ]])
        control.replyError = CodexControlError.messageNotSent("原会话无法恢复")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        _ = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "queued")))
        let report = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "delivering")))
        XCTAssertEqual(report.commandStatus, "failed")
        XCTAssertTrue(report.commandError?.contains("无法恢复") == true)
        XCTAssertEqual(report.failure?.code, "codex_server_error")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testUnreadableOrUnavailableThreadFailsAQueuedReplyWithoutSending() async throws {
        let control = RecordingControl(threadId: "thread-1")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let session = NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "queued"))
        control.readError = CodexControlError.rpc(method: "thread/read", message: "Unavailable token=private-value")
        let unreadable = try await launcher.synchronize(session)
        XCTAssertEqual(unreadable.commandStatus, "failed")
        XCTAssertFalse(unreadable.error?.contains("private-value") == true)
        control.readError = nil
        control.snapshot = CodexThreadSnapshot(status: "unavailable", messages: [])
        let unavailable = try await launcher.synchronize(session)
        XCTAssertEqual(unavailable.commandStatus, "failed")
        XCTAssertTrue(unavailable.commandError?.contains("无法继续") == true)
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testRestartDuringFailureRecoveryNeedsConfirmationInsteadOfReplay() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"], "turns": [["status": "failed", "items": [],
                "error": ["codexErrorInfo": "internalServerError"]]]
        ]])
        let environment = try codexOnPath()
        let location = CodexLocation(codexHome: "/tmp/codex")
        let launcher = CodexLauncher(environment: environment, serverUrl: nil, run: fakeCodex(), location: location, control: control)
        _ = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "queued")))
        let restarted = CodexLauncher(environment: environment, serverUrl: nil, run: fakeCodex(), location: location, control: control)
        let report = try await restarted.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "delivering")))
        XCTAssertEqual(report.commandStatus, "delivery_unknown")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testTransportFailureAfterStartingRecoveryIsNotTriedTwice() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
            "status": ["type": "idle"], "turns": [["status": "failed", "items": [],
                "error": ["codexErrorInfo": "internalServerError"]]]
        ]])
        control.replyError = CodexControlError.timedOut(method: "turn/start")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        _ = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "queued")))
        let session = NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
            command: AgentSessionCommand(id: "new", text: "Continue", status: "delivering"))
        do { _ = try await launcher.synchronize(session); XCTFail("Delivery is uncertain") }
        catch { XCTAssertEqual(error as? CodexControlError, .timedOut(method: "turn/start")) }
        control.replyError = nil
        let report = try await launcher.synchronize(session)
        XCTAssertEqual(report.commandStatus, "delivery_unknown")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testExternalFailureOnlyContinuesInItsLoadedIdleRuntime() async throws {
        for state in ["idle", "systemError", "notLoaded"] {
            let control = RecordingControl(threadId: "thread-1")
            control.snapshot = try CodexProtocol.threadSnapshot(fromRead: ["thread": [
                "status": ["type": state], "turns": [["status": "failed", "items": [],
                    "error": ["codexErrorInfo": "internalServerError"]]]
            ]])
            let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
                location: CodexLocation(codexHome: "/tmp/codex"), control: control)
            let queued = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
                command: AgentSessionCommand(id: "new", text: "Continue", status: "queued"), externalBindingGeneration: 1))
            XCTAssertEqual(queued.commandStatus, state == "idle" ? "delivering" : "failed")
            if state == "idle" {
                _ = try await launcher.synchronize(NodeAgentSession(id: "s1", sessionRef: "thread-1", status: "failed",
                    command: AgentSessionCommand(id: "new", text: "Continue", status: "delivering"), externalBindingGeneration: 1))
                XCTAssertEqual(control.externalReplies.current.count, 1)
            }
            XCTAssertTrue(control.replies.current.isEmpty, "Never resumes an external conversation")
            XCTAssertEqual(control.approvalReads.current, 0)
        }
    }

    /// AND-223: Codex maps its active thread onto the turn state the console
    /// reads, the way Claude reports turnActive.
    func testAnActiveCodexThreadReportsItsTurn() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(
            status: "active", activeTurnId: "turn-9",
            messages: [AgentSessionMessage(sourceId: "a1", role: "agent", text: "Working")]
        )
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let running = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "active"
        ))
        XCTAssertEqual(running.turnActive, true)

        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        let idle = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle"
        ))
        XCTAssertEqual(idle.turnActive, false)
    }

    func testAnUnavailableCodexThreadLeavesDeliveryForHumanConfirmation() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "unavailable", messages: [])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering")
        ))
        XCTAssertEqual(report.commandStatus, "delivery_unknown")
        XCTAssertTrue(control.replies.current.isEmpty)
    }

    func testAnActiveThreadReservesThenSteersTheQueuedWebReply() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "active", activeTurnId: "turn-9", messages: [])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let reserved = try await launcher.synchronize(NodeAgentSession(
            id: "session-1",
            sessionRef: "thread-1",
            status: "active",
            command: AgentSessionCommand(id: "command-1", text: "Continue")
        ))

        XCTAssertTrue(control.replies.current.isEmpty)
        XCTAssertTrue(control.steerings.current.isEmpty)
        XCTAssertEqual(reserved.commandStatus, "delivering")
        XCTAssertEqual(reserved.status, "active")

        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1",
            sessionRef: "thread-1",
            status: "active",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering")
        ))

        XCTAssertTrue(control.replies.current.isEmpty)
        XCTAssertEqual(control.steerings.current.map { [$0.0, $0.1, $0.2] }, [["command-1", "turn-9", "Continue"]])
        XCTAssertEqual(report.commandStatus, "delivered")
        XCTAssertEqual(report.status, "active")
    }

    func testAnArchivedCodexThreadIsReportedAndDoesNotReceiveAQueuedReply() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "unavailable", messages: [], archived: true)
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: machine.location, control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1",
            sessionRef: "thread-1",
            status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue")
        ))

        XCTAssertTrue(control.replies.current.isEmpty)
        XCTAssertEqual(report.sourceArchived, true)
        XCTAssertEqual(report.commandStatus, "failed")
        XCTAssertTrue(report.error?.contains("归档") == true)
    }

    func testArchivesTheSourceThreadOfAFinishedConversation() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle", archiveInSource: true
        ))

        XCTAssertEqual(control.archived.current, ["thread-1"])
        XCTAssertEqual(report.sourceArchived, true)
        XCTAssertEqual(report.status, "idle")
        XCTAssertNil(report.error)
    }

    func testReportsASourceArchiveThatFailedInsteadOfRetryingForever() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        control.archiveError = CodexControlError.rpc(method: "thread/archive", message: "thread not found")
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle", archiveInSource: true
        ))

        XCTAssertNil(report.sourceArchived)
        XCTAssertNotNil(report.sourceArchiveError)
    }

    func testRestoresTheSourceThreadOfAConversationRestoredInMissionGo() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "unavailable", messages: [], archived: true)
        control.snapshotAfterUnarchive = CodexThreadSnapshot(status: "idle", messages: [])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle", restoreInSource: true
        ))

        XCTAssertEqual(control.unarchived.current, ["thread-1"])
        XCTAssertEqual(report.sourceRestored, true)
        XCTAssertEqual(report.sourceArchived, false)
        XCTAssertEqual(report.status, "idle")
        XCTAssertNil(report.error)
    }

    func testDecodesTheSourceArchiveRequestAndDefaultsItOff() throws {
        let asked = try JSONDecoder().decode(NodeAgentSession.self, from: Data(
            #"{"id":"s","sessionRef":"t","status":"idle","archiveInSource":true}"#.utf8
        ))
        XCTAssertTrue(asked.archiveInSource)
        XCTAssertFalse(asked.restoreInSource)
        let older = try JSONDecoder().decode(NodeAgentSession.self, from: Data(
            #"{"id":"s","sessionRef":"t","status":"idle"}"#.utf8
        ))
        XCTAssertFalse(older.archiveInSource)
    }

    func testAnActiveThreadExecutesAQueuedInterrupt() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "active", messages: [])
        control.afterInterrupt = CodexThreadSnapshot(status: "idle", messages: [])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1",
            sessionRef: "thread-1",
            status: "active",
            command: AgentSessionCommand(
                id: "command-stop", kind: "interrupt", text: "停止当前任务", turnId: "turn-9"
            )
        ))

        XCTAssertEqual(control.interruptions.current.map { [$0.0, $0.1] }, [["thread-1", "turn-9"]])
        XCTAssertEqual(report.status, "idle")
        XCTAssertEqual(report.commandId, "command-stop")
        XCTAssertEqual(report.commandStatus, "delivered")
    }

    func testAnApprovalDoesNotBlockStoppingAndATimeoutReleasesTheQueuedStop() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.pendingApproval = CodexApprovalSnapshot(id: "prompt", kind: "manual", status: "pending",
            turnId: "turn-9", action: "Simulator", startedAtMs: 1)
        control.snapshot = CodexThreadSnapshot(status: "active", activeTurnId: "turn-9", messages: [], waitingOnApproval: true)
        control.interruptError = CodexControlError.timedOut(method: "turn/interrupt")
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let session = NodeAgentSession(id: "session-1", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "stop", kind: "interrupt", text: "停止", turnId: "turn-9"))
        let failed = try await launcher.synchronize(session)
        XCTAssertEqual(control.cancelledApprovals.current, ["turn-9"])
        XCTAssertEqual(control.interruptions.current.count, 1)
        XCTAssertEqual(failed.status, "active")
        XCTAssertEqual(failed.commandId, "stop")
        XCTAssertEqual(failed.commandStatus, "failed")
        XCTAssertTrue(failed.commandError?.contains("终止尚未确认") == true)

        // The response can be lost after the source actually stopped.
        control.afterInterrupt = CodexThreadSnapshot(status: "idle", messages: [])
        let stopped = try await launcher.synchronize(session)
        XCTAssertEqual(stopped.status, "idle")
        XCTAssertEqual(stopped.commandStatus, "delivered")
    }

    func testNativeWaitingFlagIsReportedBeforeTheApprovalObserverReceivesThePrompt() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "active", activeTurnId: "turn-9", messages: [], waitingOnApproval: true)
        let launcher = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control)
        let idlePoll = try await launcher.synchronize(NodeAgentSession(id: "session", sessionRef: "thread-1", status: "active"))
        XCTAssertEqual(idlePoll.waitingForInput, true)
        let queuedPoll = try await launcher.synchronize(NodeAgentSession(id: "session", sessionRef: "thread-1", status: "active",
            command: AgentSessionCommand(id: "reply", text: "卡住了吗？")))
        XCTAssertEqual(queuedPoll.waitingForInput, true)
        XCTAssertNil(queuedPoll.commandStatus)
        XCTAssertTrue(control.steerings.current.isEmpty)
    }

    func testPassesTheDispatchModelAndEffortToTheThread() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: "https://missiongo.test",
            run: fakeCodex(), location: machine.location, control: control
        )
        _ = try await launcher.launch(DispatchJob(
            dispatchId: "d-1", itemKeys: ["AND-42"], repoPath: machine.repoPath, mode: "plan", nodeName: "Mac mini",
            model: "gpt-5.1-codex", effort: "high"
        ))
        let sent = try XCTUnwrap(control.requests.current.first)
        XCTAssertEqual(sent.model, "gpt-5.1-codex")
        XCTAssertEqual(sent.effort, "high")
    }

    func testRefusesAMalformedModelBeforeTouchingAnything() async throws {
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/nonexistent"), control: control
        )
        do {
            _ = try await launcher.launch(DispatchJob(
                dispatchId: "d-1", itemKeys: ["AND-42"], repoPath: "/nonexistent", mode: "plan", nodeName: "M",
                model: "--dangerously-bypass-approvals-and-sandbox"
            ))
            XCTFail("expected a failure")
        } catch {
            XCTAssertTrue(error.localizedDescription.hasPrefix("不支持的模型名"), error.localizedDescription)
        }
        XCTAssertTrue(control.requests.current.isEmpty)
    }

    func testAnIdleThreadAppliesDesiredSettingsAndAcknowledgesTheRevision() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [], model: "gpt-5", reasoningEffort: "medium")
        control.applyResult = CodexAppliedSettings(model: "gpt-5.1-codex", reasoningEffort: "medium")
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let report = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            desiredSettings: AgentSessionSettings(revision: 3, mode: "default", model: "gpt-5.1-codex", effort: "high"),
            appliedSettingsRevision: 2
        ))

        let applied = try XCTUnwrap(control.appliedSettings.current.first)
        XCTAssertEqual(applied.0, "thread-1")
        XCTAssertEqual(applied.1, CodexTurnOverrides(
            model: "gpt-5.1-codex", effort: "high", settings: CodexModes.threadSettings(for: "default")
        ))
        XCTAssertEqual(report.settingsRevision, 3)
        XCTAssertNil(report.settingsError)
        XCTAssertEqual(report.model, "gpt-5.1-codex")
        XCTAssertEqual(report.effort, "medium")
    }

    func testAlreadyAppliedOrActiveSettingsAreNotAppliedAgain() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "active", activeTurnId: "turn-1", messages: [], model: "gpt-5")
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let desired = AgentSessionSettings(revision: 3, model: "gpt-5.1-codex")
        // A running turn keeps its settings; the change waits for an idle poll.
        let active = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "active", desiredSettings: desired, appliedSettingsRevision: 2
        ))
        XCTAssertNil(active.settingsRevision)
        XCTAssertEqual(active.model, "gpt-5")

        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        let applied = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle", desiredSettings: desired, appliedSettingsRevision: 3
        ))
        XCTAssertNil(applied.settingsRevision)
        XCTAssertTrue(control.appliedSettings.current.isEmpty)
    }

    func testAFailedSettingsChangeIsReportedForItsRevision() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        control.applyError = CodexControlError.rpc(method: "thread/resume", message: "unknown model")
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        let failed = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            desiredSettings: AgentSessionSettings(revision: 1, model: "nope")
        ))
        XCTAssertEqual(failed.settingsRevision, 1)
        XCTAssertTrue(failed.settingsError?.contains("unknown model") == true)

        // A mode outside the list never reaches Codex at all.
        let refused = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            desiredSettings: AgentSessionSettings(revision: 2, mode: "danger-full-access")
        ))
        XCTAssertEqual(refused.settingsRevision, 2)
        XCTAssertTrue(refused.settingsError?.contains("不支持的 Codex 模式") == true)
    }

    func testEveryReplyCarriesTheDesiredSettings() async throws {
        let control = RecordingControl(threadId: "thread-1")
        control.snapshot = CodexThreadSnapshot(status: "idle", messages: [])
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: CodexLocation(codexHome: "/tmp/codex"), control: control
        )
        _ = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "command-1", text: "Continue", status: "delivering"),
            desiredSettings: AgentSessionSettings(revision: 4, mode: "auto", model: "gpt-5.1-codex", effort: "low"),
            appliedSettingsRevision: 4
        ))
        XCTAssertEqual(control.replyOverrides.current, [CodexTurnOverrides(
            model: "gpt-5.1-codex", effort: "low", settings: CodexModes.threadSettings(for: "auto")
        )])

        _ = try await launcher.synchronize(NodeAgentSession(
            id: "session-1", sessionRef: "thread-1", status: "idle",
            command: AgentSessionCommand(id: "command-2", text: "Again", status: "delivering")
        ))
        XCTAssertEqual(control.replyOverrides.current.last, .some(nil))
    }

    func testModelListIsCachedAndAFailureReusesTheLastOne() async throws {
        let machine = try machine()
        defer { machine.listener.map { _ = close($0) } }
        let control = RecordingControl()
        let models = [AgentModelOption(id: "gpt-5.1-codex", label: "GPT-5.1 Codex", efforts: ["low", "high"], defaultEffort: "high", isDefault: true)]
        control.modelListResult = .success(models)
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: machine.location, control: control, modelCacheTTL: 0
        )
        let first = await launcher.availableModels()
        XCTAssertEqual(first, models)
        control.modelListResult = .failure(CodexControlError.timedOut(method: "model/list"))
        let second = await launcher.availableModels()
        XCTAssertEqual(second, models)
        XCTAssertEqual(control.modelLists.current, 2)

        let cached = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: machine.location, control: control
        )
        control.modelListResult = .success(models)
        _ = await cached.availableModels()
        _ = await cached.availableModels()
        XCTAssertEqual(control.modelLists.current, 3)
    }

    func testNoControlChannelReportsNoModelsWithoutStartingAnything() async throws {
        let machine = try machine(socket: false)
        let control = RecordingControl()
        let launcher = CodexLauncher(
            environment: try codexOnPath(), serverUrl: nil, run: fakeCodex(),
            location: machine.location, control: control
        )
        let models = await launcher.availableModels()
        XCTAssertEqual(models, [])
        XCTAssertEqual(control.modelLists.current, 0)
    }

    func testDetectReportsTheVersionOnlyWhenCodexIsInstalled() async throws {
        let installed = CodexLauncher(environment: try codexOnPath(), serverUrl: nil, run: fakeCodex())
        let version = await installed.detect()
        XCTAssertEqual(version, "0.154.0")
        let report = await installed.detectionReport()
        XCTAssertEqual(report?.version, "0.154.0")
    }
}

final class SkillSyncTests: XCTestCase {
    private func skill(_ version: String) -> String {
        return "---\nname: missiongo\ndescription: x\nversion: \(version)\n---\n\n# MissionGo\n"
    }

    func testReadsTheVersionFromTheFrontMatterOnly() {
        XCTAssertEqual(SkillSync.version(ofSkill: skill("5.3.0")), "5.3.0")
        XCTAssertNil(SkillSync.version(ofSkill: "---\nname: other\nversion: 1.0.0\n---\n"))
        XCTAssertNil(SkillSync.version(ofSkill: "<html>version: 5.3.0</html>"))
        XCTAssertNil(SkillSync.version(ofSkill: "# no front matter\nname: missiongo\nversion: 5.3.0\n"))
    }

    func testComparesVersionsNumerically() {
        XCTAssertTrue(SkillSync.isNewer("5.10.0", than: "5.9.0"))
        XCTAssertTrue(SkillSync.isNewer("5.3", than: "5.2.9"))
        XCTAssertFalse(SkillSync.isNewer("5.2.0", than: "5.2.0"))
        XCTAssertFalse(SkillSync.isNewer("5.2.0", than: "5.3.0"))
    }

    func testOnlyTargetsAgentsInstalledHere() throws {
        let home = try shortTemporaryDirectory()
        try FileManager.default.createDirectory(atPath: "\(home)/.claude", withIntermediateDirectories: true)
        XCTAssertEqual(SkillSync.targets(home: home, codexHome: "\(home)/.codex"), ["\(home)/.claude/skills/missiongo/SKILL.md"])
    }

    func testWritesMissingAndOlderCopiesAndLeavesNewerOnesAndSymlinks() throws {
        let root = try shortTemporaryDirectory()
        let missing = "\(root)/a/skills/missiongo/SKILL.md"
        let older = "\(root)/b/skills/missiongo/SKILL.md"
        let newer = "\(root)/c/skills/missiongo/SKILL.md"
        let linked = "\(root)/d/skills/missiongo/SKILL.md"
        for (path, version) in [(older, "5.2.0"), (newer, "5.4.0")] {
            try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
            try Data(skill(version).utf8).write(to: URL(fileURLWithPath: path))
        }
        try FileManager.default.createDirectory(atPath: "\(root)/d/skills", withIntermediateDirectories: true)
        try FileManager.default.createDirectory(atPath: "\(root)/source", withIntermediateDirectories: true)
        try Data(skill("5.0.0").utf8).write(to: URL(fileURLWithPath: "\(root)/source/SKILL.md"))
        try FileManager.default.createSymbolicLink(atPath: "\(root)/d/skills/missiongo", withDestinationPath: "\(root)/source")

        let outcome = try SkillSync.apply(skill: skill("5.3.0"), targets: [missing, older, newer, linked])

        XCTAssertEqual(outcome.version, "5.3.0")
        XCTAssertEqual(outcome.updated, [missing, older])
        XCTAssertTrue(outcome.failures.isEmpty)
        XCTAssertEqual(SkillSync.version(ofSkill: try String(contentsOfFile: missing)), "5.3.0")
        XCTAssertEqual(SkillSync.version(ofSkill: try String(contentsOfFile: older)), "5.3.0")
        XCTAssertEqual(SkillSync.version(ofSkill: try String(contentsOfFile: newer)), "5.4.0")
        XCTAssertEqual(SkillSync.version(ofSkill: try String(contentsOfFile: "\(root)/source/SKILL.md")), "5.0.0")
    }

    func testRefusesSomethingThatIsNotTheSkill() {
        XCTAssertThrowsError(try SkillSync.apply(skill: "<!doctype html>", targets: [])) {
            XCTAssertEqual($0 as? SkillSync.SyncError, .invalidSkill)
        }
    }
}

final class CodexRecoveryTests: XCTestCase {
    private func fixture() throws -> (LocalIntegrations, ShellEnvironment, String) {
        let home = try shortTemporaryDirectory()
        let socket = CodexLocation(codexHome: home).controlSocketPath
        try FileManager.default.createDirectory(atPath: (socket as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock {
            defaults.removePersistentDomain(forName: suite)
            try FileManager.default.removeItem(atPath: home)
        }
        let access = LocalIntegrations(defaults: defaults)
        access.finish(.codex, attempt: access.begin(.codex), version: "test")
        return (access, ShellEnvironment(path: try codexOnPath().path, base: ["CODEX_HOME":home]), socket)
    }

    private func authenticate(_ recovery: CodexRecovery) {
        var state = NodeLoopState()
        state.connection = .online
        state.lastHeartbeatAt = Date()
        recovery.observeNode(state)
    }

    private func settled(_ recovery: CodexRecovery, _ environment: ShellEnvironment,
                         request: String? = nil) async -> CodexRecovery.State {
        for _ in 0..<100 {
            let state = await recovery.check(environment: environment, request: request)
            if state != .recovering { return state }
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        return .recovering
    }

    func testConcurrentColdStartAndLostListener() async throws {
        let (access, environment, path) = try fixture()
        let daemon = FakeDaemon(bringsUp: path)
        let recovery = CodexRecovery(access: access, runner: fakeCodex(daemon: daemon))
        let initial = await recovery.check(environment: environment)
        XCTAssertEqual(initial, .blocked)
        authenticate(recovery)
        let launcher = CodexLauncher(environment: environment, serverUrl: nil, recovery: { recovery })
        let session = NodeAgentSession(id: "sample", agentKind: "codex", sessionRef: "thread", status: "idle")
        let report = try await launcher.synchronize(session.forSync(.observation))
        XCTAssertEqual(report.codexRecovery, "recovering")
        XCTAssertEqual(try APIClient.uploadableSnapshot(report).codexRecovery, "recovering")
        let state = await settled(recovery, environment)
        XCTAssertEqual(state, .ready)
        XCTAssertEqual(daemon.starts.current, 1)
        daemon.stop()
        XCTAssertEqual(CodexRecovery.probe(path), .failed)
        try FileManager.default.removeItem(atPath: path)
        let restored = await settled(recovery, environment)
        XCTAssertEqual(restored, .ready)
        XCTAssertEqual(daemon.starts.current, 2)
        daemon.stop()
        recovery.invalidate()
        let revoked = await settled(recovery, environment)
        XCTAssertEqual(revoked, .blocked)
        XCTAssertEqual(daemon.starts.current, 2)
    }

    func testBudgetAndManualReplay() async throws {
        let (access, environment, _) = try fixture()
        let daemon = FakeDaemon()
        let recovery = CodexRecovery(access: access, runner: fakeCodex(daemon: daemon))
        authenticate(recovery)
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<20 { group.addTask { _ = await recovery.check(environment: environment) } }
        }
        let failed = await settled(recovery, environment)
        XCTAssertEqual(failed, .failed)
        XCTAssertEqual(daemon.starts.current, 3)
        for _ in 0..<2 { _ = await settled(recovery, environment, request: "retry") }
        XCTAssertEqual(daemon.starts.current, 6)
        access.disable(.codex)
        _ = await settled(recovery, environment, request: "other")
        XCTAssertEqual(daemon.starts.current, 6)
    }

    func testInvalidCredentialsAndInvalidPathDoNotStart() async throws {
        let (access, environment, path) = try fixture()
        let daemon = FakeDaemon()
        let recovery = CodexRecovery(access: access, runner: fakeCodex(
            login: CommandResult(code: 1, stdout: "", stderr: "not logged in"), daemon: daemon))
        authenticate(recovery)
        let state = await settled(recovery, environment)
        XCTAssertEqual(state, .credentials)
        try Data().write(to: URL(fileURLWithPath: path))
        XCTAssertEqual(CodexRecovery.probe(path), .blocked)
        XCTAssertEqual(daemon.starts.current, 0)
    }
}

final class CodexRuntimeHealthTests: XCTestCase {
    func testBoundedHistoryTimeoutKeepsReadStageAndBytes() async throws {
        let server = try FakeAppServer { message in
            guard let id = message["id"], message["method"] as? String != "thread/read" else { return [] }
            return [["jsonrpc": "2.0", "id": id, "result": ["data": []]]]
        }
        do {
            _ = try await CodexAppServerControl(readTimeout: 0.1).readThread(socketPath: server.path, threadId: "private-id")
            XCTFail("Expected bounded history timeout")
        } catch let failure as CodexReadFailure {
            XCTAssertEqual(failure.stage, "thread/read")
            XCTAssertTrue(failure.includesHistory)
            XCTAssertGreaterThan(failure.receivedBytes, 0)
            XCTAssertFalse(failure.localizedDescription.contains("private-id"))
        }
        server.waitUntilDone()
    }

    func testReadOnlyProbeDistinguishesMissingResponseAndPartialList() async throws {
        for scenario in ["silent", "timeout", "partial", "busy", "empty"] {
            let server = try FakeAppServer { message in
                guard let id = message["id"], scenario != "silent" else { return [] }
                let method = message["method"] as? String
                if method == "thread/list", scenario == "timeout" { return [] }
                var result: [String: Any] = ["data": scenario == "busy" ? ["thread"] : []]
                if scenario == "partial" { result["nextCursor"] = "more" }
                return [["jsonrpc": "2.0", "id": id, "result": result]]
            }
            let answer = await CodexRuntimeChecks.query(server.path, loaded: scenario != "timeout", timeout: 0.1)
            XCTAssertEqual(answer, scenario == "empty" ? .responsive : scenario == "timeout" ? .timeout : .unknown)
            server.waitUntilDone()
            XCTAssertFalse(server.methods.contains("thread/resume"))
        }
    }

    func testOnlyConfirmedIdleMayRestartAndRecheck() async {
        for scenario in ["healthy", "unknown", "busy", "secondBusy", "changed", "revoked", "unauthorized",
                         "nativeDuringHTTP", "raced", "manual", "recovered", "spent", "restartFailed", "idle"] {
            let path = UUID().uuidString
            let nativeLoaded = Locked(false)
            let probes = Locked(0), lists = Locked(0), restarts = Locked(0)
            let checks = CodexRuntimeChecks(probe: {
                probes.withLock { $0 += 1 }
                if scenario == "unknown" { return .unknown }
                return scenario == "healthy" || (scenario == "recovered" && probes.current == 2) || probes.current > 2
                    ? .responsive : .timeout
            }, nodeIdle: {
                if scenario == "nativeDuringHTTP" && lists.current == 1 { nativeLoaded.withLock { $0 = true } }
                return true
            }, idle: {
                if nativeLoaded.current { return false }
                lists.withLock { $0 += 1 }
                if scenario == "raced" {
                    let leave = await CodexActivity.enter(path)
                    leave()
                }
                return scenario != "busy" && !(scenario == "secondBusy" && lists.current == 2)
            }, identity: {
                scenario == "changed" && lists.current == 2 ? "other" : "original"
            }, authorized: { scenario != "unauthorized" }, restart: {
                restarts.withLock { $0 += 1 }
                return scenario != "restartFailed"
            })
            let result = await checks.diagnose(path: path, mayRestart: scenario != "manual",
                current: { scenario != "revoked" || lists.current < 2 }, consume: { scenario != "spent" })
            XCTAssertEqual(restarts.current, ["idle", "restartFailed"].contains(scenario) ? 1 : 0, scenario)
            if scenario == "idle" {
                XCTAssertEqual(lists.current, 2)
                XCTAssertEqual(probes.current, 3)
                XCTAssertEqual(result, .recovering)
            }
            XCTAssertFalse(CodexActivity.restarting(path))
        }
    }
}

extension CodexRecoveryTests {
    func testBusinessErrorBreaksStreakAndListenerFlapPreservesBudget() async throws {
        let (access, environment, path) = try fixture()
        let server = try FakeAppServer(path: path, connections: 6) { _ in [] }
        let recovery = CodexRecovery(access: access)
        authenticate(recovery)
        let probes = Locked(0), restarts = Locked(0)
        let checks = CodexRuntimeChecks(probe: {
            probes.withLock { $0 += 1 }
            return .timeout
        }, nodeIdle: { true }, idle: { true }, identity: { "owner" }, authorized: { true }, restart: {
            restarts.withLock { $0 += 1 }
            return false
        })
        func fail(_ delay: Double = 0) async {
            _ = await recovery.failedRead(environment: environment, session: "one", request: nil,
                                          checks: checks, now: Date().addingTimeInterval(delay))
        }
        await fail()
        await recovery.interrupted(path: path, session: "one")
        await fail()
        try await Task.sleep(nanoseconds: 30_000_000)
        XCTAssertEqual(probes.current, 0)
        await fail()
        for _ in 0..<100 where restarts.current == 0 { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertEqual(restarts.current, 1)
        let fm = FileManager.default
        try fm.moveItem(atPath: path, toPath: path + ".old")
        try Data().write(to: URL(fileURLWithPath: path))
        let blocked = await recovery.check(environment: environment)
        XCTAssertEqual(blocked, .blocked)
        try fm.removeItem(atPath: path)
        try fm.moveItem(atPath: path + ".old", toPath: path)
        await fail()
        await fail()
        await fail(31)
        for _ in 0..<100 where probes.current < 3 { try await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertEqual(probes.current, 3)
        XCTAssertEqual(restarts.current, 1)
        server.waitUntilDone()
    }

    func testIndependentCyclesAndNewerSuccessInvalidateOldProbe() async throws {
        let (access, environment, path) = try fixture()
        let server = try FakeAppServer(path: path, connections: 4) { _ in [] }
        let recovery = CodexRecovery(access: access)
        authenticate(recovery)
        let probes = Locked(0)
        let checks = CodexRuntimeChecks(probe: {
            probes.withLock { $0 += 1 }
            try? await Task.sleep(nanoseconds: 80_000_000)
            return .timeout
        }, nodeIdle: { true }, idle: { true }, identity: { "owner" }, authorized: { true }, restart: {
            XCTFail("stale probe restarted a service")
            return false
        })
        for id in ["one", "two"] {
            _ = await recovery.failedRead(environment: environment, session: id, request: nil, checks: checks)
        }
        XCTAssertEqual(probes.current, 0)
        _ = await recovery.failedRead(environment: environment, session: "one", request: nil, checks: checks)
        await recovery.observed(path: path, session: "two")
        try await Task.sleep(nanoseconds: 140_000_000)
        let state = await recovery.failedRead(environment: environment, session: "one", request: nil, checks: checks)
        XCTAssertEqual(state, .session)
        XCTAssertEqual(probes.current, 1)
        server.waitUntilDone()
    }
}
