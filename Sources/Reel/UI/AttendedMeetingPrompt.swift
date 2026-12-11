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

    func show(title: String, secondsRemaining: Int?, callWindowID: CGWindowID?, allowsAutoStartOptIn: Bool = true,
              sharesRecording: Bool = false) {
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
            title: title, width: min(418, visible.width - 24), countdown: countdown,
            allowsAutoStartOptIn: allowsAutoStartOptIn, sharesRecording: sharesRecording, record: record,
            skip: skip, enableAutoStart: enableAutoStart
        ))
        panel.contentView = content
        let size = content.fittingSize
        panel.setFrame(NSRect(x: (visible.midX - size.width / 2).rounded(), y: visible.minY + 8,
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
    let sharesRecording: Bool
    let record: () -> Void
    let skip: () -> Void
    let enableAutoStart: () -> Void

    private let cardColor = ReelPanelPalette.MeetingPrompt.panel
    private let borderColor = ReelPanelPalette.MeetingPrompt.boundary
    private let actionColor = ReelPanelPalette.MeetingPrompt.salmon
    private let mutedText = ReelPanelPalette.MeetingPrompt.muted
    private var actionTitle: String { countdown.secondsRemaining == nil ? "Start notes" : "Record now" }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Image(systemName: "video.fill")
                    .font(ReelTypography.ui(12, weight: .semibold))
                    .foregroundStyle(ReelPanelPalette.MeetingPrompt.salmon)
                    .accessibilityHidden(true)
                meetingDetails
                    .frame(maxWidth: .infinity, alignment: .leading)
                actions
            }
            .frame(minHeight: 50)
            if sharesRecording {
                Text("Invitees get the summary. Verified attendees can get the audio.")
                    .font(ReelTypography.caption)
                    .foregroundStyle(mutedText)
            }
        }
        .padding(.leading, 15)
        .padding(.trailing, 10)
        .padding(.vertical, 15)
        .frame(width: width - 8, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .background(cardColor, in: RoundedRectangle(cornerRadius: 16))
        .overlay {
            RoundedRectangle(cornerRadius: 16)
                .strokeBorder(borderColor, lineWidth: 1.5)
                .allowsHitTesting(false)
        }
        .padding(.horizontal, 4)
        .padding(.top, 10)
        .overlay(alignment: .topLeading) {
            Button(action: skip) {
                Image(systemName: "xmark")
                    .font(ReelTypography.ui(9, weight: .medium))
                    .foregroundStyle(mutedText)
                    .frame(width: 23, height: 23)
                    .background(cardColor, in: Circle())
                    .overlay { Circle().strokeBorder(borderColor) }
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Skip this call")
            .help("Skip this call")
            .padding(.top, 1)
        }
        .preferredColorScheme(.dark)
    }

    private var meetingDetails: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(ReelTypography.ui(13, weight: .medium))
                .foregroundStyle(ReelPanelPalette.MeetingPrompt.ivory)
                .lineLimit(1)
                .help(title)
            HStack(spacing: 5) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(ReelPanelPalette.MeetingPrompt.live)
                    .frame(width: 6, height: 6)
                    .accessibilityHidden(true)
                if let seconds = countdown.secondsRemaining {
                    Text("Recording in \(seconds)s")
                        .monospacedDigit()
                        .accessibilityLabel("Recording in \(seconds) seconds")
                } else {
                    Text("Now")
                }
            }
            .font(ReelTypography.ui(12))
            .foregroundStyle(mutedText)
            .lineLimit(1)
        }
    }

    private var actions: some View {
        HStack(spacing: 0) {
            Button(action: record) {
                HStack(spacing: 8) {
                    Image(systemName: "waveform")
                        .font(ReelTypography.ui(12, weight: .semibold))
                        .foregroundStyle(actionColor)
                        .frame(width: 24, height: 24)
                        .background(ReelPanelPalette.MeetingPrompt.deepest, in: RoundedRectangle(cornerRadius: 6))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(actionTitle)
                            .font(ReelTypography.ui(12, weight: .semibold))
                        Text(countdown.secondsRemaining == nil ? "for this meeting" : "& take notes")
                            .font(ReelTypography.ui(10, weight: .medium))
                            .foregroundStyle(ReelPanelPalette.MeetingPrompt.navyInk.opacity(0.78))
                    }
                    Spacer(minLength: 0)
                }
                .padding(.leading, 9)
                .frame(width: 135, height: 50)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(actionTitle)
            Rectangle()
                .fill(ReelPanelPalette.MeetingPrompt.boundary.opacity(0.7))
                .frame(width: 1, height: 48)
                .accessibilityHidden(true)
            Menu {
                if countdown.secondsRemaining == nil, allowsAutoStartOptIn {
                    Button("Turn on auto-start", action: enableAutoStart)
                }
                Button("Skip this call", action: skip)
            } label: {
                Image(systemName: "chevron.up")
                    .font(ReelTypography.ui(12, weight: .semibold))
                    .frame(width: 28, height: 48)
                    .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .frame(width: 29, height: 48)
            .accessibilityLabel("Recording options")
            .help("Recording options")
        }
        .foregroundStyle(ReelPanelPalette.MeetingPrompt.navyInk)
        .background(actionColor, in: RoundedRectangle(cornerRadius: 9))
        .overlay {
            RoundedRectangle(cornerRadius: 9)
                .strokeBorder(ReelPanelPalette.MeetingPrompt.boundary.opacity(0.55), lineWidth: 1)
                .allowsHitTesting(false)
        }
        .environment(\.colorScheme, .light)
        .fixedSize()
    }
}
