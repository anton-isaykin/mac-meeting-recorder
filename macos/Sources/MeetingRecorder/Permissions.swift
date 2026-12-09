import AppKit
import AVFoundation
import UserNotifications

enum PermissionState {
    case granted, denied, notDetermined, unknown

    var label: String {
        switch self {
        case .granted: return "Allowed"
        case .denied: return "Not allowed"
        case .notDetermined: return "Not asked yet"
        case .unknown: return "Unknown"
        }
    }
}

enum Permissions {
    // MARK: Microphone

    static var microphone: PermissionState {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return .granted
        case .denied, .restricted: return .denied
        case .notDetermined: return .notDetermined
        @unknown default: return .unknown
        }
    }

    static func requestMicrophone() {
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            Log.info("Microphone access \(granted ? "allowed" : "denied")")
        }
    }

    // MARK: System audio recording
    // Process taps are gated by the TCC service kTCCServiceAudioCapture, which has no public
    // preflight API. The private TCC calls below only read or request this app's own permission.

    private typealias PreflightFn = @convention(c) (CFString, CFDictionary?) -> Int
    private typealias RequestFn = @convention(c) (CFString, CFDictionary?, @escaping @convention(block) (Bool) -> Void) -> Void
    private static let tcc = dlopen("/System/Library/PrivateFrameworks/TCC.framework/Versions/A/TCC", RTLD_NOW)
    private static let audioCaptureService = "kTCCServiceAudioCapture" as CFString

    static var systemAudio: PermissionState {
        guard let tcc, let symbol = dlsym(tcc, "TCCAccessPreflight") else { return .unknown }
        let preflight = unsafeBitCast(symbol, to: PreflightFn.self)
        switch preflight(audioCaptureService, nil) {
        case 0: return .granted
        case 1: return .denied
        default: return .notDetermined
        }
    }

    static func requestSystemAudio() {
        guard let tcc, let symbol = dlsym(tcc, "TCCAccessRequest") else { return }
        let request = unsafeBitCast(symbol, to: RequestFn.self)
        request(audioCaptureService, nil) { granted in
            Log.info("System audio recording \(granted ? "allowed" : "denied")")
        }
    }

    // MARK: Accessibility
    // Lets the app read the call's name from the call app's windows (CallTitle).

    static var accessibility: PermissionState { CallTitle.isTrusted ? .granted : .denied }

    static func openAccessibilitySettings() {
        open("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
    }

    /// Asks for whatever has not been decided yet (prompts appear once). Runs off the main thread.
    static func requestMissing() {
        DispatchQueue.global(qos: .utility).async {
            if microphone == .notDetermined { requestMicrophone() }
            if systemAudio == .notDetermined { requestSystemAudio() }
        }
        // Accessibility has no "not asked yet" state: prompt once, then the menu leads to Settings.
        if !CallTitle.isTrusted, !UserDefaults.standard.bool(forKey: "askedForAccessibility") {
            UserDefaults.standard.set(true, forKey: "askedForAccessibility")
            CallTitle.requestTrust()
        }
    }

    static func openMicrophoneSettings() {
        open("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
    }

    static func openSystemAudioSettings() {
        open("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
    }

    private static func open(_ string: String) {
        if let url = URL(string: string) { NSWorkspace.shared.open(url) }
    }
}

final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()

    func setup() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound]) { granted, error in
            if let error { Log.warn("Notification permission request failed: \(error.localizedDescription)") }
            Log.info("Notifications \(granted ? "allowed" : "not allowed")")
        }
    }

    func post(title: String, body: String, fileURL: URL? = nil) {
        guard ConfigStore.shared.config.notifications else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let fileURL { content.userInfo = ["path": fileURL.path] }
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request) { error in
            if let error { Log.warn("Could not show a notification: \(error.localizedDescription)") }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        if let path = response.notification.request.content.userInfo["path"] as? String {
            DispatchQueue.main.async {
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            }
        }
        completionHandler()
    }
}
