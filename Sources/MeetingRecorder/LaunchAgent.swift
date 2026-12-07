import Foundation
import ServiceManagement

/// The app runs as a per-user launchd agent (Contents/Library/LaunchAgents/…agent.plist),
/// registered with SMAppService: launchd starts it at login and restarts it after a crash.
/// Opening the app by hand only makes sure the agent is registered and running.
enum LaunchAgent {
    static let label = "dev.local.MeetingRecorder.agent"
    static let plistName = "\(label).plist"

    static var service: SMAppService { SMAppService.agent(plistName: plistName) }

    static var isLaunchedByLaunchd: Bool {
        CommandLine.arguments.contains("--launchd")
            || ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] == label
    }

    static var isInsideAppBundle: Bool { Bundle.main.bundleURL.pathExtension == "app" }

    static var statusDescription: String {
        switch service.status {
        case .enabled: return "Enabled"
        case .requiresApproval: return "Needs approval in System Settings › General › Login Items"
        case .notRegistered: return "Not registered"
        case .notFound: return "Not found (is the app bundle complete?)"
        @unknown default: return "Unknown"
        }
    }

    static func register() throws {
        guard service.status != .enabled else { return }
        try service.register()
        Log.info("Login agent registered: \(statusDescription)")
    }

    static func unregister() throws {
        try service.unregister()
        Log.info("Login agent unregistered")
    }

    /// Starts the agent if it is not running. Returns launchctl's exit code.
    @discardableResult
    static func kickstart(restart: Bool = false) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = ["kickstart"] + (restart ? ["-k"] : []) + ["gui/\(getuid())/\(label)"]
        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus
        } catch {
            Log.error("launchctl kickstart failed: \(error)")
            return -1
        }
    }

    /// For a manual launch: register the agent and let launchd run the real instance.
    /// Returns true if this process should exit.
    static func handOffToLaunchd() -> Bool {
        guard isInsideAppBundle else { return false }
        do {
            try register()
        } catch {
            Log.error("Could not register the login agent: \(error)")
        }
        guard service.status == .enabled else {
            Log.warn("Login agent: \(statusDescription); running without it")
            return false
        }
        let code = kickstart()
        Log.info("Manual launch handed over to launchd (kickstart exit code \(code))")
        return code == 0
    }
}
