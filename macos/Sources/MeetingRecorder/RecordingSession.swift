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
    /// Set once the call app has released the microphone: the last moment the call was known to be
    /// going on (the release itself, or later while the call app kept playing audio). The recording
    /// is trimmed a few seconds after it.
    var micReleasedAt: Date?
    /// The user chose Stop and Save: keep the recording even if it is shorter than the minimum.
    var savedByUser: Bool?
    /// The name of the call as the call app shows it (Zoom's meeting topic, a Meet tab's title).
    var title: String?
    var events: [Event] = []

    static let fileName = "session.json"

    /// Session ids begin with the Mac's local time when the recording started: "20261207-223452-1A2B3C4D".
    static let idDateFormat = "yyyyMMdd-HHmmss"

    /// The start time carried in a session id, or nil for an id of another form.
    static func startDate(fromID id: String) -> Date? {
        guard id.count >= idDateFormat.count else { return nil }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = idDateFormat
        return formatter.date(from: String(id.prefix(idDateFormat.count)))
    }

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
    /// Bundle IDs of the call apps seen during this recording.
    var callAppIDs: Set<String> { locked { Set(info.bundleIDs) } }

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
    // The call's title is read from the call app's windows (Accessibility) every 10 s while the call
    // holds the microphone. Main thread; the reads run on `titleQueue`, as the other app may be slow.
    private let titleQueue = DispatchQueue(label: "dev.local.MeetingRecorder.session.title", qos: .utility)
    private var lastTitleCheck = Date.distantPast
    private var titleReading = false
    private var titleProblemNoted = false
    private var observers: [NSObjectProtocol] = []  // main thread

    init(root: URL, trigger: MicUser?, manual: Bool) throws {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = SessionInfo.idDateFormat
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
        if !calls.isEmpty, Date().timeIntervalSince(lastTitleCheck) >= 10 {
            var ids: [String] = []
            for id in calls.map(\.preferredBundleID) where !ids.contains(id) { ids.append(id) }
            readTitle(bundleIDs: ids)
        }
    }

    /// The call's name, once found.
    var title: String? { locked { info.title } }

    private func readTitle(bundleIDs: [String]) {
        guard !titleReading else { return }
        titleReading = true
        lastTitleCheck = Date()
        titleQueue.async {
            var seen: [String] = []
            var found: String?
            for id in bundleIDs where found == nil { found = CallTitle.read(bundleID: id, seen: &seen) }
            let trusted = CallTitle.isTrusted
            DispatchQueue.main.async {
                self.titleReading = false
                guard !self.isStopped else { return }
                if let found {
                    if found != self.title {
                        self.mutateInfo { $0.title = found }
                        self.addEvent("call title: \(found)")
                    }
                } else if self.title == nil, !self.titleProblemNoted {
                    // Once per recording, so the log shows what the windows were called.
                    self.titleProblemNoted = true
                    self.addEvent(trusted
                        ? "no call title found yet; windows: \(seen.isEmpty ? "none" : seen.joined(separator: " | "))"
                        : "call title not read: the Accessibility permission is off")
                }
            }
        }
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

    /// The call app no longer holds the microphone but is still playing audio, so the call goes on
    /// (some apps release the microphone while you are muted). Moves the end of the call forward.
    func callStillActive(at date: Date) {
        mutateInfo { $0.micReleasedAt = date }
    }

    func note(_ event: String) {
        addEvent(event)
    }

    /// The user chose Stop and Save: never discard this recording for being short.
    func markSavedByUser() {
        mutateInfo { $0.savedByUser = true }
        addEvent("stopped and saved by the user")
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
        // A recording you started by hand uses the default microphone when no call app has one.
        // An automatic recording never holds a microphone on its own: no call app, no microphone.
        guard !calls.isEmpty else { return manual ? CA.defaultInputDevice() : nil }
        // Prefer the device the call app records from; the trigger app first.
        let trigger = triggerBundleID
        let ordered = calls.filter { $0.preferredBundleID == trigger } + calls.filter { $0.preferredBundleID != trigger }
        for user in ordered {
            for device in user.inputDevices {
                if let usable = CA.usableInputDevice(device) { return usable }
            }
        }
        // The call app records through a device we cannot see (e.g. its private voice-processing device).
        return CA.fallbackInputDevice()
    }

    private func reconcileMic() {
        guard !isStopped else { return }
        let desired = desiredMicDevice()
        let current = mic?.deviceID
        let stalled = (mic?.secondsSinceLastCallback ?? 0) > 3
        // A device that changes its sample rate mid-capture would be resampled with the wrong rate.
        let rateChanged = mic.map { capture in
            CA.inputSampleRate(capture.deviceID).map { $0 != capture.sampleRate } ?? false
        } ?? false

        if desired == current && !stalled && !rateChanged { return }
        guard let desired else {
            if mic != nil { addEvent("microphone capture paused") }
            stopMic()
            return
        }
        // Switch devices immediately; retry the same device (failed or stalled) at most every 3 s.
        if desired == current || mic == nil, Date().timeIntervalSince(lastMicAttempt) < 3 { return }
        if desired == current {
            addEvent(stalled ? "microphone capture stalled, restarting" : "microphone sample rate changed, restarting")
        }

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
            if sinceLastAttempt < 1 {
                // Output devices often change twice in a row: retry instead of dropping the request.
                systemQueue.asyncAfter(deadline: .now() + (1 - sinceLastAttempt)) { [weak self] in
                    self?.scheduleSystem(rebuild: true)
                }
                return
            }
            reason = system == nil ? "started" : "restarted after an output device change"
        } else if let system {
            if system.secondsSinceLastCallback > 10 {
                guard sinceLastAttempt >= 30 else { return }
                reason = "restarted: no audio buffers for \(Int(system.secondsSinceLastCallback)) s"
            } else if let rate = CA.inputSampleRate(system.deviceID), rate != system.sampleRate {
                guard sinceLastAttempt >= 1 else { return }
                reason = "restarted: sample rate changed to \(Int(rate)) Hz"
            } else {
                // Safety net: buffers keep coming but contain pure digital silence although another
                // app has audio output running. Recreate the tap, backing off while it stays silent:
                // an open output stream does not mean sound (the other side of a call may be quiet).
                let silent = system.secondsSinceSound
                if system.heardSound(within: 2) { silenceRestartDelay = 20 }
                guard silent > 8, sinceLastAttempt >= silenceRestartDelay else { return }
                let playing = appsPlayingAudio()
                guard !playing.isEmpty else { return }
                silenceRestartDelay = min(silenceRestartDelay * 2, 300)
                reason = "restarted: silent for \(Int(silent)) s while \(playing.joined(separator: ", ")) \(playing.count == 1 ? "has" : "have") audio output open"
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

    /// Names of other apps whose audio output is running right now (not necessarily making sound).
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
