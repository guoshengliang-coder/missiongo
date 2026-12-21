import Foundation

/// The environment every child process runs with.
///
/// An app started from Finder or at login does not inherit the terminal's
/// PATH; it gets launchd's bare `/usr/bin:/bin:/usr/sbin:/sbin`, where `claude`
/// — usually under `~/.local/bin` or a Homebrew prefix — is not found. This is
/// the same trap the launchd service of the command-line node fell into: the
/// machine comes up, reports no agents, and every dispatch fails with a missing
/// binary nobody at the machine sees. Known installation paths are included by
/// default; custom paths can be imported explicitly in the foreground and saved.
public struct ShellEnvironment: Sendable, Equatable {
    public let path: String
    public let environment: [String: String]

    public init(path: String, base: [String: String] = ProcessInfo.processInfo.environment) {
        self.path = path
        var environment = base
        environment["PATH"] = path
        self.environment = environment
    }

    static let loginShellTimeout: TimeInterval = 5
    static let marker = "__MISSIONGO_PATH__"

    /// The places `claude` is installed on a machine where the login shell did
    /// not answer, plus the system directories `script` lives in.
    public static func defaultPathEntries(home: String = Paths.homeDirectory()) -> [String] {
        return [
            "\(home)/.local/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ]
    }

    /// Startup never evaluates shell configuration. An explicit import can ask
    /// `/bin/zsh -l` for PATH with a timeout; run that off the main thread.
    public static func resolve(home: String = Paths.homeDirectory(), loadLoginShell: Bool = false,
                               loginShell: (() -> String?)? = nil) -> ShellEnvironment {
        // Startup uses known CLI locations and the inherited PATH. A login
        // profile can run arbitrary commands, including keychain/Apple Events
        // requests, so evaluating it requires an explicit foreground action.
        let shellPath = loadLoginShell ? (loginShell ?? { loginShellPath(timeout: loginShellTimeout) })() : ProcessInfo.processInfo.environment["PATH"]
        return ShellEnvironment(path: mergePath(shellPath, defaults: defaultPathEntries(home: home)))
    }

    /// The login shell's PATH first, so a machine that pins a particular
    /// `claude` keeps using it; the defaults are appended when missing because
    /// `zsh -l` does not read `.zshrc`, which is where some installers add
    /// `~/.local/bin`.
    static func mergePath(_ shellPath: String?, defaults: [String]) -> String {
        var entries: [String] = []
        for entry in (shellPath ?? "").split(separator: ":").map(String.init) + defaults {
            if entry.isEmpty || entries.contains(entry) { continue }
            entries.append(entry)
        }
        return entries.joined(separator: ":")
    }

    /// Output is taken after a marker: a `.zprofile` that prints a greeting or
    /// an update notice must not end up glued to the first PATH entry.
    static func extractPath(fromShellOutput output: String) -> String? {
        guard let range = output.range(of: marker, options: .backwards) else { return nil }
        let path = output[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
        return path.isEmpty ? nil : path
    }

    static func loginShellPath(timeout: TimeInterval) -> String? {
        let result = Commands.runSync("/bin/zsh", ["-lc", "printf '%s%s' '\(marker)' \"$PATH\""],
                                      environment: ShellEnvironment.resolve(), timeout: timeout)
        guard result.code == 0 else { return nil }
        return extractPath(fromShellOutput: result.stdout)
    }

    /// PATH lookup for a bare command name, the way `spawn("claude")` does it.
    /// `Process` needs an absolute executable; a name with a slash is used as is.
    public func which(_ command: String) -> String? {
        let override = command == "claude" ? environment["MISSIONGO_CLAUDE_EXECUTABLE"]
            : command == "codex" ? environment["MISSIONGO_CODEX_EXECUTABLE"] : nil
        if let override, !override.isEmpty {
            return Paths.isAbsolute(override) && FileManager.default.isExecutableFile(atPath: override) ? override : nil
        }
        if command.contains("/") { return command }
        for directory in path.split(separator: ":") where !directory.isEmpty {
            let candidate = "\(directory)/\(command)"
            if FileManager.default.isExecutableFile(atPath: candidate) { return candidate }
        }
        return nil
    }
}

// MARK: - Running short commands

public enum CommandFailure: Equatable, Sendable {
    case notFound, launchFailed, timedOut, outputLimit, outputIncomplete, ioFailure
}

public struct CommandResult: Equatable, Sendable {
    public let code: Int32
    public let stdout: String
    public let stderr: String
    public let failure: CommandFailure?

    public init(code: Int32, stdout: String, stderr: String, failure: CommandFailure? = nil) {
        self.code = code
        self.stdout = stdout
        self.stderr = stderr
        self.failure = failure
    }
}

/// Runs a command without a shell, so no argument can turn into shell syntax.
public typealias CommandRunner = @Sendable (_ file: String, _ args: [String]) async -> CommandResult

public enum Commands {
    static let timeout: TimeInterval = 15

    public static func runner(environment: ShellEnvironment, directory: String? = nil) -> CommandRunner {
        return { file, args in
            await withCheckedContinuation { continuation in
                DispatchQueue.global().async {
                    continuation.resume(returning: runSync(file, args, environment: environment, directory: directory))
                }
            }
        }
    }

    static func runSync(_ file: String, _ args: [String], environment: ShellEnvironment,
                        directory: String? = nil, timeout: TimeInterval = Commands.timeout) -> CommandResult {
        guard let executable = environment.which(file) else {
            return CommandResult(code: -1, stdout: "", stderr: "在命令路径中找不到 \(file)", failure: .notFound)
        }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = args
        process.environment = environment.environment
        if let directory { process.currentDirectoryURL = URL(fileURLWithPath: directory) }
        return ShortProcess.capture(process, timeout: timeout)
    }
}
