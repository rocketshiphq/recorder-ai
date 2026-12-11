import AppKit
import ReelCore
import SwiftUI

struct MeetingSetupView: View {
    @ObservedObject var setup: MeetingSetupModel
    @ObservedObject private var accountModel = AppModel.shared
    @ObservedObject private var joining = MeetingJoinCoordinator.shared
    @State private var showAppleCalendars = false
    let onFinish: () -> Void
    let onLater: () -> Void
    let onManageCalendars: () -> Void
    @Environment(\.colorScheme) private var colorScheme

    private let steps = [
        (title: "Choose calendars", icon: "calendar"),
        (title: "Mac permissions", icon: "macwindow"),
        (title: "Review and finish", icon: "checkmark.shield")
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            header

            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if showResult {
                        result
                    } else {
                        switch setup.step {
                        case 0: calendars
                        case 1: permissions
                        default: review
                        }
                    }

                    if !setup.status.isEmpty {
                        Text(setup.status)
                            .font(ReelTypography.callout)
                            .foregroundStyle(ReelPanelPalette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("meetingSetup.status")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .id(showResult ? steps.count : setup.step)
            }

            Divider()
            footer
        }
        .padding(24)
        .frame(width: 540, height: 390)
        .tint(ReelPanelPalette.accentText(in: colorScheme))
        .task { await setup.monitorForeground() }
    }

    private var showResult: Bool { setup.completed || setup.enabled }

    private var header: some View {
        let index = min(max(setup.step, 0), steps.count - 1)
        let step = steps[index]
        return VStack(alignment: .leading, spacing: 9) {
            HStack(alignment: .firstTextBaseline) {
                Label(showResult ? (setup.enabled ? "Calendar joining enabled on this Mac" : "Calendar joining paused on this Mac") : step.title,
                      systemImage: showResult ? "checkmark.circle" : step.icon)
                    .font(ReelTypography.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if !showResult {
                    Text("\(index + 1) of \(steps.count)")
                        .font(ReelTypography.callout.monospacedDigit())
                        .foregroundStyle(ReelPanelPalette.muted)
                        .accessibilityLabel("Step \(index + 1) of \(steps.count)")
                }
            }
        }
    }

    private var result: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(setup.enabled
                 ? "This Mac will try to open and record eligible meetings from your selected calendars in Chrome at their start time. Keep \(ReelProduct.current.displayName) open and this Mac awake."
                 : "Resume calendar joining for this Mac in Calendar settings.")
                .foregroundStyle(ReelPanelPalette.muted)
            HStack {
                if setup.enabled {
                    Button("Pause joining on this Mac") {
                        joining.setAutomaticJoining(false)
                        onFinish()
                    }
                }
                Button("Manage calendars…", action: onManageCalendars)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 10) {
            if !showResult {
                Button("Later", action: onLater)
                    .help("Close setup and keep your current recording settings")
                    .keyboardShortcut(.cancelAction)
            }
            Spacer()
            if setup.busy {
                ProgressView().controlSize(.small).accessibilityLabel("Checking setup")
            }
            if showResult {
                Button("Done", action: onFinish)
                    .keyboardShortcut(.defaultAction)
                    .buttonStyle(ReelProminentButtonStyle())
            } else {
                if setup.step > 0 {
                    Button("Back") { setup.step -= 1 }.disabled(setup.busy)
                }
                if setup.step < steps.count - 1 {
                    Button("Continue") { setup.step += 1 }
                        .disabled(setup.busy)
                        .keyboardShortcut(.defaultAction)
                        .buttonStyle(ReelProminentButtonStyle())
                } else {
                    Button("Enable joining on this Mac") { setup.complete() }
                        .disabled(setup.busy || !setup.readiness.isReady || accountModel.account == nil)
                        .keyboardShortcut(.defaultAction)
                        .buttonStyle(ReelProminentButtonStyle())
                }
            }
        }
    }

    private var calendars: some View {
        VStack(alignment: .leading, spacing: 16) {
            if accountModel.account == nil {
                Text("Sign in to turn on automatic joining. You can record an open call from Meetings at any time.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                Button("Sign in with Google") { Task { _ = await accountModel.signIn() } }
            }
            if let url = CloudConfig.default.notetakerCalendarURL {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Label("Google Calendar", systemImage: "calendar").font(ReelTypography.headline)
                        if setup.googleCalendarIDs.isEmpty {
                            Text("Connect and select calendars online.").font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                        } else {
                            Label("\(setup.googleCalendarIDs.count) selected", systemImage: "checkmark.circle.fill")
                                .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.live)
                        }
                    }
                    Spacer()
                    Link(setup.googleCalendarIDs.isEmpty ? "Connect…" : "Manage…", destination: url)
                    Button("Refresh", action: setup.refreshCalendars).disabled(setup.busy)
                }
                Divider()
            }
            DisclosureGroup("Add another calendar", isExpanded: $showAppleCalendars) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Apple Calendar").font(ReelTypography.headline)
                    if setup.calendarAccessAllowed && !setup.calendars.isEmpty {
                        DesktopCalendarPicker(calendars: setup.calendars).disabled(setup.busy)
                    } else if setup.calendarAccessAllowed {
                        Text("Add an account to Apple Calendar, then refresh.").font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                    } else if setup.calendarNeedsSettings {
                        Button("Open calendar privacy settings") { setup.openSettings("Privacy_Calendars") }
                    } else {
                        Button("Allow calendar access", action: setup.connectCalendars).disabled(setup.busy)
                    }
                    if setup.calendarAccessAllowed {
                        HStack {
                            Button("Open Apple Calendar", action: setup.openCalendar)
                            Button("Refresh", action: setup.refreshCalendars).disabled(setup.busy)
                        }
                    }
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
            }
        }
        .onChange(of: joining.desktopCalendarSelection) { _, _ in setup.refreshCalendars() }
    }

    private var permissions: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label("Screen & System Audio Recording", systemImage: "macwindow").font(ReelTypography.headline)
                Spacer()
                if setup.screenCaptureVerified { ready("Access granted") }
            }
            if !setup.screenCaptureVerified {
                Text("Allow the meeting window and its audio to be recorded.").font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                HStack {
                    Button("Check access", action: setup.checkScreenRecording).disabled(setup.busy)
                    Button("Open System Settings") { setup.openSettings("Privacy_ScreenCapture") }
                    Button("Reopen app", action: AppDelegate.relaunch)
                        .help("Use this if macOS asks you to reopen the app").disabled(setup.busy)
                }
            }
            Divider()
            HStack {
                Label("Accessibility", systemImage: "accessibility").font(ReelTypography.headline)
                Spacer()
                if setup.accessibilityAllowed {
                    ready("Access granted")
                } else {
                    Button("Allow Accessibility…", action: setup.requestAccessibility).disabled(setup.busy)
                }
            }
            Divider()
            HStack {
                Label("Google Chrome", systemImage: "globe").font(ReelTypography.headline)
                Spacer()
                if setup.chromeAvailable {
                    ready("Browser controls ready")
                } else if setup.chromeInstalled {
                    Button("Open Chrome", action: setup.openChrome)
                } else {
                    Link("Get Chrome", destination: URL(string: "https://www.google.com/chrome/")!)
                }
            }
            Text("Use the Chrome profile you sign in to meetings with. Return here after opening Chrome to check its controls.")
                .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
        }
    }

    private func ready(_ title: String) -> some View {
        Label(title, systemImage: "checkmark.circle.fill").font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.live)
    }

    private var review: some View {
        VStack(alignment: .leading, spacing: 14) {
            if accountModel.account == nil { requirement("Sign in to turn on automatic joining", step: 0) }
            if !setup.readiness.isReady {
                Text("Finish setup").font(ReelTypography.headline)
                if setup.googleCalendarIDs.isEmpty && (!setup.calendarAccessAllowed || setup.selectedCalendarCount == 0) {
                    requirement("Connect a calendar", step: 0)
                }
                if !setup.screenCaptureVerified {
                    requirement("Check screen and system audio access", step: 1)
                }
                if !setup.accessibilityAllowed {
                    requirement("Allow Accessibility", step: 1)
                }
                if !setup.chromeAvailable {
                    requirement(setup.chromeInstalled ? "Open Chrome and check access" : "Install Google Chrome", step: 1)
                }
                Divider()
            }
            VStack(alignment: .leading, spacing: 5) {
                MeetingProcessingDisclosure(model: accountModel)
                Text("This Mac will try to open and record eligible calendar meetings in Chrome. Skip individual meetings in Upcoming. Keep the app open and this Mac awake. Cloud notetaker joining is managed in Google Calendar settings.")
            }
            .font(ReelTypography.callout)
            .foregroundStyle(ReelPanelPalette.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func requirement(_ title: String, step: Int) -> some View {
        Button { setup.step = step } label: {
            Label(title, systemImage: "arrow.right.circle")
        }
        .buttonStyle(.link)
        .disabled(setup.busy)
    }
}
