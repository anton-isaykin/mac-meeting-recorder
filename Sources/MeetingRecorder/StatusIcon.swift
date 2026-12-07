import AppKit

/// The menu bar icon: a small cassette, drawn in code so it is not mistaken for the system's
/// microphone indicator or for other apps' microphone icons.
///
/// - idle: outline (template, follows the menu bar's light or dark look)
/// - recording: solid red
/// - ending soon: solid orange (the call app left the microphone; waiting to see if the call is over)
/// - paused: outline, crossed out
/// - problem: outline with an exclamation badge
enum StatusIcon {
    enum State: Equatable {
        case idle, recording, endingSoon, paused, problem
    }

    static let size = NSSize(width: 20, height: 14)

    private static var cache: [State: NSImage] = [:]

    static func image(for state: State) -> NSImage {
        if let cached = cache[state] { return cached }
        let color: NSColor?
        switch state {
        case .recording: color = .systemRed
        case .endingSoon: color = .systemOrange
        case .idle, .paused, .problem: color = nil
        }
        let image = NSImage(size: size, flipped: true) { _ in
            draw(state, color: color ?? .black)
            return true
        }
        image.isTemplate = color == nil
        image.accessibilityDescription = "MeetingRecorder"
        cache[state] = image
        return image
    }

    // Coordinates in points, origin at the top left.
    private static func draw(_ state: State, color: NSColor) {
        color.setStroke()
        color.setFill()

        // Solid while recording: the details are cut out of a filled body instead of drawn on it.
        let solid = state == .recording || state == .endingSoon
        let body = NSBezierPath(roundedRect: NSRect(x: 1.5, y: 1.5, width: 17, height: 11), xRadius: 2.2, yRadius: 2.2)
        if solid {
            NSBezierPath(roundedRect: NSRect(x: 0.8, y: 0.8, width: 18.4, height: 12.4), xRadius: 2.8, yRadius: 2.8).fill()
        } else {
            body.lineWidth = 1.4
            body.stroke()
        }
        let details = solid ? erase : { (draw: () -> Void) in draw() }

        details {
            // Two reels with the tape running under them, and the opening at the bottom edge.
            let reelY = 6.2, reelRadius = 2.1
            for reelX in [6.5, 13.5] {
                let reel = NSBezierPath(ovalIn: NSRect(x: reelX - reelRadius, y: reelY - reelRadius,
                                                       width: reelRadius * 2, height: reelRadius * 2))
                reel.lineWidth = 1.3
                reel.stroke()
            }
            let tape = NSBezierPath()
            tape.move(to: NSPoint(x: 6.5, y: reelY + reelRadius))
            tape.line(to: NSPoint(x: 13.5, y: reelY + reelRadius))
            tape.lineWidth = 1.1
            tape.stroke()

            let opening = NSBezierPath()
            opening.move(to: NSPoint(x: 5.2, y: solid ? 13.5 : 12.5))
            opening.line(to: NSPoint(x: 6.8, y: 10.4))
            opening.line(to: NSPoint(x: 13.2, y: 10.4))
            opening.line(to: NSPoint(x: 14.8, y: solid ? 13.5 : 12.5))
            opening.lineWidth = 1.1
            opening.lineJoinStyle = .round
            opening.stroke()
        }

        switch state {
        case .paused:
            let slash = NSBezierPath()
            slash.move(to: NSPoint(x: 2, y: 0.5))
            slash.line(to: NSPoint(x: 18, y: 13.5))
            slash.lineCapStyle = .round
            erase { slash.lineWidth = 4; slash.stroke() }
            slash.lineWidth = 1.5
            slash.stroke()
        case .problem:
            let center = NSPoint(x: 16.5, y: 3.6)
            erase { circle(center, radius: 4.3).fill() }
            circle(center, radius: 3.4).fill()
            erase {
                NSBezierPath(roundedRect: NSRect(x: center.x - 0.6, y: center.y - 2.2, width: 1.2, height: 2.6),
                             xRadius: 0.6, yRadius: 0.6).fill()
                circle(NSPoint(x: center.x, y: center.y + 1.6), radius: 0.65).fill()
            }
        case .idle, .recording, .endingSoon:
            break
        }
    }

    private static func circle(_ center: NSPoint, radius: CGFloat) -> NSBezierPath {
        NSBezierPath(ovalIn: NSRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
    }

    /// Runs `body` with drawing that clears pixels instead of painting them.
    private static func erase(_ body: () -> Void) {
        guard let context = NSGraphicsContext.current else { return }
        context.saveGraphicsState()
        context.compositingOperation = .clear
        body()
        context.restoreGraphicsState()
    }
}
