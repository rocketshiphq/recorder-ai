import AppKit
import EventKit
import ReelCore
import SwiftUI

/// Explicit setup and visible status for owner-bound local meeting automation.
struct MeetingCalendarsView: View {
    @ObservedObject var model: AppModel
    let recordOpenCall: (CalendarMeeting?) -> Void
    @StateObject private var discovery = CalendarDiscovery()
    @ObservedObject private var joining = MeetingJoinCoordinator.shared
    @State private var localLink = ""
    @State private var manualConsent = false
    @State private var updatingCalendars = false
    @State private var lastCalendarUpdate: Date?
    @State private var calendarActionMessage: String?
    @State private var showCalendarSettings = false
    @State private var showManualLink = false
    @State private var hoveredMeetingID: String?
    @Environment(\.colorScheme) private var colorScheme

    private var mintText: Color { ReelPanelPalette.accentText(in: colorScheme) }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            header
            if ReelProduct.current != .notetaker { joiningStatus }
            meetingList
            Divider()
            controls
        }
        .padding(20)
        .frame(minWidth: 460, idealWidth: 560, minHeight: 360, idealHeight: 420)
        .tint(ReelPanelPalette.salmon)
        .sheet(isPresented: $showCalendarSettings) { calendarSettings }
        .task { await refreshPeriodically() }
        .task(id: model.accountGeneration) {
            manualConsent = false
            await joining.refresh()
        }
        .onChange(of: joining.selectedID) { _, _ in
            manualConsent = false
        }
        .onChange(of: joining.desktopCalendarSelection) { _, _ in discovery.refresh() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            discovery.refresh()
        }
    }

    private var header: some View {
        HStack(spacing: 10) {
            Text("Meetings").font(ReelTypography.title2.weight(.semibold))
            Spacer()
            if updatingCalendars {
                ProgressView().controlSize(.small).accessibilityLabel("Refreshing meetings")
            }
            Button {
                Task { await updateCalendars() }
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise").labelStyle(.iconOnly)
            }
            .help(lastCalendarUpdate.map { "Last checked " + $0.formatted(date: .omitted, time: .shortened) }
                ?? "Refresh meetings")
            .disabled(updatingCalendars)

            Button {
                calendarActionMessage = nil
                if ReelProduct.current == .notetaker {
                    (NSApp.delegate as? AppDelegate)?.showMeetings()
                } else {
                    showCalendarSettings = true
                }
            } label: {
                Label("Calendar settings", systemImage: "gearshape").labelStyle(.iconOnly)
            }
            .help("Calendar settings")
        }
    }

    private var joiningStatus: some View {
        let hasConsent = joining.hasStandingConsentForCurrentScope
        let isReady = hasConsent && joining.autoJoin
            && joining.visibleCalendarStatus.hasPrefix("Joining in Chrome is on")
        let status = !hasConsent ? "Set up \(ReelProduct.current.displayName) to join meetings on this Mac."
            : !joining.autoJoin ? "Paused on this Mac"
            : isReady ? "On for this Mac while it’s awake" : joining.visibleCalendarStatus
        return HStack(spacing: 10) {
            Image(systemName: isReady ? "checkmark.circle.fill" : "laptopcomputer")
                .font(ReelTypography.ui(15, weight: .semibold))
                .foregroundStyle(mintText)
                .frame(width: 34, height: 34)
                .background(ReelPanelPalette.salmon.opacity(0.17), in: RoundedRectangle(cornerRadius: 8))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("Calendar joining on this Mac").font(ReelTypography.subheadline.weight(.semibold))
                Text(status)
                    .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
            Spacer()
            if hasConsent {
                Toggle("Calendar joining on this Mac", isOn: Binding(
                    get: { joining.autoJoin }, set: { joining.setAutomaticJoining($0) }))
                    .toggleStyle(.switch).labelsHidden().controlSize(.small)
                    .disabled(joining.busy)
            } else {
                Button("Set Up…") { (NSApp.delegate as? AppDelegate)?.showMeetingSetup() }
                    .buttonStyle(ReelProminentButtonStyle())
                    .disabled(model.phase != .idle || joining.busy)
            }
        }
        .padding(11)
        .background(ReelPanelPalette.salmon.opacity(0.08),
                    in: RoundedRectangle(cornerRadius: 10))
    }

    private var meetingList: some View {
        let meetings = joining.visibleMeetings.filter { $0.calendarID != "manual" }
        let cloudMeetings = joining.visibleCloudMeetings
        return VStack(alignment: .leading, spacing: 8) {
            Text("Upcoming").font(ReelTypography.headline).accessibilityAddTraits(.isHeader)
            if meetings.isEmpty && cloudMeetings.isEmpty {
                VStack(spacing: 7) {
                    Image(systemName: "calendar").font(ReelTypography.title2).foregroundStyle(ReelPanelPalette.muted)
                        .accessibilityHidden(true)
                    Text("No upcoming meetings").font(ReelTypography.subheadline.weight(.medium))
                    Text(googleCalendarIssue ?? "Check your calendars or use a meeting link.")
                        .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 3) {
                        ForEach(Array(meetings.enumerated()), id: \.element.id) { index, meeting in
                            if index == 0 || !Calendar.current.isDate(meeting.start, inSameDayAs: meetings[index - 1].start) {
                                Text(dayLabel(meeting.start))
                                    .font(ReelTypography.caption.weight(.semibold)).foregroundStyle(ReelPanelPalette.muted)
                                    .accessibilityAddTraits(.isHeader).padding(.top, index == 0 ? 2 : 8)
                            }
                            meetingRow(meeting)
                        }
                        ForEach(cloudMeetings) { meeting in
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(meeting.title).fontWeight(.medium).lineLimit(1)
                                    Text(meeting.start.formatted(date: .abbreviated, time: .shortened))
                                        .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                                }
                                Spacer()
                                Label("Notetaker participant", systemImage: "person.wave.2").font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                            }
                            .padding(8)
                        }
                    }
                }
                .defaultScrollAnchor(.top)
            }
        }
        .frame(maxHeight: .infinity)
    }

    private func dayLabel(_ date: Date) -> String {
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInTomorrow(date) { return "Tomorrow" }
        return date.formatted(.dateTime.weekday(.wide).day().month(.abbreviated))
    }

    private func meetingRow(_ meeting: CalendarMeeting) -> some View {
        let isSelected = joining.selectedID == meeting.id
        let isHovered = hoveredMeetingID == meeting.id
        let now = Date()
        let isInProgress = meeting.start <= now && now < meeting.end
        let time = isInProgress ? "Now" : meeting.start.formatted(date: .omitted, time: .shortened)
        return Button {
            joining.selectedID = isSelected ? nil : meeting.id
        } label: {
            HStack(spacing: 11) {
                Text(time)
                    .font(ReelTypography.caption.monospacedDigit().weight(.medium))
                    .foregroundStyle(isInProgress ? mintText : ReelPanelPalette.muted)
                    .lineLimit(1)
                    .frame(minWidth: 54, alignment: .leading)
                VStack(alignment: .leading, spacing: 3) {
                    Text(meeting.title).fontWeight(.medium).lineLimit(1)
                    Text(platformName(meeting.platform)).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                }
                Spacer(minLength: 2)
                Image(systemName: isSelected ? "checkmark.circle.fill" : "chevron.right")
                    .font(ReelTypography.caption.weight(.semibold))
                    .foregroundStyle(isSelected ? mintText : ReelPanelPalette.muted)
                    .opacity(isSelected || isHovered ? 1 : 0.55)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 7)
            .padding(.horizontal, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(isSelected ? ReelPanelPalette.salmon.opacity(0.15)
                        : isHovered ? ReelPanelPalette.muted.opacity(0.09) : .clear,
                        in: RoundedRectangle(cornerRadius: 8))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovering in
            if isHovering { hoveredMeetingID = meeting.id }
            else if hoveredMeetingID == meeting.id { hoveredMeetingID = nil }
        }
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityHint("Shows actions for this meeting")
    }

    private var controls: some View {
        VStack(alignment: .leading, spacing: 8) {
            if showManualLink {
                HStack {
                    TextField("Paste a Meet, Zoom or Teams link", text: $localLink)
                        .onSubmit(useLink)
                    Button("Use Link", action: useLink)
                        .disabled(joining.busy || localLink.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            if let meeting = joining.selected, meeting.calendarID == "manual" {
                Label(platformName(meeting.platform) + " link ready", systemImage: "link")
                    .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
            if let meeting = joining.selected, !joining.hasStandingConsent(for: meeting) {
                Toggle("Participants have agreed to recording", isOn: $manualConsent)
                    .toggleStyle(.checkbox)
                    .disabled(joining.busy)
            }
            HStack(spacing: 10) {
                Button(showManualLink ? "Hide Link" : "Use a Meeting Link…") { showManualLink.toggle() }
                    .buttonStyle(.plain)
                    .foregroundStyle(mintText)
                Spacer()
                if let meeting = joining.selected, !joining.busy {
                    Menu("More") {
                        Button("Open Meeting") { NSWorkspace.shared.open(meeting.joinURL) }
                        if meeting.calendarID == "manual" {
                            Toggle("Record sound from my microphone", isOn: $model.meetingMicrophoneEnabled)
                        }
                    }
                    .fixedSize()
                }
            }
            if joining.busy || joining.selected != nil {
                if let meeting = joining.selected {
                    MeetingProcessingDisclosure(model: model, manual: meeting.calendarID == "manual")
                        .foregroundStyle(ReelPanelPalette.muted)
                }
                HStack(spacing: 10) {
                    Spacer()
                    if joining.busy {
                        Button("Cancel Join") { joining.cancel() }
                    } else if let meeting = joining.selected {
                        Button("Join & Record") {
                            joining.join(meeting, confirmed: manualConsent || joining.hasStandingConsent(for: meeting),
                                         includeMicrophone: meeting.calendarID == "manual" ? model.meetingMicrophoneEnabled : true)
                        }
                        .disabled(model.phase != .idle || !(manualConsent || joining.hasStandingConsent(for: meeting)))
                        Button("Record open call") { recordOpenCall(meeting) }
                            .buttonStyle(ReelProminentButtonStyle())
                            .disabled(model.phase != .idle)
                    }
                }
            }
            if let url = joining.accessibilitySettingsURL {
                Button("Open Accessibility Settings") { NSWorkspace.shared.open(url) }
            }
            if !joining.visibleStatus.isEmpty {
                Text(joining.visibleStatus).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var googleCalendarIssue: String? {
        guard CloudConfig.default.isConfigured else { return nil }
        if model.account == nil { return "Sign in to see Google Calendar meetings." }
        if joining.visibleCloudCalendarStatus.hasPrefix("Cloud calendar meetings are unavailable") {
            return "Google Calendar couldn’t be checked. Refresh to retry."
        }
        return nil
    }

    private var calendarSettings: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Calendars").font(ReelTypography.title3.weight(.semibold))
                Spacer()
                Button("Done") { showCalendarSettings = false }.keyboardShortcut(.defaultAction)
            }
            if CloudConfig.default.isConfigured {
                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Label("Google Calendar", systemImage: "calendar")
                        if let googleCalendarIssue {
                            Text(googleCalendarIssue).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                        }
                    }
                    Spacer()
                    Button("Manage…", action: openCloudCalendar)
                }
            }
            Divider()
            HStack {
                Label("Apple Calendar", systemImage: "calendar")
                Spacer()
                Button(desktopCalendarActionTitle, action: connectDesktopCalendars)
                    .disabled(updatingCalendars)
            }
            if hasDesktopCalendarAccess {
                DesktopCalendarPicker(calendars: discovery.calendars)
            } else {
                Text(discovery.authorizationMessage).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
            Toggle("Remind me when a meeting starts", isOn: $joining.reminders)
            if let calendarActionMessage {
                Text(calendarActionMessage).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(20)
        .frame(width: 445)
    }

    private func useLink() {
        guard !joining.busy, !localLink.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        joining.prepareLink(localLink)
    }

    private var hasDesktopCalendarAccess: Bool {
        EKEventStore.authorizationStatus(for: .event) == .fullAccess
    }

    private var desktopCalendarActionTitle: String {
        if hasDesktopCalendarAccess { return "Open Apple Calendar…" }
        if discovery.accessNeedsSettings { return "Open calendar privacy settings…" }
        return "Allow calendar access"
    }

    private func connectDesktopCalendars() {
        calendarActionMessage = nil
        if hasDesktopCalendarAccess {
            if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.iCal"),
               NSWorkspace.shared.open(url) {
                calendarActionMessage = "In Apple Calendar, open Settings → Accounts to add or manage accounts."
            } else {
                calendarActionMessage = "Apple Calendar could not be opened. Manage your calendar accounts in System Settings → Internet Accounts."
            }
        } else if discovery.accessNeedsSettings {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars"),
               NSWorkspace.shared.open(url) {
                return
            }
            calendarActionMessage = "Open System Settings → Privacy & Security → Calendars and allow \(ReelProduct.current.displayName)."
        } else {
            Task { await updateCalendars(requestAccess: true) }
        }
    }

    private func openCloudCalendar() {
        calendarActionMessage = nil
        if let url = CloudConfig.default.notetakerCalendarURL, NSWorkspace.shared.open(url) { return }
        calendarActionMessage = "\(ReelProduct.notetaker.displayName) could not be opened."
    }

    @MainActor
    private func updateCalendars(requestAccess: Bool = false) async {
        guard !updatingCalendars else { return }
        updatingCalendars = true
        defer { updatingCalendars = false }
        calendarActionMessage = nil
        if requestAccess { await discovery.connect() }
        discovery.refresh()
        await joining.refresh()
        lastCalendarUpdate = Date()
    }

    @MainActor
    private func refreshPeriodically() async {
        discovery.refresh()
        while !Task.isCancelled {
            do { try await Task.sleep(nanoseconds: 60_000_000_000) }
            catch { return }
            guard !Task.isCancelled else { return }
            await updateCalendars()
        }
    }

    private func platformName(_ platform: MeetingPlatform) -> String {
        switch platform {
        case .googleMeet: "Google Meet"
        case .zoom: "Zoom"
        case .teams: "Microsoft Teams"
        }
    }
}

struct DesktopCalendarPicker: View {
    let calendars: [CalendarSource]
    @ObservedObject private var joining = MeetingJoinCoordinator.shared
    @State private var draft: Set<String> = []

    var body: some View {
        let groups = Dictionary(grouping: calendars) { $0.accountID ?? $0.accountName }
        let accountIDs = groups.keys.sorted {
            (groups[$0]?.first?.accountName ?? "", $0) < (groups[$1]?.first?.accountName ?? "", $1)
        }
        let availableDraft = draft.intersection(calendars.map(\.id))
        VStack(alignment: .leading, spacing: 8) {
            if !calendars.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(accountIDs, id: \.self) { accountID in
                            if let group = groups[accountID], let account = group.first {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(account.accountName).font(ReelTypography.subheadline.weight(.semibold))
                                        .accessibilityAddTraits(.isHeader)
                                    ForEach(group.sorted { ($0.title, $0.id) < ($1.title, $1.id) }) { calendar in
                                        Toggle(calendar.title, isOn: selectionBinding(for: calendar.id))
                                            .toggleStyle(.checkbox)
                                    }
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 145)
            }
            HStack {
                Button("Save selection") { joining.saveDesktopCalendarSelection(availableDraft) }
                    .disabled(joining.desktopCalendarSelection == .saved(availableDraft))
                Text("Save with no calendars checked to skip Apple Calendar.")
                    .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
        }
        .onChange(of: joining.desktopCalendarSelection, initial: true) { _, selection in
            draft = selection.savedIDs ?? []
        }
    }

    private func selectionBinding(for id: String) -> Binding<Bool> {
        Binding(get: { draft.contains(id) }, set: { selected in
            if selected { draft.insert(id) } else { draft.remove(id) }
        })
    }
}
