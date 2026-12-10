import Accelerate
import AVFoundation
import Foundation

/// Sends finished recordings to the transcription worker (`worker/` in the repository): the .m4a in
/// parts (`/api/uploads`), then what the call was (its id, start, app, name and length) and the
/// loudness of both channels (which the worker uses to tell which voice is you), then the request
/// to transcribe it.
///
/// Every recording becomes a job file in Application Support/MeetingRecorder/uploads first, so it
/// waits there (across restarts) while the worker is not running, and is sent once it is.
final class Transcriber {
    static let shared = Transcriber()

    struct Job: Codable {
        /// The app's id for the recording: uploading the same id again replaces the recording.
        var id: String
        var audioPath: String
        var startedAt: Date
        /// The Mac's clock when the call started, in seconds ahead of UTC: the recording may be
        /// sent much later, from another time zone.
        var utcOffsetSeconds: Int
        var app: String
        var title: String?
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
        // The worker answers once it has the file; the transcription runs there, in the background.
        configuration.timeoutIntervalForRequest = 300
        configuration.timeoutIntervalForResource = 3600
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
    func enqueue(_ recording: SavedRecording) {
        guard ConfigStore.shared.config.transcriptionURL != nil else { return }
        let job = Job(id: recording.id, audioPath: recording.url.path, startedAt: recording.startedAt,
                      utcOffsetSeconds: recording.utcOffsetSeconds,
                      app: recording.app, title: recording.title)
        queue.async {
            self.save(job)
            Log.info("Queued \(recording.url.lastPathComponent) for transcription")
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
                Log.info("Sent \(name): recording \(response["id"] as? String ?? "?") is being transcribed")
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

    /// Uploads one recording; the worker transcribes it afterwards. Any thread except the main one.
    func upload(_ job: Job, base: URL, token: String) throws -> [String: Any] {
        let audio = URL(fileURLWithPath: job.audioPath)
        guard FileManager.default.fileExists(atPath: audio.path) else {
            throw UploadError.permanent("the recording no longer exists")
        }
        let (levels, seconds) = try ChannelLevels.measure(audio)
        // The start goes on the clock the Mac had during the call: "2026-12-07T22:34:52+01:00".
        let iso = ISO8601DateFormatter()
        iso.timeZone = TimeZone(secondsFromGMT: job.utcOffsetSeconds) ?? .current
        iso.formatOptions = [.withInternetDateTime]
        let startedAt = iso.string(from: job.startedAt)
        let api = base.appendingPathComponent("api")
        func json(_ method: String, _ path: String, _ body: [String: Any]) throws -> [String: Any] {
            var call = request(api.appendingPathComponent(path), method: method, token: token)
            call.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let answer = try send(call, body: try JSONSerialization.data(withJSONObject: body))
            return (try? JSONSerialization.jsonObject(with: answer) as? [String: Any]) ?? [:]
        }

        // The file goes in parts: a request to the worker may carry at most 100 MB, and a call of
        // a few hours is more than that.
        let started = try json("POST", "uploads", [
            "fileName": "recording.\(audio.pathExtension.lowercased())", "startedAt": startedAt, "sourceId": job.id,
        ])
        guard let id = started["id"] as? String, let uploadID = started["uploadId"] as? String,
              let partBytes = started["partBytes"] as? Int, partBytes > 0 else {
            throw UploadError.retry("the server did not start the upload")
        }
        var query = URLComponents()
        query.queryItems = [URLQueryItem(name: "uploadId", value: uploadID)]
        func url(_ path: String) -> URL {
            var parts = URLComponents(url: api.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
            parts.percentEncodedQuery = query.percentEncodedQuery
            return parts.url!
        }
        do {
            let input: FileHandle
            do {
                input = try FileHandle(forReadingFrom: audio)
            } catch {
                throw UploadError.permanent("cannot read the audio: \(error.localizedDescription)")
            }
            defer { try? input.close() }
            var parts: [[String: Any]] = []
            while let chunk = try input.read(upToCount: partBytes), !chunk.isEmpty {
                let put = request(url("uploads/\(id)/parts/\(parts.count + 1)"), method: "PUT", token: token)
                let answer = try sendPart(put, body: chunk)
                guard let part = try? JSONSerialization.jsonObject(with: answer) as? [String: Any] else {
                    throw UploadError.retry("the server did not confirm part \(parts.count + 1)")
                }
                parts.append(part)
            }
            var call: [String: Any] = [
                "uploadId": uploadID, "parts": parts, "sourceId": job.id, "startedAt": startedAt,
                "durationSeconds": (seconds * 10).rounded() / 10, "app": job.app, "levels": levels,
            ]
            if let title = job.title { call["title"] = title }
            _ = try json("POST", "uploads/\(id)/complete", call)
        } catch {
            // Best effort: the server drops an unfinished upload after a week anyway.
            _ = try? send(request(url("uploads/\(id)"), method: "DELETE", token: token))
            throw error
        }
        return try json("POST", "recordings/\(id)/transcribe", [:])
    }

    /// One part of the file; a part that fails on the way is sent again before the upload gives up.
    private func sendPart(_ put: URLRequest, body: Data) throws -> Data {
        var attempt = 1
        while true {
            do {
                return try send(put, body: body)
            } catch let error as UploadError {
                if case .permanent = error { throw error }
                if attempt >= 3 { throw error }
                attempt += 1
                Thread.sleep(forTimeInterval: 3)
            }
        }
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

    private func send(_ request: URLRequest, body: Data? = nil) throws -> Data {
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
        let task = body.map { session.uploadTask(with: request, from: $0, completionHandler: handler) }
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
        return (try? send(request)) != nil
    }

    // MARK: Helpers

    /// A job for a recording file picked by hand (`--transcribe`). Its name says what the call was
    /// ("2026-12-07 22-34-52 +0100 Zoom - Weekly sync.m4a"), so it gets the id it was first sent
    /// with. A file with another name is a new recording that started when the file was created,
    /// on the clock of the zone the Mac is in now.
    static func job(for audio: URL) -> Job {
        let name = audio.deletingPathExtension().lastPathComponent
        if let parsed = Finalizer.parse(fileName: name) {
            return Job(id: SessionInfo.id(for: parsed.startedAt), audioPath: audio.path,
                       startedAt: parsed.startedAt, utcOffsetSeconds: parsed.utcOffsetSeconds,
                       app: parsed.app, title: parsed.title)
        }
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
        let slug = String(String.UnicodeScalarView(name.unicodeScalars.map { allowed.contains($0) ? $0 : "_" }))
        let values = try? audio.resourceValues(forKeys: [.creationDateKey, .contentModificationDateKey])
        let start = values?.creationDate ?? values?.contentModificationDate ?? Date()
        return Job(id: String(slug.prefix(128)), audioPath: audio.path, startedAt: start,
                   utcOffsetSeconds: SessionInfo.utcOffset(at: start), app: "File", title: name)
    }
}

/// Loudness of both channels per 100 ms, in dBFS (-100 = silence). The worker compares them to
/// find the voice on the microphone (left), because call apps never play your own voice back (right).
enum ChannelLevels {
    static let windowMs = 100

    /// The levels, and how long the recording is in seconds.
    static func measure(_ url: URL) throws -> (levels: [String: Any], seconds: Double) {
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
        return (["windowMs": windowMs, "mic": mic, "system": system], Double(file.length) / format.sampleRate)
    }

    private static func level(_ samples: UnsafePointer<Float>, count: Int) -> Int {
        var meanSquare: Float = 0
        vDSP_measqv(samples, 1, &meanSquare, vDSP_Length(count))
        guard meanSquare > 0 else { return -100 }
        return max(-100, Int((10 * log10(meanSquare)).rounded()))
    }
}
