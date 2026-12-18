import ImageIO
import SwiftUI

/// Retain the decoded preview while progress and status update the surrounding view.
struct RecordingThumbnail<Placeholder: View>: View {
    let url: URL?
    @ViewBuilder let placeholder: () -> Placeholder
    @State private var preview: (url: URL, image: CGImage)?

    var body: some View {
        Group {
            if let preview, preview.url == url {
                Image(decorative: preview.image, scale: 1).resizable().scaledToFill()
            } else {
                placeholder()
            }
        }
        .task(id: url) {
            guard let url else { preview = nil; return }
            guard preview?.url != url else { return }
            let image = await Task.detached(priority: .utility) {
                RecordingPreview.decode(url)
            }.value
            guard !Task.isCancelled else { return }
            preview = image.map { (url, $0) }
        }
    }
}

enum RecordingPreview {
    static func decode(_ url: URL) -> CGImage? {
        guard url.isFileURL, let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: 256
        ] as CFDictionary)
    }
}
