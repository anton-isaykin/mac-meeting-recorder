import AppKit
import ApplicationServices

/// Reads the name of the call ("Weekly sync", usually copied from the calendar event) from the call
/// app's windows through the Accessibility API. Needs the Accessibility permission; without it
/// every read is nil. The calls block (they are IPC to the other app), so use a background queue.
///
/// Where each app shows it:
/// - Zoom: the meeting window's own title is always "Zoom Meeting"; the topic is the leftmost
///   button of its top bar, right after the window buttons ("Anton Isaykin's Zoom Meeting").
///   The small window before joining is titled with the topic itself.
/// - Google Meet in a browser: the tab title, "Meet - Weekly sync" ("Meet - abc-defg-hij" when
///   the meeting has no name), which is the window title while the tab is in front.
/// - Microsoft Teams: the meeting window, "Weekly sync | Microsoft Teams".
/// - Slack: the huddle window, "Huddle: #general".
enum CallTitle {
    static var isTrusted: Bool { AXIsProcessTrusted() }

    /// Shows the system's "allow Accessibility" prompt once (it opens System Settings).
    static func requestTrust() {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
    }

    /// What a call app's windows say about the call in it.
    struct Reading: Equatable {
        /// The call's name; nil for a Meet call that only has its code.
        var title: String?
        /// Tells one call from another in the same app: the name, or the Meet code.
        var key: String
    }

    private static let meetCode = #"^[a-z]{3}-[a-z]{4}-[a-z]{3}$"#

    /// Whether two keys read from the same app mean two calls. A Meet tab that showed the
    /// meeting's code and now shows its name (or the other way round) is still the same call.
    static func isAnotherCall(_ key: String, than earlier: String) -> Bool {
        func isCode(_ k: String) -> Bool { k.range(of: meetCode, options: .regularExpression) != nil }
        return key != earlier && isCode(key) == isCode(earlier)
    }

    /// The call in the app with this bundle ID, or nil. `seen` gets the window titles looked at.
    static func read(bundleID: String, seen: inout [String]) -> Reading? {
        guard isTrusted else { return nil }
        for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleID) {
            let element = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(element, 1)
            let windows = elements(element, kAXWindowsAttribute)
            let titles = windows.map { string($0, kAXTitleAttribute) ?? "" }
            seen += titles.filter { !$0.isEmpty }
            let found: String?
            switch bundleID {
            case "us.zoom.xos": found = zoom(windows: windows, titles: titles)
            case "com.microsoft.teams2", "com.microsoft.teams": found = teams(titles)
            case "com.tinyspeck.slackmacgap": found = slack(titles)
            default:
                if let reading = meet(titles) { return reading }
                continue
            }
            if let found = clean(found) { return Reading(title: found, key: found) }
        }
        return nil
    }

    // MARK: Per app

    private static let zoomGenericTitles: Set<String> = ["Zoom", "Zoom Meeting", "Zoom Webinar", "Zoom Workplace"]

    private static func zoom(windows: [AXUIElement], titles: [String]) -> String? {
        for (window, title) in zip(windows, titles) where title == "Zoom Meeting" || title == "Zoom Webinar" {
            if let topic = zoomTopicButton(in: window) { return topic }
        }
        // Before joining, the small window carries the topic as its title ("Anna's Zoom Meeting").
        return titles.first { $0.hasSuffix("Zoom Meeting") && !zoomGenericTitles.contains($0) }
    }

    /// The leftmost titled button in the top 60 points of the meeting window, skipping the window
    /// buttons and the top bar's controls ("Open meeting security popup", the timer).
    private static func zoomTopicButton(in window: AXUIElement) -> String? {
        guard let frame = frame(window) else { return nil }
        var best: (x: CGFloat, title: String)?
        walk(window, depth: 0) { element in
            guard string(element, kAXRoleAttribute) == kAXButtonRole as String,
                  (string(element, kAXSubroleAttribute) ?? "").isEmpty,
                  let box = self.frame(element), box.minY - frame.minY < 60,
                  let title = string(element, kAXTitleAttribute) ?? string(element, kAXDescriptionAttribute)
            else { return }
            let text = title.trimmingCharacters(in: .whitespaces)
            if text.isEmpty || text.hasPrefix("Open ") || text.hasPrefix("View ") || text.range(of: #"^\d{1,2}:\d{2}(:\d{2})?$"#, options: .regularExpression) != nil {
                return
            }
            if best == nil || box.minX < best!.x { best = (box.minX, text) }
        }
        return best?.title
    }

    private static func teams(_ titles: [String]) -> String? {
        let views: Set<String> = ["Microsoft Teams", "Chat", "Activity", "Calendar", "Teams", "Calls", "Files", "Apps", "Meet"]
        for title in titles {
            let name = strip(title, suffixes: [" | Microsoft Teams"])
            if name != title, !views.contains(name), !name.hasPrefix("Chat |"), !name.hasPrefix("Calendar |") { return name }
        }
        return nil
    }

    private static func slack(_ titles: [String]) -> String? {
        for title in titles where title.range(of: "huddle", options: .caseInsensitive) != nil {
            return strip(title, suffixes: [" - Slack"]).replacingOccurrences(of: "Slack - ", with: "")
        }
        return nil
    }

    /// Google Meet in any browser (or its installed web app): "Meet - Weekly sync".
    private static func meet(_ titles: [String]) -> Reading? {
        var code: String?
        for title in titles {
            guard let range = title.range(of: #"(^|\s)Meet\s+[-–—]\s+"#, options: .regularExpression) else { continue }
            let name = strip(String(title[range.upperBound...]), suffixes: [
                " - Google Chrome", " - Safari", " - Microsoft Edge", " - Brave", " - Arc", " — Mozilla Firefox", " - Yandex",
            ])
            // A meeting without a name shows its code.
            if name.range(of: meetCode, options: .regularExpression) != nil {
                code = code ?? name
                continue
            }
            if let name = clean(name) { return Reading(title: name, key: name) }
        }
        return code.map { Reading(title: nil, key: $0) }
    }

    // MARK: Helpers

    private static func clean(_ title: String?) -> String? {
        guard let title else { return nil }
        let text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : String(text.prefix(200))
    }

    private static func strip(_ title: String, suffixes: [String]) -> String {
        var text = title
        // Chrome adds the profile: "Meet - Sync - Google Chrome - Work".
        for suffix in suffixes {
            if let range = text.range(of: suffix, options: .backwards) { text = String(text[..<range.lowerBound]) }
        }
        return text.trimmingCharacters(in: .whitespaces)
    }

    /// Visits the element and its descendants (at most 8 levels and 600 elements).
    private static func walk(_ root: AXUIElement, depth: Int, visit: (AXUIElement) -> Void) {
        var budget = 600
        func go(_ element: AXUIElement, _ depth: Int) {
            guard budget > 0 else { return }
            budget -= 1
            visit(element)
            guard depth < 8 else { return }
            for child in elements(element, kAXChildrenAttribute) { go(child, depth + 1) }
        }
        go(root, depth)
    }

    private static func elements(_ element: AXUIElement, _ attribute: String) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return [] }
        return value as? [AXUIElement] ?? []
    }

    private static func string(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value as? String
    }

    private static func frame(_ element: AXUIElement) -> CGRect? {
        var position: CFTypeRef?
        var size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &size) == .success,
              let position, let size
        else { return nil }
        var point = CGPoint.zero
        var extent = CGSize.zero
        AXValueGetValue(position as! AXValue, .cgPoint, &point)
        AXValueGetValue(size as! AXValue, .cgSize, &extent)
        return CGRect(origin: point, size: extent)
    }
}
