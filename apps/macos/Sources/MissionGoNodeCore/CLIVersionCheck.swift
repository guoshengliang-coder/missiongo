import Foundation

/// Safe, structured diagnostics. Never display a CLI's raw output: wrappers
/// and shell profiles can print credentials, private paths or configuration.
public enum CLIProbeFailure: Equatable, Sendable {
    case notFound, timedOut, launchFailed, outputUnavailable, unrecognizedVersion
    case exited(Int32)

    public var summary: String {
        switch self {
        case .notFound: return "未找到命令"
        case .timedOut: return "检测超时"
        case .launchFailed: return "命令无法启动"
        case .outputUnavailable: return "无法完整读取检测结果"
        case .unrecognizedVersion: return "无法识别版本"
        case let .exited(code): return "版本检测失败（退出码 \(code)）"
        }
    }

    public func hint(command: String) -> String {
        switch self {
        case .notFound: return "当前命令路径中找不到 \(command)；确认安装位置，必要时导入终端 PATH，再重新检查"
        case .timedOut: return "版本检测未在时限内完成；请重新检查。若持续超时，在终端运行 \(command) --version，并重启 MissionGo 后重试"
        case .launchFailed: return "检查 \(command) 可执行文件、启动器权限及工作目录，再重新检查"
        case .outputUnavailable: return "检测输出不完整或超出限制；在终端运行 \(command) --version，检查启动器的输出及后台子进程，再重新检查"
        case .unrecognizedVersion: return "命令已运行，但未返回可识别的版本；在终端运行 \(command) --version，检查 CLI 或自定义启动器"
        case .exited: return "命令已运行但返回失败；在终端运行 \(command) --version 查看原因，再重新检查"
        }
    }

    public var failureCode: String {
        switch self {
        case .notFound: return "cli_missing"
        // Keep the deployed dispatch protocol compatible; the safe error
        // text carries the precise local classification.
        default: return "unknown"
        }
    }
}

enum CLIVersionCheck {
    case available(String)
    case failed(CLIProbeFailure)

    var version: String? {
        if case let .available(version) = self { return version }
        return nil
    }

    static func check(binary: String, run: CommandRunner) async -> Self {
        let result = await run(binary, ["--version"])
        if let failure = result.failure {
            switch failure {
            case .notFound: return .failed(.notFound)
            case .timedOut: return .failed(.timedOut)
            case .launchFailed: return .failed(.launchFailed)
            case .outputLimit, .outputIncomplete, .ioFailure: return .failed(.outputUnavailable)
            }
        }
        guard result.code == 0 else { return .failed(.exited(result.code)) }
        guard let version = Preflight.parseClaudeVersion(result.stdout) ?? Preflight.parseClaudeVersion(result.stderr) else {
            return .failed(.unrecognizedVersion)
        }
        return .available(version)
    }
}
