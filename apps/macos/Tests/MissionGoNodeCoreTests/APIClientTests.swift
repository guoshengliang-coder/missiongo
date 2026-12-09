import XCTest
@testable import MissionGoNodeCore

final class APIClientTests: XCTestCase {
    func testControlReservationRequiresActualDeliveringReceipt() async throws {
        StubURLProtocol.install { request, _ in
            if request.url!.path.hasSuffix("control-changes") {
                return .response(status: 200, body: #"{"protocol":1,"reservationProtocol":1,"cursor":"fixture"}"#)
            }
            return .response(status: 204, body: "", headers: ["X-MissionGo-Command-Status": "delivered"])
        }
        let api = client()
        let negotiated = try await api.waitForAgentControl(cursor: nil, waitMs: 0)
        XCTAssertNotNil(negotiated)
        do {
            try await api.reportAgentSession(sessionId: "session", report: AgentSessionReport(status: "idle", messages: [], commandId: "command", commandStatus: "delivering"))
            XCTFail("A settled command must not grant a new reservation")
        } catch let APIError.http(_, status, _) { XCTAssertEqual(status, 409) }
    }

    func testControlWithoutReservationProofUsesLegacyProtocol() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"protocol":1,"cursor":"fixture"}"#) }
        let change = try await client().waitForAgentControl(cursor: nil, waitMs: 0)
        XCTAssertNil(change)
    }

    func testManagedTerminalHTTPReceiptSealsDurableEvidenceAcrossRestart() async throws {
        guard let wire = ProcessInfo.processInfo.environment["MANAGED_WIRE_FIXTURE"] else { throw XCTSkip("Generate actual HTTP fixtures first") }
        struct Wire: Decodable {
            let oldIntent: ManagedExecutionIntent
            let observation: ManagedExecutionObservation
        }
        for scenario in ["terminal-before", "terminal-ack"] {
            let data = try Data(contentsOf: URL(fileURLWithPath: wire + "." + scenario + ".json"))
            let fixture = try JSONDecoder().decode(Wire.self, from: data)
            let object = try JSONSerialization.jsonObject(with: data) as! [String: Any]
            let response = String(decoding: try JSONSerialization.data(withJSONObject: object["receipt"]!), as: UTF8.self)
            StubURLProtocol.install { _, _ in .response(status: 200, body: response) }
            let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"] ?? NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: root) }
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            var stale = object["oldIntent"] as! [String: Any]
            stale["state"] = "requested"; stale["stopRequested"] = false
            let staleIntent = try JSONDecoder().decode(ManagedExecutionIntent.self, from: JSONSerialization.data(withJSONObject: stale))
            let job = ManagedExecutionJob(intent: staleIntent, repoPath: "/synthetic/repo", taskContext: "{}", enabled: true)
            let entry = ManagedExecutionRuntime.Entry(job: job, phase: "bound",
                receipt: ManagedRuntimeReceipt(sessionRef: fixture.observation.sessionRef!, resolvedModel: fixture.observation.resolvedModel),
                pending: fixture.observation)
            let file = root.appendingPathComponent(job.intent.id + ".json")
            try JSONEncoder().encode(entry).write(to: file)
            let api = client()
            let adapter = ReceiptAdapter()
            try await ManagedExecutionRuntime(root: root).process(job, api: api, adapter: adapter)
            let archived = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! [String: Any]
            XCTAssertEqual(archived["phase"] as? String, "terminal")
            XCTAssertNil(archived["pending"])
            XCTAssertEqual((archived["terminalObservation"] as? [String: Any])?["state"] as? String, "waiting")
            XCTAssertNotNil(archived["terminalReceipt"])
            let before = StubURLProtocol.recorded.count
            let restarted = ManagedExecutionRuntime(root: root)
            try await restarted.process(job, api: api, adapter: adapter)
            let binding = ManagedSessionBinding(state: "running", id: job.intent.id, runId: job.intent.binding.runId,
                stageId: job.intent.stageId, generation: job.intent.generation, role: job.intent.binding.role, stopRequested: false)
            try await restarted.observe(binding, state: "running", sessionRef: fixture.observation.sessionRef!, model: nil, api: api)
            let resume = try await restarted.resumeContext(binding, sessionRef: fixture.observation.sessionRef!)
            XCTAssertNil(resume)
            XCTAssertEqual(StubURLProtocol.recorded.count, before)
            XCTAssertEqual(adapter.launches.current, 0); XCTAssertEqual(adapter.turns.current, 0)
        }
    }

    func testManagedInvalidConfirmationPreservesPendingAndLegacyACKDoesNotSeal() async throws {
        guard let wire = ProcessInfo.processInfo.environment["MANAGED_WIRE_FIXTURE"] else { throw XCTSkip("Generate HTTP fixtures first") }
        let object = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: wire + ".terminal-before.json"))) as! [String: Any]
        let intent = try JSONDecoder().decode(ManagedExecutionIntent.self, from: JSONSerialization.data(withJSONObject: object["oldIntent"]!))
        let observation = try JSONDecoder().decode(ManagedExecutionObservation.self, from: JSONSerialization.data(withJSONObject: object["observation"]!))
        let response = object["receipt"] as! [String: Any]
        let terminal = response["terminal"] as! [String: Any]
        let root = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TMPDIR"] ?? NSTemporaryDirectory()).appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let job = ManagedExecutionJob(intent: intent, repoPath: "/synthetic/repo", taskContext: "{}", enabled: false)
        let entry = ManagedExecutionRuntime.Entry(job: job, phase: "running",
            receipt: ManagedRuntimeReceipt(sessionRef: observation.sessionRef!, resolvedModel: observation.resolvedModel), pending: observation)
        let original = try JSONEncoder().encode(entry)
        let file = root.appendingPathComponent(intent.id + ".json")
        var invalid: [[String: Any]] = [[:], ["accepted": false], ["accepted": true, "terminal": [:]]]
        for key in ["intentId", "generation", "sequence", "state", "sessionRef", "resolvedModel"] {
            var changed = terminal; changed[key] = key == "generation" || key == "sequence" ? 999 : "wrong" as Any
            invalid.append(["accepted": true, "terminal": changed])
        }
        for body in invalid {
            try original.write(to: file)
            let json = String(decoding: try JSONSerialization.data(withJSONObject: body), as: UTF8.self)
            StubURLProtocol.install { _, _ in .response(status: 200, body: json) }
            do { try await ManagedExecutionRuntime(root: root).process(job, api: client(), adapter: nil); XCTFail("Invalid confirmation accepted") }
            catch {}
            XCTAssertEqual(try Data(contentsOf: file), original)
        }
        for status in [409, 503] {
            StubURLProtocol.install { _, _ in .response(status: status, body: "{}") }
            do { try await ManagedExecutionRuntime(root: root).process(job, api: client(), adapter: nil); XCTFail("HTTP rejection accepted") }
            catch {}
            XCTAssertEqual(try Data(contentsOf: file), original)
        }
        StubURLProtocol.install { _, _ in .failure(URLError(.networkConnectionLost)) }
        do { try await ManagedExecutionRuntime(root: root).process(job, api: client(), adapter: nil); XCTFail("Network loss accepted") }
        catch {}
        XCTAssertEqual(try Data(contentsOf: file), original)
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"accepted":true}"#) }
        try await ManagedExecutionRuntime(root: root).process(job, api: client(), adapter: nil)
        let legacy = try JSONDecoder().decode(ManagedExecutionRuntime.Entry.self, from: Data(contentsOf: file))
        XCTAssertNil(legacy.pending); XCTAssertNil(legacy.terminalReceipt); XCTAssertEqual(legacy.phase, "running")
    }

    func testOldNodeSessionPayloadDefaultsToCodex() throws {
        let session = try JSONDecoder().decode(
            NodeAgentSession.self,
            from: Data(#"{"id":"s1","sessionRef":"thread-1","status":"idle"}"#.utf8)
        )
        XCTAssertEqual(session.agentKind, "codex")
        XCTAssertEqual(session.lifecycle, "keep")
        XCTAssertFalse(session.occupiesExecutionSlot)
        XCTAssertNil(session.dispatchId)
    }

    func testNodeSessionDecodesLifecycleAndCapacityFields() throws {
        let session = try JSONDecoder().decode(
            NodeAgentSession.self,
            from: Data(#"{"id":"s1","dispatchId":"d1","agentKind":"claude_code","sessionRef":"thread-1","status":"stalled","lifecycle":"close","occupiesExecutionSlot":true}"#.utf8)
        )
        XCTAssertEqual(session.dispatchId, "d1")
        XCTAssertEqual(session.lifecycle, "close")
        XCTAssertTrue(session.occupiesExecutionSlot)
    }

    func testNodeSessionDecodesDesiredSettingsAndDefaultsThemForAnOlderServer() throws {
        let session = try JSONDecoder().decode(
            NodeAgentSession.self,
            from: Data(#"{"id":"s1","sessionRef":"t","status":"idle","desiredSettings":{"revision":3,"mode":"auto","model":"sonnet","effort":"high"},"appliedSettingsRevision":2}"#.utf8)
        )
        XCTAssertEqual(session.desiredSettings, AgentSessionSettings(revision: 3, mode: "auto", model: "sonnet", effort: "high"))
        XCTAssertEqual(session.appliedSettingsRevision, 2)
        XCTAssertEqual(session.pendingSettings?.revision, 3)

        let partial = try JSONDecoder().decode(
            NodeAgentSession.self,
            from: Data(#"{"id":"s1","sessionRef":"t","status":"idle","desiredSettings":{"revision":2,"model":null},"appliedSettingsRevision":2}"#.utf8)
        )
        XCTAssertEqual(partial.desiredSettings, AgentSessionSettings(revision: 2))
        XCTAssertNil(partial.pendingSettings, "an applied revision is not applied again")

        let older = try JSONDecoder().decode(
            NodeAgentSession.self,
            from: Data(#"{"id":"s1","sessionRef":"t","status":"idle"}"#.utf8)
        )
        XCTAssertNil(older.desiredSettings)
        XCTAssertEqual(older.appliedSettingsRevision, 0)
        XCTAssertNil(older.pendingSettings)
    }

    func testNativePhaseDecodesWithoutInventingAnImplementationApproval() throws {
        let settings = try JSONDecoder().decode(AgentSessionSettings.self,
            from: Data(#"{"revision":1,"mode":"auto","planning":false}"#.utf8))
        XCTAssertNil(settings.planApproved)
        XCTAssertFalse(try XCTUnwrap(CodexTurnOverrides(desired: settings).settings).planning)
        let encoded = try JSONEncoder().encode(settings)
        XCTAssertEqual(try JSONDecoder().decode(AgentSessionSettings.self, from: encoded), settings)
        let legacy = try JSONDecoder().decode(AgentSessionSettings.self,
            from: Data(#"{"revision":2,"mode":"read-only","planApproved":false}"#.utf8))
        XCTAssertFalse(try XCTUnwrap(CodexTurnOverrides(desired: legacy).settings).planning)
    }

    func testSnapshotCarriesSettingsFieldsOnlyWhenKnown() throws {
        let bare = try JSONSerialization.jsonObject(with: APIClient.encoder.encode(
            AgentSessionReport(status: "idle", messages: [])
        )) as? [String: Any]
        for key in ["model", "effort", "settingsRevision", "settingsError", "clearSessionUrl"] {
            XCTAssertNil(bare?[key], key)
        }
        let full = try JSONSerialization.jsonObject(with: APIClient.encoder.encode(
            AgentSessionReport(status: "idle", messages: [], error: "e")
                .reportingSettings(model: "sonnet", effort: "low", settingsRevision: 4, settingsError: "切换模型失败：x")
        )) as? [String: Any]
        XCTAssertEqual(full?["model"] as? String, "sonnet")
        XCTAssertEqual(full?["effort"] as? String, "low")
        XCTAssertEqual(full?["settingsRevision"] as? Int, 4)
        XCTAssertEqual(full?["settingsError"] as? String, "切换模型失败：x")
        XCTAssertEqual(full?["error"] as? String, "e", "the rest of the report is kept")
        let local = try JSONSerialization.jsonObject(with: APIClient.encoder.encode(
            AgentSessionReport(status: "idle", messages: [])
                .reportingSettings(model: nil, effort: nil, settingsRevision: nil, settingsError: nil, clearSessionUrl: true)
        )) as? [String: Any]
        XCTAssertEqual(local?["clearSessionUrl"] as? Bool, true)
        XCTAssertNil(local?["sessionUrl"])
    }

    private let server = "http://127.0.0.1:8799/"

    private func client(token: String? = "mgn_x") -> APIClient {
        return APIClient(serverUrl: server, token: token, session: StubURLProtocol.session())
    }

    func testPublicationUploadRequiresMatchingReceiptAndUsesExistingNodeCredential() async throws {
        let observation = ReleaseObservation(schemaVersion:2,id:UUID().uuidString,repository:"https://git.example.test/team/project",
            environment:"production",observedAt:"2026-10-31T05:00:00.000Z",releases:[])
        for response in ["{}", "{\"accepted\":true,\"id\":\"wrong\"}", "{\"accepted\":false,\"id\":\"\(observation.id)\"}"] {
            StubURLProtocol.install {_,_ in .response(status:200,body:response)}
            do {try await client().uploadReleaseObservation(productId:"p1",repoPath:"/example/repo",observation:observation); XCTFail("Invalid receipt accepted")} catch {}
        }
        StubURLProtocol.install {_,_ in .response(status:200,body:"{\"accepted\":true,\"id\":\"\(observation.id)\"}")}
        try await client().uploadReleaseObservation(productId:"p1",repoPath:"/example/repo",observation:observation)
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.url?.path,"/api/v1/node/release-observations")
        XCTAssertEqual(sent.request.value(forHTTPHeaderField:"Authorization"),"Bearer mgn_x")
        XCTAssertEqual(sent.request.timeoutInterval,APIClient.requestTimeout)
        XCTAssertEqual(jsonObject(sent.body)["productId"] as? String,"p1")

    }

    func testUnreadCountUsesNodeCredentialAndReadsExactCount() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"attention":7,"unread":123}"#) }
        let count = try await client().unreadCount()
        XCTAssertEqual(count, 123)

        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.url?.path, "/api/v1/node/attention-summary")
        XCTAssertEqual(sent.request.httpMethod, "GET")
        XCTAssertEqual(sent.request.value(forHTTPHeaderField: "Authorization"), "Bearer mgn_x")
    }

    func testUnreadSessionsUseOneConsistentNodeSnapshot() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"totalUnread":1,"sessions":[{"sessionId":"s1","agentKind":"codex","nodeName":"M5","activityAt":"2026-09-29T00:00:00.000Z","title":"AND-257","items":[{"key":"AND-257","productId":"p1"}]}]}"#) }
        let snapshot = try await client().unreadSessions()
        XCTAssertEqual(snapshot.totalUnread, 1)
        XCTAssertEqual(snapshot.sessions.first?.sessionId, "s1")
        XCTAssertEqual(snapshot.sessions.first?.linkProductId, "p1")
        XCTAssertEqual(StubURLProtocol.recorded.first?.request.url?.path, "/api/v1/node/unread-sessions")
        XCTAssertEqual(StubURLProtocol.recorded.first?.request.value(forHTTPHeaderField: "Authorization"), "Bearer mgn_x")
    }

    func testUnreadSessionsAcceptAProductConversationWithoutWorkItems() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"totalUnread":1,"sessions":[{"sessionId":"s1","agentKind":"codex","nodeName":"M5","activityAt":"2026-11-04T00:00:00.000Z","title":"这是什么问题？","productId":"p1","items":[]}]}"#) }
        let snapshot = try await client().unreadSessions()
        XCTAssertEqual(snapshot.totalUnread, 1)
        XCTAssertEqual(snapshot.sessions.first?.title, "这是什么问题？")
        XCTAssertEqual(snapshot.sessions.first?.linkProductId, "p1")
        XCTAssertEqual(snapshot.sessions.first?.items.isEmpty, true)
    }

    func testUnreadSessionsStillRejectARowWithNeitherProductNorItems() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"totalUnread":1,"sessions":[{"sessionId":"s1","agentKind":"codex","nodeName":"M5","activityAt":"2026-11-04T00:00:00.000Z","title":"没有归属","items":[]}]}"#) }
        do {
            _ = try await client().unreadSessions()
            XCTFail("A row with neither a product nor a work item must not be displayed")
        } catch let error as APIError {
            guard case .invalidResponse = error else { return XCTFail("Unexpected error: \(error)") }
        }
    }

    func testUnreadSessionItemsCarryTitlesAndSupportOlderServers() throws {
        let withTitles = #"{"sessionId":"s","agentKind":"codex","nodeName":"M5","activityAt":"now","title":"M5-AND-270,273","items":[{"key":"AND-270","productId":"p","title":"会话标题"},{"key":"AND-273","productId":"p","title":"同步状态"}]}"#
        let current = try JSONDecoder().decode(UnreadSessionPreview.self, from: Data(withTitles.utf8))
        XCTAssertEqual(current.items.map(\.label), ["AND-270 · 会话标题", "AND-273 · 同步状态"])
        let legacy = #"{"key":"AND-270","productId":"p"}"#
        let old = try JSONDecoder().decode(UnreadSessionPreview.Item.self, from: Data(legacy.utf8))
        XCTAssertEqual(old.label, "AND-270")
        let blank = #"{"key":"AND-270","productId":"p","title":"  "}"#
        XCTAssertEqual(try JSONDecoder().decode(UnreadSessionPreview.Item.self, from: Data(blank.utf8)).label, "AND-270")
    }

    func testUnreadSessionsRejectACountThatDisagreesWithRows() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"totalUnread":2,"sessions":[]}"#) }
        do {
            _ = try await client().unreadSessions()
            XCTFail("A mismatched badge and list must not be displayed")
        } catch let error as APIError {
            guard case .invalidResponse = error else { return XCTFail("Unexpected error: \(error)") }
        }
    }

    func testUnreadCountRejectsAnInvalidNumber() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"attention":7,"unread":-1}"#) }
        do {
            _ = try await client().unreadCount()
            XCTFail("A negative unread count must not reach the badge")
        } catch let error as APIError {
            guard case .invalidResponse = error else { return XCTFail("Unexpected error: \(error)") }
        }
    }

    func testUnreadCountFallsBackWhileServerRollsOut() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"attention":7}"#) }
        let count = try await client().unreadCount()
        XCTAssertEqual(count, 7)
    }

    // Every one of these was a real mismatch found by running the TypeScript
    // daemon against the server: the endpoints answer 201 and 204, and a
    // 200-only check turned a success into a reported failure.
    func testRegisterAcceptsThe201ItAnswersAndSendsTheLoginToken() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 201, body: #"{"nodeId":"n1","name":"Mac mini","token":"mgn_new"}"#)
        }
        let node = try await client(token: nil).register(
            accessToken: "mgai_login", installationId: "inst-1", name: "Mac mini", hostname: "mini.local"
        )
        XCTAssertEqual(node, RegisteredNode(nodeId: "n1", name: "Mac mini", token: "mgn_new"))

        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        // The trailing slash of the configured server is dropped, not doubled.
        XCTAssertEqual(sent.request.url?.absoluteString, "http://127.0.0.1:8799/api/v1/node/register")
        XCTAssertEqual(sent.request.httpMethod, "POST")
        XCTAssertEqual(sent.request.value(forHTTPHeaderField: "Authorization"), "Bearer mgai_login")
        let body = jsonObject(sent.body)
        XCTAssertEqual(body["installationId"] as? String, "inst-1")
        XCTAssertEqual(body["name"] as? String, "Mac mini")
        XCTAssertEqual(body["hostname"] as? String, "mini.local")
    }

    func testReportResultAcceptsThe204ItAnswers() async throws {
        StubURLProtocol.install { _, _ in .response(status: 204, body: "") }
        try await client().reportResult(
            dispatchId: "d1", report: DispatchReport(status: .launched, sessionName: "Mac mini-AND-1")
        )
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.url?.path, "/api/v1/node/dispatches/d1/result")
        XCTAssertEqual(sent.request.value(forHTTPHeaderField: "Authorization"), "Bearer mgn_x")
        let body = jsonObject(sent.body)
        XCTAssertEqual(body["status"] as? String, "launched")
        XCTAssertEqual(body["sessionName"] as? String, "Mac mini-AND-1")
        // Absent fields are left out rather than sent as null.
        XCTAssertNil(body["sessionUrl"])
        XCTAssertNil(body["error"])
    }

    func testClaimNextReads204AsAnEmptyQueueAndOutlastsTheLongPoll() async throws {
        StubURLProtocol.install { _, _ in .response(status: 204, body: "") }
        let request = try await client().claimNext(waitMs: 25_000, availableAgentKinds: ["claude_code"])
        XCTAssertNil(request)
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(jsonObject(sent.body)["waitMs"] as? Int, 25_000)
        XCTAssertEqual(jsonObject(sent.body)["availableAgentKinds"] as? [String], ["claude_code"])
        // The server is asked to hold the poll 25s; aborting locally at 15s would
        // turn every idle poll into a network error.
        XCTAssertEqual(sent.request.timeoutInterval, 40)
    }

    func testClaimNextDecodesADispatch() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"{"dispatchId":"d9","itemKeys":["AND-37","AND-38"],"repoPath":"/Users/dev/p","agentKind":"claude_code","mode":"plan"}"#)
        }
        let request = try await client().claimNext()
        XCTAssertEqual(request, DispatchRequest(
            dispatchId: "d9", itemKeys: ["AND-37", "AND-38"], repoPath: "/Users/dev/p", agentKind: "claude_code", mode: "plan"
        ))
        // A server from before nicknames sends no node name; that is not an error.
        XCTAssertNil(request?.nodeName)
        // Nor, from before rounds, a round or rework keys.
        XCTAssertNil(request?.round)
        XCTAssertNil(request?.reworkItemKeys)
    }

    func testClaimNextDecodesTheRoundAndReworkKeys() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"{"dispatchId":"d9","itemKeys":["HG-49","HG-50"],"repoPath":"/Users/dev/p","agentKind":"codex","mode":"plan","nodeName":"M4","round":2,"reworkItemKeys":["HG-49"]}"#)
        }
        let request = try await client().claimNext()
        XCTAssertEqual(request?.round, 2)
        XCTAssertEqual(request?.reworkItemKeys, ["HG-49"])
    }

    func testClaimNextDecodesTheNodeNameWhenTheServerSendsIt() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"{"dispatchId":"d9","itemKeys":["HG-49"],"repoPath":"/Users/dev/p","agentKind":"claude_code","mode":"plan","nodeName":"老王的 Mac"}"#)
        }
        let request = try await client().claimNext()
        XCTAssertEqual(request, DispatchRequest(
            dispatchId: "d9", itemKeys: ["HG-49"], repoPath: "/Users/dev/p", agentKind: "claude_code", mode: "plan",
            nodeName: "老王的 Mac"
        ))
    }

    func testOtherCallsUseTheShortTimeout() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"repos":[]}"#) }
        _ = try await client().heartbeat(agents: [DetectedAgent(kind: "claude_code", version: "2.1.232")])
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.timeoutInterval, 15)
        let agents = jsonObject(sent.body)["agents"] as? [[String: Any]]
        XCTAssertEqual(agents?.first?["kind"] as? String, "claude_code")
        XCTAssertEqual(agents?.first?["version"] as? String, "2.1.232")
    }

    func testHeartbeatCarriesEachAgentsModelsAndLeavesThemOutWhenUnknown() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"repos":[]}"#) }
        _ = try await client().heartbeat(agents: [
            DetectedAgent(kind: "codex", version: "0.155.1", models: [
                AgentModelOption(id: "gpt-5.1-codex", label: "GPT-5.1 Codex", efforts: ["low", "high"], defaultEffort: "high", isDefault: true),
            ]),
            DetectedAgent(kind: "claude_code", version: "2.1.278", models: []),
            DetectedAgent(kind: "other", version: "1"),
        ])
        let agents = try XCTUnwrap(jsonObject(try XCTUnwrap(StubURLProtocol.recorded.first).body)["agents"] as? [[String: Any]])
        let codex = try XCTUnwrap((agents[0]["models"] as? [[String: Any]])?.first)
        XCTAssertEqual(codex["id"] as? String, "gpt-5.1-codex")
        XCTAssertEqual(codex["label"] as? String, "GPT-5.1 Codex")
        XCTAssertEqual(codex["efforts"] as? [String], ["low", "high"])
        XCTAssertEqual(codex["defaultEffort"] as? String, "high")
        XCTAssertEqual(codex["isDefault"] as? Bool, true)
        // An empty list still says "this client can choose models".
        XCTAssertEqual((agents[1]["models"] as? [Any])?.count, 0)
        XCTAssertNil(agents[2]["models"])
    }

    func testClaimNextDecodesTheChosenModelAndEffort() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"{"dispatchId":"d9","itemKeys":["HG-49"],"repoPath":"/p","agentKind":"claude_code","mode":"plan","model":"opus[1m]","effort":"max"}"#)
        }
        let chosen = try await client().claimNext()
        XCTAssertEqual(chosen?.model, "opus[1m]")
        XCTAssertEqual(chosen?.effort, "max")

        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"{"dispatchId":"d9","itemKeys":["HG-49"],"repoPath":"/p","agentKind":"claude_code","mode":"plan","model":null}"#)
        }
        let local = try await client().claimNext()
        XCTAssertNil(local?.model)
        XCTAssertNil(local?.effort)
    }

    func testRevokedCredentialIsDistinctForBoth401And403() async {
        for status in [401, 403] {
            StubURLProtocol.install { _, _ in
                .response(status: status, body: #"{"title":"机器已撤销","code":"node_revoked","status":\#(status)}"#)
            }
            do {
                _ = try await client().heartbeat(agents: [])
                XCTFail("expected credentialRevoked for \(status)")
            } catch let error as APIError {
                guard case let .credentialRevoked(got, code, detail) = error else {
                    return XCTFail("expected credentialRevoked, got \(error)")
                }
                XCTAssertEqual(got, status)
                XCTAssertEqual(code, "node_revoked")
                XCTAssertEqual(detail, "机器已撤销")
            } catch {
                XCTFail("unexpected error \(error)")
            }
        }
    }

    /// AND-291: a rotated credential must not arrive claiming a console
    /// revocation -- the replacement code is the difference between "someone
    /// revoked me" and "another sign-in replaced me".
    func testReplacedCredentialCarriesItsOwnCode() async {
        StubURLProtocol.install { _, _ in
            .response(status: 401, body: #"{"title":"凭据已不当前","code":"node_credential_replaced","status":401}"#)
        }
        do {
            _ = try await client().heartbeat(agents: [])
            XCTFail("expected credentialRevoked")
        } catch let error as APIError {
            guard case let .credentialRevoked(_, code, _) = error else {
                return XCTFail("expected credentialRevoked, got \(error)")
            }
            XCTAssertEqual(code, "node_credential_replaced")
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testServerErrorsSurfaceTheProblemTitle() async {
        StubURLProtocol.install { _, _ in
            .response(status: 409, body: #"{"title":"仓库路径不在候选列表里","code":"repo_not_candidate","status":409}"#,
                      headers: ["Content-Type": "application/problem+json"])
        }
        do {
            _ = try await client().replaceRepos([RepoAssignment(productId: "p1", repoPath: "/x")])
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error.localizedDescription, "保存仓库映射 失败（HTTP 409）：仓库路径不在候选列表里")
        }
    }

    func testNetworkFailureNamesTheHostAndTheURLErrorCode() async {
        // The first real pairing attempt printed only "fetch failed".
        StubURLProtocol.install { _, _ in .failure(URLError(.cannotConnectToHost)) }
        do {
            _ = try await client().me()
            XCTFail("expected an error")
        } catch {
            let message = error.localizedDescription
            XCTAssertTrue(message.contains("127.0.0.1:8799"), message)
            XCTAssertTrue(message.contains("URLError.cannotConnectToHost"), message)
            XCTAssertTrue(message.hasPrefix("无法连接"), message)
        }
    }

    func testTimeoutSaysSo() async {
        StubURLProtocol.install { _, _ in .failure(URLError(.timedOut)) }
        do {
            _ = try await client().dispatches()
            XCTFail("expected an error")
        } catch {
            let message = error.localizedDescription
            XCTAssertTrue(message.contains("超时"), message)
            XCTAssertTrue(message.contains("127.0.0.1:8799"), message)
            XCTAssertTrue(message.contains("URLError.timedOut"), message)
        }
    }

    func testMeAndDispatchesDecodeTheContract() async throws {
        StubURLProtocol.install { request, _ in
            switch request.url?.path {
            case "/api/v1/node/me":
                return .response(status: 200, body: #"""
                {"node":{"id":"n1","name":"Mac mini","hostname":"mini","online":true,"lastSeenAt":"2026-09-13T00:00:00.000Z"},
                 "repos":[{"productId":"p1","productKey":"AND","repoPath":"/Users/dev/p"}],
                 "products":[{"id":"p1","keyPrefix":"AND","name":"Android"}]}
                """#)
            default:
                return .response(status: 200, body: #"""
                {"dispatches":[{"id":"d1","nodeName":"Mac mini","agentKind":"claude_code","mode":"plan","status":"launched",
                 "itemKeys":["AND-1"],"sessionName":"Mac mini-AND-1","sessionUrl":"https://claude.ai/code/session_x",
                 "createdAt":"2026-09-13T00:00:00.000Z"}]}
                """#)
            }
        }
        let profile = try await client().me()
        XCTAssertEqual(profile.node.name, "Mac mini")
        // An older server: no device name and no nickname, which is also what
        // keeps the menu from offering an edit it cannot store.
        XCTAssertNil(profile.node.deviceName)
        XCTAssertNil(profile.node.nickname)
        XCTAssertEqual(profile.repos.first?.productKey, "AND")
        XCTAssertEqual(profile.products.first?.keyPrefix, "AND")
        let dispatches = try await client().dispatches()
        XCTAssertEqual(dispatches.first?.sessionUrl, "https://claude.ai/code/session_x")
        XCTAssertNil(dispatches.first?.completedAt)
    }

    func testHeartbeatCarriesTheProductList() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"""
            {"repos":[{"productId":"p1","productKey":"AND","repoPath":"/Users/dev/p"}],
             "products":[{"id":"p1","keyPrefix":"AND","name":"Android"},
                         {"id":"p2","keyPrefix":"HIG","name":"HitGO"}]}
            """#)
        }
        let beat = try await client().heartbeat(agents: [])
        XCTAssertEqual(beat.repos.first?.productKey, "AND")
        XCTAssertEqual(beat.products?.map(\.keyPrefix), ["AND", "HIG"])
    }

    func testHeartbeatFromAServerWithoutProductsLeavesThemUnsaid() async throws {
        // nil rather than [], so the client keeps the list it has instead of
        // emptying the repository menu against an older server.
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"repos":[]}"#) }
        let beat = try await client().heartbeat(agents: [])
        XCTAssertEqual(beat.repos, [])
        XCTAssertNil(beat.products)
    }

    func testMeDecodesTheDeviceNameAndTheNickname() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"""
            {"node":{"id":"n1","name":"二号机","deviceName":"Mac mini","nickname":"二号机","hostname":"mini","online":true},
             "repos":[],"products":[]}
            """#)
        }
        let profile = try await client().me()
        XCTAssertEqual(profile.node.name, "二号机")
        XCTAssertEqual(profile.node.deviceName, "Mac mini")
        XCTAssertEqual(profile.node.nickname, "二号机")
    }

    private static let nicknameProfile = #"""
    {"node":{"id":"n1","name":"Mac mini","deviceName":"Mac mini","hostname":"mini","online":true},"repos":[],"products":[]}
    """#

    func testUpdateNicknameSendsAPatchWithTheNickname() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: APIClientTests.nicknameProfile) }
        let profile = try await client().updateNickname("二号机")
        XCTAssertEqual(profile.node.deviceName, "Mac mini")
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.httpMethod, "PATCH")
        XCTAssertEqual(sent.request.url?.absoluteString, "http://127.0.0.1:8799/api/v1/node/me")
        XCTAssertEqual(sent.request.value(forHTTPHeaderField: "Authorization"), "Bearer mgn_x")
        XCTAssertEqual(sent.request.value(forHTTPHeaderField: "Content-Type"), "application/json")
        XCTAssertEqual(String(decoding: sent.body, as: UTF8.self), #"{"nickname":"二号机"}"#)
    }

    func testClearingTheNicknameSendsAnExplicitNull() async throws {
        // Left out, the key would be refused as neither a string nor null.
        StubURLProtocol.install { _, _ in .response(status: 200, body: APIClientTests.nicknameProfile) }
        let profile = try await client().updateNickname(nil)
        XCTAssertNil(profile.node.nickname)
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.httpMethod, "PATCH")
        XCTAssertEqual(sent.request.url?.path, "/api/v1/node/me")
        XCTAssertEqual(String(decoding: sent.body, as: UTF8.self), #"{"nickname":null}"#)
    }

    func testARefusedNicknameSurfacesTheProblemTitle() async {
        StubURLProtocol.install { _, _ in
            .response(status: 400, body: #"{"title":"Nickname must be 40 characters or fewer.","status":400}"#,
                      headers: ["Content-Type": "application/problem+json"])
        }
        do {
            _ = try await client().updateNickname(String(repeating: "x", count: 41))
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error.localizedDescription, "保存昵称 失败（HTTP 400）：Nickname must be 40 characters or fewer.")
        }
    }

    func testReplaceReposSendsPut() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: #"{"repos":[{"productId":"p1","productKey":"AND","repoPath":"/Users/dev/p"}]}"#)
        }
        let repos = try await client().replaceRepos([RepoAssignment(productId: "p1", repoPath: "/Users/dev/p")])
        XCTAssertEqual(repos, [RepoMapping(productId: "p1", productKey: "AND", repoPath: "/Users/dev/p")])
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.httpMethod, "PUT")
        let repo = (jsonObject(sent.body)["repos"] as? [[String: Any]])?.first
        XCTAssertEqual(repo?["repoPath"] as? String, "/Users/dev/p")
    }

    func testIsSuccessCoversEvery2xx() {
        XCTAssertTrue(isSuccess(200))
        XCTAssertTrue(isSuccess(201))
        XCTAssertTrue(isSuccess(204))
        XCTAssertFalse(isSuccess(301))
        XCTAssertFalse(isSuccess(199))
    }

    // MARK: Snapshot upload gzip (AND-182)

    private func largeReport() -> AgentSessionReport {
        return AgentSessionReport(
            status: "idle",
            messages: [AgentSessionMessage(sourceId: "u1", turnId: "t1", role: "user", text: String(repeating: "x", count: 2_000))]
        )
    }

    func testSnapshotUploadIsGzippedWhenLargeEnough() async throws {
        StubURLProtocol.install { _, _ in .response(status: 204, body: "") }
        let report = largeReport()
        try await client().reportAgentSession(sessionId: "s1", report: report)

        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.value(forHTTPHeaderField: "Content-Encoding"), "gzip")
        XCTAssertTrue(Gzip.looksLikeGzip(sent.body), "a compressed upload must carry the gzip magic bytes")
        let decoded = try XCTUnwrap(Gzip.decompress(sent.body), "the upload must decode back to the report")
        XCTAssertEqual(decoded, try APIClient.encoder.encode(report))
    }

    func testHistoryRejectsAnOversizedSingleMessageWithAnExplicitPageError() async throws {
        StubURLProtocol.install { _, _ in .response(status: 204, body: "") }
        try await client().reportHistory(id: "page", result: AgentHistoryResult(messages: [
            AgentSessionMessage(sourceId: "large", role: "plan", text: String(repeating: "x", count: 4_000_001))]))
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        let object = try JSONSerialization.jsonObject(with: sent.body) as? [String: Any]
        XCTAssertEqual(object?["error"] as? String, "too_large")
        XCTAssertEqual((object?["messages"] as? [Any])?.count, 0)
    }

    func testExternalNativePollingAndSnapshotsShareOneWorkerAndFenceTheBinding() async throws {
        StubURLProtocol.install { request, _ in
            if request.httpMethod == "GET" {
                return .response(status: 200, body: #"{"sessions":[{"id":"external","agentKind":"opencode","sessionRef":"ses_exact","status":"idle","occupiesExecutionSlot":false,"externalBindingGeneration":3}]}"#)
            }
            return .response(status: 204, body: "")
        }
        let api = client()
        let sessions = try await api.listAgentSessions()
        XCTAssertEqual(sessions.first?.externalBindingGeneration, 3)
        XCTAssertNil(sessions.first?.dispatchId)
        XCTAssertFalse(sessions.first!.occupiesExecutionSlot)
        try await api.reportExternalAgentSession(sessionId: "external", generation: 3, report: AgentSessionReport(status: "idle", messages: []))
        let requests = StubURLProtocol.recorded.map(\.request)
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "X-MissionGo-External-Sessions"), "1")
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "X-MissionGo-External-Worker"), requests[1].value(forHTTPHeaderField: "X-MissionGo-External-Worker"))
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-MissionGo-External-Generation"), "3")
        XCTAssertNotEqual(api.externalWorkerId, client().externalWorkerId)
    }

    func testStopPollIsIndependentAndFiltersOldServersThatIgnoreTheQuery() async throws {
        StubURLProtocol.install { _, _ in .response(status: 200, body: #"{"sessions":[{"id":"mirror","sessionRef":"a","status":"active"},{"id":"stop","sessionRef":"b","status":"active","command":{"id":"stop-command","kind":"interrupt","text":"stop","turnId":"old-turn","status":"queued","createdAt":""}}]}"#) }
        let stops = try await client().listAgentInterrupts()
        XCTAssertEqual(stops.map(\.id), ["stop"])
        XCTAssertEqual(StubURLProtocol.recorded.first?.request.url?.query, "interruptsOnly=1")
        XCTAssertEqual(StubURLProtocol.recorded.first?.request.value(forHTTPHeaderField: "Authorization"), "Bearer mgn_x")
    }

    func testAutomaticNativeConnectionUsesZeroGenerationAndEchoesOnlyTheSelectedIdentity() async throws {
        StubURLProtocol.install { request, _ in
            if request.httpMethod == "GET" {
                return .response(status: 200, body: #"{"sessions":[{"id":"external","agentKind":"claude_code","sessionRef":"exact-native","status":"unavailable","externalBindingGeneration":0,"externalAutoConnect":true,"occupiesExecutionSlot":false}]}"#)
            }
            return .response(status: 204, body: "")
        }
        let api = client()
        let sessions = try await api.listAgentSessions()
        XCTAssertTrue(sessions[0].externalAutoConnect)
        XCTAssertNil(sessions[0].command)
        try await api.reportAutomaticExternalSession(sessionId: "external", generation: 0, nativeSessionRef: sessions[0].sessionRef, report: AgentSessionReport(status: "idle", messages: []))
        let requests = StubURLProtocol.recorded.map(\.request)
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "X-MissionGo-External-Auto-Connect"), "1")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-MissionGo-External-Auto-Connect"), "1")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-MissionGo-External-Generation"), "0")
        XCTAssertEqual(requests[1].value(forHTTPHeaderField: "X-MissionGo-External-Ref"), "exact-native")
    }

    func testOnlyTheCodedAutomaticBindingConflictIsClassifiedAsAlreadyBound() async throws {
        let report = AgentSessionReport(status: "idle", messages: [])
        let body = #"{"code":"external_native_already_bound","title":"Localized conflict"}"#
        StubURLProtocol.install { _, _ in .response(status: 409, body: body) }
        do {
            try await client().reportAutomaticExternalSession(sessionId: "external", generation: 0, nativeSessionRef: "exact", report: report)
            XCTFail("Expected binding conflict")
        } catch let error as APIError {
            XCTAssertEqual(error, .externalNativeAlreadyBound)
        }
        // Other 409s, misleading titles, missing codes and wrong statuses must
        // remain visible errors; a bound snapshot is not an automatic probe.
        for (status, responseBody) in [
            (409, #"{"code":"agent_reply_pending","title":"This native conversation is already connected to another console record."}"#),
            (409, #"{"title":"This native conversation is already connected to another console record."}"#),
            (500, body),
        ] {
            StubURLProtocol.install { _, _ in .response(status: status, body: responseBody) }
            do {
                try await client().reportAutomaticExternalSession(sessionId: "external", generation: 0, nativeSessionRef: "exact", report: report)
                XCTFail("Expected HTTP error")
            } catch let error as APIError {
                guard case let .http(_, actualStatus, _) = error else { return XCTFail("Unexpected classification: \(error)") }
                XCTAssertEqual(actualStatus, status)
            }
        }
        StubURLProtocol.install { _, _ in .response(status: 409, body: body) }
        do {
            try await client().reportExternalAgentSession(sessionId: "external", generation: 1, report: report)
            XCTFail("Expected HTTP error")
        } catch let error as APIError {
            guard case .http(_, 409, _) = error else { return XCTFail("Bound snapshot conflict must remain visible") }
        }
    }

    func testSnapshotUploadStaysPlainWhenSmall() async throws {
        StubURLProtocol.install { _, _ in .response(status: 204, body: "") }
        let report = AgentSessionReport(status: "idle", messages: [])
        try await client().reportAgentSession(sessionId: "s1", report: report)

        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertNil(sent.request.value(forHTTPHeaderField: "Content-Encoding"))
        XCTAssertEqual(sent.body, try APIClient.encoder.encode(report))
    }

    func testGzipFallsBackToPlainJSONWhenTheServerRefusesIt() async throws {
        // A server from before AND-182 parses the compressed bytes as JSON and
        // answers 400; the client must retry the same body uncompressed.
        StubURLProtocol.install { _, body in
            Gzip.looksLikeGzip(body)
                ? .response(status: 400, body: #"{"title":"unsupported"}"#)
                : .response(status: 204, body: "")
        }
        let api = client()
        try await api.reportAgentSession(sessionId: "s1", report: largeReport())
        // The fallback holds for later uploads too: no third compressed try.
        try await api.reportAgentSession(sessionId: "s1", report: largeReport())

        let bodies = StubURLProtocol.recorded.map(\.body)
        XCTAssertEqual(bodies.count, 3, "one compressed try, one plain retry, one plain upload")
        XCTAssertTrue(Gzip.looksLikeGzip(bodies[0]))
        XCTAssertFalse(Gzip.looksLikeGzip(bodies[1]))
        XCTAssertFalse(Gzip.looksLikeGzip(bodies[2]))
        XCTAssertEqual(bodies[1], try APIClient.encoder.encode(largeReport()))
        XCTAssertNil(StubURLProtocol.recorded[1].request.value(forHTTPHeaderField: "Content-Encoding"))
    }

    // AND-181: a snapshot the server would refuse (over-long message, too many
    // messages, body over the route's limit) used to be uploaded as-is and fail
    // with a 413/400 the sync loop treated as a generic offline blip.

    func testBoundedSnapshotRetainsTheHistoricalContinuation() throws {
        let history = AgentHistoryMetadata(cursor: "opaque-anchor", complete: false)
        let report = AgentSessionReport(status: "idle", messages: [
            AgentSessionMessage(sourceId: "answer", role: "agent", text: "Recent answer")
        ]).reportingHistory(history)
        let uploadable = try APIClient.uploadableSnapshot(report)
        XCTAssertEqual(uploadable.history, history)
        let wire = try JSONSerialization.jsonObject(with: APIClient.encoder.encode(uploadable)) as! [String: Any]
        XCTAssertEqual((wire["history"] as? [String: Any])?["cursor"] as? String, "opaque-anchor")
    }

    func testCodexObservationSettingsPreserveHistoryOnUpload() throws {
        let histories = [
            AgentHistoryMetadata(complete: true),
            AgentHistoryMetadata(cursor: "opaque-anchor", complete: false),
            AgentHistoryMetadata(complete: false, error: "unavailable"),
        ]
        for history in histories {
            let report = AgentSessionReport(status: "idle", messages: [
                AgentSessionMessage(sourceId: "answer", role: "agent", text: "Recent answer")
            ]).reportingHistory(history)
                .reportingFailure(nil)
                .reportingSettings(model: "test-model", effort: "high", settingsRevision: nil, settingsError: nil)
                .reportingReplyReadiness(CodexReplyReadiness(state: "unknown"))
            let uploadable = try APIClient.uploadableSnapshot(report)
            let wire = try APIClient.encoder.encode(uploadable)
            let decoded = try JSONDecoder().decode(AgentSessionReport.self, from: wire)
            XCTAssertEqual(decoded.history, history)
            XCTAssertEqual(decoded.model, "test-model")
            XCTAssertEqual(decoded.effort, "high")
            XCTAssertEqual(decoded.messages, report.messages)
        }
    }

    func testShortenedRecentUploadCannotClaimCompleteHistory() throws {
        let report = AgentSessionReport(status: "idle", messages: [
            AgentSessionMessage(sourceId: "large", role: "agent", text: String(repeating: "字", count: 4_000_001))
        ]).reportingHistory(AgentHistoryMetadata(complete: true))
        let uploadable = try APIClient.uploadableSnapshot(report)
        XCTAssertEqual(uploadable.history?.complete, false)
        XCTAssertEqual(uploadable.history?.error, "too_large")
        XCTAssertTrue(uploadable.error?.hasPrefix("codex_history_limited:") == true)
    }

    func testSnapshotUploadPreservesLongMessageText() throws {
        let uploadable = try APIClient.uploadableSnapshot(AgentSessionReport(status: "idle", messages: [
            AgentSessionMessage(sourceId: "m1", role: "user", text: String(repeating: "字", count: 100_050)),
        ]))
        XCTAssertEqual(uploadable.messages.count, 1)
        // A message exceeding the former 100,000-unit limit remains intact.
        XCTAssertEqual(uploadable.messages[0].text.utf16.count, 100_050)
        XCTAssertEqual(uploadable.messages[0].text, String(repeating: "字", count: 100_050))
    }

    func testSnapshotUploadPreservesSurrogatePairsBeyondFormerLimit() throws {
        // One party popper is one grapheme cluster but two UTF-16 units.
        let uploadable = try APIClient.uploadableSnapshot(AgentSessionReport(status: "idle", messages: [
            AgentSessionMessage(sourceId: "m1", role: "agent", text: String(repeating: "🎉", count: 50_001)),
        ]))
        XCTAssertEqual(uploadable.messages[0].text.utf16.count, 100_002)
        // No truncation or surrogate-pair splitting occurs.
        XCTAssertEqual(uploadable.messages[0].text.count, 50_001)
    }

    func testSnapshotUploadKeepsTheNewestMessagesWithinTheServerCountLimit() throws {
        let messages = (0...2_000).map { index in
            AgentSessionMessage(sourceId: "m\(index)", role: "user", text: "m\(index)")
        }
        let uploadable = try APIClient.uploadableSnapshot(
            AgentSessionReport(status: "idle", messages: messages), budget: .max
        )
        XCTAssertEqual(uploadable.messages.count, 2_000)
        XCTAssertEqual(uploadable.messages.first?.sourceId, "m1")
        XCTAssertEqual(uploadable.messages.last?.sourceId, "m2000")
    }

    func testSnapshotUploadDropsTheOldestMessagesToStayInsideTheBudget() throws {
        let messages = (0..<6).map { index in
            AgentSessionMessage(sourceId: "m\(index)", role: "user", text: String(repeating: "a", count: 1_000))
        }
        let report = AgentSessionReport(status: "idle", messages: messages)
        let budget = try APIClient.encoder.encode(report).count - 1_500
        let uploadable = try APIClient.uploadableSnapshot(report, budget: budget)
        XCTAssertFalse(uploadable.messages.contains { $0.sourceId == "m0" })
        XCTAssertTrue(uploadable.messages.contains { $0.sourceId == "m5" })
        XCTAssertLessThanOrEqual(try APIClient.encoder.encode(uploadable).count, budget)
    }

    // AND-210: a blank message text used to fail the whole snapshot — the server
    // answers "message text is required" (HTTP 400) and the sync loop retried
    // the same blank message every 30 seconds, showing the node as offline.

    func testSnapshotUploadDropsBlankTextMessages() throws {
        let uploadable = try APIClient.uploadableSnapshot(AgentSessionReport(status: "idle", messages: [
            AgentSessionMessage(sourceId: "m1", role: "user", text: "正常消息"),
            AgentSessionMessage(sourceId: "m2", role: "agent", text: " \n "),
            AgentSessionMessage(sourceId: "m3", role: "agent", text: "结尾"),
        ]))
        XCTAssertEqual(uploadable.messages.map(\.sourceId), ["m1", "m3"])
    }

    func testSnapshotUploadKeepsAQuestionOnlyMessageBehindAPlaceholder() throws {
        let question = AgentSessionQuestion(title: "允许执行?", options: ["允许", "拒绝"])
        let uploadable = try APIClient.uploadableSnapshot(AgentSessionReport(status: "idle", messages: [
            AgentSessionMessage(sourceId: "m1", role: "agent", text: "\n", questions: [question]),
        ]))
        XCTAssertEqual(uploadable.messages.count, 1)
        XCTAssertEqual(uploadable.messages[0].questions, [question])
        XCTAssertFalse(
            uploadable.messages[0].text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            "the placeholder keeps the server from refusing the snapshot"
        )
    }

    func testReportAgentSessionSendsTheReportAsIsWhenItFits() async throws {
        StubURLProtocol.install { _, _ in .response(status: 204, body: "") }
        try await client().reportAgentSession(sessionId: "s1", report: AgentSessionReport(
            status: "idle",
            messages: [AgentSessionMessage(sourceId: "u1", role: "user", text: "处理并发布。")]
        ))
        let sent = try XCTUnwrap(StubURLProtocol.recorded.first)
        XCTAssertEqual(sent.request.url?.path, "/api/v1/node/agent-sessions/s1/snapshot")
        let body = jsonObject(sent.body)
        XCTAssertEqual((body["messages"] as? [[String: Any]])?.count, 1)
        XCTAssertEqual(body["status"] as? String, "idle")
    }
}
