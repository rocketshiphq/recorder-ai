import AVFoundation
import XCTest
@testable import ReelAppRuntime

final class NativeSpeechTests: XCTestCase {
    private enum Failure: Error { case finalize, results }

    private actor Analyzer: SpeechFileAnalyzer {
        let last: CMTime?
        let failFinalization: Bool
        private(set) var finalized: CMTime?
        private(set) var cancelled = false

        init(last: CMTime? = .zero, failFinalization: Bool = false) {
            self.last = last
            self.failFinalization = failFinalization
        }

        func analyzeSequence(from file: AVAudioFile) async throws -> CMTime? { last }
        func finalizeAndFinish(through time: CMTime) async throws {
            if failFinalization { throw Failure.finalize }
            finalized = time
        }
        func cancelAndFinishNow() async { cancelled = true }
    }

    private func fixture() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).caf")
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 160))
        buffer.frameLength = 160
        buffer.floatChannelData![0].initialize(repeating: 0, count: 160)
        try file.write(from: buffer)
        return url
    }

    func testFinalizesThroughLastFrameAndReturnsCollectorOutput() async throws {
        let url = try fixture()
        defer { try? FileManager.default.removeItem(at: url) }
        let last = CMTime(value: 160, timescale: 16_000)
        let analyzer = Analyzer(last: last)
        let result = try await analyzer.analyzeFile(url, collecting: Task { ["one", "two"] })
        let finalized = await analyzer.finalized
        let cancelled = await analyzer.cancelled
        XCTAssertEqual(result, ["one", "two"])
        XCTAssertEqual(finalized, last)
        XCTAssertFalse(cancelled)
    }

    func testNoLastFrameClosesAnalyzerWithoutFinalizing() async throws {
        let url = try fixture()
        defer { try? FileManager.default.removeItem(at: url) }
        let analyzer = Analyzer(last: nil)
        let result = try await analyzer.analyzeFile(url, collecting: Task { "" })
        let finalized = await analyzer.finalized
        let cancelled = await analyzer.cancelled
        XCTAssertEqual(result, "")
        XCTAssertNil(finalized)
        XCTAssertTrue(cancelled)
    }

    func testFinalizationFailureCancelsCollectorAndAnalyzer() async throws {
        let url = try fixture()
        defer { try? FileManager.default.removeItem(at: url) }
        let analyzer = Analyzer(failFinalization: true)
        let collector = Task { try await Task.sleep(for: .seconds(5)) }
        do {
            try await analyzer.analyzeFile(url, collecting: collector)
            XCTFail("Expected failure")
        } catch Failure.finalize {}
        let cancelled = await analyzer.cancelled
        XCTAssertTrue(collector.isCancelled)
        XCTAssertTrue(cancelled)
    }

    func testCollectorFailureIsPreserved() async throws {
        let url = try fixture()
        defer { try? FileManager.default.removeItem(at: url) }
        let analyzer = Analyzer()
        let collector = Task<Void, Error> { throw Failure.results }
        do {
            try await analyzer.analyzeFile(url, collecting: collector)
            XCTFail("Expected failure")
        } catch Failure.results {}
        let cancelled = await analyzer.cancelled
        XCTAssertTrue(cancelled)
    }
}

final class NativePCMTests: XCTestCase {
    func testMeterReadsFirstChannelAndHandlesEmptyInput() throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4))
        XCTAssertEqual(NativePCM.rms(input), 0)
        input.frameLength = 4
        input.floatChannelData![0].update(from: [0, -0.5, 0.5, 0], count: 4)
        input.floatChannelData![1].initialize(repeating: 1, count: 4)
        XCTAssertEqual(NativePCM.rms(input), sqrt(0.125), accuracy: 0.00001)
    }

    func testDictationResamplesSuccessiveBuffersWithoutReplayingInput() throws {
        let mic = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let target = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let converter = try XCTUnwrap(AVAudioConverter(from: mic, to: target))
        converter.primeMethod = .none
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: mic, frameCapacity: 4800))
        XCTAssertNil(converter.convertChunk(input))
        input.frameLength = 4800
        var frames: AVAudioFrameCount = 0
        for amplitude: Float in [0.25, -0.5, 0] {
            input.floatChannelData![0].initialize(repeating: amplitude, count: 4800)
            let output = try XCTUnwrap(converter.convertChunk(input, extraFrames: 16))
            XCTAssertEqual(output.format, target)
            frames += output.frameLength
            guard output.frameLength > 800 else { return XCTFail("Missing audio chunk") }
            XCTAssertEqual(output.floatChannelData![0][800], amplitude, accuracy: 0.001)
        }
        // A streaming resampler can hold back part of a chunk and emit it on later calls.
        XCTAssertLessThanOrEqual(frames, 4800)
        XCTAssertGreaterThan(frames, 4400)
    }

    func testMeetingStereoPreservesBothChannelsAndOwnsItsSamples() throws {
        let inputFormat = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        let outputFormat = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000,
                                                      channels: 2, interleaved: true))
        let converter = try XCTUnwrap(AVAudioConverter(from: inputFormat, to: outputFormat))
        let input = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: 256))
        input.frameLength = 256
        input.floatChannelData![0].initialize(repeating: 0.25, count: 256)
        input.floatChannelData![1].initialize(repeating: -0.5, count: 256)
        let output = try XCTUnwrap(converter.convertChunk(input))
        input.floatChannelData![0][0] = 0
        XCTAssertEqual(output.format, outputFormat)
        XCTAssertEqual(output.frameLength, 256)
        XCTAssertEqual(output.floatChannelData![0][0], 0.25)
        XCTAssertEqual(output.floatChannelData![0][1], -0.5)
    }
}
