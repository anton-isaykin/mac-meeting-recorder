import Foundation

/// User settings, stored as JSON in ~/Library/Application Support/MeetingRecorder/config.json.
/// The file holds only what differs from the defaults: a missing key means the default, so a
/// default that changes in a later version takes effect unless you set the value yourself.
struct AppConfig: Codable, Equatable {
    /// Where finished recordings go. `~` is expanded.
    var recordingsFolder: String
    /// Recordings of calls shorter than this are deleted (voice messages, mic tests).
    var minimumCallSeconds: Double
    /// A call is over when the call app releases the microphone; the recording is saved this many
    /// seconds later. If the same call takes the microphone back within this window, its recording
    /// continues (a microphone that only blinks, e.g. when the call app switches devices). Another
    /// call that starts within the window still becomes a recording of its own: see `CallRecorder`.
    var micReleaseGraceSeconds: Double
    /// Apps that release the microphone while you are muted (Slack huddles). A call in one of them
    /// goes on after the microphone is released for as long as the app is heard, and is over only
    /// after `mutedCallGraceSeconds` without the microphone and without its sound. Prefix match.
    var muteReleasesMicBundleIDs: [String]
    /// For `muteReleasesMicBundleIDs`: how long the app must neither use the microphone nor be heard.
    var mutedCallGraceSeconds: Double
    /// Audio kept after the moment the microphone was released; the rest of the grace window is trimmed.
    var tailAfterMicReleaseSeconds: Double
    /// Apps that never trigger a recording (dictation tools, voice assistants, recorders).
    /// Matches the bundle ID exactly or as a prefix ("app.spokenly" also matches "app.spokenly.helper").
    var ignoredBundleIDs: [String]
    /// Background processes that should count as calls even though they are not regular apps.
    var alwaysRecordBundleIDs: [String]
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
        micReleaseGraceSeconds: 3,
        muteReleasesMicBundleIDs: [
            "com.tinyspeck.slackmacgap",       // Slack huddles
        ],
        mutedCallGraceSeconds: 60,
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
        aacBitRate: 64_000,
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
            muteReleasesMicBundleIDs: try c.decodeIfPresent([String].self, forKey: .muteReleasesMicBundleIDs) ?? d.muteReleasesMicBundleIDs,
            mutedCallGraceSeconds: try c.decodeIfPresent(Double.self, forKey: .mutedCallGraceSeconds) ?? d.mutedCallGraceSeconds,
            tailAfterMicReleaseSeconds: try c.decodeIfPresent(Double.self, forKey: .tailAfterMicReleaseSeconds) ?? d.tailAfterMicReleaseSeconds,
            ignoredBundleIDs: try c.decodeIfPresent([String].self, forKey: .ignoredBundleIDs) ?? d.ignoredBundleIDs,
            alwaysRecordBundleIDs: try c.decodeIfPresent([String].self, forKey: .alwaysRecordBundleIDs) ?? d.alwaysRecordBundleIDs,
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
        do {
            // Only what differs from the defaults goes into the file.
            let plain = JSONEncoder()
            var values = try JSONSerialization.jsonObject(with: plain.encode(newConfig)) as? [String: NSObject] ?? [:]
            let defaults = try JSONSerialization.jsonObject(with: plain.encode(AppConfig.defaults)) as? [String: NSObject] ?? [:]
            for (key, value) in defaults where values[key] == value { values[key] = nil }
            let data = try JSONSerialization.data(withJSONObject: values, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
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
