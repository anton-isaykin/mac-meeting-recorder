import Accelerate
import AVFoundation
import Foundation

/// Sends finished recordings to the transcription worker (`worker/` in the repository) in one
/// `POST /recording` (multipart/form-data): the JSON sidecar, the loudness of both channels (which
/// the worker uses to tell which voice is you), then the .m4a.
///
/// Every recording becomes a job file in Application Support/MeetingRecorder/uploads first, so it
/// waits there (across restarts) while the worker is not running, and is sent once it is.
final class Transcriber {
    static let shared = Transcriber()

    struct Job: Codable {
        var id: String
        var audioPath: String
        var attempts = 0
        var nextAttemptAt = Date()
        var lastError: String?
    }

    enum UploadError: Error {
        /// The server could not be reached (or rejected the token): try again later, keep the job.
        case unreachable(String)
        /// This attempt failed (e.g. ElevenLabs was down): retry the job with a backoff.
        case retry(String)
        /// Retrying will not help (bad audio, file gone): give up on the job.
        case permanent(String)

        var message: String {
            switch self {
            case let .unreachable(m), let .retry(m), let .permanent(m): return m
            }
        }
    }

    static let maxAttempts = 12

    private let queue = DispatchQueue(label: "dev.local.MeetingRecorder.transcriber", qos: .utility)
    private var serverReachable = true  // queue
    private var timer: Timer?  // main thread

    private let lock = NSLock()
    private var pendingCount = 0
    private var waitingForServer = false

    private lazy var session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        // The worker answers only when ElevenLabs is done, which takes a while for a long call.
        configuration.timeoutIntervalForRequest = 3600
        configuration.timeoutIntervalForResource = 4 * 3600
        configuration.waitsForConnectivity = false
        return URLSession(configuration: configuration)
    }()

    /// For the menu: recordings not yet transcribed, and whether that is because the server is unreachable.
    var status: (pending: Int, waitingForServer: Bool) {
        lock.lock()
        defer { lock.unlock() }
        return (pendingCount, waitingForServer)
    }

    /// Main thread. Sends queued recordings now and then every minute.
    func start() {
        kick()
        let timer = Timer(timeInterval: 60, repeats: true) { [weak self] _ in self?.kick() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    /// Main thread. Queues a finished recording and tries to send it right away.
    func enqueue(audio: URL, id: String) {
        guard ConfigStore.shared.config.transcriptionURL != nil else { return }
        let job = Job(id: id, audioPath: audio.path)
        queue.async {
            self.save(job)
            Log.info("Queued \(audio.lastPathComponent) for transcription")
        }
        kick()
    }

    /// Main thread.
    private func kick() {
        let config = ConfigStore.shared.config
        queue.async { self.processDue(config: config) }
    }

    // MARK: Queue

    private func processDue(config: AppConfig) {
        updateStatus()  // the menu shows the queue while a long transcription runs
        defer { updateStatus() }
        guard let base = config.transcriptionURL else { return }
        let due = loadJobs().filter { $0.nextAttemptAt <= Date() }.sorted { $0.nextAttemptAt < $1.nextAttemptAt }
        guard !due.isEmpty else { return }
        if !serverReachable {
            guard probe(base, token: config.transcriptionToken) else { return }
            serverReachable = true
            Log.info("Transcription server \(base.absoluteString) is reachable again")
        }
        for var job in due {
            let name = URL(fileURLWithPath: job.audioPath).lastPathComponent
            do {
                Log.info("Sending \(name) for transcription")
                let response = try upload(job, base: base, token: config.transcriptionToken)
                remove(job)
                Log.info("Transcribed \(name): \(Self.summary(of: response))")
            } catch let error as UploadError {
                switch error {
                case let .unreachable(message):
                    serverReachable = false
                    Log.warn("Transcription server \(base.absoluteString) is not reachable (\(message)); "
                        + "recordings wait in \(Paths.uploads.path) and are sent once it is")
                    return
                case let .permanent(message):
                    giveUp(job, reason: message)
                case let .retry(message):
                    job.attempts += 1
                    job.lastError = message
                    if job.attempts >= Self.maxAttempts {
                        giveUp(job, reason: message)
                    } else {
                        let delay = min(3600, 60 * pow(2, Double(job.attempts - 1)))
                        job.nextAttemptAt = Date().addingTimeInterval(delay)
                        save(job)
                        Log.warn("Transcription of \(name) failed (\(message)); retrying in \(Int(delay / 60)) min")
                    }
                }
            } catch {
                giveUp(job, reason: error.localizedDescription)
            }
        }
    }

    private func giveUp(_ job: Job, reason: String) {
        var job = job
        job.lastError = reason
        let failed = Paths.uploads.appendingPathComponent("failed", isDirectory: true)
        try? FileManager.default.createDirectory(at: failed, withIntermediateDirectories: true)
        write(job, to: failed.appendingPathComponent("\(job.id).json"))
        remove(job)
        Log.error("Gave up transcribing \(URL(fileURLWithPath: job.audioPath).lastPathComponent): \(reason)")
    }

    private func updateStatus() {
        let count = loadJobs().count
        lock.lock()
        pendingCount = count
        waitingForServer = !serverReachable && count > 0
        lock.unlock()
    }

    private func loadJobs() -> [Job] {
        let files = (try? FileManager.default.contentsOfDirectory(at: Paths.uploads, includingPropertiesForKeys: nil)) ?? []
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return files.filter { $0.pathExtension == "json" }.compactMap {
            guard let data = try? Data(contentsOf: $0) else { return nil }
            return try? decoder.decode(Job.self, from: data)
        }
    }

    private func save(_ job: Job) {
        try? FileManager.default.createDirectory(at: Paths.uploads, withIntermediateDirectories: true)
        write(job, to: Paths.uploads.appendingPathComponent("\(job.id).json"))
    }

    private func write(_ job: Job, to url: URL) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        do {
            try encoder.encode(job).write(to: url, options: .atomic)
        } catch {
            Log.error("Could not write \(url.path): \(error)")
        }
    }

    private func remove(_ job: Job) {
        try? FileManager.default.removeItem(at: Paths.uploads.appendingPathComponent("\(job.id).json"))
    }

    // MARK: Upload

    /// Uploads one recording and waits for its transcript. Any thread except the main one.
    func upload(_ job: Job, base: URL, token: String) throws -> [String: Any] {
        let audio = URL(fileURLWithPath: job.audioPath)
        guard FileManager.default.fileExists(atPath: audio.path) else {
            throw UploadError.permanent("the recording no longer exists")
        }
        var metadata = Self.sidecar(of: audio) ?? [:]
        metadata["id"] = job.id
        if metadata["file"] == nil { metadata["file"] = audio.lastPathComponent }
        // The worker refuses a recording that does not say when the call started.
        metadata["started_at"] = Self.callStart(of: audio, sidecar: metadata, id: job.id)
        let levels = try ChannelLevels.measure(audio)

        let boundary = "MeetingRecorder-\(UUID().uuidString)"
        let body = FileManager.default.temporaryDirectory
            .appendingPathComponent("MeetingRecorder-upload-\(UUID().uuidString).multipart")
        defer { try? FileManager.default.removeItem(at: body) }
        try Self.writeMultipart(
            to: body, boundary: boundary,
            fields: [
                ("metadata", try JSONSerialization.data(withJSONObject: metadata)),
                ("levels", try JSONSerialization.data(withJSONObject: levels)),
            ],
            audio: audio)

        var post = request(base.appendingPathComponent("recording"), method: "POST", token: token)
        post.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        let response = try send(post, file: body)
        return (try? JSONSerialization.jsonObject(with: response) as? [String: Any]) ?? [:]
    }

    /// The upload body as a file, so the audio is copied in chunks and never held in memory whole.
    /// The audio part comes last: the worker streams it into storage as it arrives.
    private static func writeMultipart(
        to url: URL, boundary: String, fields: [(name: String, json: Data)], audio: URL
    ) throws {
        guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
            throw UploadError.retry("cannot create \(url.path)")
        }
        let out = try FileHandle(forWritingTo: url)
        defer { try? out.close() }
        func text(_ string: String) throws { try out.write(contentsOf: Data(string.utf8)) }
        for field in fields {
            try text("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(field.name)\"\r\n")
            try text("Content-Type: application/json\r\n\r\n")
            try out.write(contentsOf: field.json)
            try text("\r\n")
        }
        try text("--\(boundary)\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"recording.m4a\"\r\n")
        try text("Content-Type: audio/mp4\r\n\r\n")
        let input: FileHandle
        do {
            input = try FileHandle(forReadingFrom: audio)
        } catch {
            throw UploadError.permanent("cannot read the audio: \(error.localizedDescription)")
        }
        defer { try? input.close() }
        while let chunk = try input.read(upToCount: 4 << 20), !chunk.isEmpty {
            try out.write(contentsOf: chunk)
        }
        try text("\r\n--\(boundary)--\r\n")
    }

    private func request(_ url: URL, method: String, token: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private static let unreachableCodes: Set<URLError.Code> = [
        .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .notConnectedToInternet,
        .networkConnectionLost, .secureConnectionFailed, .appTransportSecurityRequiresSecureConnection,
    ]

    private func send(_ request: URLRequest, file: URL?) throws -> Data {
        let done = DispatchSemaphore(value: 0)
        var result: Result<(Data, HTTPURLResponse), Error> = .failure(URLError(.unknown))
        let handler: (Data?, URLResponse?, Error?) -> Void = { data, response, error in
            if let error {
                result = .failure(error)
            } else if let http = response as? HTTPURLResponse {
                result = .success((data ?? Data(), http))
            }
            done.signal()
        }
        let task = file.map { session.uploadTask(with: request, fromFile: $0, completionHandler: handler) }
            ?? session.dataTask(with: request, completionHandler: handler)
        task.resume()
        done.wait()

        switch result {
        case let .failure(error):
            if let urlError = error as? URLError, Self.unreachableCodes.contains(urlError.code) {
                throw UploadError.unreachable(urlError.localizedDescription)
            }
            throw UploadError.retry(error.localizedDescription)
        case let .success((data, http)):
            if (200..<300).contains(http.statusCode) { return data }
            let detail = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
                ?? String(decoding: data.prefix(300), as: UTF8.self)
            let message = "HTTP \(http.statusCode): \(detail)"
            switch http.statusCode {
            case 401: throw UploadError.unreachable(message)
            case 400, 413, 422: throw UploadError.permanent(message)
            default: throw UploadError.retry(message)
            }
        }
    }

    /// Whether the server answers at all (GET / returns its help text).
    private func probe(_ base: URL, token: String) -> Bool {
        var request = request(base, method: "GET", token: token)
        request.timeoutInterval = 5
        return (try? send(request, file: nil)) != nil
    }

    // MARK: Helpers

    /// The recording's id: from its JSON sidecar, else derived from the file name.
    static func recordingID(for audio: URL) -> String {
        if let id = sidecar(of: audio)?["id"] as? String, !id.isEmpty { return id }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        let base = audio.deletingPathExtension().lastPathComponent
        let slug = String(String.UnicodeScalarView(base.unicodeScalars.map { allowed.contains($0) ? $0 : "_" }))
        return String(slug.prefix(128))
    }

    /// When the call started, as ISO 8601 with the Mac's UTC offset ("2026-12-07T22:34:52+01:00").
    /// From the sidecar, written when the recording started; without one, from the session id or the
    /// file name, which both carry the start; as a last resort, when the file was created.
    static func callStart(of audio: URL, sidecar: [String: Any], id: String) -> String {
        let iso = ISO8601DateFormatter()
        iso.timeZone = .current
        iso.formatOptions = [.withInternetDateTime]
        if let text = sidecar["started_at"] as? String, let date = iso.date(from: text) {
            return iso.string(from: date)
        }
        if let date = SessionInfo.startDate(fromID: id) {
            return iso.string(from: date)
        }
        // Finalizer names recordings "2026-12-07 22-34 Zoom.m4a" after the start in local time.
        let name = audio.deletingPathExtension().lastPathComponent
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH-mm"
        if name.count >= 16, let date = formatter.date(from: String(name.prefix(16))) {
            Log.warn("\(audio.lastPathComponent) has no start time in its sidecar; using the one in its name")
            return iso.string(from: date)
        }
        let values = try? audio.resourceValues(forKeys: [.creationDateKey, .contentModificationDateKey])
        let date = values?.creationDate ?? values?.contentModificationDate ?? Date()
        Log.warn("\(audio.lastPathComponent) has no start time in its sidecar or name; using the file's creation time")
        return iso.string(from: date)
    }

    static func sidecar(of audio: URL) -> [String: Any]? {
        guard let data = try? Data(contentsOf: audio.deletingPathExtension().appendingPathExtension("json")) else { return nil }
        return try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    }

    static func summary(of response: [String: Any]) -> String {
        let names = (response["speakers"] as? [[String: Any]] ?? []).compactMap { $0["name"] as? String }
        return names.isEmpty ? "no speech recognized" : names.joined(separator: ", ")
    }
}

/// Loudness of both channels per 100 ms, in dBFS (-100 = silence). The worker compares them to
/// find the voice on the microphone (left), because call apps never play your own voice back (right).
enum ChannelLevels {
    static let windowMs = 100

    static func measure(_ url: URL) throws -> [String: Any] {
        let file: AVAudioFile
        do {
            file = try AVAudioFile(forReading: url)
        } catch {
            throw Transcriber.UploadError.permanent("cannot read the audio: \(error.localizedDescription)")
        }
        let format = file.processingFormat
        let window = max(1, Int(format.sampleRate) * windowMs / 1000)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(window * 100)) else {
            throw Transcriber.UploadError.permanent("cannot allocate an audio buffer")
        }
        var mic: [Int] = []
        var system: [Int] = []
        mic.reserveCapacity(Int(file.length) / window + 1)
        system.reserveCapacity(Int(file.length) / window + 1)
        while file.framePosition < file.length {
            do {
                try file.read(into: buffer)
            } catch {
                throw Transcriber.UploadError.permanent("cannot decode the audio: \(error.localizedDescription)")
            }
            let frames = Int(buffer.frameLength)
            guard frames > 0, let channels = buffer.floatChannelData else { break }
            var start = 0
            while start < frames {
                let n = min(window, frames - start)
                mic.append(level(channels[0] + start, count: n))
                system.append(format.channelCount > 1 ? level(channels[1] + start, count: n) : -100)
                start += n
            }
        }
        return ["windowMs": windowMs, "mic": mic, "system": system]
    }

    private static func level(_ samples: UnsafePointer<Float>, count: Int) -> Int {
        var meanSquare: Float = 0
        vDSP_measqv(samples, 1, &meanSquare, vDSP_Length(count))
        guard meanSquare > 0 else { return -100 }
        return max(-100, Int((10 * log10(meanSquare)).rounded()))
    }
}
