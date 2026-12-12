import CoreAudio
import Foundation

/// Captures everything the Mac plays (except this app) with a Core Audio process tap
/// (macOS 14.2+), or only what some processes play (`processes`). The tap is wrapped in a private
/// aggregate device so it can be recorded with a normal IOProc. Needs the "System Audio Recording
/// Only" permission, not Screen Recording.
final class SystemAudioTap {
    private(set) var tapID = CA.unknown
    private(set) var aggregateID = CA.unknown

    deinit { destroy() }

    /// Creates the tap and its aggregate device; returns the aggregate device to record from.
    /// `processes` (audio process objects): tap only these instead of everything but this app.
    func create(processes: [AudioObjectID]? = nil) throws -> AudioObjectID {
        destroy()

        let description: CATapDescription
        if let processes {
            description = CATapDescription(monoMixdownOfProcesses: processes)
            description.name = "MeetingRecorder call app audio"
        } else {
            var excluded: [AudioObjectID] = []
            if let own = CA.processObject(for: getpid()) {
                excluded.append(own)
            }
            description = CATapDescription(monoGlobalTapButExcludeProcesses: excluded)
            description.name = "MeetingRecorder system audio"
        }
        description.uuid = UUID()
        description.isPrivate = true
        description.muteBehavior = .unmuted

        var tap = CA.unknown
        try caCheck(AudioHardwareCreateProcessTap(description, &tap), "Creating the system audio tap")
        tapID = tap

        // Tap-only aggregate: no physical sub-device, so starting it never switches
        // Bluetooth headsets into their low-quality call mode and survives output changes.
        let composition: [String: Any] = [
            kAudioAggregateDeviceNameKey: processes == nil ? "MeetingRecorder Tap" : "MeetingRecorder Call App Tap",
            kAudioAggregateDeviceUIDKey: "dev.local.MeetingRecorder.tap.\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceSubDeviceListKey: [[String: Any]](),
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: description.uuid.uuidString,
                kAudioSubTapDriftCompensationKey: true,
            ]],
        ]
        var aggregate = CA.unknown
        let status = AudioHardwareCreateAggregateDevice(composition as CFDictionary, &aggregate)
        guard status == noErr else {
            destroy()
            throw CoreAudioError(status: status, operation: "Creating the tap aggregate device")
        }
        aggregateID = aggregate
        return aggregate
    }

    func destroy() {
        if aggregateID != CA.unknown {
            AudioHardwareDestroyAggregateDevice(aggregateID)
            aggregateID = CA.unknown
        }
        if tapID != CA.unknown {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = CA.unknown
        }
    }
}
