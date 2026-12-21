import Darwin
import XCTest
@testable import MissionGoNodeCore

final class ShortProcessTests: XCTestCase {
    private func fixture(_ body: String) throws -> (root: String, binary: String) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("probe-\(UUID().uuidString)").path
        try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(atPath: root) }
        let binary = root + "/claude"
        try ("#!/usr/bin/python3\n" + body).write(toFile: binary, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: binary)
        return (root, binary)
    }

    private func environment(_ root: String) -> ShellEnvironment {
        ShellEnvironment(path: root + ":/usr/bin:/bin", base: [:])
    }

    private func threadCount() -> Int {
        var info = proc_taskinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        XCTAssertEqual(proc_pidinfo(getpid(), PROC_PIDTASKINFO, 0, &info, size), size)
        return Int(info.pti_threadnum)
    }

    private func descriptorCount() -> Int {
        Int(proc_pidinfo(getpid(), PROC_PIDLISTFDS, 0, nil, 0)) / MemoryLayout<proc_fdinfo>.stride
    }

    private func waitForExit(_ pids: [pid_t]) async throws {
        let deadline = Date().addingTimeInterval(4)
        while Date() < deadline, pids.contains(where: { kill($0, 0) == 0 }) {
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        for pid in pids { XCTAssertEqual(kill(pid, 0), -1, "Owned probe \(pid) was not reaped") }
    }

    func testRepeatedAllProbePathsDoNotAccumulateThreadsOrDescriptors() async throws {
        let f = try fixture(#"""
        import sys, os, json
        with open(os.path.join(os.path.dirname(__file__), 'pids'), 'a') as f:
            f.write(str(os.getpid()) + '\n')
        for line in sys.stdin:
            m = json.loads(line)
            if 'request_id' in m:
                request = m['request']
                body = {'models': [{'value': 'fixture', 'displayName': 'Fixture'}]}
                if request['subtype'] == 'set_permission_mode': body = {'mode': request['mode']}
                print(json.dumps({'type':'control_response', 'response':{'request_id':m['request_id'], 'subtype':'success', 'response':body}}), flush=True)
            elif 'id' in m:
                print(json.dumps({'id':m['id'], 'result':{'config':{}}}), flush=True)
        """#)
        let env = environment(f.root)
        // Warm Foundation and GCD before taking resource baselines.
        for _ in 0..<4 { _ = ClaudeModelProbe.fetch(environment: env) }
        try await Task.sleep(nanoseconds: 300_000_000)
        let threads = threadCount(), descriptors = descriptorCount()
        // Well beyond the 64-worker limit observed in the affected client.
        // Bound each probe and check foreground responsiveness throughout.
        // Aggregate runtime mostly measures Python startup on the CI host.
        for round in 1...80 {
            XCTAssertNotNil(ClaudeModelProbe.fetch(environment: env, timeout: 2))
            XCTAssertNotNil(ClaudeModeProbe.fetch(environment: env, models: [], timeout: 2))
            XCTAssertNotNil(CodexConfigurationProbe.fetchSync(binary: f.binary, environment: env,
                location: CodexLocation(codexHome: f.root), timeout: 2))
            if round.isMultiple(of: 20) { await checkForegroundCommand(env) }
        }
        let pids = try String(contentsOfFile: f.root + "/pids").split(separator: "\n").compactMap { pid_t($0) }
        XCTAssertEqual(pids.count, 4 + 80 * 3)
        try await waitForExit(pids)
        XCTAssertLessThan(threadCount() - threads, 16, "Probe cleanup must not park a worker per invocation")
        XCTAssertLessThan(descriptorCount() - descriptors, 16, "Probe pipe handles must be closed")
    }

    private func checkForegroundCommand(_ env: ShellEnvironment) async {
        let completed = expectation(description: "Foreground checks retain worker capacity")
        Task {
            let check = await Commands.runner(environment: env)("/usr/bin/true", [])
            XCTAssertEqual(check.code, 0)
            completed.fulfill()
        }
        await fulfillment(of: [completed], timeout: 2)
    }

    func testTimeoutKillsOwnedProbeEvenWhenItIgnoresTermination() async throws {
        let f = try fixture(#"""
        import os, signal, time
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        print(os.getpid(), flush=True)
        time.sleep(60)
        """#)
        let started = Date()
        let result = Commands.runSync(f.binary, [], environment: environment(f.root), timeout: 1)
        XCTAssertEqual(result.failure, .timedOut)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
        let pid = try XCTUnwrap(pid_t(result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)))
        addTeardownBlock { if kill(pid, 0) == 0 { _ = kill(pid, SIGKILL) } }
        try await waitForExit([pid])
    }

    func testDescendantHoldingOutputDoesNotLeaveReadWorkers() async throws {
        let f = try fixture(#"""
        import os, time
        pid = os.fork()
        if pid == 0:
            time.sleep(10)
            os._exit(0)
        print(pid, flush=True)
        os._exit(0)
        """#)
        let started = Date()
        let before = threadCount()
        let result = Commands.runSync(f.binary, [], environment: environment(f.root), timeout: 1)
        XCTAssertEqual(result.failure, .outputIncomplete)
        XCTAssertLessThan(Date().timeIntervalSince(started), 1)
        let descendant = try XCTUnwrap(pid_t(result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)))
        _ = kill(descendant, SIGKILL) // Only the fixture's descendant; production cleanup owns its direct child.
        XCTAssertLessThan(threadCount() - before, 4)
    }

    func testBothStreamsAreDrainedAndOutputBudgetIsEnforced() throws {
        let f = try fixture("import os\nfor _ in range(32):\n os.write(1, b'x' * 8192)\n os.write(2, b'y' * 8192)\n")
        let result = Commands.runSync(f.binary, [], environment: environment(f.root), timeout: 2)
        XCTAssertNil(result.failure)
        XCTAssertEqual(result.code, 0)
        XCTAssertEqual(result.stdout.count, 32 * 8192)
        XCTAssertEqual(result.stderr.count, 32 * 8192)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: f.binary)
        let capped = ShortProcess.capture(process, timeout: 2, outputLimit: 1024)
        XCTAssertEqual(capped.failure, .outputLimit)
        XCTAssertLessThanOrEqual(capped.stdout.count + capped.stderr.count, 1024)
    }

    func testProtocolWritesHandleBackpressureAndClosedInputWithoutBlockingOrSIGPIPE() throws {
        let pipe = Pipe()
        defer { try? pipe.fileHandleForReading.close(); try? pipe.fileHandleForWriting.close() }
        let started = ProcessInfo.processInfo.systemUptime
        XCTAssertFalse(ShortProcess.write(Data(repeating: 65, count: 1_000_000),
            to: pipe.fileHandleForWriting, deadline: started + 0.1))
        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - started, 0.5)
        try pipe.fileHandleForReading.close()
        XCTAssertFalse(ShortProcess.write(Data([65]), to: pipe.fileHandleForWriting,
            deadline: ProcessInfo.processInfo.systemUptime + 0.1))
    }

    func testMissingExecutableAndFailedSpawnRemainDifferent() throws {
        let env = ShellEnvironment(path: "/no-such-fixture", base: [:])
        XCTAssertEqual(Commands.runSync("missing", [], environment: env).failure, .notFound)
        XCTAssertEqual(Commands.runSync("/usr/bin/true", [], environment: env,
                                       directory: "/no-such-fixture").failure, .launchFailed)
    }
}
