import Foundation

enum Paths {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    static let appSupport = home.appendingPathComponent("Library/Application Support/MeetingRecorder", isDirectory: true)
    static let logsDirectory = home.appendingPathComponent("Library/Logs/MeetingRecorder", isDirectory: true)
    static let logFile = logsDirectory.appendingPathComponent("MeetingRecorder.log")
    static let configFile = appSupport.appendingPathComponent("config.json")
    static let lockFile = appSupport.appendingPathComponent("instance.lock")
    /// Recordings waiting to be sent to the transcription worker.
    static let uploads = appSupport.appendingPathComponent("uploads", isDirectory: true)

    /// Raw tracks of recordings that are still running (or were interrupted by a crash).
    static func inProgress(root: URL) -> URL {
        root.appendingPathComponent(".inprogress", isDirectory: true)
    }

    /// Raw tracks that could not be converted; kept so no audio is ever lost silently.
    static func failed(root: URL) -> URL {
        root.appendingPathComponent(".failed", isDirectory: true)
    }
}

enum AppInfo {
    static let bundleID = Bundle.main.bundleIdentifier ?? "dev.local.MeetingRecorder"
    static let version = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "dev"
}
