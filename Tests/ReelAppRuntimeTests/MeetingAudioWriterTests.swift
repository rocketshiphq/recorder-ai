import AVFoundation
import ReelCore
import XCTest
@testable import ReelAppRuntime

final class MeetingAudioWriterTests: XCTestCase {
    func testMeetingFragmentsAndFinalMediaHaveAnAudioTrackOnly() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let segments = folder.appendingPathComponent("segments")
        let writer = try SegmentedWriter(directory: segments, size: PixelSize(width: 0, height: 0), fps: 15, audio: true, video: false)
        XCTAssertNil(writer.adaptor)
        try writer.start()
        writer.appendAudio(samples: Array(repeating: 0.1, count: 48_000 * 2), startFrame: 0)
        let log = try await writer.finish(endTime: 1)
        let final = folder.appendingPathComponent("meeting.m4a")
        try await PostProcessor.assemble(segments: segments, log: log, output: final)
        for media in [segments.appendingPathComponent(RemoteFile.initSegment.rawValue), final] {
            let asset = AVURLAsset(url: media)
            let audioTracks = try await asset.loadTracks(withMediaType: .audio)
            let videoTracks = try await asset.loadTracks(withMediaType: .video)
            XCTAssertEqual(audioTracks.count, 1)
            XCTAssertTrue(videoTracks.isEmpty)
        }
    }
}
