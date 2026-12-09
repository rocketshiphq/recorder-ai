import Foundation
import ReelCore

@MainActor
enum MeetingContinuation {
    static func folder(for take: MeetingResumeTake, recording: Recording, in library: LibraryStore) -> URL {
        library.folder(for: recording).appendingPathComponent(".resume-\(take.id.uuidString)", isDirectory: true)
    }

    static func segments(for take: MeetingResumeTake, recording: Recording, in library: LibraryStore) -> URL {
        folder(for: take, recording: recording, in: library)
            .appendingPathComponent(SegmentLog.directoryName, isDirectory: true)
    }

    static func prepare(_ recording: Recording, model: AppModel) throws -> Recording {
        let take = MeetingResumeTake(previousState: recording.captureState)
        let directory = folder(for: take, recording: recording, in: model.library)
        let media = model.library.videoURL(for: recording)
        let attributes = try media.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
        guard attributes.isRegularFile == true, attributes.isSymbolicLink != true else {
            throw CocoaError(.fileReadCorruptFile)
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        do {
            // Assembly replaces the canonical file atomically. Keep this inode as the original.
            let prior = directory.appendingPathComponent("prior.m4a")
            do { try FileManager.default.linkItem(at: media, to: prior) }
            catch { try FileManager.default.copyItem(at: media, to: prior) }
            let updated = try model.library.beginMeetingResume(recording, take: take)
            model.updateRecordingList(updated)
            return updated
        } catch {
            try? FileManager.default.removeItem(at: directory)
            throw error
        }
    }

    static func cancel(_ recording: Recording, model: AppModel) throws {
        guard let take = recording.meeting?.resumeTake else { return }
        let directory = folder(for: take, recording: recording, in: model.library)
        let prior = directory.appendingPathComponent("prior.m4a")
        let current = model.library.videoURL(for: recording)
        let files = FileManager.default
        let baseline = try files.attributesOfItem(atPath: prior.path)[.systemFileNumber] as? NSNumber
        let stored = (try? files.attributesOfItem(atPath: current.path)[.systemFileNumber]) as? NSNumber
        if let baseline, baseline != stored {
            // Assembly may have published media just before a crash prevented the manifest commit.
            let staged = directory.appendingPathComponent(".restore-\(UUID().uuidString).m4a")
            defer { try? files.removeItem(at: staged) }
            try files.linkItem(at: prior, to: staged)
            if stored != nil { _ = try files.replaceItemAt(current, withItemAt: staged) }
            else { try files.moveItem(at: staged, to: current) }
        }
        let restored = try model.library.endMeetingResume(recording, takeID: take.id)
        model.updateRecordingList(restored)
        try? files.removeItem(at: directory)
    }

    static func finish(_ recording: Recording, log: SegmentLog, stop: MeetingStopReason,
                       stoppedAt: Date?, model: AppModel) async throws {
        guard let take = recording.meeting?.resumeTake, let start = take.resumedAt else {
            throw CocoaError(.fileReadCorruptFile)
        }
        let directory = folder(for: take, recording: recording, in: model.library)
        let segments = segments(for: take, recording: recording, in: model.library)
        let continuation = directory.appendingPathComponent("continued.m4a")
        let prior = directory.appendingPathComponent("prior.m4a")
        let media = model.library.videoURL(for: recording)
        let duration = try await Task.detached(priority: .utility) {
            try await PostProcessor.assemble(segments: segments, log: log, output: continuation)
            return try await PostProcessor.appendMeetingAudio(original: prior, continuation: continuation, output: media)
        }.value
        let ended = stoppedAt ?? start.addingTimeInterval(log.totalDuration)
        let finished = try model.library.endMeetingResume(recording, takeID: take.id, duration: duration, stop: stop, stoppedAt: ended)
        model.updateRecordingList(finished)
        try? FileManager.default.removeItem(at: continuation)
        model.captureSaveErrors.removeValue(forKey: recording.id)
    }
}
