import CoreAudio
import Foundation

/// For apps that release the microphone while you are muted (Slack huddles), after the release:
/// listens to the call app's own sound through a process tap of just its processes, to tell a call
/// you are muted in (the others are still heard) from one that is over. An open audio output alone
/// shows nothing: an app may keep one open, playing pure digital silence, for as long as it runs.
///
/// `listen(to:)`, `stop()` and `heardSound(within:)` may be called from the main thread; the Core
/// Audio work runs on a private queue, as it can block.
final class CallAppListener {
    private let queue = DispatchQueue(label: "dev.local.MeetingRecorder.callapp", qos: .userInitiated)

    // Owned by `queue`.
    private var processes: [AudioObjectID] = []
    private var tap: SystemAudioTap?

    // Guarded by `lock`: read from the main thread.
    private let lock = NSLock()
    private var capture: DeviceCapture?

    /// Listens to these audio process objects from now on; an empty list stops listening.
    /// Does nothing while the list stays the same.
    func listen(to processes: [AudioObjectID]) {
        let wanted = processes.sorted()
        queue.async { self.reconcile(wanted) }
    }

    func stop() {
        listen(to: [])
    }

    /// True if the processes listened to played actual sound (not digital silence) within the last `seconds`.
    func heardSound(within seconds: Double) -> Bool {
        lock.lock()
        let capture = self.capture
        lock.unlock()
        return capture?.heardSound(within: seconds) ?? false
    }

    private func reconcile(_ wanted: [AudioObjectID]) {
        guard wanted != processes else { return }
        processes = wanted
        lock.lock()
        let old = capture
        capture = nil
        lock.unlock()
        old?.stop()
        tap?.destroy()
        tap = nil
        guard !wanted.isEmpty else { return }

        // A failure is not retried until the processes change: the call then counts as quiet.
        let newTap = SystemAudioTap()
        do {
            let device = try newTap.create(processes: wanted)
            let newCapture = DeviceCapture(deviceID: device, label: "call app") { _, _, _ in }
            try newCapture.start()
            tap = newTap
            lock.lock()
            capture = newCapture
            lock.unlock()
        } catch {
            newTap.destroy()
            Log.error("Could not listen to the call app's audio: \(error)")
        }
    }
}
