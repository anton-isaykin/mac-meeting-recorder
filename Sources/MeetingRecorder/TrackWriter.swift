import AVFoundation
import CoreAudio

/// Writes one mono track as headerless 16-bit little-endian PCM at 48 kHz.
///
/// Headerless PCM is crash-proof: whatever reached the disk stays readable after a crash or
/// power loss. Every incoming buffer is placed on a timeline measured from the session start
/// (using the capture host time), so gaps — device switches, a released microphone, a silent
/// tap — become silence and the microphone and system tracks stay aligned with each other.
final class TrackWriter {
    static let sampleRate: Double = 48_000
    static let bytesPerFrame = 2

    let name: String
    let url: URL

    private let t0Seconds: Double
    private let queue: DispatchQueue
    private var handle: FileHandle?
    private var flushedFrames: Int64 = 0
    private var syncedFrames: Int64 = 0
    private var pending: [Int16] = []
    private var failed = false

    private var converter: AVAudioConverter?
    private var converterInputRate: Double = 0
    private let outputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: TrackWriter.sampleRate,
                                             channels: 1, interleaved: false)!
    /// Timing differences below this are ignored (resampler latency, buffer jitter).
    private let toleranceFrames = Int64(0.040 * TrackWriter.sampleRate)
    private let flushThreshold = Int(TrackWriter.sampleRate / 2)
    /// Written audio is forced onto the disk this often, so a power loss costs at most a few seconds.
    private let syncInterval = Int64(5 * TrackWriter.sampleRate)

    init(name: String, url: URL, t0HostTime: UInt64) throws {
        self.name = name
        self.url = url
        self.t0Seconds = CA.hostTimeToSeconds(t0HostTime)
        self.queue = DispatchQueue(label: "dev.local.MeetingRecorder.writer.\(name)", qos: .userInitiated)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        self.handle = try FileHandle(forWritingTo: url)
    }

    /// Thread-safe; called from capture queues.
    func append(_ samples: [Float], sampleRate: Double, hostTime: UInt64) {
        queue.async { self.process(samples, sampleRate: sampleRate, hostTime: hostTime) }
    }

    /// Writes everything still buffered and closes the file. Blocks until done.
    func finish() {
        queue.sync {
            flush()
            try? handle?.synchronize()
            try? handle?.close()
            handle = nil
        }
    }

    private var position: Int64 { flushedFrames + Int64(pending.count) }

    private func process(_ samples: [Float], sampleRate: Double, hostTime: UInt64) {
        guard handle != nil, !failed else { return }
        let audio = sampleRate == Self.sampleRate ? samples : resample(samples, from: sampleRate)
        guard !audio.isEmpty else { return }

        var skip = 0
        if hostTime != 0 {
            let offset = CA.hostTimeToSeconds(hostTime) - t0Seconds
            let expected = Int64((offset * Self.sampleRate).rounded())
            let drift = expected - position
            if drift > toleranceFrames {
                appendSilence(drift)              // a gap: fill it so the timeline stays true
            } else if drift < -toleranceFrames {
                skip = Int(min(-drift, Int64(audio.count)))  // overlap: drop what was already covered
            }
        }

        if skip < audio.count {
            pending.reserveCapacity(pending.count + audio.count - skip)
            for i in skip..<audio.count {
                let clamped = max(-1, min(1, audio[i]))
                pending.append(Int16(clamped * 32767))
            }
        }
        if pending.count >= flushThreshold {
            flush()
        }
    }

    private func appendSilence(_ frames: Int64) {
        flush()
        guard let handle else { return }
        let chunkFrames = Int64(Self.sampleRate)
        let zeros = Data(count: Int(chunkFrames) * Self.bytesPerFrame)
        var remaining = frames
        while remaining > 0, !failed {
            let n = min(remaining, chunkFrames)
            do {
                try handle.write(contentsOf: zeros.prefix(Int(n) * Self.bytesPerFrame))
                flushedFrames += n
            } catch {
                fail(error)
            }
            remaining -= n
        }
    }

    private func flush() {
        guard !pending.isEmpty, let handle, !failed else { return }
        let data = pending.withUnsafeBufferPointer { Data(buffer: $0) }
        do {
            try handle.write(contentsOf: data)
            flushedFrames += Int64(pending.count)
            if flushedFrames - syncedFrames >= syncInterval {
                try handle.synchronize()
                syncedFrames = flushedFrames
            }
        } catch {
            fail(error)
        }
        pending.removeAll(keepingCapacity: true)
    }

    private func fail(_ error: Error) {
        failed = true
        Log.error("[\(name)] writing \(url.lastPathComponent) failed: \(error)")
    }

    private func resample(_ samples: [Float], from rate: Double) -> [Float] {
        if converter == nil || converterInputRate != rate {
            guard let inputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate,
                                                  channels: 1, interleaved: false) else { return [] }
            converter = AVAudioConverter(from: inputFormat, to: outputFormat)
            converterInputRate = rate
        }
        guard let converter,
              let input = AVAudioPCMBuffer(pcmFormat: converter.inputFormat,
                                           frameCapacity: AVAudioFrameCount(samples.count))
        else { return [] }
        input.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            input.floatChannelData![0].update(from: source.baseAddress!, count: samples.count)
        }
        let capacity = AVAudioFrameCount(Double(samples.count) * Self.sampleRate / rate) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return [] }

        var supplied = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            if supplied {
                inputStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            inputStatus.pointee = .haveData
            return input
        }
        guard status != .error else {
            Log.error("[\(name)] resampling from \(Int(rate)) Hz failed: \(error?.localizedDescription ?? "unknown")")
            return []
        }
        return Array(UnsafeBufferPointer(start: output.floatChannelData![0], count: Int(output.frameLength)))
    }
}
