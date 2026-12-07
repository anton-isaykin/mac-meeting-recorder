import Foundation
import os

/// Logs to the unified log (Console.app, subsystem `dev.local.MeetingRecorder`) and to
/// ~/Library/Logs/MeetingRecorder/MeetingRecorder.log.
enum Log {
    static var echoToStderr = false

    private static let logger = Logger(subsystem: "dev.local.MeetingRecorder", category: "app")
    private static let queue = DispatchQueue(label: "dev.local.MeetingRecorder.log")
    private static let maxFileSize: UInt64 = 10_000_000

    private static let formatter: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd HH:mm:ss.SSS"
        return formatter
    }()

    // Owned by `queue`.
    private static var handle: FileHandle?
    private static var fileSize: UInt64 = 0

    /// Opens the log file, first moving it to MeetingRecorder.1.log if it has grown too big.
    private static func openFile() {
        try? handle?.close()
        let fm = FileManager.default
        try? fm.createDirectory(at: Paths.logsDirectory, withIntermediateDirectories: true)
        let url = Paths.logFile
        if let size = (try? fm.attributesOfItem(atPath: url.path))?[.size] as? UInt64, size > maxFileSize {
            let previous = Paths.logsDirectory.appendingPathComponent("MeetingRecorder.1.log")
            try? fm.removeItem(at: previous)
            try? fm.moveItem(at: url, to: previous)
        }
        if !fm.fileExists(atPath: url.path) {
            fm.createFile(atPath: url.path, contents: nil)
        }
        handle = try? FileHandle(forWritingTo: url)
        fileSize = (try? handle?.seekToEnd()) ?? 0
    }

    static func info(_ message: String) {
        write("INFO", message)
        logger.info("\(message, privacy: .public)")
    }

    static func warn(_ message: String) {
        write("WARN", message)
        logger.warning("\(message, privacy: .public)")
    }

    static func error(_ message: String) {
        write("ERROR", message)
        logger.error("\(message, privacy: .public)")
    }

    /// Blocks until queued log lines are written (used before abort()).
    static func flush() {
        queue.sync {}
    }

    private static func write(_ level: String, _ message: String) {
        let now = Date()
        queue.async {
            let line = "\(formatter.string(from: now)) [\(level)] \(message)\n"
            guard let data = line.data(using: .utf8) else { return }
            if handle == nil || fileSize > maxFileSize { openFile() }
            try? handle?.write(contentsOf: data)
            fileSize += UInt64(data.count)
            if echoToStderr {
                FileHandle.standardError.write(data)
            }
        }
    }
}
