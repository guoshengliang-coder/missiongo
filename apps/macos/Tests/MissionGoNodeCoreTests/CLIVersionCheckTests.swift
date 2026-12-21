import XCTest
@testable import MissionGoNodeCore

final class CLIVersionCheckTests: XCTestCase {
    func testMenuAndDispatchClassifyFailuresWithoutLeakingRawOutput() async throws {
        let env = ShellEnvironment(path: "/usr/bin:/bin", base: ["MISSIONGO_CODEX_EXECUTABLE": "/usr/bin/true"])
        let location = CodexLocation(codexHome: "/unused")
        let cases: [(CommandResult, CLIProbeFailure)] = [
            (.init(code: -1, stdout: "secret", stderr: "private", failure: .notFound), .notFound),
            (.init(code: -1, stdout: "secret", stderr: "private", failure: .timedOut), .timedOut),
            (.init(code: -1, stdout: "secret", stderr: "private", failure: .launchFailed), .launchFailed),
            (.init(code: -1, stdout: "secret", stderr: "private", failure: .outputIncomplete), .outputUnavailable),
            (.init(code: -1, stdout: "secret", stderr: "private", failure: .outputLimit), .outputUnavailable),
            (.init(code: -1, stdout: "secret", stderr: "private", failure: .ioFailure), .outputUnavailable),
            (.init(code: 127, stdout: "secret", stderr: "private"), .exited(127)),
            (.init(code: 1, stdout: "2.0.0", stderr: "private"), .exited(1)),
            (.init(code: 0, stdout: "secret", stderr: "private"), .unrecognizedVersion),
        ]
        for (result, reason) in cases {
            let run: CommandRunner = { _, args in
                XCTAssertEqual(args, ["--version"], "A failed version check must not proceed to authentication or a daemon")
                return result
            }
            let claude = await ClaudeCodeStatus.check(run: run, environment: [:], home: "/unused")
            let codex = await CodexStatus.check(environment: env, location: location, run: run)
            XCTAssertEqual(claude, reason == .notFound ? .notInstalled : .checkFailed(reason))
            XCTAssertEqual(codex, reason == .notFound ? .notInstalled : .checkFailed(reason))
            XCTAssertEqual(claude.summary, reason.summary)
            XCTAssertEqual(codex.summary, reason.summary)
            for text in [claude.summary, claude.fixHint ?? "", codex.summary, codex.fixHint ?? ""] {
                XCTAssertFalse(text.contains("secret"))
                XCTAssertFalse(text.contains("private"))
                XCTAssertFalse(text.contains("未安装"))
            }
            let cp = await Preflight.check(repoPath: "/unused", run: run, environment: [:])
            guard case let .failed(message) = cp else { return XCTFail("Expected Claude preflight failure") }
            XCTAssertTrue(message.hasPrefix(reason.summary))
            let xp = await CodexPreflight.check(repoPath: "/unused", environment: env,
                                               location: location, serverUrl: nil, run: run)
            guard case let .failed(error) = xp else { return XCTFail("Expected Codex preflight failure") }
            XCTAssertEqual(error.failureCode, reason == .notFound ? "cli_missing" : "unknown")
        }
    }

    func testVersionOnEitherStreamAndRecovery() async {
        for result in [CommandResult(code: 0, stdout: "2.1.318 (Claude Code)", stderr: ""),
                       CommandResult(code: 0, stdout: "", stderr: "codex-cli 0.172.0")] {
            let run: CommandRunner = { _, _ in result }
            let version = await CLIVersionCheck.check(binary: "fixture", run: run).version
            XCTAssertNotNil(version)
        }
        let ready = await ClaudeCodeStatus.check(run: { _, _ in .init(code: 0, stdout: "2.1.318", stderr: "") },
            environment: ["ANTHROPIC_API_KEY": "fixture-key"], home: "/unused")
        XCTAssertEqual(ready, .ready(version: "2.1.318"))
    }
}
