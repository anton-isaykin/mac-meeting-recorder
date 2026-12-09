import CoreAudio
import Foundation

/// Command-line entry points of the app binary (Contents/MacOS/MeetingRecorder).
enum CLI {
    static let usage = """
    Usage: MeetingRecorder [option]
      (no option)            Run the menu bar app (hands over to the login agent when opened by hand)
      --standalone           Run the menu bar app in this process, without the login agent
      --diagnose             Show which processes use the microphone and how they are classified
      --command <name>       Send a command to the running app: start | stop | discard | pause | resume
      --transcribe <file>    Send a recording (.m4a) to the transcription worker now
      --register-agent       Register the login agent
      --unregister-agent     Unregister the login agent
      --agent-status         Print the login agent status
    """

    /// Returns an exit code if the arguments were a CLI command, or nil to run the app.
    static func handle(_ arguments: [String]) -> Int32? {
        guard arguments.count > 1 else { return nil }
        switch arguments[1] {
        case "--help", "-h":
            print(usage)
            return 0
        case "--diagnose":
            ConfigStore.shared.load()
            diagnose()
            return 0
        case "--command":
            guard arguments.count > 2 else { print(usage); return 64 }
            CommandChannel.send(arguments[2])
            return 0
        case "--transcribe":
            guard arguments.count > 2 else { print(usage); return 64 }
            ConfigStore.shared.load()
            return transcribe(URL(fileURLWithPath: arguments[2]))
        case "--register-agent":
            do {
                try LaunchAgent.register()
                print("Login agent: \(LaunchAgent.statusDescription)")
                return 0
            } catch {
                print("Could not register the login agent: \(error)")
                return 1
            }
        case "--unregister-agent":
            do {
                try LaunchAgent.unregister()
                print("Login agent unregistered")
                return 0
            } catch {
                print("Could not unregister the login agent: \(error)")
                return 1
            }
        case "--agent-status":
            print("Login agent: \(LaunchAgent.statusDescription)")
            return 0
        default:
            return nil
        }
    }

    private static func transcribe(_ file: URL) -> Int32 {
        let config = ConfigStore.shared.config
        guard let base = config.transcriptionURL else {
            print("Transcription is off: set transcriptionServer in \(Paths.configFile.path)")
            return 1
        }
        let job = Transcriber.job(for: file)
        print("Sending \(file.lastPathComponent) to \(base.absoluteString) as \(job.id)…")
        do {
            let response = try Transcriber.shared.upload(job, base: base, token: config.transcriptionToken)
            let id = response["id"] as? String ?? "?"
            print("Sent. It is being transcribed: \(base.appendingPathComponent("recordings/\(id)").absoluteString)")
            return 0
        } catch let error as Transcriber.UploadError {
            print("Failed: \(error.message)")
            return 1
        } catch {
            print("Failed: \(error.localizedDescription)")
            return 1
        }
    }

    private static func diagnose() {
        let config = ConfigStore.shared.config
        func deviceLine(_ id: AudioObjectID?) -> String {
            guard let id else { return "none" }
            return "\(CA.deviceName(id)) (id \(id))"
        }
        print("Default input:   \(deviceLine(CA.defaultInputDevice()))")
        print("Default output:  \(deviceLine(CA.defaultOutputDevice()))")
        print("Microphone permission (of this binary's responsible app): \(Permissions.microphone.label)")
        print("System audio permission (same): \(Permissions.systemAudio.label)")
        print("Accessibility, for call titles (same): \(Permissions.accessibility.label)")
        print("Login agent: \(LaunchAgent.statusDescription)")
        print("Recordings folder: \(config.recordingsURL.path)")
        print("Unfinished recordings: \(Paths.sessions.path)")
        print("")

        let users = MicMonitor.scan(config: config).micUsers
        if users.isEmpty {
            print("No process is using the microphone.")
        } else {
            print("Processes using the microphone:")
            for user in users {
                let devices = user.inputDevices.map { CA.deviceName($0) }.joined(separator: ", ")
                print("  pid \(user.pid)  \(user.bundleID.isEmpty ? "-" : user.bundleID)")
                print("      app: \(user.appName) (\(user.appBundleID ?? "-")), devices: [\(devices)]")
                print("      → \(user.isCall ? "RECORD" : "ignore") (\(user.reason))")
            }
        }
        print("")
        print("All audio processes (in = recording, out = playing):")
        for object in CA.processObjects() {
            let pid = (try? CA.read(object, kAudioProcessPropertyPID, initial: pid_t(0))) ?? 0
            let bundleID = CA.readString(object, kAudioProcessPropertyBundleID) ?? "-"
            let input = ((try? CA.read(object, kAudioProcessPropertyIsRunningInput, initial: UInt32(0))) ?? 0) != 0
            let output = ((try? CA.read(object, kAudioProcessPropertyIsRunningOutput, initial: UInt32(0))) ?? 0) != 0
            guard input || output else { continue }
            print("  pid \(pid)  \(bundleID)  \(input ? "in " : "   ")\(output ? "out" : "")")
        }
    }
}
