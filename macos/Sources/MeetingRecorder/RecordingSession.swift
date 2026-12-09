import CoreAudio
import Foundation

/// Persistent description of one recording session, kept next to its raw tracks as session.json.
/// It survives crashes, so an interrupted recording can be finished on the next launch.
///
/// A session is one continuous capture. It usually holds one call, but when you go from one call
/// straight into the next, the same session keeps running and holds both; each call is saved as a
/// recording of its own.
struct SessionInfo: Codable {
    struct Call: Codable {
        var startedAt: Date
        /// The Mac's clock when the call started, in seconds ahead of UTC. It is kept with the
        /// call because the recording may be saved or sent later, in another time zone.
        var utcOffsetSeconds: Int?
        /// The app the call is in ("Zoom").
        var app: String?
        /// The name of the call as the call app shows it (Zoom's meeting topic, a Meet tab's title).
        var title: String?
        /// Set when the next call of the session began: the last moment this call was known to be on.
        var endedAt: Date?
    }

    var id: String
    /// The start of the raw tracks: every time in the session is measured from here.
    var startedAt: Date
    var endedAt: Date?
    var manual: Bool
    /// In order; the last one is the call going on now.
    var calls: [Call]
    /// Set once the call app has released the microphone: the last moment the current call was
    /// known to be going on (the release itself, or later while the call app kept playing audio).
    /// The recording is trimmed a few seconds after it.
    var micReleasedAt: Date?
    /// The user chose Stop and Save: keep the recording even if it is shorter than the minimum.
    var savedByUser: Bool?

    static let fileName = "session.json"

    /// The id of a session, and of a recording, is when it started, in UTC: "20261207T213452Z".
    /// It does not depend on the time zone the Mac is in, then or later.
    static func id(for start: Date) -> String {
        idFormatter.string(from: start)
    }

    /// The start time carried in an id, or nil for an id of another form.
    static func startDate(fromID id: String) -> Date? {
        idFormatter.date(from: String(id.prefix(16)))
    }

    private static let idFormatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "yyyyMMdd'T'HHmmss'Z'"
        return formatter
    }()

    /// The Mac's clock at `date`, in seconds ahead of UTC, in the time zone the Mac is in now.
    static func utcOffset(at date: Date) -> Int {
        NSTimeZone.resetSystemTimeZone()  // the zone may have changed since the app started (travel)
        return TimeZone.current.secondsFromGMT(for: date)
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
    /// Main thread: a call of the session ended and the next one began (see `beginNextCall`).
    var onNextCall: (() -> Void)?

    /// The app of the current call ("Zoom"), for the menu and notifications.
    var displayName: String { locked { info.calls.last?.app } ?? (manual ? "Manual recording" : "Call") }
    /// The call's name, once found.
    var title: String? { locked { info.calls.last?.title } }
    /// The app that started the current call.
    var triggerBundleID: String? { locked { _triggerBundleID } }
    var micDeviceName: String? { locked { _micDeviceName } }
    var isCapturingSystemAudio: Bool { locked { _systemActive } }
    /// Bundle IDs of the call apps seen during the current call.
    var callAppIDs: Set<String> { locked { _callAppIDs } }
    /// The session as it is now, for saving a call that has ended while the session goes on.
    var snapshot: SessionInfo { locked { info } }

    private let micWriter: TrackWriter
    private let systemWriter: TrackWriter

    // Guarded by `lock`.
    private let lock = NSLock()
    private var info: SessionInfo
    private var stopped = false
    private var _triggerBundleID: String?
    private var _callAppIDs: Set<String> = []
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
    /// What tells the current call from another one in the same app (see `CallTitle.Reading.key`).
    private var callKey: String?
    /// The microphone came back to the same app after a pause. If the app then shows another call
    /// than before the pause, the pause was the border between two calls.
    private var pause: (endedAt: Date, resumedAt: Date, key: String, until: Date)?
    private var observers: [NSObjectProtocol] = []  // main thread

    /// After a pause of the microphone, how long to watch the call app for the name of another call.
    private static let nextCallWatchSeconds: TimeInterval = 45

    init(trigger: MicUser?, manual: Bool) throws {
        let startedAt = Date()
        var id = SessionInfo.id(for: startedAt)
        if FileManager.default.fileExists(atPath: Paths.sessions.appendingPathComponent(id).path) {
            id += "-\(UUID().uuidString.prefix(4))"
        }
        dir = Paths.sessions.appendingPathComponent(id, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        self.manual = manual
        self.startedAt = startedAt

        let t0 = mach_absolute_time()
        micWriter = try TrackWriter(name: "mic", url: dir.appendingPathComponent(Self.micTrackName), t0HostTime: t0)
        systemWriter = try TrackWriter(name: "system", url: dir.appendingPathComponent(Self.systemTrackName), t0HostTime: t0)

        info = SessionInfo(id: id, startedAt: startedAt, manual: manual,
                           calls: [.init(startedAt: startedAt, utcOffsetSeconds: SessionInfo.utcOffset(at: startedAt), app: trigger?.appName)])
        if let trigger {
            _triggerBundleID = trigger.preferredBundleID
            _callAppIDs = [trigger.preferredBundleID]
            pendingCalls = [trigger]
        }
        info.save(to: dir)
    }

    // MARK: Public API (main thread)

    func start() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AudioEvents.defaultOutputChanged, object: nil, queue: .main) { [weak self] _ in
            self?.note("default output device changed")
            self?.scheduleSystem(rebuild: true)
        })
        observers.append(center.addObserver(forName: AudioEvents.defaultInputChanged, object: nil, queue: .main) { [weak self] _ in
            self?.scheduleMic()
        })
        observers.append(center.addObserver(forName: AudioEvents.devicesChanged, object: nil, queue: .main) { [weak self] _ in
            self?.scheduleMic()
        })
        note(manual ? "manual recording started" : "recording started: \(displayName) is using the microphone")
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

    private func readTitle(bundleIDs: [String]) {
        guard !titleReading else { return }
        titleReading = true
        lastTitleCheck = Date()
        titleQueue.async {
            var seen: [String] = []
            var found: CallTitle.Reading?
            for id in bundleIDs where found == nil { found = CallTitle.read(bundleID: id, seen: &seen) }
            let trusted = CallTitle.isTrusted
            DispatchQueue.main.async {
                self.titleReading = false
                guard !self.isStopped else { return }
                if let pause = self.pause, Date() > pause.until { self.pause = nil }
                if let found {
                    if let pause = self.pause, CallTitle.isAnotherCall(found.key, than: pause.key) {
                        // The app shows another call than before the microphone paused: two calls.
                        self.beginNextCall(endedAt: pause.endedAt, startedAt: pause.resumedAt, trigger: nil, title: found.title)
                    } else if found.title != nil, found.title != self.title {
                        self.mutateInfo { $0.calls[$0.calls.count - 1].title = found.title }
                        self.note("call title: \(found.title ?? "")")
                    }
                    self.callKey = found.key
                } else if self.title == nil, !self.titleProblemNoted {
                    // Once per recording, so the log shows what the windows were called.
                    self.titleProblemNoted = true
                    self.note(trusted
                        ? "no call title found yet; windows: \(seen.isEmpty ? "none" : seen.joined(separator: " | "))"
                        : "call title not read: the Accessibility permission is off")
                }
            }
        }
    }

    func micReleased(at date: Date) {
        mutateInfo { $0.micReleasedAt = date }
        note("call app released the microphone")
        micQueue.async {
            self.micWanted = false
            self.reconcileMic()
        }
    }

    /// The same call app took the microphone back. `endedAt` is the last moment the call was known
    /// to be on before the pause. It is taken for the same call, unless the app soon shows the name
    /// of another one: then the pause becomes the border between two calls (see `readTitle`).
    func micReacquired(pausedAt endedAt: Date) {
        let now = Date()
        if let callKey {
            pause = (endedAt, now, callKey, now.addingTimeInterval(Self.nextCallWatchSeconds))
            lastTitleCheck = .distantPast  // look at the app's windows right away
        }
        mutateInfo { $0.micReleasedAt = nil }
        note("microphone in use again")
        micQueue.async {
            self.micWanted = true
            self.reconcileMic()
        }
    }

    /// The current call ended at `endedAt` and another one began at `startedAt`, in the same
    /// session: the raw tracks go on, and each call is saved as its own recording. `trigger` is the
    /// app of the new call when it is another app than before.
    func beginNextCall(endedAt: Date, startedAt: Date, trigger: MicUser?, title: String? = nil) {
        pause = nil
        if trigger != nil { callKey = nil }
        titleProblemNoted = false
        lastTitleCheck = .distantPast
        locked {
            let app = trigger?.appName ?? info.calls.last?.app
            info.calls[info.calls.count - 1].endedAt = endedAt
            info.calls.append(.init(startedAt: startedAt, utcOffsetSeconds: SessionInfo.utcOffset(at: startedAt), app: app, title: title))
            info.micReleasedAt = nil
            if let trigger {
                _triggerBundleID = trigger.preferredBundleID
                _callAppIDs = [trigger.preferredBundleID]
            }
        }
        scheduleSave()
        note("another call began\(title.map { ": \($0)" } ?? ""); the one before is saved on its own")
        micQueue.async {
            self.micWanted = true
            self.reconcileMic()
        }
        onNextCall?()
    }

    /// The call app no longer holds the microphone but is still playing audio, so the call goes on
    /// (some apps release the microphone while you are muted). Moves the end of the call forward.
    func callStillActive(at date: Date) {
        mutateInfo { $0.micReleasedAt = date }
    }

    /// The user chose Stop and Save: never discard this recording for being short.
    func markSavedByUser() {
        mutateInfo { $0.savedByUser = true }
        note("stopped and saved by the user")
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
            self.note("recording stopped")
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
            if mic != nil { note("microphone capture paused") }
            stopMic()
            return
        }
        // Switch devices immediately; retry the same device (failed or stalled) at most every 3 s.
        if desired == current || mic == nil, Date().timeIntervalSince(lastMicAttempt) < 3 { return }
        if desired == current {
            note(stalled ? "microphone capture stalled, restarting" : "microphone sample rate changed, restarting")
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
            note("microphone: \(capture.deviceName) (\(Int(capture.sampleRate)) Hz)")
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
            note("system audio capture \(reason) (\(Int(capture.sampleRate)) Hz)")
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
        let isNew = locked { _callAppIDs.insert(user.preferredBundleID).inserted }
        if isNew { note("\(user.appName) is using the microphone") }
    }

    private func mutateInfo(_ change: (inout SessionInfo) -> Void) {
        locked { change(&info) }
        scheduleSave()
    }

    /// What happens during a session goes to the log, under the session's id.
    func note(_ what: String) {
        Log.info("[session \(dir.lastPathComponent)] \(what)")
    }

    /// Writes the latest session.json in the background; saves never run concurrently.
    private func scheduleSave() {
        saveQueue.async {
            let snapshot = self.locked { self.info }
            snapshot.save(to: self.dir)
        }
    }
}
