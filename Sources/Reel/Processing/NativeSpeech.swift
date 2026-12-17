// Copyright (c) 2026 Reel contributors. MIT License.
import AVFoundation
import Foundation
import Speech

@available(macOS 26, iOS 26, *)
enum NativeSpeech {
    static func supportedLocale(for requested: Locale) async -> Locale? {
        guard SpeechTranscriber.isAvailable else { return nil }
        return await SpeechTranscriber.supportedLocale(equivalentTo: requested)
    }

    /// The caller chooses its modules and whether a language should stay resident.
    /// Unsupported languages are a normal fallback, distinct from installation errors.
    @MainActor
    static func prepare(
        _ modules: [any SpeechModule], reserving locales: [Locale] = [],
        onProgress: (@MainActor (Double) -> Void)? = nil
    ) async throws -> Bool {
        switch await AssetInventory.status(forModules: modules) {
        case .installed: break
        case .unsupported: return false
        default:
            if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                try Task.checkCancellation()
                let poll = onProgress.map { update in
                    update(0)
                    let progress = request.progress
                    return Task { @MainActor in
                        while !Task.isCancelled {
                            update(progress.fractionCompleted)
                            try? await Task.sleep(for: .milliseconds(250))
                        }
                    }
                }
                defer { poll?.cancel() }
                try await withTaskCancellationHandler {
                    try await request.downloadAndInstall()
                } onCancel: {
                    poll?.cancel()
                }
            }
        }
        try Task.checkCancellation()
        for locale in locales {
            _ = try? await AssetInventory.reserve(locale: locale)
        }
        return true
    }
}

/// File analyzers can produce word runs or whole segments. Keep the collector
/// product-specific and always close the input side before awaiting its output.
protocol SpeechFileAnalyzer: Sendable {
    func analyzeSequence(from file: AVAudioFile) async throws -> CMTime?
    func finalizeAndFinish(through time: CMTime) async throws
    func cancelAndFinishNow() async
}

@available(macOS 26, iOS 26, *)
extension SpeechAnalyzer: SpeechFileAnalyzer {}

extension SpeechFileAnalyzer {
    func analyzeFile<Output: Sendable>(
        _ url: URL, collecting collector: Task<Output, Error>
    ) async throws -> Output {
        do {
            let file = try AVAudioFile(forReading: url)
            if let last = try await analyzeSequence(from: file) {
                try await finalizeAndFinish(through: last)
            } else {
                await cancelAndFinishNow()
            }
            return try await collector.value
        } catch {
            collector.cancel()
            await cancelAndFinishNow()
            throw error
        }
    }
}

/// Live audio arrives one buffer at a time. The caller owns the converter for
/// the stream and sets its priming policy. A gap between taps is not EOF.
extension AVAudioConverter {
    func convertChunk(_ source: AVAudioPCMBuffer, extraFrames: AVAudioFrameCount = 32,
                      onError: ((NSError?) -> Void)? = nil) -> AVAudioPCMBuffer? {
        guard source.frameLength > 0 else { return nil }
        let frames = ceil(Double(source.frameLength) * outputFormat.sampleRate / inputFormat.sampleRate)
        let capacity = AVAudioFrameCount(frames) + extraFrames
        guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return nil }
        nonisolated(unsafe) var supplied = false
        var error: NSError?
        let status = convert(to: output, error: &error) { _, flag in
            flag.pointee = supplied ? .noDataNow : .haveData
            if supplied { return nil }
            supplied = true
            return source
        }
        guard status != .error else {
            onError?(error)
            return nil
        }
        return output.frameLength > 0 ? output : nil
    }
}

enum NativePCM {
    /// Linear RMS. Each product maps it to its own display scale.
    static func rms(_ samples: UnsafeBufferPointer<Float>) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sum: Float = 0
        for sample in samples { sum += sample * sample }
        return (sum / Float(samples.count)).squareRoot()
    }

    static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let samples = buffer.floatChannelData?[0] else { return 0 }
        return rms(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)))
    }
}
