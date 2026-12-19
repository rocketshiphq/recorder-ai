import AppKit
import EventKit
import ReelCore
import SwiftUI

struct ScheduledMeetingSettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject private var joining = MeetingJoinCoordinator.shared
    @StateObject private var discovery = CalendarDiscovery()
    @State private var cloud: CloudScheduledMeetingSettings?
    @State private var checkedGeneration: UInt64?
    @State private var choice: ScheduledMeetingMode?
    @State private var attested = false
    @State private var refreshGeneration: UInt64?
    @State private var awaitingAnotherSave = false
    @State private var connectingAppleCalendar = false
    @State private var message: String?

    private var saving: Bool { joining.savingScheduledMeetingSettings }
    private var refreshing: Bool { refreshGeneration == model.accountGeneration }
    private var cloudApplies: Bool { CloudConfig.default.isConfigured && model.account != nil }
    private var settingsChecked: Bool { !cloudApplies || checkedGeneration == model.accountGeneration }
    private var cloudApproved: Bool { cloudApplies && cloud?.cloudApproved == true }

    private var currentMode: ScheduledMeetingMode? {
        .current(settingsChecked: settingsChecked, local: false, cloud: cloudApproved)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                Text("Calendar settings").font(ReelTypography.largeTitle.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                VStack(alignment: .leading, spacing: 9) {
                    Text("Scheduled meetings").font(ReelTypography.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    ForEach(ScheduledMeetingMode.allCases) { mode in
                        modeButton(mode)
                    }
                    selectionActions
                    if currentMode == .automatic, choice != .manual { automaticAvailability }
                    if let message {
                        Text(message).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Divider()
                connectedCalendars
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    Text("Calls you open yourself").font(ReelTypography.headline)
                    Text("Choose Record without bot for an open call, or start an in-person recording. Call detection only offers a reminder.")
                        .foregroundStyle(ReelPanelPalette.muted)
                    Button("Open Call Detection Settings…") { (NSApp.delegate as? AppDelegate)?.showSettings() }
                }
            }
            .frame(maxWidth: 650, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .task(id: model.accountGeneration) {
            choice = nil
            attested = false
            message = nil
            checkedGeneration = nil
            cloud = nil
            discovery.refresh()
            await refreshCloud()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            discovery.refresh()
            if !saving { Task { await refreshCloud() } }
        }
        .onChange(of: saving) { _, isSaving in
            if !isSaving && awaitingAnotherSave { Task { await refreshCloud() } }
        }
        .onChange(of: cloud?.config?.scopeRevision) { _, _ in attested = false }
    }

    private func modeButton(_ mode: ScheduledMeetingMode) -> some View {
        let selected = (choice ?? currentMode) == mode
        return Button {
            choice = mode
            attested = false
            message = nil
        } label: {
            HStack(alignment: .top, spacing: 11) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(selected ? ReelPanelPalette.salmon : ReelPanelPalette.muted)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(mode.title).font(ReelTypography.headline)
                        Spacer()
                        if currentMode == mode {
                            Text("Current").font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                        }
                    }
                    Text(mode.explanation).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(selected ? ReelPanelPalette.salmon.opacity(0.10) : ReelPanelPalette.muted.opacity(0.07),
                        in: RoundedRectangle(cornerRadius: 9))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .disabled(saving)
    }

    @ViewBuilder private var selectionActions: some View {
        if refreshing || saving {
            ProgressView().controlSize(.small)
                .accessibilityLabel(saving ? "Saving calendar settings" : "Checking calendar settings")
        }
        if !settingsChecked {
            Button("Refresh Calendar Settings") { Task { await refreshCloud() } }
                .disabled(refreshing || saving)
        } else if let choice, choice != currentMode {
            switch choice {
            case .automatic:
                if cloud?.canEnableCloud == true {
                    cloudConsent
                    Button("Enable the bot") { Task { await saveAutomatic() } }
                        .buttonStyle(ReelProminentButtonStyle())
                        .disabled(refreshing || saving || !attested || model.isBusy)
                } else {
                    Text("Sign in and connect a calendar to set up automatic notes.")
                        .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                }
            case .manual:
                Button("Use Manual Start") { Task { await saveManual() } }
                    .buttonStyle(ReelProminentButtonStyle())
                    .disabled(refreshing || saving)
            }
        }
    }

    private var cloudConsent: some View {
        Toggle("Participants have agreed to recording for the selected Google calendars", isOn: $attested)
            .toggleStyle(.checkbox)
            .disabled(saving)
    }

    @ViewBuilder private var automaticAvailability: some View {
        Text(cloud?.canEnableCloud == true
             ? "The bot will ask to join supported meetings on your selected calendars."
             : "The bot is unavailable. You can still record manually on this Mac.")
            .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
    }

    @ViewBuilder private var connectedCalendars: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Connected calendars").font(ReelTypography.headline)
            if let url = CloudConfig.default.notetakerCalendarURL {
                HStack {
                    Label("Google Calendar", systemImage: "calendar")
                    Spacer()
                    if model.account == nil {
                        Button("Sign in with Google") { Task { _ = await model.signIn() } }
                    } else {
                        Link(cloud?.config?.enabled == true ? "Manage…" : "Connect…", destination: url)
                        Button("Refresh") { Task { await refreshCloud() } }.disabled(refreshing || saving)
                    }
                }
                if settingsChecked, cloud?.config?.enabled == true {
                    Link("Review individual Google Calendar meetings online…", destination: url)
                        .font(ReelTypography.callout)
                }
            }
            HStack {
                Label("Apple Calendar", systemImage: "calendar")
                Spacer()
                if EKEventStore.authorizationStatus(for: .event) == .fullAccess {
                    Button("Open Apple Calendar…") {
                        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.iCal") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                } else if discovery.accessNeedsSettings {
                    Button("Open Calendar Privacy Settings…") {
                        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                } else {
                    Button("Allow calendar access") {
                        Task {
                            connectingAppleCalendar = true
                            await discovery.connect()
                            await joining.refresh()
                            connectingAppleCalendar = false
                        }
                    }
                    .disabled(connectingAppleCalendar)
                }
            }
            if EKEventStore.authorizationStatus(for: .event) == .fullAccess {
                DesktopCalendarPicker(calendars: discovery.calendars)
                    .disabled(saving)
            } else {
                Text(discovery.authorizationMessage).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
            Toggle("Remind me when a meeting starts", isOn: $joining.reminders)
        }
    }

    @MainActor private func refreshCloud() async {
        guard cloudApplies, !refreshing else { return }
        awaitingAnotherSave = saving
        guard !saving else { return }
        let generation = model.accountGeneration
        refreshGeneration = generation
        defer { if refreshGeneration == generation { refreshGeneration = nil } }
        do {
            let settings = try await joining.cloudScheduledMeetingSettings(generation: generation)
            guard !Task.isCancelled, generation == model.accountGeneration else { return }
            cloud = settings
            checkedGeneration = generation
            message = nil
        } catch {
            guard !Task.isCancelled, generation == model.accountGeneration else { return }
            checkedGeneration = nil
            message = "Calendar settings couldn’t be confirmed. Refresh and try again."
        }
        await joining.refresh()
    }

    @MainActor private func saveAutomatic() async {
        guard !saving, !refreshing, settingsChecked, attested, cloud?.canEnableCloud == true,
              joining.beginScheduledMeetingSettingsChange() else { return }
        let generation = model.accountGeneration
        defer { joining.finishScheduledMeetingSettingsChange() }
        message = nil
        do {
            if !cloudApproved {
                guard let scope = cloud?.config?.scopeRevision else { return }
                let saved = try await joining.cloudScheduledMeetingSettings(generation: generation, consentMode: .approved, scopeRevision: scope)
                guard generation == model.accountGeneration else { return }
                guard saved.cloudApproved else { throw CloudError.message("Bot setup could not be confirmed.") }
                cloud = saved
            }
            await joining.refresh()
            guard generation == model.accountGeneration else { return }
            choice = nil
            attested = false
        } catch { saveFailed(error, generation: generation) }
    }

    @MainActor private func saveManual() async {
        guard !saving, !refreshing, settingsChecked, joining.beginScheduledMeetingSettingsChange() else { return }
        let generation = model.accountGeneration
        defer { joining.finishScheduledMeetingSettingsChange() }
        (NSApp.delegate as? AppDelegate)?.dismissMacJoiningSetup()
        joining.setAutomaticJoining(false)
        message = nil
        do {
            if cloudApplies && cloud?.config?.enabled == true {
                let saved = try await joining.cloudScheduledMeetingSettings(generation: generation, consentMode: .ask)
                guard generation == model.accountGeneration else { return }
                guard !saved.cloudApproved else { throw CloudError.message("Manual start could not be confirmed.") }
                cloud = saved
            }
            await joining.refresh()
            guard generation == model.accountGeneration else { return }
            choice = nil
            attested = false
        } catch { saveFailed(error, generation: generation) }
    }

    private func saveFailed(_ error: Error, generation: UInt64) {
        guard generation == model.accountGeneration else { return }
        checkedGeneration = nil
        attested = false
        message = (error as? CloudError)?.localizedDescription
            ?? "Calendar settings couldn’t be confirmed. Refresh and try again."
    }
}
