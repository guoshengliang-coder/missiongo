#if DEBUG
import AppKit
import SwiftUI
import XCTest
import MissionGoNodeCore
@testable import MissionGo

final class AgentDetectionLayoutTests: XCTestCase {
    @MainActor
    private func scrollViews(_ view: NSView) -> [NSScrollView] {
        ((view as? NSScrollView).map { [$0] } ?? []) + view.subviews.flatMap { scrollViews($0) }
    }

    func testDetectionErrorsRemainReadableInMenuAndSettings() async throws {
        try await MainActor.run {
            _ = NSApplication.shared
            let unread = try JSONDecoder().decode(UnreadSessionsSnapshot.self,
                from: Data(#"{"totalUnread":0,"sessions":[]}"#.utf8))
            let model = AppModel(previewCredential: .init(serverUrl: "https://example.invalid", nodeId: "preview",
                name: "Probe preview", token: "unused"), unread: unread, agentVersions: [:],
                agentFailures: [.claudeCode: .timedOut, .codex: .launchFailed])
            let suite = "AgentDetectionLayoutTests.\(UUID().uuidString)"
            let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
            defer { defaults.removePersistentDomain(forName: suite) }
            defaults.set("Agent", forKey: "localSettingsTab")
            for dark in [false, true] {
                for settings in [false, true] {
                    let width: CGFloat = settings ? 580 : 390
                    let root = settings ? AnyView(LocalSettingsView()) : AnyView(MenuContentView())
                    let host = NSHostingView(rootView: root.background(Color(nsColor: .windowBackgroundColor)).environmentObject(model)
                        .defaultAppStorage(defaults).environment(\.colorScheme, dark ? .dark : .light))
                    if #available(macOS 13.3, *) { host.sizingOptions = [] }
                    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 680),
                        styleMask: [.titled, .closable], backing: .buffered, defer: false)
                    window.isReleasedWhenClosed = false
                    window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                    window.contentView = host
                    window.orderFront(nil)
                    defer { window.close() }
                    host.layoutSubtreeIfNeeded()
                    for scroll in scrollViews(host) {
                        let document = try XCTUnwrap(scroll.documentView)
                        XCTAssertLessThanOrEqual(document.frame.width, scroll.contentView.bounds.width + 1,
                            "Error text and recovery actions must wrap inside the viewport")
                    }
                    if let directory = ProcessInfo.processInfo.environment["MISSIONGO_UI_CAPTURE_DIRECTORY"] {
                        window.displayIfNeeded()
                        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
                        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                        host.cacheDisplay(in: host.bounds, to: bitmap)
                        let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                        try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent(
                            "agent-detection-\(settings ? "settings" : "menu")-\(dark ? "dark" : "light").png"))
                    }
                }
            }
        }
    }
}
#endif
