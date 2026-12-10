import AVFoundation

/// One call saved as a file.
struct SavedRecording {
    var url: URL
    /// The app's id for the recording: the call's start in UTC, "20261207T213452Z". The worker knows it by this.
    var id: String
    var app: String
    var title: String?
    var startedAt: Date
    /// The Mac's clock when the call started, in seconds ahead of UTC.
    var utcOffsetSeconds: Int
    var seconds: Double
}

enum FinalizeOutcome {
    case saved(SavedRecording)
    case discarded(String)
    case failed(String)
}

/// Turns the raw tracks of a session into one stereo AAC file per call:
/// left = microphone (you), right = system audio (everyone else).
/// The file is named after the call: "2026-12/2026-12-07 22-34-52 +0100 Zoom - Weekly sync.m4a"
/// (the start on the Mac's clock, and how far that clock was ahead of UTC).
/// Runs off the main thread.
enum Finalizer {
    static let sampleRate = TrackWriter.sampleRate

    /// Session directories left behind by a crash, reboot or quit, oldest first.
    static func leftovers() -> [URL] {
        let items = (try? FileManager.default.contentsOfDirectory(at: Paths.sessions, includingPropertiesForKeys: nil)) ?? []
        return items.filter(\.hasDirectoryPath).sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// Saves the calls of a session that have ended and are not saved yet. While the session still
    /// runs (`sessionEnded` false) that is every call but the last; `info` is then the session as
    /// it is now. Once it has ended, the last call is saved too and the raw tracks are deleted.
    static func finalize(dir: URL, info given: SessionInfo?, config: AppConfig, sessionEnded: Bool) -> [FinalizeOutcome] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: dir.path) else { return [] }

        // Crash-loop protection: if finishing this session crashed the app 3 times, park it.
        let attemptsURL = dir.appendingPathComponent("finalize-attempts")
        let attempts = (try? String(contentsOf: attemptsURL, encoding: .utf8))
            .flatMap { Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) } ?? 0
        if attempts >= 3, sessionEnded {
            let parked = park(dir)
            return [.failed("gave up after 3 attempts; raw audio kept in \(parked.path)")]
        }
        try? String(attempts + 1).write(to: attemptsURL, atomically: true, encoding: .utf8)

        // Without session.json the start comes from the session id, which carries it to the second.
        let info = given ?? SessionInfo.load(from: dir) ?? {
            let created = (try? fm.attributesOfItem(atPath: dir.path))?[.creationDate] as? Date
            let start = SessionInfo.startDate(fromID: dir.lastPathComponent) ?? created ?? Date()
            return SessionInfo(id: dir.lastPathComponent, startedAt: start, manual: false, calls: [.init(startedAt: start)])
        }()
        let micURL = dir.appendingPathComponent(RecordingSession.micTrackName)
        let systemURL = dir.appendingPathComponent(RecordingSession.systemTrackName)
        let recorded = max(frameCount(micURL), frameCount(systemURL))
        func frame(_ date: Date) -> Int64 { Int64(max(0, date.timeIntervalSince(info.startedAt)) * sampleRate) }

        var outcomes: [FinalizeOutcome] = []
        var failed = false
        for (index, call) in info.calls.enumerated() {
            let isLast = index == info.calls.count - 1
            if isLast && !sessionEnded { break }
            let marker = dir.appendingPathComponent("saved-\(index)")
            if fm.fileExists(atPath: marker.path) { continue }

            // The call ended when the microphone was released (or the call app went quiet): keep a
            // short tail after that and drop the rest of the wait, but never run into the next call.
            let ended = isLast ? info.micReleasedAt : call.endedAt
            var end = recorded
            if let ended { end = min(end, frame(ended.addingTimeInterval(config.tailAfterMicReleaseSeconds))) }
            if !isLast { end = min(end, frame(info.calls[index + 1].startedAt)) }
            let start = frame(call.startedAt)
            let frames = end - start
            let callSeconds = (ended ?? info.endedAt).map { $0.timeIntervalSince(call.startedAt) } ?? Double(frames) / sampleRate

            let outcome: FinalizeOutcome
            if frames <= 0 {
                outcome = .discarded("no audio was captured")
            } else if !info.manual, !(isLast && info.savedByUser == true), callSeconds < config.minimumCallSeconds {
                outcome = .discarded("call lasted \(Int(callSeconds)) s, shorter than \(Int(config.minimumCallSeconds)) s")
            } else if !info.manual, !(isLast && info.savedByUser == true),
                      frameCount(systemURL) >= end - Int64(5 * sampleRate),
                      !isHeard(in: systemURL, from: start, frames: frames) {
                // Dictating to a web page or an assistant takes the microphone like a call does,
                // but nobody answers. (A system track that does not reach the end of the call
                // means the capture did not work, which says nothing about the call: such a
                // recording is kept.)
                outcome = .discarded("nobody else was heard, so it was not a call")
            } else {
                let app = call.app ?? (info.manual ? "Manual" : "Call")
                let name = [app, call.title].compactMap { $0 }.map(sanitize).filter { !$0.isEmpty }.joined(separator: " - ")
                let offset = call.utcOffsetSeconds ?? SessionInfo.utcOffset(at: call.startedAt)
                let monthDir = config.recordingsURL.appendingPathComponent(format(call.startedAt, "yyyy-MM", offset), isDirectory: true)
                let output = monthDir.appendingPathComponent("\(format(call.startedAt, fileDateFormat, offset)) \(name).m4a")
                let temp = dir.appendingPathComponent("call-\(index).m4a")
                do {
                    try fm.createDirectory(at: monthDir, withIntermediateDirectories: true)
                    try? fm.removeItem(at: temp)
                    // Two channels only when both have something in them: a conversation in a
                    // room, recorded by hand, has nothing in system audio and is saved as mono.
                    let stereo = isHeard(in: systemURL, from: start, frames: frames)
                    try encode(mic: micURL, system: stereo ? systemURL : nil, from: start, frames: frames, to: temp,
                               bitRate: config.aacBitRate)
                    try? fm.removeItem(at: output)  // left by an attempt that crashed right after this point
                    try fm.moveItem(at: temp, to: output)
                    outcome = .saved(SavedRecording(url: output, id: SessionInfo.id(for: call.startedAt), app: app, title: call.title,
                                                    startedAt: call.startedAt, utcOffsetSeconds: offset, seconds: Double(frames) / sampleRate))
                } catch {
                    try? fm.removeItem(at: temp)
                    outcomes.append(.failed("could not encode \(dir.lastPathComponent): \(error.localizedDescription)"))
                    failed = true
                    continue
                }
            }
            fm.createFile(atPath: marker.path, contents: nil)
            outcomes.append(outcome)
        }
        // A call that could not be encoded keeps the raw tracks: the next launch tries again.
        if sessionEnded && !failed {
            try? fm.removeItem(at: dir)
        } else if !failed {
            try? fm.removeItem(at: attemptsURL)
        }
        return outcomes
    }

    /// How a recording's file name begins: the call's start on the Mac's clock and that clock's
    /// UTC offset, "2026-12-07 22-34-52 +0100". With the offset the name says exactly when the
    /// call was, wherever the file is read later.
    static let fileDateFormat = "yyyy-MM-dd HH-mm-ss Z"
    private static let fileDateLength = 25

    /// What a recording's file name says about it: when the call started (and the clock's UTC
    /// offset then), the app and the call's name.
    static func parse(fileName: String) -> (startedAt: Date, utcOffsetSeconds: Int, app: String, title: String?)? {
        guard fileName.count > fileDateLength + 1 else { return nil }
        let stamp = String(fileName.prefix(fileDateLength))
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = fileDateFormat
        guard let start = formatter.date(from: stamp),
              let hours = Int(stamp.suffix(4).prefix(2)), let minutes = Int(stamp.suffix(2))
        else { return nil }
        let offset = (stamp.suffix(5).hasPrefix("-") ? -1 : 1) * (hours * 3600 + minutes * 60)
        let rest = fileName.dropFirst(fileDateLength + 1)
        guard let dash = rest.range(of: " - ") else { return (start, offset, String(rest), nil) }
        return (start, offset, String(rest[..<dash.lowerBound]), String(rest[dash.upperBound...]))
    }

    // MARK: Encoding

    /// Encodes `frames` frames of the tracks, starting at frame `start`: the microphone on the left and
    /// system audio on the right, or the microphone alone (mono) when `system` is nil.
    private static func encode(mic: URL, system: URL?, from start: Int64, frames: Int64, to output: URL, bitRate: Int) throws {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: system == nil ? 1 : 2,
            AVEncoderBitRateKey: bitRate,
        ]
        let file = try AVAudioFile(forWriting: output, settings: settings,
                                   commonFormat: .pcmFormatFloat32, interleaved: false)
        let micIn = try? FileHandle(forReadingFrom: mic)
        let systemIn = system.flatMap { try? FileHandle(forReadingFrom: $0) }
        let offset = UInt64(start) * UInt64(TrackWriter.bytesPerFrame)
        try? micIn?.seek(toOffset: offset)
        try? systemIn?.seek(toOffset: offset)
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
            if system != nil { fill(channels[1], from: systemIn, count: n) }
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

    /// A call has another side: at least this much sound in the system audio.
    static let otherSideSeconds = 3.0
    /// Louder than this (RMS over 100 ms, in dBFS) is sound, not the noise floor.
    static let otherSideFloorDB = -55.0

    /// Whether a stretch of a raw track has at least `otherSideSeconds` of sound in it.
    private static func isHeard(in track: URL, from start: Int64, frames: Int64) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: track) else { return false }
        defer { try? handle.close() }
        try? handle.seek(toOffset: UInt64(start) * UInt64(TrackWriter.bytesPerFrame))
        let window = Int(sampleRate / 10)
        let needed = Int(otherSideSeconds * 10)
        let floor = pow(10, otherSideFloorDB / 20) * 32768
        var heard = 0
        var left = frames
        while left > 0 {
            let count = Int(min(Int64(window * 100), left))
            guard let data = try? handle.read(upToCount: count * TrackWriter.bytesPerFrame), !data.isEmpty else { break }
            let got = data.count / TrackWriter.bytesPerFrame
            data.withUnsafeBytes { raw in
                var i = 0
                while i < got {
                    let n = min(window, got - i)
                    var sum = 0.0
                    for j in i..<(i + n) {
                        let sample = Double(raw.loadUnaligned(fromByteOffset: j * TrackWriter.bytesPerFrame, as: Int16.self))
                        sum += sample * sample
                    }
                    if (sum / Double(n)).squareRoot() > floor { heard += 1 }
                    i += n
                }
            }
            if heard >= needed { return true }
            left -= Int64(got)
        }
        return false
    }

    // MARK: Helpers

    private static func frameCount(_ url: URL) -> Int64 {
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int64 ?? 0
        return size / Int64(TrackWriter.bytesPerFrame)
    }

    private static func park(_ dir: URL) -> URL {
        try? FileManager.default.createDirectory(at: Paths.failedSessions, withIntermediateDirectories: true)
        let target = Paths.failedSessions.appendingPathComponent(dir.lastPathComponent)
        try? FileManager.default.moveItem(at: dir, to: target)
        return target
    }

    /// A name as part of a file name: one line, no path separators, not too long.
    private static func sanitize(_ name: String) -> String {
        let cleaned = name.map { "/:\\\n\r".contains($0) ? "-" : $0 }
        return String(String(cleaned).trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
    }

    /// `date` on a clock `utcOffsetSeconds` ahead of UTC.
    private static func format(_ date: Date, _ pattern: String, _ utcOffsetSeconds: Int) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: utcOffsetSeconds)
        formatter.dateFormat = pattern
        return formatter.string(from: date)
    }
}
