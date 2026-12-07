import CoreAudio
import Foundation

/// Persistent description of one recording, kept next to its raw tracks as session.json.
/// It survives crashes, so an interrupted recording can be finished on the next launch.
struct SessionInfo: Codable {
    struct Event: Codable {
        /// Seconds since the recording started.
        var at: Double
        var what: String
    }

    var id: String
    var startedAt: Date
    var endedAt: Date?
    var manual: Bool
    var triggerApp: String?
    var triggerBundleID: String?
    var apps: [String] = []
    var bundleIDs: [String] = []
    var micDevices: [String] = []
    /// Set while the call app has released the microphone; used to trim the tail.
    var micReleasedAt: Date?
    var events: [Event] = []

    static let fileName = "session.json"

    func save(to dir: URL) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        do {
            try encoder.encode(self).write(to: dir.appendingPathComponent(Self.fileName), options: .atomic)
        } catch {
            Log.error("Could not save \(Self.fileName) in \(dir.lastPathComponent): \(error)")
        }
    }

    static func load(from dir: URL) -> SessionInfo? {
        guard let data = try? Data(contentsOf: dir.appendingPathComponent(fileName)) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(SessionInfo.self, from: data)
    }
}

/// One recording in progress: microphone + system audio written to two aligned raw tracks.
///
/// The microphone follows the call: it records from the device the call app uses, switches
/// when the app switches (or a headset disconnects), and is released whenever the call app
/// releases the microphone, so this app never holds the mic longer than the call does.
///
/// Threading: the public API is called from the main thread. Device work runs on two serial
/// queues (one for the microphone, one for system audio) because Core Audio calls can block
/// for a long time — e.g. while macOS waits for the user to answer a permission prompt — and
/// one side must never hold up the other or the UI.
final class RecordingSession {
    static let micTrackName = "mic.pcm"
    static let systemTrackName = "system.pcm"

    let dir: URL
    let manual: Bool
    let startedAt: Date
    let displayName: String
    let triggerBundleID: String?

    var micDeviceName: String? { locked { _micDeviceName } }
    var isCapturingSystemAudio: Bool { locked { _systemActive } }

    private let micWriter: TrackWriter
    private let systemWriter: TrackWriter

    // Guarded by `lock`.
    private let lock = NSLock()
    private var info: SessionInfo
    private var stopped = false
    private var _micDeviceName: String?
    private var _systemActive = false
    private var pendingCalls: [MicUser] = []
    private var micReconcileQueued = false
    private var systemReconcileQueued = false
    private var systemRebuildRequested = false

    // Owned by `micQueue`.
    private let micQueue = DispatchQueue(label: "dev.local.MeetingRecorder.session.mic", qos: .userInitiated)
    private var mic: DeviceCapture?
    private var calls: [MicUser] = []
    private var micWanted = true
    private var lastMicAttempt = Date.distantPast

    // Owned by `systemQueue`.
    private let systemQueue = DispatchQueue(label: "dev.local.MeetingRecorder.session.system", qos: .userInitiated)
    private var system: DeviceCapture?
    private var tap: SystemAudioTap?
    private var lastSystemAttempt = Date.distantPast
    private var silenceRestartDelay: TimeInterval = 20

    private let saveQueue = DispatchQueue(label: "dev.local.MeetingRecorder.session.save", qos: .utility)
    private var observers: [NSObjectProtocol] = []  // main thread

    init(root: URL, trigger: MicUser?, manual: Bool) throws {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        let startedAt = Date()
        let id = "\(formatter.string(from: startedAt))-\(UUID().uuidString.prefix(8))"

        dir = Paths.inProgress(root: root).appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.manual = manual
        self.startedAt = startedAt
        displayName = trigger?.appName ?? (manual ? "Manual recording" : "Call")
        triggerBundleID = trigger?.preferredBundleID

        let t0 = mach_absolute_time()
        micWriter = try TrackWriter(name: "mic", url: dir.appendingPathComponent(Self.micTrackName), t0HostTime: t0)
        systemWriter = try TrackWriter(name: "system", url: dir.appendingPathComponent(Self.systemTrackName), t0HostTime: t0)

        info = SessionInfo(id: id, startedAt: startedAt, manual: manual,
                           triggerApp: trigger?.appName, triggerBundleID: trigger?.preferredBundleID)
        if let trigger {
            info.apps = [trigger.appName]
            info.bundleIDs = [trigger.preferredBundleID]
            pendingCalls = [trigger]
        }
        info.save(to: dir)
    }

    // MARK: Public API (main thread)

    func start() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AudioEvents.defaultOutputChanged, object: nil, queue: .main) { [weak self] _ in
            self?.addEvent("default output device changed")
            self?.scheduleSystem(rebuild: true)
        })
        observers.append(center.addObserver(forName: AudioEvents.defaultInputChanged, object: nil, queue: .main) { [weak self] _ in
            self?.scheduleMic()
        })
        observers.append(center.addObserver(forName: AudioEvents.devicesChanged, object: nil, queue: .main) { [weak self] _ in
            self?.scheduleMic()
        })
        addEvent(manual ? "manual recording started" : "recording started: \(displayName) is using the microphone")
        scheduleSystem(rebuild: true)
        scheduleMic()
    }

    /// Called about once a second with the processes that currently count as a call.
    func update(calls: [MicUser]) {
        guard !isStopped else { return }
        calls.forEach(noteApp)
        locked { pendingCalls = calls }
        scheduleMic()
        scheduleSystem(rebuild: false)
    }

    func micReleased(at date: Date) {
        mutateInfo { $0.micReleasedAt = date }
        addEvent("call app released the microphone")
        micQueue.async {
            self.micWanted = false
            self.reconcileMic()
        }
    }

    func micReacquired() {
        mutateInfo { $0.micReleasedAt = nil }
        addEvent("microphone in use again")
        micQueue.async {
            self.micWanted = true
            self.reconcileMic()
        }
    }

    /// Stops capturing and closes both tracks, then calls `completion` on the main thread
    /// with the directory holding the raw recording.
    func stop(completion: @escaping (URL) -> Void) {
        removeObservers()
        stopInternal { [dir] in
            DispatchQueue.main.async { completion(dir) }
        }
    }

    /// Used when quitting: waits at most `timeout` (the raw tracks are crash-safe anyway).
    func stopAndWait(timeout: TimeInterval) {
        removeObservers()
        let done = DispatchSemaphore(value: 0)
        stopInternal { done.signal() }
        if done.wait(timeout: .now() + timeout) == .timedOut {
            Log.warn("Tracks were not closed within \(Int(timeout)) s; they will be recovered on the next launch")
        }
    }

    // MARK: Stopping

    private func stopInternal(onClosed: @escaping () -> Void) {
        let alreadyStopped: Bool = locked {
            defer { stopped = true }
            return stopped
        }
        guard !alreadyStopped else {
            onClosed()
            return
        }
        let group = DispatchGroup()
        group.enter()
        micQueue.async { self.stopMic(); group.leave() }
        group.enter()
        systemQueue.async { self.stopSystem(); group.leave() }
        DispatchQueue.global(qos: .userInitiated).async {
            if group.wait(timeout: .now() + 10) == .timedOut {
                Log.warn("Audio devices did not stop within 10 s; closing the tracks anyway")
            }
            self.micWriter.finish()
            self.systemWriter.finish()
            self.mutateInfo { $0.endedAt = Date() }
            self.addEvent("recording stopped")
            self.saveQueue.sync { self.locked { self.info }.save(to: self.dir) }
            onClosed()
        }
    }

    private func removeObservers() {
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        observers.removeAll()
    }

    // MARK: Microphone (micQueue)

    private func scheduleMic() {
        let shouldQueue: Bool = locked {
            guard !micReconcileQueued else { return false }
            micReconcileQueued = true
            return true
        }
        guard shouldQueue else { return }
        micQueue.async {
            self.calls = self.locked {
                self.micReconcileQueued = false
                return self.pendingCalls
            }
            self.reconcileMic()
        }
    }

    private func desiredMicDevice() -> AudioObjectID? {
        guard micWanted else { return nil }
        // Prefer the device the call app records from; the trigger app first.
        let trigger = triggerBundleID
        let ordered = calls.filter { $0.preferredBundleID == trigger } + calls.filter { $0.preferredBundleID != trigger }
        for user in ordered {
            for device in user.inputDevices {
                if let usable = CA.usableInputDevice(device) { return usable }
            }
        }
        return CA.defaultInputDevice()
    }

    private func reconcileMic() {
        guard !isStopped else { return }
        let desired = desiredMicDevice()
        let current = mic?.deviceID
        let stalled = (mic?.secondsSinceLastCallback ?? 0) > 3

        if desired == current && !stalled { return }
        guard let desired else {
            if mic != nil { addEvent("microphone capture paused") }
            stopMic()
            return
        }
        // Switch devices immediately; retry the same device (failed or stalled) at most every 3 s.
        if desired == current || mic == nil, Date().timeIntervalSince(lastMicAttempt) < 3 { return }
        if stalled { addEvent("microphone capture stalled, restarting") }

        stopMic()
        lastMicAttempt = Date()
        let capture = DeviceCapture(deviceID: desired, label: "mic") { [micWriter] samples, rate, hostTime in
            micWriter.append(samples, sampleRate: rate, hostTime: hostTime)
        }
        do {
            try capture.start()
            if isStopped {
                capture.stop()
                return
            }
            mic = capture
            locked { _micDeviceName = capture.deviceName }
            mutateInfo { info in
                if !info.micDevices.contains(capture.deviceName) { info.micDevices.append(capture.deviceName) }
            }
            addEvent("microphone: \(capture.deviceName) (\(Int(capture.sampleRate)) Hz)")
        } catch {
            Log.error("Could not record from \(CA.deviceName(desired)): \(error)")
        }
    }

    private func stopMic() {
        mic?.stop()
        mic = nil
        locked { _micDeviceName = nil }
    }

    // MARK: System audio (systemQueue)

    private func scheduleSystem(rebuild: Bool) {
        let shouldQueue: Bool = locked {
            if rebuild { systemRebuildRequested = true }
            guard !systemReconcileQueued else { return false }
            systemReconcileQueued = true
            return true
        }
        guard shouldQueue else { return }
        systemQueue.async {
            let rebuild: Bool = self.locked {
                self.systemReconcileQueued = false
                defer { self.systemRebuildRequested = false }
                return self.systemRebuildRequested
            }
            self.reconcileSystem(rebuild: rebuild)
        }
    }

    private func reconcileSystem(rebuild: Bool) {
        guard !isStopped else { return }
        let sinceLastAttempt = Date().timeIntervalSince(lastSystemAttempt)
        let reason: String

        if rebuild {
            guard sinceLastAttempt >= 1 else { return }
            reason = system == nil ? "started" : "restarted after an output device change"
        } else if let system {
            if system.secondsSinceLastCallback > 10 {
                guard sinceLastAttempt >= 30 else { return }
                reason = "restarted: no audio buffers for \(Int(system.secondsSinceLastCallback)) s"
            } else {
                // Safety net: buffers keep coming but contain pure digital silence although
                // another app is playing audio. Recreate the tap, backing off while it stays silent
                // (the other side of a call may simply be quiet).
                let silent = system.secondsSinceSound
                if system.heardSound(within: 2) { silenceRestartDelay = 20 }
                guard silent > 8, sinceLastAttempt >= silenceRestartDelay else { return }
                let playing = appsPlayingAudio()
                guard !playing.isEmpty else { return }
                silenceRestartDelay = min(silenceRestartDelay * 2, 300)
                reason = "restarted: silent for \(Int(silent)) s while \(playing.joined(separator: ", ")) \(playing.count == 1 ? "is" : "are") playing"
            }
        } else {
            guard sinceLastAttempt >= 5 else { return }
            reason = "started"
        }
        lastSystemAttempt = Date()

        stopSystem()
        let newTap = SystemAudioTap()
        do {
            let device = try newTap.create()
            let capture = DeviceCapture(deviceID: device, label: "system") { [systemWriter] samples, rate, hostTime in
                systemWriter.append(samples, sampleRate: rate, hostTime: hostTime)
            }
            try capture.start()
            if isStopped {
                capture.stop()
                newTap.destroy()
                return
            }
            tap = newTap
            system = capture
            locked { _systemActive = true }
            addEvent("system audio capture \(reason) (\(Int(capture.sampleRate)) Hz)")
        } catch {
            newTap.destroy()
            Log.error("Could not capture system audio: \(error)")
        }
    }

    /// Names of other apps whose audio output is running right now.
    private func appsPlayingAudio() -> [String] {
        let ownPID = getpid()
        var names: [String] = []
        for object in CA.processObjects() {
            let output = (try? CA.read(object, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0))) ?? 0
            guard output != 0 else { continue }
            let pid = (try? CA.read(object, kAudioProcessPropertyPID, initial: pid_t(0))) ?? 0
            guard pid != ownPID else { continue }
            let bundleID = CA.readString(object, kAudioProcessPropertyBundleID) ?? ""
            let name = AppResolver.owningApp(pid: pid, bundleID: bundleID).name
            if !names.contains(name) { names.append(name) }
        }
        return names
    }

    private func stopSystem() {
        system?.stop()
        system = nil
        tap?.destroy()
        tap = nil
        locked { _systemActive = false }
    }

    // MARK: Bookkeeping (any thread)

    private var isStopped: Bool { locked { stopped } }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    private func noteApp(_ user: MicUser) {
        let isNew: Bool = locked {
            var changed = false
            if !info.apps.contains(user.appName) {
                info.apps.append(user.appName)
                changed = true
            }
            if !info.bundleIDs.contains(user.preferredBundleID) {
                info.bundleIDs.append(user.preferredBundleID)
                changed = true
            }
            return changed
        }
        if isNew { addEvent("\(user.appName) is using the microphone") }
    }

    private func mutateInfo(_ change: (inout SessionInfo) -> Void) {
        locked { change(&info) }
        scheduleSave()
    }

    private func addEvent(_ what: String) {
        let id: String = locked {
            let at = (Date().timeIntervalSince(info.startedAt) * 10).rounded() / 10
            info.events.append(.init(at: at, what: what))
            return info.id
        }
        scheduleSave()
        Log.info("[session \(id)] \(what)")
    }

    /// Writes the latest session.json in the background; saves never run concurrently.
    private func scheduleSave() {
        saveQueue.async {
            let snapshot = self.locked { self.info }
            snapshot.save(to: self.dir)
        }
    }
}
