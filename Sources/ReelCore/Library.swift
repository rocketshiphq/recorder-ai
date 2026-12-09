import CryptoKit
import Darwin
import Foundation

/// The recordings library: one folder per recording under the active organization’s `root`,
/// with a manifest, local media (video.mp4 or meeting.m4a), and available transcript and thumbnail files.
/// The folder is the source of truth, so the library survives app reinstalls and users can
/// delete folders in Finder.
public final class LibraryStore: @unchecked Sendable {
    public let root: URL
    private let fm = FileManager.default

    public static let manifestName = "recording.json"

    public init(root: URL) {
        self.root = root
    }

    public static var defaultRoot: URL {
        OrganizationState.current.directory(under: FileManager.default.urls(for: .moviesDirectory, in: .userDomainMask)[0])
    }

    public func folder(for recording: Recording) -> URL { root.appendingPathComponent(recording.folderName, isDirectory: true) }
    public func videoURL(for r: Recording) -> URL { folder(for: r).appendingPathComponent(r.meeting?.audioOnly == true ? "meeting.m4a" : "video.mp4") }
    public func transcriptJSONURL(for r: Recording) -> URL { folder(for: r).appendingPathComponent("transcript.json") }
    public func transcriptTextURL(for r: Recording) -> URL { folder(for: r).appendingPathComponent("transcript.txt") }
    public func thumbnailURL(for r: Recording) -> URL { folder(for: r).appendingPathComponent("thumb.jpg") }

    public func ensureFolder(for r: Recording) throws -> URL {
        let url = folder(for: r)
        try fm.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    /// Newest first. Folders without a readable manifest are skipped (never deleted).
    public func load() -> [Recording] {
        recordingDirectories()
            .compactMap { readRecording(in: $0) }
            .sorted { $0.createdAt > $1.createdAt }
    }

    /// Require a readable cloud-eligible manifest for any direct or symlinked path into a library.
    public func externalCloudTranscriptionURL(for media: URL, organizationsRoot: URL? = nil) throws -> URL {
        let resolvedMedia = media.resolvingSymlinksInPath().standardizedFileURL
        let paths = Set([media.standardizedFileURL, resolvedMedia])
        var scopes = [(root: root, recordingOffset: 0)]
        if let organizationsRoot { scopes.append((root: organizationsRoot, recordingOffset: 1)) }
        for scope in scopes {
            let roots = Set([scope.root.standardizedFileURL, scope.root.resolvingSymlinksInPath().standardizedFileURL])
            for rootPath in roots {
                let rootComponents = rootPath.pathComponents
                let folderIndex = rootComponents.count + scope.recordingOffset
                for path in paths {
                    let components = path.pathComponents
                    guard components.starts(with: rootComponents) else { continue }
                    guard components.count > folderIndex + 1 else { throw IdentityError.recordingMissing }
                    let folder = components[rootComponents.count...folderIndex].reduce(rootPath) {
                        $0.appendingPathComponent($1, isDirectory: true)
                    }
                    guard let recording = readRecording(in: folder) else { throw IdentityError.recordingMissing }
                    guard !recording.usesOnDeviceMeetingTranscription else { throw IdentityError.onDeviceMeeting }
                }
            }
        }
        return resolvedMedia
    }

    private func recordingDirectories() -> [URL] {
        (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])) ?? []
    }

    private func readRecording(in directory: URL) -> Recording? {
        let manifest = directory.appendingPathComponent(Self.manifestName)
        guard let data = try? Data(contentsOf: manifest),
              var result = try? ReelJSON.decoder.decode(Recording.self, from: data) else { return nil }
        result.folderName = directory.lastPathComponent
        return result
    }

    private func locate(_ recording: Recording) -> (directory: URL, recording: Recording)? {
        let preferred = folder(for: recording)
        if let stored = readRecording(in: preferred), stored.id == recording.id {
            return (preferred, stored)
        }
        for directory in recordingDirectories() where directory != preferred {
            if let stored = readRecording(in: directory), stored.id == recording.id {
                return (directory, stored)
            }
        }
        return nil
    }

    public enum IdentityError: LocalizedError {
        case recordingMissing
        case recordingConflict
        case publisherConflict
        case onDeviceMeeting
        case meetingShareConsentRequired

        public var errorDescription: String? {
            switch self {
            case .recordingMissing: "This recording is no longer in the Library."
            case .recordingConflict: "The recording identity changed in another Reel process. Reopen the Library and try again."
            case .publisherConflict: "Sign in with the account that owns this recording."
            case .onDeviceMeeting: "This meeting is stored and transcribed on this Mac."
            case .meetingShareConsentRequired: "Confirm meeting sharing while signed in with the intended account."
            }
        }
    }

    /// First capture is the only operation allowed to create a recording manifest.
    @discardableResult
    public func insert(_ proposed: Recording) throws -> Recording {
        try proposed.validateMeetingPublisher()
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        return try withRecordingLock(proposed.id) {
            guard locate(proposed) == nil else { throw IdentityError.recordingConflict }
            let directory = folder(for: proposed)
            let data = try ReelJSON.encoder.encode(proposed)
            // Exclusive creation also protects a folder-name collision between different IDs.
            guard mkdir(directory.path, 0o777) == 0 else {
                if errno == EEXIST { throw IdentityError.recordingConflict }
                throw lockError()
            }
            do {
                try data.write(to: directory.appendingPathComponent(Self.manifestName), options: .atomic)
            } catch {
                try? fm.removeItem(at: directory)
                throw error
            }
            return proposed
        }
    }

    @discardableResult
    public func save(_ proposed: Recording) throws -> Recording {
        try updateManifest(for: proposed) { stored in
            var result = proposed
            try result.preserveIdentity(from: stored)
            try result.validateMeetingPublisher()
            result.discardRequested = stored.discardRequested
            return result
        }
    }

    /// Finalization and publishing may finish in either order. Change only local media fields.
    @discardableResult
    public func updateCapture(_ recording: Recording, state: CaptureState, duration: Double,
                              hasThumbnail: Bool? = nil, meetingStop: MeetingStopReason? = nil,
                              stoppedAt: Date? = nil) throws -> Recording {
        try updateManifest(for: recording) { stored in
            var proposal = recording
            try proposal.preserveIdentity(from: stored)
            guard stored.discardRequested != true else { throw IdentityError.recordingMissing }
            var result = stored
            result.captureState = state
            result.durationSeconds = duration
            if let hasThumbnail { result.hasThumbnail = hasThumbnail }
            if let meetingStop { result.meeting?.captureStopReason = meetingStop }
            if let stoppedAt { result.meeting?.captureStoppedAt = stoppedAt }
            return result
        }
    }

    public func beginMeetingResume(_ recording: Recording, take: MeetingResumeTake) throws -> Recording {
        try updateManifest(for: recording) { stored in
            guard MeetingResumePolicy.canResumeSavedCapture(stored),
                  stored.meeting?.calendarOccurrenceID == recording.meeting?.calendarOccurrenceID,
                  stored.meeting?.ownerUserID == recording.meeting?.ownerUserID,
                  stored.captureState == take.previousState else { throw IdentityError.recordingConflict }
            var result = stored
            result.captureState = .recording
            result.meeting?.resumeTake = take
            return result
        }
    }

    public func markMeetingResumeStarted(_ recording: Recording, takeID: UUID, at date: Date) throws -> Recording {
        try updateMeetingResume(recording, takeID: takeID) { result, take in
            var take = take
            take.resumedAt = date
            result.meeting?.resumeTake = take
        }
    }

    public func appendMeetingCaptureGap(_ recording: Recording, gap: MeetingCaptureGap) throws -> Recording {
        try updateManifest(for: recording) { stored in
            guard stored.discardRequested != true, stored.captureState == .recording,
                  stored.meeting != nil, stored.meeting?.ownerUserID == recording.meeting?.ownerUserID,
                  stored.meeting?.resumeTake?.id == recording.meeting?.resumeTake?.id else { throw IdentityError.recordingConflict }
            var result = stored
            if var take = result.meeting?.resumeTake {
                take.gaps = (take.gaps ?? []) + [gap]
                result.meeting?.resumeTake = take
            } else {
                let priorGaps = result.meeting?.captureGaps ?? []
                result.meeting?.captureGaps = priorGaps + [gap]
            }
            return result
        }
    }

    public func endMeetingResume(_ recording: Recording, takeID: UUID, duration: Double? = nil,
                                 stop: MeetingStopReason = .unknown, stoppedAt: Date? = nil) throws -> Recording {
        try updateMeetingResume(recording, takeID: takeID) { result, take in
            guard let duration, let resumedAt = take.resumedAt else {
                result.captureState = take.previousState
                result.meeting?.resumeTake = nil
                return
            }
            guard duration.isFinite, duration > result.durationSeconds else { throw IdentityError.recordingConflict }
            let priorEnd = result.meeting?.captureStoppedAt ?? result.createdAt.addingTimeInterval(result.durationSeconds)
            var gaps = result.meeting?.captureGaps ?? []
            if resumedAt > priorEnd {
                gaps.append(.init(interruptedAt: priorEnd, resumedAt: resumedAt, mediaOffsetSeconds: result.durationSeconds))
            }
            gaps.append(contentsOf: take.gaps ?? [])
            result.meeting?.captureGaps = gaps.isEmpty ? nil : gaps
            result.captureState = .complete
            result.durationSeconds = duration
            result.transcriptStatus = .pending
            result.summary = nil
            result.summaryEngine = nil
            result.meeting?.resumeTake = nil
            result.meeting?.captureStopReason = stop
            result.meeting?.captureStoppedAt = stoppedAt
            if result.meeting?.deliveryStatus == .noSpeech, result.meeting?.deliveryEnvelope == nil {
                result.meeting?.deliveryStatus = .pending
            }
            if result.meeting?.deliveryReceipt == nil, result.meeting?.deliveryEnvelope != nil {
                result.meeting?.deliveryStatus = .reviewRequired
                result.meeting?.reviewedDeliveryEnvelopeHash = nil
            }
        }
    }

    private func updateMeetingResume(_ recording: Recording, takeID: UUID,
                                     _ update: (inout Recording, MeetingResumeTake) throws -> Void) throws -> Recording {
        try updateManifest(for: recording) { stored in
            guard stored.discardRequested != true, let take = stored.meeting?.resumeTake,
                  take.id == takeID, stored.meeting?.ownerUserID == recording.meeting?.ownerUserID
            else { throw IdentityError.recordingConflict }
            var result = stored
            try update(&result, take)
            return result
        }
    }

    public func requestDiscard(_ recording: Recording) throws -> Recording {
        try updateManifest(for: recording) { stored in
            var proposal = recording
            try proposal.preserveIdentity(from: stored)
            var result = stored
            result.discardRequested = true
            return result
        }
    }

    /// First binding uses the latest manifest under the same lock as ordinary writes and deletion.
    public func bindForPublication(_ recording: Recording, ownerUID: String, meetingConsentUID: String? = nil) throws -> Recording {
        try updateManifest(for: recording) { stored in
            guard stored.discardRequested != true else { throw IdentityError.recordingMissing }
            var proposal = recording
            try proposal.preserveIdentity(from: stored)
            var result = stored
            if let meeting = result.meeting {
                guard !meeting.onDeviceTranscription else { throw IdentityError.onDeviceMeeting }
                guard meetingConsentUID == ownerUID else { throw IdentityError.meetingShareConsentRequired }
                guard meeting.ownerUserID == nil || meeting.ownerUserID == ownerUID else { throw IdentityError.publisherConflict }
                result.meeting?.ownerUserID = ownerUID
            }
            guard result.bindToPublisher(ownerUID) else { throw IdentityError.publisherConflict }
            return result
        }
    }

    private func updateManifest(for recording: Recording, _ modify: (Recording) throws -> Recording) throws -> Recording {
        guard fm.fileExists(atPath: root.path) else { throw IdentityError.recordingMissing }
        return try withRecordingLock(recording.id) {
            guard let (directory, stored) = locate(recording) else { throw IdentityError.recordingMissing }
            var result = try modify(stored)
            result.folderName = directory.lastPathComponent
            let manifest = directory.appendingPathComponent(Self.manifestName)
            try ReelJSON.encoder.encode(result).write(to: manifest, options: .atomic)
            return result
        }
    }

    private func withRecordingLock<T>(_ id: String, _ action: () throws -> T) throws -> T {
        // Keep the inode under the library root so Finder renames, manifest replacements,
        // and moving a recording to Trash cannot split cooperating processes across locks.
        let directory = root.appendingPathComponent(".recording-locks", isDirectory: true)
        guard mkdir(directory.path, 0o700) == 0 || errno == EEXIST else { throw lockError() }
        let key = SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
        let descriptor = open(directory.appendingPathComponent(key).path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard descriptor >= 0 else { throw lockError() }
        defer { close(descriptor) }
        while flock(descriptor, LOCK_EX) != 0 {
            if errno != EINTR { throw lockError() }
        }
        defer { flock(descriptor, LOCK_UN) }
        return try action()
    }

    /// Held from the first manifest write until a capture has been saved. A second
    /// Reel process must never treat that recording as interrupted. The kernel
    /// releases the lock if the capturing process exits or crashes.
    public final class CaptureLease: @unchecked Sendable {
        private let descriptor: Int32
        fileprivate init(descriptor: Int32) { self.descriptor = descriptor }
        deinit { flock(descriptor, LOCK_UN); close(descriptor) }
    }

    private func captureLockDescriptor(_ id: String) -> Int32? {
        let directory = root.appendingPathComponent(".capture-locks", isDirectory: true)
        guard mkdir(directory.path, 0o700) == 0 || errno == EEXIST else { return nil }
        let key = SHA256.hash(data: Data(id.utf8)).map { String(format: "%02x", $0) }.joined()
        let descriptor = open(directory.appendingPathComponent(key).path, O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0o600)
        return descriptor >= 0 ? descriptor : nil
    }

    /// nil when another capture already holds this recording.
    public func beginCapture(_ id: String) -> CaptureLease? {
        guard let descriptor = captureLockDescriptor(id) else { return nil }
        guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { close(descriptor); return nil }
        return CaptureLease(descriptor: descriptor)
    }

    /// True while any process, this one included, is still capturing the recording.
    public func isCaptureLive(_ id: String) -> Bool {
        guard let descriptor = captureLockDescriptor(id) else { return false }
        defer { close(descriptor) }
        if flock(descriptor, LOCK_EX | LOCK_NB) == 0 { flock(descriptor, LOCK_UN); return false }
        return errno == EWOULDBLOCK
    }

    private func lockError() -> POSIXError {
        POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }

    /// Moves the folder to the Trash when recoverable and possible, else removes it.
    public func delete(_ r: Recording, recoverable: Bool = true) throws {
        guard fm.fileExists(atPath: root.path) else { return }
        try withRecordingLock(r.id) {
            guard let (directory, _) = locate(r) else { return }
            if recoverable {
                do { try fm.trashItem(at: directory, resultingItemURL: nil) }
                catch { try fm.removeItem(at: directory) }
            } else {
                try fm.removeItem(at: directory)
            }
        }
    }
}
