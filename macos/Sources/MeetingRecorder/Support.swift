import AppKit
import CoreAudio

enum DiskSpace {
    static func availableGB(at url: URL) -> Double? {
        guard let values = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
              let bytes = values.volumeAvailableCapacityForImportantUsage
        else { return nil }
        return Double(bytes) / 1_000_000_000
    }
}

/// Guarantees a single running instance with an exclusive lock on a file.
enum SingleInstance {
    private static var descriptor: Int32 = -1

    static func acquire() -> Bool {
        try? FileManager.default.createDirectory(at: Paths.appSupport, withIntermediateDirectories: true)
        descriptor = open(Paths.lockFile.path, O_CREAT | O_RDWR, 0o644)
        guard descriptor >= 0 else { return true }
        return flock(descriptor, LOCK_EX | LOCK_NB) == 0
    }
}

/// If the main thread stops responding, abort so launchd restarts the app
/// (a hung recorder is worse than a restarted one: unfinished audio is recovered on launch).
final class MainThreadWatchdog {
    private let lock = NSLock()
    private var lastBeat = DispatchTime.now().uptimeNanoseconds
    private var beatTimer: Timer?
    private var checkTimer: DispatchSourceTimer?

    func start(timeout: Double = 90) {
        let timer = Timer(timeInterval: 5, repeats: true) { [weak self] _ in self?.beat() }
        RunLoop.main.add(timer, forMode: .common)
        beatTimer = timer

        let check = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "dev.local.MeetingRecorder.watchdog"))
        check.schedule(deadline: .now() + 15, repeating: 15)
        check.setEventHandler { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let last = self.lastBeat
            self.lock.unlock()
            // Uptime does not advance during sleep, so waking up does not look like a hang.
            let now = DispatchTime.now().uptimeNanoseconds
            let stalled = now > last ? Double(now - last) / 1e9 : 0
            if stalled > timeout {
                Log.error("Main thread unresponsive for \(Int(stalled)) s; aborting so launchd restarts the app")
                Log.flush()
                abort()
            }
        }
        check.resume()
        checkTimer = check
    }

    private func beat() {
        lock.lock()
        lastBeat = DispatchTime.now().uptimeNanoseconds
        lock.unlock()
    }
}

/// Re-posts Core Audio device changes as NotificationCenter notifications on the main queue.
final class AudioEvents {
    static let shared = AudioEvents()
    static let defaultInputChanged = Notification.Name("MeetingRecorder.defaultInputChanged")
    static let defaultOutputChanged = Notification.Name("MeetingRecorder.defaultOutputChanged")
    static let devicesChanged = Notification.Name("MeetingRecorder.devicesChanged")

    private var blocks: [AudioObjectPropertyListenerBlock] = []

    func start() {
        guard blocks.isEmpty else { return }
        listen(kAudioHardwarePropertyDefaultInputDevice, post: Self.defaultInputChanged)
        listen(kAudioHardwarePropertyDefaultOutputDevice, post: Self.defaultOutputChanged)
        listen(kAudioHardwarePropertyDevices, post: Self.devicesChanged)
    }

    private func listen(_ selector: AudioObjectPropertySelector, post name: Notification.Name) {
        var address = CA.address(selector)
        let block: AudioObjectPropertyListenerBlock = { _, _ in
            NotificationCenter.default.post(name: name, object: nil)
        }
        let status = AudioObjectAddPropertyListenerBlock(CA.system, &address, DispatchQueue.main, block)
        if status != noErr {
            Log.warn("Could not observe \(name.rawValue): \(fourCharCode(status))")
        }
        blocks.append(block)
    }
}

/// Lets scripts control the running app: `MeetingRecorder --command start|stop|discard|pause|resume`.
final class CommandChannel {
    static let name = Notification.Name("dev.local.MeetingRecorder.command")
    private var observer: NSObjectProtocol?

    init(handler: @escaping (String) -> Void) {
        observer = DistributedNotificationCenter.default().addObserver(forName: Self.name, object: nil, queue: .main) { note in
            guard let command = note.object as? String else { return }
            Log.info("Received command: \(command)")
            handler(command)
        }
    }

    static func send(_ command: String) {
        DistributedNotificationCenter.default().postNotificationName(name, object: command, userInfo: nil,
                                                                     deliverImmediately: true)
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
    }
}
