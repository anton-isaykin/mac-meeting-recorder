import CoreAudio
import Foundation

enum CaptureError: Error, CustomStringConvertible {
    case noInputStreams(String)
    case unsupportedFormat(String)

    var description: String {
        switch self {
        case .noInputStreams(let name): return "\(name) has no input streams"
        case .unsupportedFormat(let name): return "\(name) does not deliver 32-bit float PCM"
        }
    }
}

/// Records the first input stream of one Core Audio device (a microphone, or the private
/// aggregate device wrapping the system-audio tap) through an IOProc, downmixes it to mono
/// and hands buffers plus their capture host time to `handler`.
final class DeviceCapture {
    typealias Handler = (_ samples: [Float], _ sampleRate: Double, _ hostTime: UInt64) -> Void

    let deviceID: AudioObjectID
    let deviceName: String
    let label: String
    private(set) var sampleRate: Double = 0

    private let handler: Handler
    private let queue: DispatchQueue
    private var procID: AudioDeviceIOProcID?

    private let lock = NSLock()
    private var startedUptime: UInt64 = 0
    private var lastCallbackUptime: UInt64 = 0
    private var lastSoundUptime: UInt64 = 0
    private var callbackCount = 0
    private var peak: Float = 0

    init(deviceID: AudioObjectID, label: String, handler: @escaping Handler) {
        self.deviceID = deviceID
        self.deviceName = CA.deviceName(deviceID)
        self.label = label
        self.handler = handler
        self.queue = DispatchQueue(label: "dev.local.MeetingRecorder.capture.\(label)", qos: .userInteractive)
    }

    deinit { stop() }

    func start() throws {
        guard let format = CA.inputFormat(deviceID) else { throw CaptureError.noInputStreams(deviceName) }
        guard format.mFormatID == kAudioFormatLinearPCM,
              format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              format.mBitsPerChannel == 32
        else { throw CaptureError.unsupportedFormat(deviceName) }
        sampleRate = format.mSampleRate
        let rate = format.mSampleRate

        var newProcID: AudioDeviceIOProcID?
        let status = AudioDeviceCreateIOProcIDWithBlock(&newProcID, deviceID, queue) { [weak self] _, inputData, inputTime, _, _ in
            self?.consume(inputData, inputTime, rate)
        }
        try caCheck(status, "Creating IOProc on \(deviceName)")
        guard let newProcID else { throw CoreAudioError(status: -1, operation: "Creating IOProc on \(deviceName)") }
        procID = newProcID

        lock.lock()
        startedUptime = DispatchTime.now().uptimeNanoseconds
        lock.unlock()

        let startStatus = AudioDeviceStart(deviceID, newProcID)
        if startStatus != noErr {
            AudioDeviceDestroyIOProcID(deviceID, newProcID)
            procID = nil
            throw CoreAudioError(status: startStatus, operation: "Starting \(deviceName)")
        }
        Log.info("[\(label)] capturing \(deviceName) at \(Int(rate)) Hz")
    }

    func stop() {
        guard let procID else { return }
        AudioDeviceStop(deviceID, procID)
        AudioDeviceDestroyIOProcID(deviceID, procID)
        self.procID = nil
        Log.info("[\(label)] stopped \(deviceName): \(summary)")
    }

    /// Seconds since the last delivered buffer (or since start if none arrived yet).
    var secondsSinceLastCallback: Double {
        lock.lock()
        let reference = max(lastCallbackUptime, startedUptime)
        lock.unlock()
        let now = DispatchTime.now().uptimeNanoseconds
        return now > reference ? Double(now - reference) / 1e9 : 0
    }

    /// Seconds since the last buffer that was not pure digital silence (or since start).
    var secondsSinceSound: Double {
        lock.lock()
        let reference = max(lastSoundUptime, startedUptime)
        lock.unlock()
        let now = DispatchTime.now().uptimeNanoseconds
        return now > reference ? Double(now - reference) / 1e9 : 0
    }

    /// True if a buffer with actual sound arrived within the last `seconds`.
    func heardSound(within seconds: Double) -> Bool {
        lock.lock()
        let last = lastSoundUptime
        lock.unlock()
        guard last > 0 else { return false }
        let now = DispatchTime.now().uptimeNanoseconds
        return now <= last || Double(now - last) / 1e9 < seconds
    }

    var summary: String {
        lock.lock()
        defer { lock.unlock() }
        let db = peak > 0 ? 20 * log10(peak) : -.infinity
        return "\(callbackCount) buffers, peak \(db.isFinite ? String(format: "%.1f dBFS", db) : "silence")"
    }

    private func consume(_ inputData: UnsafePointer<AudioBufferList>, _ inputTime: UnsafePointer<AudioTimeStamp>, _ rate: Double) {
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputData))
        guard buffers.count > 0, let data = buffers[0].mData else { return }
        let channels = Int(max(buffers[0].mNumberChannels, 1))
        let frames = Int(buffers[0].mDataByteSize) / (MemoryLayout<Float>.size * channels)
        guard frames > 0 else { return }

        let source = data.assumingMemoryBound(to: Float.self)
        var mono = [Float](repeating: 0, count: frames)
        var localPeak: Float = 0
        if channels == 1 {
            for i in 0..<frames {
                let s = source[i]
                mono[i] = s
                localPeak = max(localPeak, abs(s))
            }
        } else {
            let scale = 1 / Float(channels)
            for i in 0..<frames {
                var sum: Float = 0
                for c in 0..<channels { sum += source[i * channels + c] }
                let s = sum * scale
                mono[i] = s
                localPeak = max(localPeak, abs(s))
            }
        }

        let timestamp = inputTime.pointee
        let hostTime = timestamp.mFlags.contains(.hostTimeValid) ? timestamp.mHostTime : 0

        lock.lock()
        lastCallbackUptime = DispatchTime.now().uptimeNanoseconds
        if localPeak > 0 { lastSoundUptime = lastCallbackUptime }
        callbackCount += 1
        peak = max(peak, localPeak)
        lock.unlock()

        handler(mono, rate, hostTime)
    }
}
