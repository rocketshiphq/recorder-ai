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
    @State private var addingFallback = false
    @State private var refreshGeneration: UInt64?
    @State private var awaitingAnotherSave = false
    @State private var connectingAppleCalendar = false
    @State private var message: String?

    private var saving: Bool { joining.savingScheduledMeetingSettings }
    private var refreshing: Bool { refreshGeneration == model.accountGeneration }
    private var cloudApplies: Bool { CloudConfig.default.isConfigured && model.account != nil }
    private var settingsChecked: Bool { !cloudApplies || checkedGeneration == model.accountGeneration }
    private var macEnabled: Bool { joining.localAutomationEnabled }
    private var cloudApproved: Bool { cloudApplies && cloud?.cloudApproved == true }
    private var canSetUpMac: Bool { !ProductOwnership.localOnlyNotetaker && model.account != nil }

    private var currentMode: ScheduledMeetingMode? {
        .current(settingsChecked: settingsChecked, local: macEnabled, cloud: cloudApproved)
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
                    Text("Automatic notes for calls you join are managed in Call detection.")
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
            addingFallback = false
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
            addingFallback = false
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
            if choice == .manual, macEnabled {
                Text("You can pause this Mac now. Refresh to check whether the cloud will still join.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                Button("Pause on This Mac") {
                    (NSApp.delegate as? AppDelegate)?.dismissMacJoiningSetup()
                    joining.setAutomaticJoining(false)
                }.disabled(saving)
            }
            Button("Refresh Calendar Settings") { Task { await refreshCloud() } }
                .disabled(refreshing || saving)
        } else if let choice, choice != currentMode {
            switch choice {
            case .automatic:
                if cloud?.canEnableCloud == true && !cloudApproved { cloudConsent }
                if canSetUpMac || cloud?.canEnableCloud == true {
                    Button(canSetUpMac && cloud?.canEnableCloud != true ? "Set Up Automatic Notes…" : "Use Automatic Notes") {
                        Task { await saveAutomatic(enableCloud: attested) }
                    }
                    .buttonStyle(ReelProminentButtonStyle())
                    .disabled(refreshing || saving || (!canSetUpMac && !attested) || model.isBusy)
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
        if settingsChecked {
            if joining.needsGoogleConsentForLocalPriority {
                Text("Finish Mac setup to confirm recording for the selected Google calendars.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                Button("Finish Mac Setup…") { (NSApp.delegate as? AppDelegate)?.showMacJoiningSetup() }
                    .disabled(saving || model.isBusy)
            } else if joining.localAutomationAvailable {
                Text("This Mac is ready to join in Chrome.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
            } else if macEnabled {
                Text("This Mac isn’t ready to join right now. Check Chrome and Notetaker’s recording permissions.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
            } else {
                Text("Automatic joining on this Mac isn’t set up.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                if canSetUpMac {
                    Button(joining.hasStandingConsentForCurrentScope ? "Resume on This Mac" : "Finish Mac Setup…") {
                        if joining.hasStandingConsentForCurrentScope { joining.setAutomaticJoining(true) }
                        else { (NSApp.delegate as? AppDelegate)?.showMacJoiningSetup() }
                    }.disabled(saving || model.isBusy)
                }
            }
            if cloudApproved && cloud?.canEnableCloud == true {
                Text(cloud?.capabilities.desktopLocalFirst == true
                     ? "Cloud fallback is ready for supported calls on your selected Google calendars."
                     : "Cloud Notetaker is set to join supported calls on your selected Google calendars.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
            } else {
                Text(cloudApproved ? "Cloud fallback is currently unavailable." : "Cloud fallback isn’t set up.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                if !cloudApproved && cloud?.canEnableCloud == true {
                    if addingFallback {
                        cloudConsent
                        Button("Confirm Cloud Fallback") { Task { await saveAutomatic(enableCloud: true, fallbackOnly: true) } }
                            .disabled(!attested || refreshing || saving)
                    } else {
                        Button("Set Up Cloud Fallback") { addingFallback = true; attested = false }
                            .disabled(refreshing || saving)
                    }
                }
            }
        }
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

    @MainActor private func saveAutomatic(enableCloud: Bool, fallbackOnly: Bool = false) async {
        guard !saving, !refreshing, settingsChecked, !enableCloud || (attested && cloud?.canEnableCloud == true),
              enableCloud || canSetUpMac, joining.beginScheduledMeetingSettingsChange() else { return }
        let generation = model.accountGeneration
        defer { joining.finishScheduledMeetingSettingsChange() }
        message = nil
        do {
            if enableCloud && !cloudApproved {
                guard let scope = cloud?.config?.scopeRevision else { return }
                let saved = try await joining.cloudScheduledMeetingSettings(generation: generation, consentMode: .approved, scopeRevision: scope)
                guard generation == model.accountGeneration else { return }
                guard saved.cloudApproved else { throw CloudError.message("Cloud fallback could not be confirmed.") }
                cloud = saved
            }
            await joining.refresh()
            guard generation == model.accountGeneration else { return }
            choice = nil
            addingFallback = false
            attested = false
            guard !fallbackOnly, canSetUpMac, !joining.localAutomationEnabled else { return }
            if joining.hasStandingConsentForCurrentScope {
                joining.setAutomaticJoining(true)
            } else if model.phase == .idle {
                (NSApp.delegate as? AppDelegate)?.showMacJoiningSetup()
            } else {
                message = "Finish the current recording, then return to finish Mac setup."
            }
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
