import AVFoundation

enum FinalizeOutcome {
    case saved(URL, SessionInfo, seconds: Double)
    case discarded(String)
    case failed(String)
}

/// Metadata written next to every recording as `<name>.json`.
struct RecordingMetadata: Codable {
    /// The session id; the transcription worker knows the recording by it.
    var id: String
    var file: String
    var app: String
    /// The call's name as the call app showed it, if it could be read.
    var title: String?
    var apps: [String]
    var bundleIds: [String]
    var startedAt: Date
    var endedAt: Date
    var durationSeconds: Double
    var manual: Bool
    var recoveredAfterCrash: Bool
    var channels: [String: String]
    var microphoneDevices: [String]
    var sampleRate: Int
    var codec: String
    var events: [SessionInfo.Event]
    var appVersion: String
}

/// Turns the raw tracks of a finished (or crashed) session into one stereo AAC file:
/// left = microphone (you), right = system audio (everyone else), plus a JSON sidecar.
/// Runs off the main thread.
enum Finalizer {
    static let sampleRate = TrackWriter.sampleRate

    /// Session directories left in `.inprogress`, oldest first.
    static func leftovers(root: URL) -> [URL] {
        let dir = Paths.inProgress(root: root)
        let items = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? []
        return items.filter(\.hasDirectoryPath).sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    static func finalize(dir: URL, config: AppConfig, recovered: Bool) -> FinalizeOutcome {
        let fm = FileManager.default
        let root = dir.deletingLastPathComponent().deletingLastPathComponent()

        // Crash-loop protection: if finishing this session crashed the app 3 times, park it.
        let attemptsURL = dir.appendingPathComponent("finalize-attempts")
        let attempts = (try? String(contentsOf: attemptsURL, encoding: .utf8))
            .flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? 0
        if attempts >= 3 {
            let parked = park(dir, root: root)
            return .failed("gave up after 3 attempts; raw audio kept in \(parked.path)")
        }
        try? String(attempts + 1).write(to: attemptsURL, atomically: true, encoding: .utf8)

        let created = (try? fm.attributesOfItem(atPath: dir.path))?[.creationDate] as? Date
        // Without session.json the start comes from the session id, which carries it to the second.
        let info = SessionInfo.load(from: dir)
            ?? SessionInfo(id: dir.lastPathComponent,
                           startedAt: SessionInfo.startDate(fromID: dir.lastPathComponent) ?? created ?? Date(),
                           manual: false)
        let micURL = dir.appendingPathComponent(RecordingSession.micTrackName)
        let systemURL = dir.appendingPathComponent(RecordingSession.systemTrackName)
        let micFrames = frameCount(micURL)
        let systemFrames = frameCount(systemURL)

        var frames = max(micFrames, systemFrames)
        if let released = info.micReleasedAt {
            // The call ended: keep a short tail after the mic was released, drop the rest of the grace window.
            let end = released.timeIntervalSince(info.startedAt) + config.tailAfterMicReleaseSeconds
            frames = min(frames, Int64(max(0, end) * sampleRate))
        }
        let seconds = Double(frames) / sampleRate
        let callSeconds = info.micReleasedAt.map { $0.timeIntervalSince(info.startedAt) }
            ?? info.endedAt.map { $0.timeIntervalSince(info.startedAt) }
            ?? seconds

        if frames == 0 {
            try? fm.removeItem(at: dir)
            return .discarded("no audio was captured")
        }
        if !info.manual && info.savedByUser != true && callSeconds < config.minimumCallSeconds {
            try? fm.removeItem(at: dir)
            return .discarded("call lasted \(Int(callSeconds)) s, shorter than \(Int(config.minimumCallSeconds)) s")
        }

        let monthDir = root.appendingPathComponent(format(info.startedAt, "yyyy-MM"), isDirectory: true)
        let name = sanitize(info.triggerApp ?? info.apps.first ?? (info.manual ? "Manual" : "Call"))
        let output = uniqueURL(in: monthDir, base: "\(format(info.startedAt, "yyyy-MM-dd HH-mm")) \(name)")
        let temp = monthDir.appendingPathComponent(".\(info.id).partial.m4a")
        do {
            try fm.createDirectory(at: monthDir, withIntermediateDirectories: true)
            try? fm.removeItem(at: temp)
            try encode(mic: micURL, system: systemURL, frames: frames, to: temp, bitRate: config.aacBitRate)
            try fm.moveItem(at: temp, to: output)
        } catch {
            try? fm.removeItem(at: temp)
            return .failed("could not encode \(dir.lastPathComponent): \(error.localizedDescription)")
        }

        let metadata = RecordingMetadata(
            id: info.id,
            file: output.lastPathComponent,
            app: info.triggerApp ?? info.apps.first ?? (info.manual ? "Manual" : "Unknown"),
            title: info.title,
            apps: info.apps,
            bundleIds: info.bundleIDs,
            startedAt: info.startedAt,
            endedAt: info.startedAt.addingTimeInterval(seconds),
            durationSeconds: (seconds * 10).rounded() / 10,
            manual: info.manual,
            recoveredAfterCrash: recovered && info.endedAt == nil,
            channels: ["left": "microphone (me)", "right": "system audio (other participants)"],
            microphoneDevices: info.micDevices,
            sampleRate: Int(sampleRate),
            codec: "AAC \(config.aacBitRate / 1000) kbps stereo",
            events: info.events,
            appVersion: AppInfo.version
        )
        writeMetadata(metadata, to: output.deletingPathExtension().appendingPathExtension("json"))
        try? fm.removeItem(at: dir)
        return .saved(output, info, seconds: seconds)
    }

    // MARK: Encoding

    private static func encode(mic: URL, system: URL, frames: Int64, to output: URL, bitRate: Int) throws {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: 2,
            AVEncoderBitRateKey: bitRate,
        ]
        let file = try AVAudioFile(forWriting: output, settings: settings,
                                   commonFormat: .pcmFormatFloat32, interleaved: false)
        let micIn = try? FileHandle(forReadingFrom: mic)
        let systemIn = try? FileHandle(forReadingFrom: system)
        defer {
            try? micIn?.close()
            try? systemIn?.close()
        }
        let chunk = Int(sampleRate)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(chunk)),
              let channels = buffer.floatChannelData
        else { throw CoreAudioError(status: -1, operation: "Allocating the encode buffer") }

        var done: Int64 = 0
        while done < frames {
            let n = Int(min(Int64(chunk), frames - done))
            fill(channels[0], from: micIn, count: n)
            fill(channels[1], from: systemIn, count: n)
            buffer.frameLength = AVAudioFrameCount(n)
            try file.write(from: buffer)
            done += Int64(n)
        }
        if #available(macOS 15.0, *) {
            file.close()
        }
    }

    /// Reads `count` frames of 16-bit PCM; anything past the end of the track is silence.
    private static func fill(_ destination: UnsafeMutablePointer<Float>, from handle: FileHandle?, count: Int) {
        var got = 0
        if let handle, let data = try? handle.read(upToCount: count * TrackWriter.bytesPerFrame), !data.isEmpty {
            data.withUnsafeBytes { raw in
                got = min(raw.count / TrackWriter.bytesPerFrame, count)
                for i in 0..<got {
                    let sample = raw.loadUnaligned(fromByteOffset: i * TrackWriter.bytesPerFrame, as: Int16.self)
                    destination[i] = Float(sample) / 32768
                }
            }
        }
        if got < count {
            (destination + got).update(repeating: 0, count: count - got)
        }
    }

    // MARK: Helpers

    private static func frameCount(_ url: URL) -> Int64 {
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int64 ?? 0
        return size / Int64(TrackWriter.bytesPerFrame)
    }

    private static func park(_ dir: URL, root: URL) -> URL {
        let failedDir = Paths.failed(root: root)
        try? FileManager.default.createDirectory(at: failedDir, withIntermediateDirectories: true)
        let target = failedDir.appendingPathComponent(dir.lastPathComponent)
        try? FileManager.default.moveItem(at: dir, to: target)
        return target
    }

    private static func uniqueURL(in dir: URL, base: String) -> URL {
        var candidate = dir.appendingPathComponent("\(base).m4a")
        var index = 2
        while FileManager.default.fileExists(atPath: candidate.path) {
            candidate = dir.appendingPathComponent("\(base) (\(index)).m4a")
            index += 1
        }
        return candidate
    }

    private static func sanitize(_ name: String) -> String {
        let cleaned = name.map { "/:\\".contains($0) ? "-" : $0 }
        return String(cleaned).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func format(_ date: Date, _ pattern: String) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = pattern
        return formatter.string(from: date)
    }

    private static func writeMetadata(_ metadata: RecordingMetadata, to url: URL) {
        let encoder = JSONEncoder()
        encoder.keyEncodingStrategy = .convertToSnakeCase
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let iso = ISO8601DateFormatter()
        iso.timeZone = .current
        iso.formatOptions = [.withInternetDateTime]
        encoder.dateEncodingStrategy = .custom { date, encoder in
            var container = encoder.singleValueContainer()
            try container.encode(iso.string(from: date))
        }
        do {
            try encoder.encode(metadata).write(to: url, options: .atomic)
        } catch {
            Log.error("Could not write \(url.lastPathComponent): \(error)")
        }
    }
}
