import Foundation

/// Decides when to record. Starts a session as soon as a call app takes the microphone,
/// keeps it running while the call goes on, and hands finished sessions to the Finalizer.
///
/// The call is over when the call app has released the microphone and, unless it is a browser,
/// stopped playing audio (some apps release the microphone while you are muted), and neither
/// came back within the grace window. Must be used from the main thread.
final class CallRecorder {
    var onChange: (() -> Void)?

    private(set) var session: RecordingSession?
    /// When the call app released the microphone; nil while it holds it.
    private(set) var micReleasedAt: Date?
    /// After the mic release: the call app is still playing audio, so the call goes on.
    private(set) var callAppStillPlaying = false
    private(set) var savingCount = 0
    private(set) var lastError: String?
    private(set) var lastSavedURL: URL?

    /// After the mic release: the last moment the call was known to be on.
    private var lastCallActivity: Date?
    private var lastActivitySaved = Date.distantPast
    private var diskTimer: Timer?
    /// After a manual stop/discard (or a failed start) wait until the mic is free before auto-recording again.
    private var suppressUntilMicFree = false
    private let finalizeQueue = DispatchQueue(label: "dev.local.MeetingRecorder.finalize", qos: .utility)

    private var config: AppConfig { ConfigStore.shared.config }

    var pausedUntil: Date? {
        get {
            guard let date = UserDefaults.standard.object(forKey: "pausedUntil") as? Date, date > Date() else { return nil }
            return date
        }
        set { UserDefaults.standard.set(newValue, forKey: "pausedUntil") }
    }

    /// Seconds until the recording is saved, while waiting to see whether the call is over.
    var secondsUntilSave: Double? {
        guard micReleasedAt != nil, !callAppStillPlaying, let lastCallActivity else { return nil }
        return max(0, config.micReleaseGraceSeconds - Date().timeIntervalSince(lastCallActivity))
    }

    // MARK: Input from the microphone monitor

    func handle(_ activity: AudioActivity) {
        let calls = activity.micUsers.filter(\.isCall)
        if calls.isEmpty { suppressUntilMicFree = false }

        if let session {
            session.update(calls: calls)
            guard !session.manual else { return }
            if !calls.isEmpty {
                if micReleasedAt != nil { micReacquired() }
                return
            }
            let now = Date()
            if micReleasedAt == nil { micReleased(at: now) }
            trackCallAudio(session, playingApps: activity.playingApps, now: now)
            if let lastCallActivity, now.timeIntervalSince(lastCallActivity) >= config.micReleaseGraceSeconds {
                Log.info("The call app left the microphone and its audio alone for the grace period; the call is over")
                finish(discard: false)
            }
            return
        }

        guard let trigger = calls.first, pausedUntil == nil, !suppressUntilMicFree else { return }
        start(trigger: trigger, manual: false)
    }

    /// After the mic release: while a (non-browser) call app keeps playing audio, the call goes on.
    private func trackCallAudio(_ session: RecordingSession, playingApps: Set<String>, now: Date) {
        let browsers = config.browserBundleIDs
        let playing = session.callAppIDs.contains { id in
            playingApps.contains(id) && !MicMonitor.matches(id, browsers)
        }
        if playing {
            if !callAppStillPlaying {
                callAppStillPlaying = true
                session.note("\(session.displayName) is still playing audio; the call goes on (muted?)")
                onChange?()
            }
            lastCallActivity = now
            // Keep session.json current, so a crash does not trim away the rest of the call.
            if now.timeIntervalSince(lastActivitySaved) >= 10 {
                session.callStillActive(at: now)
                lastActivitySaved = now
            }
        } else if callAppStillPlaying {
            callAppStillPlaying = false
            if let lastCallActivity { session.callStillActive(at: lastCallActivity) }
            session.note("\(session.displayName) stopped playing audio")
            onChange?()
        }
    }

    // MARK: Commands

    func startManual() {
        guard session == nil else { return }
        start(trigger: nil, manual: true)
    }

    func stop() {
        guard let session else { return }
        suppressUntilMicFree = true
        session.markSavedByUser()
        finish(discard: false)
    }

    func discard() {
        guard session != nil else { return }
        suppressUntilMicFree = true
        finish(discard: true)
    }

    func pause(until date: Date) {
        pausedUntil = date
        Log.info("Auto-recording paused until \(date)")
        if let session, !session.manual { finish(discard: false) }
        onChange?()
    }

    func resume() {
        pausedUntil = nil
        Log.info("Auto-recording resumed")
        onChange?()
    }

    func clearError() {
        lastError = nil
        onChange?()
    }

    /// The Mac is going to sleep: close and save the current recording.
    func handleSleep() {
        guard session != nil else { return }
        Log.info("System is going to sleep; saving the current recording")
        finish(discard: false)
    }

    /// The app is quitting: close the tracks quickly; the next launch converts them.
    func shutdown() {
        diskTimer?.invalidate()
        if let session {
            session.stopAndWait(timeout: 3)
            Log.info("Quit during a recording; it will be saved on the next launch")
        }
        session = nil
    }

    /// Converts recordings interrupted by a crash, reboot or quit. Call before monitoring starts.
    func recoverLeftovers() {
        for dir in Finalizer.leftovers(root: config.recordingsURL) {
            Log.info("Recovering unfinished recording \(dir.lastPathComponent)")
            enqueueFinalize(dir: dir, recovered: true)
        }
    }

    // MARK: Session lifecycle

    private func start(trigger: MicUser?, manual: Bool) {
        let root = config.recordingsURL
        do {
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            if let freeGB = DiskSpace.availableGB(at: root), freeGB < config.minimumFreeDiskGB {
                suppressUntilMicFree = true
                fail(String(format: "Not recording: only %.1f GB free on disk", freeGB))
                return
            }
            let newSession = try RecordingSession(root: root, trigger: trigger, manual: manual)
            session = newSession
            resetCallEnd()
            lastError = nil
            newSession.start()
            startDiskTimer()
            Notifier.shared.post(title: manual ? "Recording started" : "Recording \(newSession.displayName)",
                                 body: "Microphone and system audio are being recorded.")
        } catch {
            suppressUntilMicFree = true
            fail("Could not start recording: \(error.localizedDescription)")
        }
        onChange?()
    }

    private func micReleased(at date: Date) {
        micReleasedAt = date
        lastCallActivity = date
        lastActivitySaved = date
        session?.micReleased(at: date)
        onChange?()
    }

    private func micReacquired() {
        resetCallEnd()
        session?.micReacquired()
        onChange?()
    }

    private func resetCallEnd() {
        micReleasedAt = nil
        lastCallActivity = nil
        callAppStillPlaying = false
    }

    private func finish(discard: Bool) {
        guard let session else { return }
        diskTimer?.invalidate()
        diskTimer = nil
        if micReleasedAt != nil, let lastCallActivity {
            session.callStillActive(at: lastCallActivity)
        }
        self.session = nil
        resetCallEnd()

        if discard {
            session.stop { dir in
                try? FileManager.default.removeItem(at: dir)
                Log.info("Recording discarded by the user")
            }
        } else {
            savingCount += 1
            session.stop { [weak self] dir in self?.runFinalize(dir: dir, recovered: false) }
        }
        onChange?()
    }

    private func enqueueFinalize(dir: URL, recovered: Bool) {
        savingCount += 1
        onChange?()
        runFinalize(dir: dir, recovered: recovered)
    }

    /// Expects `savingCount` to be incremented already.
    private func runFinalize(dir: URL, recovered: Bool) {
        let config = self.config
        finalizeQueue.async {
            let outcome = Finalizer.finalize(dir: dir, config: config, recovered: recovered)
            DispatchQueue.main.async {
                self.savingCount -= 1
                self.report(outcome)
                self.onChange?()
            }
        }
    }

    private func report(_ outcome: FinalizeOutcome) {
        switch outcome {
        case let .saved(url, info, seconds):
            lastSavedURL = url
            Log.info("Saved \(url.path) (\(Format.duration(seconds)))")
            Transcriber.shared.enqueue(audio: url, id: info.id)
            Notifier.shared.post(title: "Recording saved",
                                 body: "\(info.triggerApp ?? "Recording") · \(Format.duration(seconds))",
                                 fileURL: url)
        case let .discarded(reason):
            Log.info("Recording discarded: \(reason)")
        case let .failed(reason):
            fail("Could not save a recording: \(reason)")
            Notifier.shared.post(title: "Recording could not be saved", body: reason)
        }
    }

    private func startDiskTimer() {
        diskTimer?.invalidate()
        diskTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            guard let self, self.session != nil,
                  let freeGB = DiskSpace.availableGB(at: self.config.recordingsURL), freeGB < 0.5 else { return }
            self.fail(String(format: "Recording stopped: only %.1f GB free on disk", freeGB))
            self.suppressUntilMicFree = true
            self.finish(discard: false)
        }
    }

    private func fail(_ message: String) {
        lastError = message
        Log.error(message)
        onChange?()
    }
}

enum Format {
    static func duration(_ seconds: Double) -> String {
        let total = Int(seconds.rounded())
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }

    static func time(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateStyle = Calendar.current.isDateInToday(date) ? .none : .short
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }
}
