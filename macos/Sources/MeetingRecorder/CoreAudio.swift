import CoreAudio
import Foundation

struct CoreAudioError: Error, CustomStringConvertible {
    let status: OSStatus
    let operation: String

    var description: String { "\(operation) failed: \(fourCharCode(status))" }
}

func caCheck(_ status: OSStatus, _ operation: @autoclosure () -> String) throws {
    if status != noErr {
        throw CoreAudioError(status: status, operation: operation())
    }
}

/// Renders an OSStatus / selector as 'abcd' when printable, otherwise as a number.
func fourCharCode(_ value: OSStatus) -> String {
    let n = UInt32(bitPattern: value)
    let bytes = [24, 16, 8, 0].map { UInt8((n >> UInt32($0)) & 0xFF) }
    if bytes.allSatisfy({ $0 >= 32 && $0 < 127 }) {
        return "'" + String(decoding: bytes, as: UTF8.self) + "' (\(value))"
    }
    return "\(value)"
}

/// Thin helpers over the Core Audio HAL property API.
enum CA {
    static let system = AudioObjectID(kAudioObjectSystemObject)
    static let unknown = AudioObjectID(kAudioObjectUnknown)

    static func address(
        _ selector: AudioObjectPropertySelector,
        _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
        _ element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain
    ) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: element)
    }

    static func read<T>(
        _ object: AudioObjectID,
        _ selector: AudioObjectPropertySelector,
        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
        initial: T
    ) throws -> T {
        var addr = address(selector, scope)
        var value = initial
        var size = UInt32(MemoryLayout<T>.size)
        let status = withUnsafeMutablePointer(to: &value) {
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0)
        }
        try caCheck(status, "Reading \(fourCharCode(OSStatus(bitPattern: selector))) of object \(object)")
        return value
    }

    static func readArray<T>(
        _ object: AudioObjectID,
        _ selector: AudioObjectPropertySelector,
        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
        placeholder: T
    ) throws -> [T] {
        var addr = address(selector, scope)
        var size: UInt32 = 0
        try caCheck(AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size), "Sizing property of object \(object)")
        let count = Int(size) / MemoryLayout<T>.stride
        guard count > 0 else { return [] }
        var items = [T](repeating: placeholder, count: count)
        let status = items.withUnsafeMutableBytes { raw in
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, raw.baseAddress!)
        }
        try caCheck(status, "Reading property of object \(object)")
        return Array(items.prefix(Int(size) / MemoryLayout<T>.stride))
    }

    static func readString(
        _ object: AudioObjectID,
        _ selector: AudioObjectPropertySelector,
        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
    ) -> String? {
        var addr = address(selector, scope)
        var ref: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &ref) {
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0)
        }
        guard status == noErr, let ref else { return nil }
        return ref.takeRetainedValue() as String
    }

    // MARK: Devices

    static func defaultInputDevice() -> AudioObjectID? {
        let id = (try? read(system, kAudioHardwarePropertyDefaultInputDevice, initial: unknown)) ?? unknown
        return id == unknown ? nil : id
    }

    static func defaultOutputDevice() -> AudioObjectID? {
        let id = (try? read(system, kAudioHardwarePropertyDefaultOutputDevice, initial: unknown)) ?? unknown
        return id == unknown ? nil : id
    }

    static func allDevices() -> [AudioObjectID] {
        (try? readArray(system, kAudioHardwarePropertyDevices, placeholder: unknown)) ?? []
    }

    static func deviceName(_ device: AudioObjectID) -> String {
        readString(device, kAudioObjectPropertyName) ?? "device \(device)"
    }

    static func isAlive(_ device: AudioObjectID) -> Bool {
        ((try? read(device, kAudioDevicePropertyDeviceIsAlive, initial: UInt32(0))) ?? 0) != 0
    }

    static func inputStreams(_ device: AudioObjectID) -> [AudioStreamID] {
        (try? readArray(device, kAudioDevicePropertyStreams, scope: kAudioObjectPropertyScopeInput, placeholder: unknown)) ?? []
    }

    /// The format of the first input stream as delivered to an IOProc.
    static func inputFormat(_ device: AudioObjectID) -> AudioStreamBasicDescription? {
        guard let stream = inputStreams(device).first else { return nil }
        return try? read(stream, kAudioStreamPropertyVirtualFormat, initial: AudioStreamBasicDescription())
    }

    /// Returns the device if this process can record from it, otherwise nil.
    /// Devices private to another process (e.g. voice-processing aggregates) are not visible to us.
    static func usableInputDevice(_ device: AudioObjectID) -> AudioObjectID? {
        guard device != unknown,
              allDevices().contains(device),
              isAlive(device),
              !inputStreams(device).isEmpty
        else { return nil }
        return device
    }

    static func transportType(_ device: AudioObjectID) -> UInt32 {
        (try? read(device, kAudioDevicePropertyTransportType, initial: UInt32(0))) ?? 0
    }

    static func isBluetooth(_ device: AudioObjectID) -> Bool {
        let transport = transportType(device)
        return transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
    }

    /// The microphone to use when the call app's own device is not visible to us.
    /// Opening a Bluetooth microphone switches the headset into its low-quality call mode, and the
    /// call app may not be using it, so a built-in microphone is preferred over a Bluetooth default.
    static func fallbackInputDevice() -> AudioObjectID? {
        guard let preferred = defaultInputDevice() else { return nil }
        guard isBluetooth(preferred) else { return preferred }
        let builtIn = allDevices().first { device in
            transportType(device) == kAudioDeviceTransportTypeBuiltIn && usableInputDevice(device) != nil
        }
        return builtIn ?? preferred
    }

    /// Sample rate of the device's first input stream right now.
    static func inputSampleRate(_ device: AudioObjectID) -> Double? {
        inputFormat(device)?.mSampleRate
    }

    // MARK: Processes

    /// All processes known to the audio server (macOS 14+).
    static func processObjects() -> [AudioObjectID] {
        (try? readArray(system, kAudioHardwarePropertyProcessObjectList, placeholder: unknown)) ?? []
    }

    static func processObject(for pid: pid_t) -> AudioObjectID? {
        var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var qualifier = pid
        var object = unknown
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(system, &addr, UInt32(MemoryLayout<pid_t>.size), &qualifier, &size, &object)
        guard status == noErr, object != unknown else { return nil }
        return object
    }

    static func hostTimeToSeconds(_ hostTime: UInt64) -> Double {
        Double(AudioConvertHostTimeToNanos(hostTime)) / 1_000_000_000
    }
}
