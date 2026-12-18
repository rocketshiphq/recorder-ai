import AppKit
import XCTest
@testable import ReelAppRuntime

final class RecordingPreviewTests: XCTestCase {
    func testPreviewUsesBoundedLocalImagesOnly() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".jpg")
        defer { try? FileManager.default.removeItem(at: url) }
        XCTAssertNil(RecordingPreview.decode(URL(string: "https://example.invalid/thumb.jpg")!))
        try Data("broken".utf8).write(to: url)
        XCTAssertNil(RecordingPreview.decode(url))
        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 512,
            bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        try XCTUnwrap(bitmap.representation(using: .jpeg, properties: [:])).write(to: url)
        let image = try XCTUnwrap(RecordingPreview.decode(url))
        XCTAssertEqual(image.width, 256)
        XCTAssertEqual(image.height, 128)
    }
}
