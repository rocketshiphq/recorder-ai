import AVFoundation
import CoreAudio
import Darwin

/// Captures only output from the confirmed meeting app and its child processes. Chrome's
/// AudioService runs out of process. Selecting the browser PID alone can yield pure silence.
final class MeetingAppAudio: @unchecked Sendable {
    private let pid: pid_t
    private let queue = DispatchQueue(label: "meeting.audio.tap")
    private let onSamples: (Double, [Float]) -> Void
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private var device = AudioObjectID(kAudioObjectUnknown)
    private var ioProc: AudioDeviceIOProcID?
    private var monitor: DispatchSourceTimer?
    private var included: [AudioObjectID] = []
    private var description: CATapDescription?
    var onError: ((Error) -> Void)?

    init(pid: pid_t, onSamples: @escaping (Double, [Float]) -> Void) {
        self.pid = pid
        self.onSamples = onSamples
    }

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        .init(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    }

    private static func check(_ status: OSStatus, _ operation: String) throws {
        guard status == noErr else {
            let message = status == kAudioDevicePermissionsError || status == OSStatus(0x7065726d)
                ? "Allow Notetaker AI to capture system audio in System Settings, then start notes again."
                : "Could not \(operation) for meeting audio (macOS error \(status))."
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: [NSLocalizedDescriptionKey: message])
        }
    }

    private static var appUnavailable: NSError {
        NSError(domain: "Notetaker", code: 24, userInfo: [NSLocalizedDescriptionKey: "The meeting app has no audio device yet. Join the call or start its audio and try again."])
    }

    private func processObjects() throws -> [AudioObjectID] {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var list = Self.address(kAudioHardwarePropertyProcessObjectList)
        var bytes: UInt32 = 0
        try Self.check(AudioObjectGetPropertyDataSize(system, &list, 0, nil, &bytes), "list audio processes")
        var objects = [AudioObjectID](repeating: 0, count: Int(bytes) / MemoryLayout<AudioObjectID>.size)
        if objects.isEmpty { return [] }
        try objects.withUnsafeMutableBytes { raw in
            try Self.check(AudioObjectGetPropertyData(system, &list, 0, nil, &bytes, raw.baseAddress!), "read audio processes")
        }
        return objects.prefix(Int(bytes) / MemoryLayout<AudioObjectID>.size).filter { object in
            var id: pid_t = 0
            var prop = Self.address(kAudioProcessPropertyPID)
            var size = UInt32(MemoryLayout.size(ofValue: id))
            guard AudioObjectGetPropertyData(object, &prop, 0, nil, &size, &id) == noErr else { return false }
            while id > 1 {
                if id == pid { return true }
                var info = proc_bsdinfo()
                let length = Int32(MemoryLayout.size(ofValue: info))
                guard proc_pidinfo(id, PROC_PIDTBSDINFO, 0, &info, length) == length,
                      pid_t(info.pbi_ppid) != id else { return false }
                id = pid_t(info.pbi_ppid)
            }
            return false
        }.sorted()
    }

    func start() throws {
        do {
            included = try processObjects()
            guard !included.isEmpty else { throw Self.appUnavailable }
            let desc = CATapDescription(stereoMixdownOfProcesses: included)
            desc.isPrivate = true
            if #available(macOS 26, *) { desc.isProcessRestoreEnabled = false }
            description = desc
            try Self.check(AudioHardwareCreateProcessTap(desc, &tap), "start capturing this app")
            let config: [String: Any] = [
                kAudioAggregateDeviceNameKey: "Notetaker meeting audio",
                kAudioAggregateDeviceUIDKey: UUID().uuidString,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: desc.uuid.uuidString]]
            ]
            try Self.check(AudioHardwareCreateAggregateDevice(config as CFDictionary, &device), "connect to this app")
            var format = AudioStreamBasicDescription()
            var prop = Self.address(kAudioTapPropertyFormat)
            var size = UInt32(MemoryLayout.size(ofValue: format))
            try Self.check(AudioObjectGetPropertyData(tap, &prop, 0, nil, &size, &format), "read the audio format")
            guard let input = AVAudioFormat(streamDescription: &format),
                  let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 2, interleaved: true),
                  let converter = AVAudioConverter(from: input, to: output) else {
                throw NSError(domain: "Notetaker", code: 23, userInfo: [NSLocalizedDescriptionKey: "Unsupported meeting audio format."])
            }
            let bytesPerFrame = Int(format.mBytesPerFrame)
            try Self.check(AudioDeviceCreateIOProcIDWithBlock(&ioProc, device, queue) { [weak self] _, buffers, timestamp, _, _ in
                guard bytesPerFrame > 0, let source = AVAudioPCMBuffer(pcmFormat: input, bufferListNoCopy: buffers),
                      source.frameLength > 0 else { return }
                let capacity = AVAudioFrameCount(ceil(Double(source.frameLength) * output.sampleRate / input.sampleRate)) + 32
                guard let destination = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return }
                var consumed = false
                var error: NSError?
                let status = converter.convert(to: destination, error: &error) { _, flag in
                    flag.pointee = consumed ? .noDataNow : .haveData
                    if consumed { return nil }
                    consumed = true
                    return source
                }
                guard status != .error, let data = destination.floatChannelData, destination.frameLength > 0 else { return }
                let time = CMClockMakeHostTimeFromSystemUnits(timestamp.pointee.mHostTime).seconds
                self?.onSamples(time, Array(UnsafeBufferPointer(start: data[0], count: Int(destination.frameLength) * 2)))
            }, "read meeting audio")
            try Self.check(AudioDeviceStart(device, ioProc), "start the audio device")
            let timer = DispatchSource.makeTimerSource(queue: queue)
            timer.schedule(deadline: .now() + 1, repeating: 1)
            timer.setEventHandler { [weak self] in self?.refreshProcesses() }
            monitor = timer
            timer.resume()
        } catch {
            stop()
            throw error
        }
    }

    private func refreshProcesses() {
        do {
            let next = try processObjects()
            guard next != included, let description else { return }
            guard !next.isEmpty else { throw Self.appUnavailable }
            description.processes = next
            var value = Unmanaged.passUnretained(description).toOpaque()
            var prop = Self.address(kAudioTapPropertyDescription)
            try Self.check(AudioObjectSetPropertyData(tap, &prop, 0, nil, UInt32(MemoryLayout.size(ofValue: value)), &value), "update the meeting app’s audio")
            included = next
        } catch {
            monitor?.cancel()
            onError?(error)
        }
    }

    func stop() {
        monitor?.cancel()
        monitor = nil
        queue.sync {}
        if let ioProc {
            AudioDeviceStop(device, ioProc)
            AudioDeviceDestroyIOProcID(device, ioProc)
            self.ioProc = nil
        }
        if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device); device = kAudioObjectUnknown }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap); tap = kAudioObjectUnknown }
    }
}
