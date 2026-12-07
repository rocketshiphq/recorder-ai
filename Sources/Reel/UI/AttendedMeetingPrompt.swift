import AppKit
import SwiftUI

@MainActor
final class AttendedMeetingPrompt {
    private let onRecord: () -> Void
    private let onSkip: () -> Void
    private let onAlwaysRecord: () -> Void
    private var panel: MeetingPromptPanel?
    private var countdown: MeetingPromptCountdown?

    var isVisible: Bool {
        guard let panel else { return false }
        return panel.isVisible && panel.isOnActiveSpace
    }

    init(onRecord: @escaping () -> Void, onSkip: @escaping () -> Void, onAlwaysRecord: @escaping () -> Void) {
        self.onRecord = onRecord
        self.onSkip = onSkip
        self.onAlwaysRecord = onAlwaysRecord
    }

    func show(title: String, secondsRemaining: Int?) {
        show(title: title, secondsRemaining: secondsRemaining, callWindowID: nil)
    }

    func show(title: String, secondsRemaining: Int?, callWindowID: CGWindowID?, allowsAutoStartOptIn: Bool = true) {
        dismiss()
        guard let screen = Self.screen(containing: callWindowID) ?? NSScreen.main ?? NSScreen.screens.first else { return }
        let panel = MeetingPromptPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                       backing: .buffered, defer: false)
        panel.title = "Meeting detected"
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true

        let countdown = MeetingPromptCountdown(secondsRemaining: secondsRemaining)
        let record = { [weak self, weak panel] in
            guard let self else { return }
            self.finish(panel, with: self.onRecord)
        }
        let skip = { [weak self, weak panel] in
            guard let self else { return }
            self.finish(panel, with: self.onSkip)
        }
        let enableAutoStart = { [weak self, weak panel] in
            guard let self else { return }
            self.finish(panel, with: self.onAlwaysRecord)
        }
        panel.onClose = skip
        let visible = screen.visibleFrame
        let content = NSHostingView(rootView: MeetingPromptView(
            title: title, width: min(374, visible.width - 32), countdown: countdown,
            allowsAutoStartOptIn: allowsAutoStartOptIn, record: record,
            skip: skip, enableAutoStart: enableAutoStart
        ))
        panel.contentView = content
        let size = content.fittingSize
        panel.setFrame(NSRect(x: visible.maxX - size.width - 16, y: visible.maxY - size.height - 16,
                              width: size.width, height: size.height), display: false)

        self.panel = panel
        self.countdown = countdown
        panel.orderFrontRegardless()
    }

    func update(secondsRemaining: Int) {
        guard isVisible, countdown?.secondsRemaining != nil else { return }
        countdown?.secondsRemaining = secondsRemaining
    }

    func dismiss() {
        let previous = panel
        panel = nil
        countdown = nil
        previous?.orderOut(nil)
    }

    private func finish(_ candidate: MeetingPromptPanel?, with action: () -> Void) {
        guard let candidate, candidate === panel, isVisible else { return }
        dismiss()
        action()
    }

    private static func screen(containing windowID: CGWindowID?) -> NSScreen? {
        guard let windowID,
              let primary = NSScreen.screens.first,
              let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, windowID) as? [[String: Any]],
              let window = windows.first(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == windowID }),
              let rawBounds = window[kCGWindowBounds as String] as? [String: Any],
              let bounds = CGRect(dictionaryRepresentation: rawBounds as CFDictionary) else { return nil }
        let frame = CGRect(x: bounds.minX, y: primary.frame.maxY - bounds.maxY,
                           width: bounds.width, height: bounds.height)
        let screens = NSScreen.screens.filter { $0.frame.intersects(frame) }
        return screens.max {
            let a = $0.frame.intersection(frame)
            let b = $1.frame.intersection(frame)
            return a.width * a.height < b.width * b.height
        }
    }
}

private final class MeetingPromptPanel: NSPanel {
    var onClose: (() -> Void)?

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    override func close() {
        if let onClose {
            onClose()
        } else {
            super.close()
        }
    }
}

@MainActor
private final class MeetingPromptCountdown: ObservableObject {
    @Published var secondsRemaining: Int?

    init(secondsRemaining: Int?) {
        self.secondsRemaining = secondsRemaining
    }
}

private struct MeetingPromptView: View {
    let title: String
    let width: CGFloat
    @ObservedObject var countdown: MeetingPromptCountdown
    let allowsAutoStartOptIn: Bool
    let record: () -> Void
    let skip: () -> Void
    let enableAutoStart: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Label("Meeting detected", systemImage: "waveform")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                Button(action: skip) {
                    Image(systemName: "xmark").font(.callout.weight(.semibold))
                        .frame(width: 26, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Close and skip this call")
                .help("Close and skip this call")
            }
            Text(title)
                .font(.subheadline.weight(.semibold))
                .lineLimit(2)
                .help(title)
            Text("Notetaker uses the meeting app’s audio to take notes on this Mac. Other audible tabs in the same browser may be included. Your microphone follows your recording options. No video is captured. Let people know before recording.")
                .font(.callout)
                .foregroundStyle(.secondary)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) { actions }
                VStack(alignment: .leading, spacing: 8) { actions }
            }

            if countdown.secondsRemaining == nil, allowsAutoStartOptIn {
                VStack(alignment: .leading, spacing: 4) {
                    Button("Turn on auto-start", action: enableAutoStart)
                        .buttonStyle(.link)
                        .font(.callout)
                    Text("Take notes automatically when you join a call.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(14)
        .frame(width: width, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 13))
        .overlay {
            RoundedRectangle(cornerRadius: 13)
                .strokeBorder(Color(nsColor: .separatorColor))
                .allowsHitTesting(false)
        }
    }

    @ViewBuilder private var actions: some View {
        Button(action: record) {
            HStack(spacing: 8) {
                Text("Start notes")
                if let seconds = countdown.secondsRemaining {
                    Text("\(seconds)s")
                        .monospacedDigit()
                        .accessibilityLabel("Automatic start in \(seconds) seconds")
                }
            }
        }
        .buttonStyle(ReelProminentButtonStyle())
    }
}
