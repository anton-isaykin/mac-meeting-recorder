import AppKit
import CoreAudio

/// A process that currently records from an input device, as seen by the audio server.
struct MicUser: Equatable {
    let processObject: AudioObjectID
    let pid: pid_t
    /// Bundle ID of the audio process itself (may be a helper, e.g. "com.google.Chrome.helper").
    let bundleID: String
    /// Bundle ID of the app that owns the process (e.g. "com.google.Chrome").
    let appBundleID: String?
    let appName: String
    /// Input devices the process records from.
    let inputDevices: [AudioObjectID]
    /// Whether this process should start / keep a recording.
    let isCall: Bool
    /// Human-readable explanation of `isCall`.
    let reason: String

    var preferredBundleID: String { appBundleID ?? bundleID }
}

/// What the audio server reports at one moment.
struct AudioActivity {
    /// Processes recording from an input device.
    var micUsers: [MicUser] = []
    /// Audio process objects whose output is running (not necessarily making sound), each with the
    /// bundle ID of the app that owns it (as in `MicUser.preferredBundleID`).
    var playing: [AudioObjectID: String] = [:]
}

/// Watches which apps use the microphone (and which play audio). Polls once a second and also
/// reacts to the audio server's process list changing. Our own process is never reported.
final class MicMonitor {
    var onUpdate: ((AudioActivity) -> Void)?
    private(set) var current = AudioActivity()

    private var timer: Timer?
    private var listener: AudioObjectPropertyListenerBlock?
    private var scanning = false
    /// Scans run off the main thread: Core Audio queries can block if the audio server is busy.
    private let queue = DispatchQueue(label: "dev.local.MeetingRecorder.monitor", qos: .userInitiated)

    func start() {
        var addr = CA.address(kAudioHardwarePropertyProcessObjectList)
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            DispatchQueue.main.async { self?.refresh() }
        }
        let status = AudioObjectAddPropertyListenerBlock(CA.system, &addr, DispatchQueue.main, block)
        if status != noErr {
            Log.warn("Could not observe the audio process list (\(fourCharCode(status))); relying on polling")
        }
        listener = block

        let timer = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in self?.refresh() }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
        refresh()
    }

    /// Main thread. Skips if the previous scan has not finished yet.
    func refresh() {
        guard !scanning else { return }
        scanning = true
        let config = ConfigStore.shared.config
        queue.async {
            let activity = Self.scan(config: config)
            DispatchQueue.main.async {
                self.scanning = false
                self.current = activity
                self.onUpdate?(activity)
            }
        }
    }

    static func scan(config: AppConfig) -> AudioActivity {
        let ownPID = getpid()
        var activity = AudioActivity()
        for object in CA.processObjects() {
            let runningInput = (try? CA.read(object, kAudioProcessPropertyIsRunningInput, initial: UInt32(0))) ?? 0
            let runningOutput = (try? CA.read(object, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0))) ?? 0
            guard runningInput != 0 || runningOutput != 0 else { continue }
            let pid = (try? CA.read(object, kAudioProcessPropertyPID, initial: pid_t(0))) ?? 0
            guard pid != ownPID else { continue }
            let bundleID = CA.readString(object, kAudioProcessPropertyBundleID) ?? ""
            let app = AppResolver.owningApp(pid: pid, bundleID: bundleID)
            if runningOutput != 0 {
                activity.playing[object] = app.bundleID ?? bundleID
            }
            guard runningInput != 0 else { continue }
            let devices = (try? CA.readArray(object, kAudioProcessPropertyDevices,
                                             scope: kAudioObjectPropertyScopeInput,
                                             placeholder: CA.unknown)) ?? []
            let (isCall, reason) = classify(bundleID: bundleID, app: app, config: config)
            activity.micUsers.append(MicUser(processObject: object, pid: pid, bundleID: bundleID,
                                             appBundleID: app.bundleID, appName: app.name,
                                             inputDevices: devices, isCall: isCall, reason: reason))
        }
        // Calls first, so the first element is the most relevant trigger.
        activity.micUsers.sort { ($0.isCall ? 0 : 1, $0.pid) < ($1.isCall ? 0 : 1, $1.pid) }
        return activity
    }

    static func classify(bundleID: String, app: OwningApp, config: AppConfig) -> (Bool, String) {
        let ids = [bundleID, app.bundleID].compactMap { $0 }.filter { !$0.isEmpty }
        if ids.contains(where: { matches($0, config.ignoredBundleIDs) }) {
            return (false, "on the ignore list")
        }
        if ids.contains(where: { matches($0, config.alwaysRecordBundleIDs) }) {
            return (true, "call service")
        }
        if app.isRegularApp {
            return (true, "app")
        }
        return (false, "background system process")
    }

    static func matches(_ id: String, _ list: [String]) -> Bool {
        list.contains { id == $0 || id.hasPrefix($0 + ".") }
    }
}

struct OwningApp {
    let bundleID: String?
    let name: String
    let isRegularApp: Bool
}

/// Maps an audio process (often a helper or an XPC service) to the app the user sees.
enum AppResolver {
    private static let nameOverrides: [String: String] = [
        "us.zoom.xos": "Zoom",
        "com.apple.avconferenced": "FaceTime",
    ]

    private typealias ResponsibleFn = @convention(c) (pid_t) -> pid_t
    private static let responsibleFn: ResponsibleFn? = {
        let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
        guard let symbol = dlsym(rtldDefault, "responsibility_get_pid_responsible_for_pid") else { return nil }
        return unsafeBitCast(symbol, to: ResponsibleFn.self)
    }()

    static func responsiblePID(for pid: pid_t) -> pid_t? {
        guard let responsibleFn else { return nil }
        let result = responsibleFn(pid)
        return result > 0 ? result : nil
    }

    static func owningApp(pid: pid_t, bundleID: String) -> OwningApp {
        // 1. The process macOS holds responsible (Chrome for its audio helper, Safari for WebKit).
        if let responsible = responsiblePID(for: pid), responsible != pid,
           let app = NSRunningApplication(processIdentifier: responsible) {
            return make(app, fallbackID: bundleID)
        }
        // 2. The process itself is an app.
        if let app = NSRunningApplication(processIdentifier: pid), app.activationPolicy == .regular {
            return make(app, fallbackID: bundleID)
        }
        // 3. A helper whose bundle ID extends a running app's ID ("com.tinyspeck.slackmacgap.helper").
        if !bundleID.isEmpty,
           let app = NSWorkspace.shared.runningApplications.first(where: { candidate in
               guard candidate.activationPolicy == .regular, let id = candidate.bundleIdentifier else { return false }
               return bundleID.hasPrefix(id + ".")
           }) {
            return make(app, fallbackID: bundleID)
        }
        if let app = NSRunningApplication(processIdentifier: pid) {
            return make(app, fallbackID: bundleID)
        }
        let id = bundleID.isEmpty ? nil : bundleID
        return OwningApp(bundleID: id, name: displayName(bundleID: id, localizedName: nil, pid: pid), isRegularApp: false)
    }

    private static func make(_ app: NSRunningApplication, fallbackID: String) -> OwningApp {
        let id = app.bundleIdentifier ?? (fallbackID.isEmpty ? nil : fallbackID)
        return OwningApp(bundleID: id,
                         name: displayName(bundleID: id, localizedName: app.localizedName, pid: app.processIdentifier),
                         isRegularApp: app.activationPolicy == .regular)
    }

    static func displayName(bundleID: String?, localizedName: String?, pid: pid_t) -> String {
        if let bundleID, let override = nameOverrides[bundleID] { return override }
        if let localizedName, !localizedName.isEmpty { return localizedName }
        if let bundleID, let last = bundleID.split(separator: ".").last { return String(last) }
        var buffer = [CChar](repeating: 0, count: 256)
        if proc_name(pid, &buffer, UInt32(buffer.count)) > 0 { return "\(String(cString: buffer)) (pid \(pid))" }
        return "pid \(pid)"
    }
}
