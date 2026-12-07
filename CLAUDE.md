# MeetingRecorder — notes for Claude

A personal, local-only macOS menu bar app (Swift, AppKit, Core Audio). It records every call:
the microphone goes to the left channel, system audio to the right. See README.md for user-facing behavior.

## Layout

- `Package.swift`: SwiftPM executable target. No Xcode project; the Makefile assembles the `.app`.
- `Resources/Info.plist`: bundle ID `dev.local.MeetingRecorder`, `LSUIElement`, usage strings
  (`NSMicrophoneUsageDescription`, `NSAudioCaptureUsageDescription`).
- `Resources/MeetingRecorder.entitlements`: hardened runtime needs `com.apple.security.device.audio-input`.
- `Resources/dev.local.MeetingRecorder.agent.plist`: the launchd agent, copied into
  `Contents/Library/LaunchAgents/` and registered via `SMAppService.agent`.
  It uses `KeepAlive.SuccessfulExit=false` (restart on crash, not on a clean quit) and passes `--launchd`.
- `Sources/MeetingRecorder/`
  - `main.swift`: CLI dispatch, then the manual-launch hand-off to launchd, then a single-instance lock, then the app.
  - `AppController.swift`: status item, menu, wiring, sleep and signal handling.
  - `MicMonitor.swift`: polls `kAudioHardwarePropertyProcessObjectList` with
    `kAudioProcessPropertyIsRunningInput` and classifies each process (ignore list,
    always-record list, otherwise "regular app = call"). `AppResolver` maps helpers to the owning app
    (it uses the private `responsibility_get_pid_responsible_for_pid` through dlsym, with fallbacks).
  - `CallRecorder.swift`: state machine (idle, recording, grace after mic release, paused), manual
    commands, finalize queue, crash recovery.
  - `RecordingSession.swift`: one recording. It owns the mic `DeviceCapture`, which follows the call app's input
    device, and the system `DeviceCapture` on a `SystemAudioTap`. It also keeps `session.json`.
  - `DeviceCapture.swift`: an IOProc on any device; it downmixes to mono and passes on the host time.
  - `SystemAudioTap.swift`: `CATapDescription(monoGlobalTapButExcludeProcesses:)` plus a **tap-only**
    private aggregate device (deliberately without a sub-device, so Bluetooth headsets are not switched to HFP).
  - `TrackWriter.swift`: raw s16le mono 48 kHz. It aligns every buffer to the session timeline by host
    time: gaps are padded with silence, overlaps dropped, with a 40 ms tolerance.
  - `Finalizer.swift`: raw tracks become a stereo AAC `.m4a` plus a `.json` sidecar. It trims after the
    mic release, discards calls shorter than the minimum, and parks a session in `.failed` after 3 crashed attempts.
  - `Permissions.swift`: mic (AVCaptureDevice), system audio (private TCC `kTCCServiceAudioCapture`
    via dlopen), notifications.
  - `Support.swift`: disk space, flock single instance, main-thread watchdog, Core Audio device-change
    notifications, the distributed-notification command channel.
  - `CLI.swift`: `--diagnose`, `--command`, agent registration.

## Build, install, debug

- `make build`: swift build, then the bundle, then codesign (`SIGN_IDENTITY` defaults to the Fundraise Up Developer ID).
- `make install`: stop, copy to `~/Applications`, `open`. The manual launch registers the agent and runs `launchctl kickstart`.
- `make logs`, `make status`, `make diagnose`, `make record-start` / `make record-stop`.
- Log file: `~/Library/Logs/MeetingRecorder/MeetingRecorder.log`. Config:
  `~/Library/Application Support/MeetingRecorder/config.json`. Recordings: `~/CallRecordings`.
- Running the binary from a terminal makes the terminal the "responsible" app for privacy prompts.
  Test real capture through the installed app: `make install`, then `make record-start` / `record-stop`.

## Rules and gotchas

- Keep the signing identity stable. Microphone and System Audio permissions are bound to the
  signature; ad-hoc builds lose them on every rebuild.
- Never hold the microphone longer than the call app does (`micWanted`), and never open an input
  device the call app is not using. Opening a Bluetooth mic forces the headset into low-quality call mode.
- Raw tracks must stay crash-proof (headerless PCM, flushed every 0.5 s). Do not switch them to a
  container that needs finalizing (m4a/caf with a trailing index) without a recovery path.
- Both tracks share one timeline (`t0` host time). Anything that adds or removes samples must go
  through `TrackWriter`'s alignment, or the channels drift apart.
- Everything that touches `RecordingSession`, `CallRecorder` or the UI runs on the main thread. Capture callbacks
  run on per-device queues, and writers on their own queues.
- User-facing text and docs are in English.
- Git: work on `main`. Do not leave other branches behind.
