import XCTest
import LocalAuthentication
@testable import MissionGoNodeCore

private struct AccessTestAdapter: AgentAdapter {
    let kind: String
    let calls = Locked<[String]>([])
    let fail: Bool
    var retryable = false
    var onLaunch: @Sendable () async -> Void = {}

    func detect() async -> String? { calls.withLock { $0.append("detect") }; return "1.0" }
    func launch(_ job: DispatchJob) async throws -> LaunchResult {
        calls.withLock { $0.append("launch:\(job.mode)") }
        await onLaunch()
        if fail { throw LaunchError("access denied", retryAfterSeconds: retryable ? 30 : nil) }
        return LaunchResult(sessionName: "test", sessionUrl: nil, logPath: nil)
    }

    func synchronize(_ session: NodeAgentSession) async throws -> AgentSessionReport {
        calls.withLock { $0.append("synchronize") }
        return AgentSessionReport(status: "idle", messages: [])
    }
}

final class LocalIntegrationsTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let suite = "io.missiongo.tests.permissions.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        return defaults
    }

    private var job: DispatchJob {
        DispatchJob(dispatchId: "test", itemKeys: ["AND-1"], repoPath: "/unused", mode: "plan", nodeName: "Test")
    }

    func testLegacyMissingInstallMessageDoesNotSurviveAsAnUnverifiedDiagnosis() async throws {
        let saved = defaults()
        let access = LocalIntegrations(defaults: saved)
        let attempt = access.begin(.claudeCode)
        access.finish(.claudeCode, attempt: attempt, version: nil, issue: "未安装。确认已安装 claude")
        let restored = LocalIntegrations(defaults: saved)
        let state = try XCTUnwrap(restored.state(for: .claudeCode))
        XCTAssertEqual(state.attempt, attempt)
        XCTAssertNil(state.version)
        XCTAssertEqual(state.issue, "上次未能确认命令状态，请点击重新检查。")
        let base = AccessTestAdapter(kind: "claude_code", fail: false)
        let detected = await ConsentedAgentAdapter(agent: .claudeCode, base: base, access: restored).detect()
        XCTAssertNil(detected)
        XCTAssertEqual(base.calls.current, [], "An upgrade must not silently probe or re-enable an integration")
        access.finish(.claudeCode, attempt: attempt, version: "2.1.318")
        XCTAssertEqual(restored.state(for: .claudeCode)?.version, "2.1.318")
        XCTAssertNil(restored.state(for: .claudeCode)?.issue)
    }

    func testBothClientsStartDisabledAndNeverProbeNativeAdapters() async throws {
        let access = LocalIntegrations(defaults: defaults())
        for agent in LocalAgent.allCases {
            let base = AccessTestAdapter(kind: agent.rawValue, fail: false)
            let adapter = ConsentedAgentAdapter(agent: agent, base: base, access: access)
            for _ in 0..<3 {
                let detected = await adapter.detect()
                XCTAssertNil(detected)
                do { _ = try await adapter.launch(job); XCTFail("disabled launch") } catch {}
            }
            XCTAssertEqual(base.calls.current, [])
        }
    }

    func testExplicitEnablePersistsAndDoesNotEnableTheOtherClient() async throws {
        let saved = defaults()
        let access = LocalIntegrations(defaults: saved)
        let attempt = access.begin(.claudeCode)
        access.finish(.claudeCode, attempt: attempt, version: "2.1")
        let restored = LocalIntegrations(defaults: saved)
        XCTAssertEqual(restored.state(for: .claudeCode)?.version, "2.1")
        XCTAssertNil(restored.state(for: .codex))
        let base = AccessTestAdapter(kind: "claude_code", fail: false)
        let adapter = ConsentedAgentAdapter(agent: .claudeCode, base: base, access: restored)
        let detected = await adapter.detect()
        XCTAssertEqual(detected, "2.1")
        XCTAssertEqual(base.calls.current, [])
        _ = try await adapter.launch(job)
        XCTAssertEqual(base.calls.current, ["launch:plan"])
        XCTAssertEqual(restored.state(for: .claudeCode)?.version, "2.1")
    }

    func testExistingAdapterSeesLaterPersistedConsentAndDisable() async throws {
        let saved = defaults()
        let observer = LocalIntegrations(defaults: saved)
        let base = AccessTestAdapter(kind: "codex", fail: false)
        let adapter = ConsentedAgentAdapter(agent: .codex, base: base, access: observer)
        let session = NodeAgentSession(id: "session", agentKind: "codex", sessionRef: "thread", status: "idle")
        XCTAssertNil(observer.state(for: .codex))
        let writer = LocalIntegrations(defaults: saved)
        writer.finish(.codex, attempt: writer.begin(.codex), version: "1.0")
        _ = try await adapter.synchronize(session)
        XCTAssertEqual(base.calls.current, ["synchronize"])
        writer.disable(.codex)
        do { _ = try await adapter.synchronize(session); XCTFail("disabled synchronization") } catch {}
        XCTAssertEqual(base.calls.current, ["synchronize"])
    }

    func testIndependentOwnersPreserveOtherClientsAndRejectStaleCompletion() {
        let saved = defaults()
        let first = LocalIntegrations(defaults: saved)
        let second = LocalIntegrations(defaults: saved)
        first.finish(.codex, attempt: first.begin(.codex), version: "1.0")
        second.finish(.claudeCode, attempt: second.begin(.claudeCode), version: "2.0")
        XCTAssertEqual(first.state(for: .codex)?.version, "1.0")
        XCTAssertEqual(first.state(for: .claudeCode)?.version, "2.0")
        let attempt = first.begin(.codex)
        second.disable(.codex)
        first.finish(.codex, attempt: attempt, version: "stale")
        XCTAssertNil(LocalIntegrations(defaults: saved).state(for: .codex))
        XCTAssertEqual(second.state(for: .claudeCode)?.version, "2.0")
    }

    func testMalformedClientRecordCannotDisableOtherClientsAfterRestart() async throws {
        let saved = defaults()
        let attempt = UUID()
        let records: [String: Any] = [
            "codex": ["attempt": attempt.uuidString, "version": "1.0"],
            "opencode": ["attempt": "incompatible-record", "version": 42]
        ]
        saved.set(try JSONSerialization.data(withJSONObject: records), forKey: "localIntegrations.v1")
        let restored = LocalIntegrations(defaults: saved)
        XCTAssertEqual(restored.state(for: .codex)?.version, "1.0")
        XCTAssertNil(restored.state(for: .openCode))
        let base = AccessTestAdapter(kind: "codex", fail: false)
        let adapter = ConsentedAgentAdapter(agent: .codex, base: base, access: restored)
        _ = try await adapter.synchronize(NodeAgentSession(id: "session", agentKind: "codex", sessionRef: "thread", status: "idle"))
        XCTAssertEqual(base.calls.current, ["synchronize"])
    }

    func testFailurePausesAcrossRestartsAndSubsequentDispatchesDoNotRetry() async {
        for agent in LocalAgent.allCases {
            let saved = defaults()
            let access = LocalIntegrations(defaults: saved)
            access.finish(agent, attempt: access.begin(agent), version: "1.0")
            let base = AccessTestAdapter(kind: agent.rawValue, fail: true)
            let adapter = ConsentedAgentAdapter(agent: agent, base: base, access: access)
            for _ in 0..<3 { do { _ = try await adapter.launch(job); XCTFail("expected failure") } catch {} }
            XCTAssertEqual(base.calls.current, ["launch:plan"])
            let restored = LocalIntegrations(defaults: saved)
            XCTAssertNil(restored.state(for: agent)?.version)
            XCTAssertTrue(restored.state(for: agent)?.issue?.contains("access denied") == true)
        }
    }

    func testRetryableFailureKeepsIntegrationAvailableForTheRequeuedDispatch() async {
        let saved = defaults()
        let access = LocalIntegrations(defaults: saved)
        access.finish(.codex, attempt: access.begin(.codex), version: "1.0")
        let base = AccessTestAdapter(kind: "codex", fail: true, retryable: true)
        let adapter = ConsentedAgentAdapter(agent: .codex, base: base, access: access)
        for _ in 0..<2 {
            do { _ = try await adapter.launch(job); XCTFail("expected retry") } catch {}
        }
        XCTAssertEqual(base.calls.current, ["launch:plan", "launch:plan"])
        XCTAssertEqual(LocalIntegrations(defaults: saved).state(for: .codex)?.version, "1.0")
    }

    func testDisablingDuringRetryableFailureStillWins() async {
        let access = LocalIntegrations(defaults: defaults())
        access.finish(.codex, attempt: access.begin(.codex), version: "1.0")
        let base = AccessTestAdapter(kind: "codex", fail: true, retryable: true,
                                     onLaunch: { access.disable(.codex) })
        do { _ = try await ConsentedAgentAdapter(agent: .codex, base: base, access: access).launch(job) } catch {}
        XCTAssertNil(access.state(for: .codex))
    }

    func testInterruptedCheckAndStaleCompletionRemainPaused() {
        let saved = defaults()
        let access = LocalIntegrations(defaults: saved)
        let old = access.begin(.codex)
        XCTAssertNil(LocalIntegrations(defaults: saved).state(for: .codex)?.version)
        let latest = access.begin(.codex)
        access.finish(.codex, attempt: old, version: "stale")
        XCTAssertNil(access.state(for: .codex)?.version)
        access.disable(.codex)
        access.finish(.codex, attempt: latest, version: "late")
        XCTAssertNil(access.state(for: .codex))
        XCTAssertNil(LocalIntegrations(defaults: saved).state(for: .codex))
    }

    func testDisableDuringLaunchIsNotUndoneBySuccessfulLaunch() async throws {
        let access = LocalIntegrations(defaults: defaults())
        access.finish(.codex, attempt: access.begin(.codex), version: "1.0")
        let base = AccessTestAdapter(kind: "codex", fail: false, onLaunch: { access.disable(.codex) })
        _ = try await ConsentedAgentAdapter(agent: .codex, base: base, access: access).launch(job)
        XCTAssertNil(access.state(for: .codex))
    }

    func testMappedCandidatesUseOnlyExplicitPathsWithoutProbingTheirExistence() {
        let snapshot = MappedRepositorySnapshot()
        let paths = ["/does-not-exist/repo", "/does-not-exist/repo", "/another/checkout"]
        snapshot.update(paths.enumerated().map { RepoMapping(productId: "\($0.offset)", productKey: "AND", repoPath: $0.element) })
        XCTAssertEqual(snapshot.candidates.map(\.path), ["/another/checkout", "/does-not-exist/repo"])
        snapshot.update([])
        XCTAssertEqual(snapshot.candidates, [])
    }

    func testSelectingARepositoryDoesNotRequireClaudeTrustForCodex() {
        XCTAssertEqual(RepoFolderCheck.evaluate(path: "/repo", claudeJson: nil, checkClaudeTrust: false, isRepo: { _ in true }), .accepted)
    }

    func testSkillTargetOnlyNamesTheSelectedClient() {
        XCTAssertEqual(SkillSync.target(for: .claudeCode, home: "/home", codexHome: "/custom/codex"), "/home/.claude/skills/missiongo/SKILL.md")
        XCTAssertEqual(SkillSync.target(for: .codex, home: "/home", codexHome: "/custom/codex"), "/custom/codex/skills/missiongo/SKILL.md")
    }

    func testStartupDoesNotEvaluateLoginShell() {
        var calls = 0
        _ = ShellEnvironment.resolve(home: "/home", loginShell: { calls += 1; return "/custom/bin" })
        XCTAssertEqual(calls, 0)
        let explicit = ShellEnvironment.resolve(home: "/home", loadLoginShell: true, loginShell: { calls += 1; return "/custom/bin" })
        XCTAssertEqual(calls, 1)
        XCTAssertTrue(explicit.path.hasPrefix("/custom/bin:"))
    }

    func testStartupKeychainQueryForbidsInteraction() {
        let quiet = KeychainCredentialStore.readQuery(service: "test", account: "test", allowInteraction: false)
        XCTAssertEqual((quiet[kSecUseAuthenticationContext as String] as? LAContext)?.interactionNotAllowed, true)
        let interactive = KeychainCredentialStore.readQuery(service: "test", account: "test", allowInteraction: true)
        XCTAssertNil(interactive[kSecUseAuthenticationContext as String])
    }

    func testDisabledLaunchCannotReserveOrRestoreAccess() {
        let access = LocalIntegrations(defaults: defaults())
        XCTAssertNil(access.beginLaunch(.codex))
        access.finish(.codex, attempt: access.begin(.codex), version: "1.0")
        let launch = access.beginLaunch(.codex)
        XCTAssertNotNil(launch)
        XCTAssertNil(access.beginLaunch(.codex))
        access.disable(.codex)
        XCTAssertNil(access.beginLaunch(.codex))
    }

    func testDisabledDuringSkillDownloadDoesNotWriteToDisk() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: "---\nname: missiongo\nversion: 5.8.0\n---\nTest")
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let target = directory.appendingPathComponent("SKILL.md")
        do {
            _ = try await SkillSync.run(serverUrl: "https://s.invalid", targets: [target.path], session: StubURLProtocol.session(), shouldApply: { false })
            XCTFail("cancelled sync must not write")
        } catch is CancellationError {} catch { XCTFail("unexpected error: \(error)") }
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }

    func testHeartbeatVersionMustMatchDownloadedSkillBeforeWriting() async throws {
        StubURLProtocol.install { _, _ in
            .response(status: 200, body: "---\nname: missiongo\nversion: 5.9.0\n---\nTest")
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let target = directory.appendingPathComponent("SKILL.md")
        do {
            _ = try await SkillSync.run(
                serverUrl: "https://s.invalid",
                targets: [target.path],
                expectedVersion: "5.10.0",
                session: StubURLProtocol.session()
            )
            XCTFail("mismatched skill must not be written")
        } catch let error as SkillSync.SyncError {
            XCTAssertEqual(error, .versionMismatch(expected: "5.10.0", received: "5.9.0"))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
    }
}
