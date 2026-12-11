import ReelCore
import SwiftUI

struct FinishedClipView: View {
    @ObservedObject var model: AppModel
    let id: String
    let showLibrary: () -> Void

    let dismiss: () -> Void

    var body: some View {
        let clip = model.recording(id: id)
        let visibleClip = clip?.discardRequested == true ? nil : clip
        FinishedClipCard(status: status, title: visibleClip?.title,
                         thumbnailURL: visibleClip.flatMap { $0.hasThumbnail ? model.library.thumbnailURL(for: $0) : nil },
                         manualCopyURL: manualCopyURL, showLibrary: showLibrary, dismiss: dismiss)
    }

    private var manualCopyURL: URL? {
        switch sharing {
        case .publishing(_, .copied), .ready(_, .copied): nil
        default: sharing?.url
        }
    }

    private var sharing: AppModel.FinishedClipState.Sharing? {
        guard let clip = model.recording(id: id), clip.discardRequested != true,
              let state = model.finishedClip, state.id == id else { return nil }
        if state.sharing != .local,
           (state.accountGeneration != model.accountGeneration || clip.access.isExpired()) { return .shareFailed }
        return state.sharing
    }

    private var status: String {
        guard let clip = model.recording(id: id), clip.discardRequested != true else { return "Recording removed" }
        let saved = clip.captureState == .complete || clip.captureState == .recovered
        let saveFailed = model.captureSaveErrors[id] != nil
        switch sharing {
        case .publishing(_, .copied):
            return saveFailed ? "Link copied. Uploading. Couldn’t save on this Mac." : "Link copied. Finishing upload…"
        case .publishing(_, .failed):
            return "Couldn’t copy the link. Finishing upload…"
        case .publishing:
            return saveFailed ? "Uploading. Couldn’t save on this Mac." : "Finishing upload…"
        case .ready(_, .copied):
            return saveFailed ? "Link copied. Couldn’t save on this Mac." : "Link copied"
        case .ready(_, .failed):
            return saveFailed ? "Couldn’t copy the link or save on this Mac." : "Share link ready. Couldn’t copy it."
        case .ready:
            return saveFailed ? "Share link ready. Couldn’t save on this Mac." : "Share link ready"
        case .preparing:
            return saveFailed ? "Uploading. Couldn’t save on this Mac." : "Finishing upload…"
        case .shareFailed:
            return saveFailed ? "Couldn’t share or save the recording" : "Couldn’t share the recording"
        default:
            if saveFailed { return "Couldn’t finish saving the recording" }
            return saved ? "Saved on this Mac" : "Saving recording…"
        }
    }
}

struct FinishedClipCard: View {
    let status: String
    let title: String?
    let thumbnailURL: URL?
    let manualCopyURL: URL?
    let showLibrary: () -> Void
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Group {
                if let thumbnailURL, let image = NSImage(contentsOf: thumbnailURL) {
                    Image(nsImage: image).resizable().scaledToFill()
                } else {
                    ReelPanelPalette.Dark.salmon.opacity(0.13)
                        .overlay(Image(systemName: "video.fill").foregroundStyle(ReelPanelPalette.Dark.salmon))
                }
            }
            .frame(width: 64, height: 45)
            .clipShape(RoundedRectangle(cornerRadius: 7))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 5) {
                Text(status)
                    .font(ReelTypography.headline)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                if let title {
                    Text(title).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.Dark.muted).lineLimit(1).help(title)
                }
                if let manualCopyURL {
                    Text(manualCopyURL.absoluteString)
                        .font(ReelTypography.caption).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button("Show in library", action: showLibrary)
                    .buttonStyle(ReelProminentButtonStyle())
                    .padding(.top, 3)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button(action: dismiss) {
                Image(systemName: "xmark").font(ReelTypography.caption.weight(.semibold))
                    .foregroundStyle(ReelPanelPalette.Dark.muted).frame(width: 22, height: 22)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss recording notification")
            .help("Dismiss")
        }
        .padding(14)
        .frame(width: 358)
        .background(ReelPanelPalette.Dark.panel, in: RoundedRectangle(cornerRadius: 14))
        .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(ReelPanelPalette.Dark.ivory.opacity(0.16)))
        .environment(\.colorScheme, .dark)
    }
}
