import AppKit
import ServiceManagement

/// Menu bar UI and app wiring.
final class AppController: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private let menu = NSMenu()
    private var statusLine: NSMenuItem?

    private let recorder = CallRecorder()
    private let monitor = MicMonitor()
    private let watchdog = MainThreadWatchdog()
    private var commands: CommandChannel?
    private var tickTimer: Timer?
    private var tickCount = 0
    private var signalSources: [DispatchSourceSignal] = []
    private var micUsers: [MicUser] = []
    private var iconState: StatusIcon.State?
    /// Permission states are refreshed in the background: the system-audio check is an IPC call.
    private var micPermission = PermissionState.unknown
    private var systemAudioPermission = PermissionState.unknown
    private var accessibilityPermission = PermissionState.unknown
    private let permissionQueue = DispatchQueue(label: "dev.local.MeetingRecorder.permissions", qos: .utility)

    // MARK: Lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        Log.info("MeetingRecorder \(AppInfo.version) started (pid \(getpid()), via launchd: \(LaunchAgent.isLaunchedByLaunchd))")
        ConfigStore.shared.load()

        createStatusItem()

        Notifier.shared.setup()
        Permissions.requestMissing()
        AudioEvents.shared.start()

        recorder.onChange = { [weak self] in self?.refresh() }
        recorder.recoverLeftovers()
        monitor.onUpdate = { [weak self] activity in
            self?.logMicUsersIfChanged(activity.micUsers)
            self?.micUsers = activity.micUsers
            self?.recorder.handle(activity)
        }
        monitor.start()

        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.willSleepNotification,
                                                          object: nil, queue: .main) { [weak self] _ in
            self?.recorder.handleSleep()
        }
        installSignalHandlers()
        watchdog.start()
        commands = CommandChannel { [weak self] command in self?.perform(command) }
        Transcriber.shared.start()

        let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.tick() }
        RunLoop.main.add(timer, forMode: .common)
        tickTimer = timer
        refresh()
    }

    /// New status items are inserted at the left end of the menu bar; on a MacBook with many
    /// items that spot is hidden behind the notch. Unless the user has moved the icon already,
    /// place it at the right, next to the system items (the position is points from the right edge).
    private func createStatusItem() {
        let autosaveName = "MeetingRecorder"
        let positionKey = "NSStatusItem Preferred Position \(autosaveName)"
        if UserDefaults.standard.object(forKey: positionKey) == nil {
            UserDefaults.standard.set(300, forKey: positionKey)
        }
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.autosaveName = autosaveName
        statusItem.isVisible = true
        statusItem.button?.imagePosition = .imageOnly
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu

        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.logStatusItemPlacement() }
    }

    private func logStatusItemPlacement() {
        guard let window = statusItem.button?.window else {
            Log.warn("Menu bar icon has no window")
            return
        }
        let visible = window.occlusionState.contains(.visible)
        let screenWidth = window.screen?.frame.width ?? 0
        Log.info(String(format: "Menu bar icon at x=%.0f of %.0f, %@", window.frame.minX, screenWidth,
                        visible ? "visible" : "HIDDEN (menu bar is full or the item is behind the notch; ⌘-drag icons to make room)"))
    }

    private var lastMicUsersDescription = ""

    private func logMicUsersIfChanged(_ users: [MicUser]) {
        let description = users.isEmpty ? "none" : users.map { user in
            "\(user.appName) [\(user.bundleID.isEmpty ? "pid \(user.pid)" : user.bundleID)] " +
                (user.isCall ? "→ call" : "→ ignored (\(user.reason))")
        }.joined(separator: ", ")
        guard description != lastMicUsersDescription else { return }
        lastMicUsersDescription = description
        Log.info("Microphone users: \(description)")
    }

    func applicationWillTerminate(_ notification: Notification) {
        recorder.shutdown()
        Log.info("MeetingRecorder quit")
        Log.flush()
    }

    private func installSignalHandlers() {
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler { [weak self] in
                Log.info("Received signal \(sig); shutting down")
                self?.recorder.shutdown()
                Log.flush()
                exit(0)
            }
            source.resume()
            signalSources.append(source)
        }
    }

    private func perform(_ command: String) {
        switch command {
        case "start": recorder.startManual()
        case "stop": recorder.stop()
        case "discard": recorder.discard()
        case "pause": recorder.pause(until: Date().addingTimeInterval(3600))
        case "resume": recorder.resume()
        default: Log.warn("Unknown command: \(command)")
        }
    }

    private func tick() {
        tickCount += 1
        if tickCount % 5 == 1 {
            ConfigStore.shared.reloadIfChanged()
            refreshPermissions()
        }
        refresh()
    }

    private func refreshPermissions() {
        permissionQueue.async {
            let mic = Permissions.microphone
            let systemAudio = Permissions.systemAudio
            let accessibility = Permissions.accessibility
            DispatchQueue.main.async {
                self.micPermission = mic
                self.systemAudioPermission = systemAudio
                self.accessibilityPermission = accessibility
            }
        }
    }

    // MARK: Status item

    private func refresh() {
        guard let button = statusItem?.button else { return }
        let state = currentIconState()
        if state != iconState {
            iconState = state
            button.image = StatusIcon.image(for: state)
        }
        let status = statusText()
        button.toolTip = "MeetingRecorder — \(status)"
        statusLine?.title = status
    }

    private func currentIconState() -> StatusIcon.State {
        if recorder.session != nil {
            return recorder.secondsUntilSave == nil ? .recording : .endingSoon
        }
        if !problems().isEmpty { return .problem }
        if recorder.pausedUntil != nil { return .paused }
        return .idle
    }

    private func statusText() -> String {
        if let session = recorder.session {
            let elapsed = Format.duration(Date().timeIntervalSince(session.startedAt))
            let name = session.title.map { "\(session.displayName): \($0)" } ?? session.displayName
            if let left = recorder.secondsUntilSave {
                return "Call ended? Saving in \(Int(left)) s unless it resumes"
            }
            if recorder.micReleasedAt != nil {
                return "Recording \(name) — \(elapsed) (microphone released, call audio still playing)"
            }
            return "Recording \(name) — \(elapsed)"
        }
        if let until = recorder.pausedUntil {
            return "Auto-recording paused until \(Format.time(until))"
        }
        return "Waiting for a call"
    }

    private func problems() -> [String] {
        var result: [String] = []
        if micPermission == .denied { result.append("Microphone access is off") }
        if systemAudioPermission == .denied { result.append("System audio recording is off") }
        if let error = ConfigStore.shared.loadError { result.append(error) }
        if let error = recorder.lastError { result.append(error) }
        return result
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        ConfigStore.shared.reloadIfChanged()
        menu.removeAllItems()

        let status = info(statusText())
        menu.addItem(status)
        statusLine = status

        if let session = recorder.session {
            menu.addItem(info("Microphone: \(session.micDeviceName ?? "not recording")"))
            menu.addItem(info("System audio: \(session.isCapturingSystemAudio ? "recording" : "not recording")"))
        }
        if recorder.savingCount > 0 {
            menu.addItem(info("Saving \(recorder.savingCount) recording\(recorder.savingCount == 1 ? "" : "s")…"))
        }
        let transcription = Transcriber.shared.status
        if transcription.pending > 0 {
            let count = "\(transcription.pending) recording\(transcription.pending == 1 ? "" : "s")"
            menu.addItem(info(transcription.waitingForServer
                ? "Transcription: \(count) waiting for the server"
                : "Transcription: sending \(count)…"))
        }
        for problem in problems() {
            menu.addItem(info("⚠︎ \(problem)"))
        }
        if recorder.lastError != nil {
            menu.addItem(action("Clear Error", #selector(clearError)))
        }

        menu.addItem(.separator())
        if let session = recorder.session {
            menu.addItem(action("Stop and Save Recording", #selector(stopRecording)))
            menu.addItem(action("Discard Recording", #selector(discardRecording)))
            if !session.manual, session.triggerBundleID != nil {
                menu.addItem(action("Discard and Always Ignore \(session.displayName)", #selector(ignoreCurrentApp)))
            }
        } else {
            menu.addItem(action("Start Recording Now", #selector(startRecording)))
        }
        if recorder.pausedUntil != nil {
            menu.addItem(action("Resume Auto-Recording", #selector(resumeAutoRecording)))
        } else {
            let pause = NSMenuItem(title: "Pause Auto-Recording", action: nil, keyEquivalent: "")
            let submenu = NSMenu()
            submenu.addItem(action("For 1 Hour", #selector(pauseAutoRecording(_:)), tag: 60))
            submenu.addItem(action("For 3 Hours", #selector(pauseAutoRecording(_:)), tag: 180))
            submenu.addItem(action("Until Tomorrow Morning", #selector(pauseAutoRecording(_:)), tag: -1))
            pause.submenu = submenu
            menu.addItem(pause)
        }

        menu.addItem(.separator())
        menu.addItem(action("Open Recordings Folder", #selector(openRecordingsFolder)))
        if recorder.lastSavedURL != nil {
            menu.addItem(action("Show Last Recording in Finder", #selector(revealLastRecording)))
        }

        menu.addItem(.separator())
        menu.addItem(micActivityItem())
        menu.addItem(permissionsItem())
        menu.addItem(settingsItem())

        menu.addItem(.separator())
        menu.addItem(action("Quit MeetingRecorder", #selector(quit), key: "q"))
    }

    func menuDidClose(_ menu: NSMenu) {
        statusLine = nil
    }

    private func micActivityItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Microphone Activity", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        if micUsers.isEmpty {
            submenu.addItem(info("No app is using the microphone"))
        }
        for user in micUsers {
            let verdict = user.isCall ? "counts as a call" : "ignored (\(user.reason))"
            submenu.addItem(info("\(user.appName) — \(verdict)"))
        }
        item.submenu = submenu
        return item
    }

    private func permissionsItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Permissions", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        submenu.addItem(action("Microphone: \(micPermission.label)…", #selector(openMicrophoneSettings)))
        submenu.addItem(action("System Audio Recording: \(systemAudioPermission.label)…", #selector(openSystemAudioSettings)))
        submenu.addItem(action("Call Titles (Accessibility): \(accessibilityPermission.label)…", #selector(openAccessibilitySettings)))
        let agent = LaunchAgent.isLaunchedByLaunchd ? LaunchAgent.statusDescription : "\(LaunchAgent.statusDescription) (this copy runs without it)"
        submenu.addItem(action("Start at Login: \(agent)…", #selector(openLoginItems)))
        item.submenu = submenu
        return item
    }

    private func settingsItem() -> NSMenuItem {
        let item = NSMenuItem(title: "Settings", action: nil, keyEquivalent: "")
        let submenu = NSMenu()
        submenu.autoenablesItems = false
        submenu.addItem(action("Edit Settings File…", #selector(editSettings)))
        submenu.addItem(action("Show Logs in Finder", #selector(showLogs)))
        submenu.addItem(info("MeetingRecorder \(AppInfo.version)"))
        item.submenu = submenu
        return item
    }

    private func info(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.isEnabled = false
        return item
    }

    private func action(_ title: String, _ selector: Selector, key: String = "", tag: Int = 0) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        item.tag = tag
        return item
    }

    // MARK: Actions

    @objc private func startRecording() { recorder.startManual() }
    @objc private func stopRecording() { recorder.stop() }
    @objc private func discardRecording() { recorder.discard() }
    @objc private func resumeAutoRecording() { recorder.resume() }
    @objc private func clearError() { recorder.clearError() }

    @objc private func ignoreCurrentApp() {
        guard let bundleID = recorder.session?.triggerBundleID else { return }
        ConfigStore.shared.update { config in
            if !config.ignoredBundleIDs.contains(bundleID) { config.ignoredBundleIDs.append(bundleID) }
        }
        Log.info("Added \(bundleID) to the ignore list")
        recorder.discard()
    }

    @objc private func pauseAutoRecording(_ sender: NSMenuItem) {
        let until: Date
        if sender.tag > 0 {
            until = Date().addingTimeInterval(TimeInterval(sender.tag * 60))
        } else {
            let calendar = Calendar.current
            var morning = calendar.date(bySettingHour: 6, minute: 0, second: 0, of: Date()) ?? Date()
            if morning <= Date() { morning = calendar.date(byAdding: .day, value: 1, to: morning) ?? morning }
            until = morning
        }
        recorder.pause(until: until)
    }

    @objc private func openRecordingsFolder() {
        let url = ConfigStore.shared.config.recordingsURL
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        NSWorkspace.shared.open(url)
    }

    @objc private func revealLastRecording() {
        guard let url = recorder.lastSavedURL else { return }
        NSWorkspace.shared.activateFileViewerSelecting([url])
    }

    @objc private func openMicrophoneSettings() {
        if micPermission == .notDetermined { Permissions.requestMicrophone() } else { Permissions.openMicrophoneSettings() }
    }

    @objc private func openSystemAudioSettings() {
        if systemAudioPermission == .notDetermined { Permissions.requestSystemAudio() } else { Permissions.openSystemAudioSettings() }
    }

    @objc private func openAccessibilitySettings() {
        if accessibilityPermission == .granted { Permissions.openAccessibilitySettings() } else { CallTitle.requestTrust() }
    }

    @objc private func openLoginItems() { SMAppService.openSystemSettingsLoginItems() }

    @objc private func editSettings() {
        if !NSWorkspace.shared.open(Paths.configFile) {
            NSWorkspace.shared.activateFileViewerSelecting([Paths.configFile])
        }
    }

    @objc private func showLogs() { NSWorkspace.shared.activateFileViewerSelecting([Paths.logFile]) }

    @objc private func quit() { NSApp.terminate(nil) }
}
