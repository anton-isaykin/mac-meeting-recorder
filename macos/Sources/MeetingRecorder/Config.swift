import Foundation

/// User settings, stored as JSON in ~/Library/Application Support/MeetingRecorder/config.json.
/// Missing keys fall back to defaults, so the file can be edited by hand safely.
struct AppConfig: Codable, Equatable {
    /// Where finished recordings go. `~` is expanded.
    var recordingsFolder: String
    /// Recordings of calls shorter than this are deleted (voice messages, mic tests).
    var minimumCallSeconds: Double
    /// How long to keep recording after the call app releases the microphone.
    /// If the microphone comes back within this window, the same recording continues.
    var micReleaseGraceSeconds: Double
    /// Audio kept after the moment the microphone was released; the rest of the grace window is trimmed.
    var tailAfterMicReleaseSeconds: Double
    /// Apps that never trigger a recording (dictation tools, voice assistants, recorders).
    /// Matches the bundle ID exactly or as a prefix ("app.spokenly" also matches "app.spokenly.helper").
    var ignoredBundleIDs: [String]
    /// Background processes that should count as calls even though they are not regular apps.
    var alwaysRecordBundleIDs: [String]
    /// Browsers play the audio of all their tabs from one process, so a browser playing audio does
    /// not show that a call in it is still going on. For other call apps it does: some (e.g. Slack
    /// huddles) release the microphone while you are muted, and the recording continues as long
    /// as the app keeps playing audio.
    var browserBundleIDs: [String]
    /// AAC bit rate of the stereo output file.
    var aacBitRate: Int
    /// Show macOS notifications when a recording starts and is saved.
    var notifications: Bool
    /// Do not start a recording when the disk has less free space than this.
    var minimumFreeDiskGB: Double
    /// Base URL of the transcription worker (worker/ in the repository). Every saved recording is
    /// sent there. Empty turns transcription off.
    var transcriptionServer: String
    /// Sent as "Authorization: Bearer <token>" when not empty (the worker's INGEST_TOKEN).
    var transcriptionToken: String

    static let defaults = AppConfig(
        recordingsFolder: "~/CallRecordings",
        minimumCallSeconds: 30,
        micReleaseGraceSeconds: 60,
        tailAfterMicReleaseSeconds: 5,
        ignoredBundleIDs: [
            "app.spokenly",                    // Spokenly (dictation)
            "com.openai.chat",                 // ChatGPT
            "com.openai.codex",                // ChatGPT / Codex desktop
            "com.anthropic.claudefordesktop",  // Claude (dictation, voice mode)
            "com.raycast.macos",
            "com.obsproject.obs-studio",
            "com.apple.VoiceMemos",
            "com.apple.QuickTimePlayerX",
            "com.apple.PhotoBooth",
            "com.apple.Siri",
            "com.apple.Terminal",
            "com.mitchellh.ghostty",
            "com.googlecode.iterm2",
        ],
        alwaysRecordBundleIDs: [
            "com.apple.avconferenced",         // FaceTime and phone calls via iPhone
            "com.apple.FaceTime",
        ],
        browserBundleIDs: [
            "com.google.Chrome",
            "com.apple.Safari",
            "org.mozilla.firefox",
            "company.thebrowser.Browser",       // Arc
            "com.microsoft.edgemac",
            "com.brave.Browser",
            "com.operasoftware.Opera",
            "com.vivaldi.Vivaldi",
            "org.chromium.Chromium",
        ],
        aacBitRate: 96_000,
        notifications: true,
        minimumFreeDiskGB: 2,
        transcriptionServer: "http://127.0.0.1:8787",
        transcriptionToken: ""
    )

    var recordingsURL: URL {
        URL(fileURLWithPath: (recordingsFolder as NSString).expandingTildeInPath, isDirectory: true)
    }

    /// nil when transcription is off.
    var transcriptionURL: URL? {
        let trimmed = transcriptionServer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed), url.scheme == "http" || url.scheme == "https" else { return nil }
        return url
    }
}

extension AppConfig {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = AppConfig.defaults
        self.init(
            recordingsFolder: try c.decodeIfPresent(String.self, forKey: .recordingsFolder) ?? d.recordingsFolder,
            minimumCallSeconds: try c.decodeIfPresent(Double.self, forKey: .minimumCallSeconds) ?? d.minimumCallSeconds,
            micReleaseGraceSeconds: try c.decodeIfPresent(Double.self, forKey: .micReleaseGraceSeconds) ?? d.micReleaseGraceSeconds,
            tailAfterMicReleaseSeconds: try c.decodeIfPresent(Double.self, forKey: .tailAfterMicReleaseSeconds) ?? d.tailAfterMicReleaseSeconds,
            ignoredBundleIDs: try c.decodeIfPresent([String].self, forKey: .ignoredBundleIDs) ?? d.ignoredBundleIDs,
            alwaysRecordBundleIDs: try c.decodeIfPresent([String].self, forKey: .alwaysRecordBundleIDs) ?? d.alwaysRecordBundleIDs,
            browserBundleIDs: try c.decodeIfPresent([String].self, forKey: .browserBundleIDs) ?? d.browserBundleIDs,
            aacBitRate: try c.decodeIfPresent(Int.self, forKey: .aacBitRate) ?? d.aacBitRate,
            notifications: try c.decodeIfPresent(Bool.self, forKey: .notifications) ?? d.notifications,
            minimumFreeDiskGB: try c.decodeIfPresent(Double.self, forKey: .minimumFreeDiskGB) ?? d.minimumFreeDiskGB,
            transcriptionServer: try c.decodeIfPresent(String.self, forKey: .transcriptionServer) ?? d.transcriptionServer,
            transcriptionToken: try c.decodeIfPresent(String.self, forKey: .transcriptionToken) ?? d.transcriptionToken
        )
    }
}

final class ConfigStore {
    static let shared = ConfigStore()

    private(set) var config = AppConfig.defaults
    private(set) var loadError: String?
    private var lastModified: Date?

    func load() {
        let fm = FileManager.default
        try? fm.createDirectory(at: Paths.appSupport, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: Paths.configFile.path) {
            save(AppConfig.defaults)
        }
        do {
            let data = try Data(contentsOf: Paths.configFile)
            config = try JSONDecoder().decode(AppConfig.self, from: data)
            loadError = nil
        } catch {
            loadError = "Settings file is invalid, using the previous settings"
            Log.error("Could not read \(Paths.configFile.path): \(error)")
        }
        lastModified = modificationDate()
    }

    /// Picks up hand edits of config.json.
    func reloadIfChanged() {
        guard modificationDate() != lastModified else { return }
        load()
        Log.info("Settings reloaded")
    }

    func update(_ change: (inout AppConfig) -> Void) {
        var copy = config
        change(&copy)
        save(copy)
    }

    private func save(_ newConfig: AppConfig) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        do {
            let data = try encoder.encode(newConfig)
            try data.write(to: Paths.configFile, options: .atomic)
            config = newConfig
            lastModified = modificationDate()
        } catch {
            Log.error("Could not write settings: \(error)")
        }
    }

    private func modificationDate() -> Date? {
        (try? FileManager.default.attributesOfItem(atPath: Paths.configFile.path))?[.modificationDate] as? Date
    }
}
