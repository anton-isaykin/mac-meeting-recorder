import Foundation

/// Decides when to record. Starts a session as soon as a call app takes the microphone,
/// keeps it running through short mic releases (the grace window), and hands finished
/// sessions to the Finalizer. Must be used from the main thread.
final class CallRecorder {
    var onChange: (() -> Void)?

    private(set) var session: RecordingSession?
    /// When the call app released the microphone; nil while it holds it.
    private(set) var micReleasedAt: Date?
    private(set) var savingCount = 0
    private(set) var lastError: String?
    private(set) var lastSavedURL: URL?

    private var graceTimer: Timer?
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

    // MARK: Input from the microphone monitor

    func handle(_ users: [MicUser]) {
        let calls = users.filter(\.isCall)
        if calls.isEmpty { suppressUntilMicFree = false }

        if let session {
            session.update(calls: calls)
            guard !session.manual else { return }
            if calls.isEmpty {
                if micReleasedAt == nil { micReleased() }
            } else if micReleasedAt != nil {
                micReacquired()
            }
            return
        }

        guard let trigger = calls.first, pausedUntil == nil, !suppressUntilMicFree else { return }
        start(trigger: trigger, manual: false)
    }

    // MARK: Commands

    func startManual() {
        guard session == nil else { return }
        start(trigger: nil, manual: true)
    }

    func stop() {
        guard session != nil else { return }
        suppressUntilMicFree = true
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
        graceTimer?.invalidate()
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
            micReleasedAt = nil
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

    private func micReleased() {
        let now = Date()
        micReleasedAt = now
        session?.micReleased(at: now)
        graceTimer?.invalidate()
        graceTimer = Timer.scheduledTimer(withTimeInterval: config.micReleaseGraceSeconds, repeats: false) { [weak self] _ in
            Log.info("Microphone stayed free for the grace period; the call is over")
            self?.finish(discard: false)
        }
        onChange?()
    }

    private func micReacquired() {
        micReleasedAt = nil
        graceTimer?.invalidate()
        graceTimer = nil
        session?.micReacquired()
        onChange?()
    }

    private func finish(discard: Bool) {
        guard let session else { return }
        graceTimer?.invalidate()
        graceTimer = nil
        diskTimer?.invalidate()
        diskTimer = nil
        self.session = nil
        micReleasedAt = nil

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
