// swift-tools-version:5.10
import PackageDescription

let package = Package(
    name: "MeetingRecorder",
    platforms: [.macOS("14.4")],
    targets: [
        .executableTarget(
            name: "MeetingRecorder",
            path: "Sources/MeetingRecorder"
        )
    ]
)
