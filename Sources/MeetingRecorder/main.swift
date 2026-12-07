import AppKit

setvbuf(stdout, nil, _IOLBF, 0)

if let exitCode = CLI.handle(CommandLine.arguments) {
    exit(exitCode)
}

// Opened by hand (Finder, `open`): make sure the login agent exists and let launchd run
// the long-lived instance, which is restarted automatically if it ever crashes.
if !LaunchAgent.isLaunchedByLaunchd && !CommandLine.arguments.contains("--standalone") {
    if LaunchAgent.handOffToLaunchd() {
        exit(0)
    }
    Log.warn("Running without the login agent; a crash will not be restarted automatically")
}

guard SingleInstance.acquire() else {
    Log.info("Another MeetingRecorder instance is already running; exiting")
    exit(0)
}

let controller = AppController()
let application = NSApplication.shared
application.setActivationPolicy(.accessory)
application.delegate = controller
application.run()
