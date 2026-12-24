import AppKit
import ReelCore
import SwiftUI

struct MeetingWorkspaceView: View {
    @ObservedObject var model: AppModel
    let recordOpenCall: (CalendarMeeting?) -> Void
    let recordCloudFailure: (String) -> Void
    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject private var joining = MeetingJoinCoordinator.shared
    @StateObject private var notes = ParticipantNotesLibrary()
    @State private var sharedOnly = false
    @State private var search = ""
    @State private var selectedMeeting: Selection?
    @State private var showAllUpcoming = false
    @State private var showAllHistory = false
    @State private var manualConsent = false
    @State private var confirmInPerson = false
    @State private var switchingToMac = false
    @State private var confirmManual: CloudCalendarMeeting?
    @State private var transcriptSelected = false
    @State private var justFinishedID: String?
    @State private var readerFocused = false
    @State private var refreshGeneration: UInt64?
    @State private var notesAccountGeneration: UInt64?
    @State private var lastRefresh: Date?

    private var refreshing: Bool { refreshGeneration == model.accountGeneration }
    private var workspaceWindow: NSWindow? { (NSApp.delegate as? AppDelegate)?.workspaceWindow }

    enum Selection: Hashable { case upcoming(String), cloud(String), local(String), shared(String) }
    private struct UpcomingCall: Identifiable {
        let id: Selection
        let title: String
        let start: Date
        let symbol: String
        let platform: MeetingPlatform
        let status: String
    }
    private struct PastCall: Identifiable {
        let id: Selection
        let title: String
        let date: Date
        let duration: Double
        let status: String
        let shared: Bool
    }
    private var currentMeeting: Recording? {
        guard model.phase == .recording || model.phase == .paused || model.phase == .finishing,
              let id = RecorderController.shared.currentRecordingID, let recording = model.recording(id: id),
              MeetingWorkspaceHistory.canView(recording, ownerUserID: model.account?.userID) else { return nil }
        return recording
    }

    private var selection: Selection? {
        let local = currentMeeting.map { Selection.local($0.id) }
        var selected = selectedMeeting
        // The shared recap replaces its local history row after delivery.
        if !sharedOnly, case .local(let id) = selected, selected != local {
            let recordingKey = UUID(uuidString: id)?.uuidString ?? id
            if let recap = notes.meetings.first(where: { meeting in
                meeting.localRecordingIDs.contains { (UUID(uuidString: $0)?.uuidString ?? $0) == recordingKey }
            }) {
                selected = .shared(recap.id)
            }
        }
        return Self.displayedMeeting(
            selected: selected,
            upcoming: sharedOnly || model.account == nil ? [] : upcoming.map(\.id),
            history: history.map(\.id),
            current: sharedOnly ? nil : local
        )
    }

    static func displayedMeeting(selected: Selection?, upcoming: [Selection], history: [Selection], current: Selection? = nil) -> Selection? {
        if let selected, selected == current || upcoming.contains(selected) || history.contains(selected) { return selected }
        return current ?? history.first ?? upcoming.first
    }

    private var upcoming: [UpcomingCall] {
        let now = Date()
        let currentOccurrence = currentMeeting?.meeting?.calendarOccurrenceID
        let local = joining.visibleMeetings.filter {
            $0.calendarID != "manual" && $0.end > now && $0.id != currentOccurrence
        }.map {
            UpcomingCall(id: .upcoming($0.id), title: $0.title, start: $0.start,
                         symbol: "macbook", platform: $0.platform, status: desktopJoining($0).status)
        }
        let cloud = joining.visibleCloudMeetings.map {
            UpcomingCall(id: .cloud($0.id), title: $0.title, start: $0.start,
                         symbol: "person.wave.2", platform: $0.platform, status: cloudStatus($0))
        }
        return (local + cloud).filter { matches($0.title) }.sorted { $0.start < $1.start }
    }
    private var history: [PastCall] {
        let remote = notes.meetings.filter { !sharedOnly || $0.localRecordingIDs.isEmpty }.map {
            PastCall(id: .shared($0.id), title: $0.title, date: $0.startedAt,
                     duration: $0.durationSeconds, status: "Notes ready", shared: $0.localRecordingIDs.isEmpty)
        }
        let currentID = currentMeeting?.id
        let local = sharedOnly ? [] : MeetingWorkspaceHistory.localRecordings(
            model.recordings, ownerUserID: model.account?.userID, shared: notes.meetings).filter {
                $0.id != currentID
            }.map {
                PastCall(id: .local($0.id), title: $0.title, date: $0.createdAt,
                         duration: $0.durationSeconds, status: Self.status($0, saveError: model.captureSaveErrors[$0.id]), shared: false)
            }
        return (remote + local).filter { matches($0.title) }.sorted { $0.date > $1.date }
    }
    private var displayedHistory: [PastCall] {
        let history = history
        return showAllHistory || sharedOnly || !search.isEmpty ? history : Array(history.prefix(5))
    }

    var body: some View {
        GeometryReader { geometry in
            HStack(spacing: 0) {
                if !readerFocused || model.showsWorkspaceCalendarSettings {
                    sidebar.frame(width: 164)
                    Divider()
                }
                if model.showsWorkspaceCalendarSettings {
                    ScheduledMeetingSettingsView(model: model)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    if !readerFocused {
                        meetingList.frame(width: min(410, max(306, (geometry.size.width - 164) * 0.36)))
                        Divider()
                    }
                    detail.frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .background(ReelPanelPalette.panel)
        .tint(ReelPanelPalette.salmon)
        .sheet(isPresented: $joining.showsMeetingLinkEntry) {
            MeetingLinkEntryView(model: model, joining: joining)
        }
        .task(id: model.accountGeneration) {
            justFinishedID = nil
            selectedMeeting = currentMeeting.map { .local($0.id) }
            readerFocused = false
            if model.account == nil { sharedOnly = false }
            lastRefresh = nil
            notes.reset()
            notesAccountGeneration = model.accountGeneration
            await refresh()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) }
                catch { return }
                await refreshVisibleNotes()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            Task { await refreshVisibleNotes() }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { notification in
            guard let window = notification.object as? NSWindow, window === workspaceWindow else { return }
            Task { await refreshVisibleNotes() }
        }
        .onChange(of: currentMeeting?.id, initial: true) { previous, id in
            justFinishedID = id == nil ? previous : nil
            guard let id else { return }
            sharedOnly = false
            search = ""
            selectedMeeting = .local(id)
        }
        .onChange(of: model.showsWorkspaceCalendarSettings) { _, _ in readerFocused = false }
        .onChange(of: selection) { _, _ in
            manualConsent = false
            transcriptSelected = false
            readerFocused = false
        }
        .task(id: transcriptSelected ? selection : nil) {
            if transcriptSelected, case .shared(let id) = selection, notes.detail(id: id) == nil {
                await notes.loadDetail(id: id)
            }
        }
    }

    private var meetingList: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding(16)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if !sharedOnly, let currentMeeting {
                        currentMeetingSection(currentMeeting)
                    } else if !sharedOnly && model.phase != .idle {
                        Text(phaseLabel).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                    }
                    if model.account != nil || (ReelProduct.current == .notetaker && !sharedOnly) { historySection }
                    if model.account == nil {
                        if !ProductOwnership.localOnlyNotetaker { signInPrompt }
                    } else if !sharedOnly && !upcoming.isEmpty {
                        upcomingSection
                    }
                    if joining.busy { joiningStatus }
                }.padding(16)
            }
        }
    }

    private var sidebar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 9) {
                Image(systemName: "waveform.circle.fill").font(ReelTypography.ui(30)).foregroundStyle(ReelPanelPalette.salmon)
                Text(ReelProduct.current.displayName)
                    .font(ReelTypography.ui(16, weight: .semibold))
                    .lineLimit(1).minimumScaleFactor(0.75)
            }.padding(.vertical, 22).padding(.horizontal, 10)
            sidebarButton("Meetings", symbol: "rectangle.stack", selected: !sharedOnly && !model.showsWorkspaceCalendarSettings) {
                if sharedOnly { selectedMeeting = nil }
                sharedOnly = false
                model.showsWorkspaceCalendarSettings = false
            }.help("Find upcoming calls, summaries, and transcripts")
            if !ProductOwnership.localOnlyNotetaker {
                sidebarButton("Shared with me", symbol: "person.2", selected: sharedOnly && !model.showsWorkspaceCalendarSettings) {
                    if !sharedOnly { selectedMeeting = nil }
                    sharedOnly = true
                    model.showsWorkspaceCalendarSettings = false
                }
            }
            Divider().padding(.vertical, 12)
            sidebarButton("Calendar settings", symbol: "calendar", selected: model.showsWorkspaceCalendarSettings) {
                model.showsWorkspaceCalendarSettings = true
            }
            if ReelProduct.current != .notetaker {
                sidebarButton("Screen recordings", symbol: "film", selected: false) {
                    (NSApp.delegate as? AppDelegate)?.showLibrary()
                }.help("Record and share screen or camera videos")
            }
            Spacer()
            if let account = model.account {
                Label {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(account.displayName ?? "Your account").font(ReelTypography.callout.weight(.medium))
                        Text(account.email).font(ReelTypography.caption2).foregroundStyle(ReelPanelPalette.muted)
                    }.lineLimit(1)
                } icon: { Image(systemName: "person.crop.circle").font(ReelTypography.title2) }
                .padding(10)
            }
            HStack(spacing: 4) {
                sidebarButton("Settings", symbol: "gearshape", selected: false) {
                    (NSApp.delegate as? AppDelegate)?.showSettings()
                }.lineLimit(1).layoutPriority(1)
                ReelAppearanceMenu()
            }
        }
        .padding(12)
        .background(ReelPanelPalette.ivory.opacity(0.025))
    }

    private func sidebarButton(_ title: String, symbol: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol).font(ReelTypography.callout.weight(selected ? .semibold : .regular))
                .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 10).padding(.vertical, 11)
                .background(selected ? ReelPanelPalette.salmon.opacity(0.10) : .clear, in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(sharedOnly ? "Shared with me" : "Meetings").font(ReelTypography.title2.weight(.semibold))
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if refreshing { ProgressView().controlSize(.small).accessibilityLabel("Refreshing meetings") }
                Button { Task { await refresh() } } label: { Image(systemName: "arrow.clockwise") }
                    .help(lastRefresh.map { "Last checked \($0.formatted(date: .omitted, time: .shortened))" } ?? "Refresh meetings and notes")
                    .accessibilityLabel("Refresh meetings and notes")
                    .disabled(refreshing || notes.loading)
                Button {
                    (NSApp.delegate as? AppDelegate)?.showMeetingRecordingOptions()
                } label: { Image(systemName: "slider.horizontal.3") }
                    .help("Recording options")
                    .accessibilityLabel("Recording options")
                    .disabled(model.isBusy || joining.busy)
            }
            HStack(spacing: 8) {
                Menu("Record without bot") {
                    Button("Open call…") { recordOpenCall(nil) }
                    Button("In-person conversation…") { confirmInPerson = true }
                }
                .confirmationDialog("Record this conversation?", isPresented: $confirmInPerson) {
                    Button("Start microphone recording") {
                        guard !joining.busy, !model.isBusy, RecorderController.shared.startInPersonMeeting() else {
                            Toast.show("Couldn’t start recording. Check that no other recording is active.", isError: true)
                            return
                        }
                    }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("Confirm everyone agrees before recording. Only this Mac’s microphone will be used.")
                }
                Button("Join by link…", systemImage: "link") { joining.showsMeetingLinkEntry = true }
            }
            .disabled(model.isBusy || joining.busy)
            if !model.isBusy {
                VStack(alignment: .leading, spacing: 4) {
                    Text(RecorderPanel.meetingCaptureDescription(microphone: model.meetingMicrophoneEnabled))
                    MeetingProcessingDisclosure(model: model, manual: true)
                }.font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(ReelPanelPalette.muted)
                TextField("Search meetings", text: $search).textFieldStyle(.plain)
                if !search.isEmpty { Button { search = "" } label: { Image(systemName: "xmark.circle.fill") }.buttonStyle(.plain) }
            }.padding(10).background(ReelPanelPalette.ivory.opacity(0.04), in: RoundedRectangle(cornerRadius: 9))
        }
    }

    private func currentMeetingSection(_ recording: Recording) -> some View {
        let id = Selection.local(recording.id)
        return VStack(alignment: .leading, spacing: 10) {
            Text("Current meeting").font(ReelTypography.headline).accessibilityAddTraits(.isHeader)
            Button { selectedMeeting = id } label: {
                HStack(spacing: 12) {
                    Image(systemName: model.phase == .paused ? "pause.circle.fill" : "record.circle.fill")
                        .foregroundStyle(model.phase == .paused ? ReelPanelPalette.warning : ReelPanelPalette.danger).font(ReelTypography.title2)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(recording.title).font(ReelTypography.callout.weight(.medium)).lineLimit(2)
                        HStack(spacing: 4) {
                            Text(phaseLabel)
                            if model.phase != .finishing {
                                Text("·").accessibilityHidden(true)
                                recordingTimer
                            }
                        }.font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                    }
                    Spacer(minLength: 0)
                }
                .padding(12)
                .background(selection == id ? ReelPanelPalette.salmon.opacity(0.13) : ReelPanelPalette.ivory.opacity(0.035),
                            in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selection == id ? .isSelected : [])
        }
    }

    private var recordingTimer: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            let elapsed = Self.duration(RecorderController.shared.elapsed)
            Text(elapsed).monospacedDigit()
                .accessibilityLabel("Elapsed time")
                .accessibilityValue(Text(elapsed))
        }
    }

    private func currentMeetingDetail(_ recording: Recording) -> some View {
        let platform = joining.visibleMeetings.first { $0.id == recording.meeting?.calendarOccurrenceID }?.platform
        let subtitle = [platform.map(platformName), "Audio only", "On this Mac"].compactMap { $0 }.joined(separator: " · ")
        return ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(phaseLabel).font(ReelTypography.callout.weight(.semibold)).foregroundStyle(ReelPanelPalette.salmon)
                Text(recording.title).font(ReelTypography.largeTitle.weight(.semibold)).textSelection(.enabled).accessibilityAddTraits(.isHeader)
                Text(subtitle).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                Divider()
                if model.phase == .finishing {
                    ProgressView("Saving your audio…")
                } else {
                    Text("Taking notes on this Mac").font(ReelTypography.headline)
                    recordingTimer.font(ReelTypography.title3)
                    if let warning = model.recordingWindowFocus?.warning {
                        Text(warning).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                    }
                    HStack {
                        Button(model.phase == .paused ? "Resume" : "Pause") { RecorderController.shared.pauseResume() }
                        Button("Stop taking notes") { RecorderController.shared.stop() }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
            .frame(maxWidth: 680, alignment: .leading)
            .padding(30)
            .frame(maxWidth: .infinity)
        }
    }

    private var phaseLabel: String {
        switch model.phase {
        case .idle: "Ready to record"
        case .preparing: "Preparing recording"
        case .countdown: "Recording starts after the countdown"
        case .recording: "Recording now"
        case .paused: "Paused"
        case .finishing: "Saving recording"
        }
    }

    private var joiningStatus: some View {
        VStack(alignment: .leading, spacing: 10) {
            ProgressView(joining.visibleStatus.isEmpty ? "Opening meeting…" : joining.visibleStatus)
                .controlSize(.small)
                .font(ReelTypography.callout)
            if let url = joining.accessibilitySettingsURL {
                Button("Open Accessibility Settings") { NSWorkspace.shared.open(url) }
            }
            Button("Cancel joining") { joining.cancel() }.controlSize(.small)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ReelPanelPalette.ivory.opacity(0.035), in: RoundedRectangle(cornerRadius: 10))
    }

    private var upcomingSection: some View {
        let upcoming = upcoming
        let selection = selection
        return VStack(alignment: .leading, spacing: 12) {
            Text("Upcoming").font(ReelTypography.headline).accessibilityAddTraits(.isHeader)
            ForEach(showAllUpcoming ? upcoming : Array(upcoming.prefix(4))) { meeting in
                Button { selectedMeeting = meeting.id } label: {
                    HStack(spacing: 12) {
                        Image(systemName: meeting.symbol).font(ReelTypography.title3).foregroundStyle(ReelPanelPalette.salmon).frame(width: 34)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(meeting.title).font(ReelTypography.callout.weight(.medium)).lineLimit(2)
                            Text("\(Self.dayLabel(meeting.start)) · \(meeting.start.formatted(date: .omitted, time: .shortened)) · \(platformName(meeting.platform))")
                                .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                            Text(meeting.status).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(ReelTypography.caption2).foregroundStyle(ReelPanelPalette.muted.opacity(0.8))
                    }.padding(14)
                        .background(selection == meeting.id ? ReelPanelPalette.salmon.opacity(0.1) : ReelPanelPalette.ivory.opacity(0.025), in: RoundedRectangle(cornerRadius: 10))
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
                    .accessibilityAddTraits(selection == meeting.id ? .isSelected : [])
            }
            if upcoming.count > 4 {
                Button(showAllUpcoming ? "Show fewer meetings" : "Show all \(upcoming.count) meetings") { showAllUpcoming.toggle() }
                    .buttonStyle(.link).font(ReelTypography.caption)
            }
        }
    }

    private var historySection: some View {
        let selection = selection
        let displayedHistory = displayedHistory
        let days = Array(Set(displayedHistory.map { Calendar.current.startOfDay(for: $0.date) })).sorted(by: >)
        return VStack(alignment: .leading, spacing: 18) {
            HStack {
                Text("Recent notes").font(ReelTypography.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                if notes.loading { ProgressView().controlSize(.small) }
            }
            if let error = notes.error {
                HStack {
                    Text(error).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                    Spacer()
                    Button("Retry") { Task { await notes.refresh() } }.controlSize(.small).disabled(notes.loading)
                }
            }
            if history.isEmpty && !notes.loading {
                VStack(alignment: .leading, spacing: 6) {
                    Text(search.isEmpty ? (model.account == nil ? "No local meetings yet" : "Your meeting notes will appear here") : "No matching meetings").font(ReelTypography.callout.weight(.medium))
                    Text(search.isEmpty ? (model.account == nil ? "Choose Record to save an open call on this Mac." : "Recorded calls and notes shared with your organization account stay together here.") : "Try another meeting title.")
                        .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                }.padding(.vertical, 24)
            }
            ForEach(days, id: \.self) { day in
                VStack(alignment: .leading, spacing: 5) {
                    Text(Self.dayLabel(day)).font(ReelTypography.callout.weight(.semibold)).foregroundStyle(ReelPanelPalette.muted)
                        .accessibilityAddTraits(.isHeader).padding(.bottom, 4)
                    ForEach(displayedHistory.filter { Calendar.current.isDate($0.date, inSameDayAs: day) }) { call in
                        Button { selectedMeeting = call.id } label: {
                            HStack(spacing: 12) {
                                Image(systemName: call.shared ? "person.2" : "text.document")
                                    .foregroundStyle(selection == call.id ? ReelPanelPalette.salmon : ReelPanelPalette.muted)
                                    .frame(width: 22).accessibilityHidden(true)
                                VStack(alignment: .leading, spacing: 5) {
                                    Text(call.title).font(ReelTypography.callout.weight(.medium)).lineLimit(2)
                                    Text("\(call.date.formatted(date: .omitted, time: .shortened)) · \(Self.duration(call.duration)) · \(call.status)")
                                        .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted).lineLimit(2)
                                }
                                Spacer(minLength: 0)
                            }.padding(10)
                                .background(selection == call.id ? ReelPanelPalette.salmon.opacity(0.13) : .clear, in: RoundedRectangle(cornerRadius: 9))
                                .contentShape(Rectangle())
                        }.buttonStyle(.plain)
                            .accessibilityAddTraits(selection == call.id ? .isSelected : [])
                    }
                }
            }
            if !sharedOnly && search.isEmpty && history.count > 5 {
                Button(showAllHistory ? "Show fewer notes" : "Show all recent notes") { showAllHistory.toggle() }
                    .buttonStyle(.link).font(ReelTypography.caption)
            }
            if notes.nextCursor != nil && (showAllHistory || sharedOnly || !search.isEmpty || history.count <= 5) {
                Button("Load older calls") { Task { await notes.loadMore() } }.disabled(notes.loading)
            }
        }
    }

    @ViewBuilder private var detail: some View {
        switch selection {
        case .upcoming(let id):
            if let meeting = joining.visibleMeetings.first(where: { $0.id == id }) { upcomingDetail(meeting) }
            else { emptyDetail }
        case .cloud(let id):
            if let meeting = joining.visibleCloudMeetings.first(where: { $0.id == id }) { cloudDetail(meeting) }
            else { emptyDetail }
        case .local(let id):
            if let recording = currentMeeting, id == recording.id {
                currentMeetingDetail(recording)
            } else if let recording = model.recording(id: id), MeetingWorkspaceHistory.canView(recording, ownerUserID: model.account?.userID) {
                LocalMeetingDetail(model: model, recording: recording, justFinished: justFinishedID == id, readerFocused: $readerFocused).id("\(model.accountGeneration):\(id)")
            } else { emptyDetail }
        case .shared(let id):
            if let meeting = notes.meetings.first(where: { $0.id == id }) { sharedDetail(meeting).id(id) }
            else { emptyDetail }
        case nil: emptyDetail
        }
    }

    @ViewBuilder private var emptyDetail: some View {
        if refreshing || notes.loading {
            ProgressView("Loading meetings…")
        } else if !search.isEmpty {
            ContentUnavailableView {
                Label("No matching meetings", systemImage: "magnifyingglass")
            } description: {
                Text("Try a different meeting title.")
            } actions: {
                Button("Clear search") { search = "" }
            }
        } else if sharedOnly {
            ContentUnavailableView(notes.error == nil ? "No shared notes yet" : "Shared notes unavailable",
                                   systemImage: "person.2",
                                   description: Text(notes.error ?? "Notes shared with your account appear here."))
        } else if model.account == nil && !ProductOwnership.localOnlyNotetaker {
            ContentUnavailableView("Sign in to see calendar meetings", systemImage: "calendar",
                                   description: Text("Connect a calendar and see shared notes, or record an open call on this Mac."))
        } else if let error = notes.error {
            ContentUnavailableView("Meeting notes unavailable", systemImage: "exclamationmark.circle",
                                   description: Text(error))
        } else if ProductOwnership.localOnlyNotetaker {
            ContentUnavailableView {
                Label("No recordings yet", systemImage: "text.bubble")
            } description: {
                Text("Transcripts for saved calls appear here.")
            } actions: {
                Button("Record an open call") { recordOpenCall(nil) }
                    .disabled(model.isBusy || joining.busy)
            }
        } else {
            ContentUnavailableView {
                Label("No meetings to show", systemImage: "calendar")
            } description: {
                Text("Upcoming calendar calls and notes from recorded meetings appear here.")
            } actions: {
                Button("Calendar settings") { model.showsWorkspaceCalendarSettings = true }
            }
        }
    }

    private func desktopJoining(_ meeting: CalendarMeeting) -> (status: String, description: String) {
        if let recording = model.existingMeeting(forOccurrence: meeting.id),
           MeetingWorkspaceHistory.canView(recording, ownerUserID: model.account?.userID) {
            return (Self.status(recording), "This meeting is already in Recent notes on this Mac.")
        }
        return ("Manual start", "The bot won’t join this meeting. Recording starts only when you choose to record on this Mac.")
    }

    private func upcomingDetail(_ meeting: CalendarMeeting) -> some View {
        let status = desktopJoining(meeting)
        return ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                upcomingHeading(meeting.title, date: meeting.start, platform: meeting.platform, id: .upcoming(meeting.id))
                Label(status.status, systemImage: "macbook").font(ReelTypography.headline)
                Text(status.description).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                Button("Review calendar settings") { model.showsWorkspaceCalendarSettings = true }
                people(meeting.attendeeEmails, title: "CALENDAR INVITEES")
                MeetingProcessingDisclosure(model: model, manual: meeting.calendarID == "manual")
                    .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                Button("Record without bot", systemImage: "record.circle") { recordOpenCall(meeting) }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.isBusy || joining.busy)
                Divider()
                Text("Join and record").font(ReelTypography.headline)
                Text("Opens the call in Chrome and records it on this Mac. The host may need to admit you.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                DisclosureGroup("Recording options") {
                    VStack(alignment: .leading, spacing: 8) {
                        Toggle("Record sound from my microphone", isOn: $model.meetingMicrophoneEnabled)
                    }.padding(.top, 8)
                }
                Toggle("Participants have agreed to recording", isOn: $manualConsent)
                Button("Join & Record", systemImage: "video.badge.waveform") {
                    joining.join(meeting, confirmed: manualConsent, includeMicrophone: model.meetingMicrophoneEnabled)
                }
                    .disabled(model.isBusy || joining.busy || !manualConsent)
            }.frame(maxWidth: .infinity, alignment: .leading).padding(24)
        }
    }

    private func cloudDetail(_ meeting: CloudCalendarMeeting) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                upcomingHeading(meeting.title, date: meeting.start, platform: meeting.platform, id: .cloud(meeting.id))
                Link("Join meeting", destination: meeting.joinURL)
                    .buttonStyle(.borderedProminent)
                if meeting.status == "awaiting_consent", let url = CloudConfig.default.notetakerCalendarURL {
                    Link("Review bot approval in Calendar", destination: url)
                }
                if ["scheduled", "awaiting_consent"].contains(meeting.status) {
                    Button("Use this Mac instead…") { confirmManual = meeting }
                        .disabled(switchingToMac || joining.busy || model.isBusy)
                        .confirmationDialog("Turn off the bot for this meeting?", isPresented: Binding(
                            get: { confirmManual?.id == meeting.id },
                            set: { if !$0 { confirmManual = nil } }
                        ), presenting: confirmManual) { target in
                            Button("Turn off bot for this meeting") {
                                switchingToMac = true
                                Task {
                                    defer { switchingToMac = false }
                                    do {
                                        let id = try await joining.chooseManualDesktop(target)
                                        selectedMeeting = .upcoming(id)
                                    } catch {
                                        Toast.show(error.localizedDescription, isError: true)
                                    }
                                }
                            }
                            Button("Cancel", role: .cancel) {}
                        } message: { target in
                            Text("For “\(target.title)”, you’ll need to start recording on this Mac yourself. This change applies only to this meeting.")
                        }
                }
                Label(cloudStatus(meeting), systemImage: "person.wave.2").font(ReelTypography.headline)
                Text(cloudJoiningDescription(meeting)).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                TimelineView(.periodic(from: .now, by: 15)) { context in
                    if meeting.permitsLocalFallback(at: context.date), !model.isBusy, !joining.busy {
                        Button("Record without bot", systemImage: "record.circle") { recordCloudFailure(meeting.id) }
                            .buttonStyle(.borderedProminent)
                    }
                }
                Button("Review calendar settings") { model.showsWorkspaceCalendarSettings = true }
                people(meeting.attendeeEmails, title: "CALENDAR INVITEES")
            }.frame(maxWidth: .infinity, alignment: .leading).padding(24)
        }
    }

    private func upcomingHeading(_ title: String, date: Date, platform: MeetingPlatform, id: Selection) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if search.isEmpty && id == upcoming.first?.id {
                Text(date <= Date() ? "On the calendar now" : "Up next")
                    .font(ReelTypography.callout.weight(.semibold)).foregroundStyle(ReelPanelPalette.salmon)
            }
            detailHeading(title, date: date, subtitle: platformName(platform))
        }
    }

    private func cloudStatus(_ meeting: CloudCalendarMeeting) -> String {
        if meeting.continuationStatus == "begun" { return "Local recorder in use" }
        if meeting.continuationStatus == "released" { return "Local session ended" }
        if let message = meeting.admissionMessage { return message }
        if meeting.captureStale { return "Recording status is unconfirmed" }
        if meeting.status == "recording", meeting.audioWarning == "prolonged_silence" { return "No meeting audio detected" }
        return switch meeting.status {
        case "scheduled": meeting.start <= Date() ? "Waiting to ask to join" : "Notetaker will ask to join"
        case "recording": "Notetaker is recording audio"
        case "joined": "Notetaker joined"
        case "awaiting_admission": "Waiting for the host"
        case "awaiting_consent": "Recording approval needed"
        case "dispatching", "requesting_entry": "Preparing to join"
        case "completed": "Preparing notes…"
        case "failed": "Notetaker couldn’t take notes"
        default: "Scheduled meeting"
        }
    }

    private func cloudJoiningDescription(_ meeting: CloudCalendarMeeting) -> String {
        if meeting.permitsLocalFallback(at: Date()), meeting.isTechnicalFailure {
            return "With the participants’ permission, record the rest of the call privately on this Mac."
        }
        if meeting.captureStale { return "Check whether Notetaker is still in the call and recording." }
        if meeting.status == "recording", meeting.audioWarning == "prolonged_silence" {
            return "No audio has been detected for 90 seconds. Check the meeting audio."
        }
        return switch meeting.status {
        case "scheduled": "At the scheduled time, Notetaker asks to join as a visible participant. Your Mac can be asleep. The host may need to let it in."
        case "awaiting_consent": "Joining the call won’t start recording. Approve the bot in Calendar, or choose to record without it."
        case "awaiting_admission": "The host needs to let Notetaker in before it can record."
        case "dispatching", "requesting_entry": "Notetaker is preparing to join. Wait for confirmation before relying on it for notes."
        case "joined": "Notetaker is in the call. Recording hasn’t started yet."
        case "recording": "Notes will appear in Recent notes after the call."
        case "completed": "Notes will appear in Recent notes once processing finishes."
        case "failed" where ["lobby_denied", "lobby_timeout", "denied", "timeout"].contains(meeting.failureCategory ?? ""):
            "You can take notes locally during this call with the participants’ permission."
        case "failed" where meeting.failureCategory == "auth": "The cloud Notetaker account needs attention. Contact your workspace operator."
        case "failed": "Notetaker stopped before it could finish recording."
        default: "Review Calendar settings for how Notetaker will join."
        }
    }

    private func sharedDetail(_ meeting: SharedMeetingNote) -> some View {
        let loaded = notes.detail(id: meeting.id)
        let library = CloudConfig.default.isConfigured
            ? URL(string: "#meetings/\(meeting.id)", relativeTo: CloudConfig.default.notesBaseURL) : nil
        return MeetingReader(title: meeting.title, date: meeting.startedAt, duration: Self.duration(meeting.durationSeconds),
                             recipients: Array(Set(meeting.recipients)).sorted(), libraryURL: library,
                             copyText: transcriptSelected ? loaded?.transcriptText : meeting.summary,
                             transcriptSelected: $transcriptSelected, focused: $readerFocused) {
            if transcriptSelected {
                if let loaded, let transcript = loaded.transcriptText {
                    if transcript.isEmpty {
                        ContentUnavailableView("No transcript available", systemImage: "text.document")
                    } else {
                        MeetingTranscriptContent(note: loaded)
                    }
                } else if notes.detailLoadingID == meeting.id || notes.detailError == nil {
                    ProgressView("Loading transcript…")
                } else {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(notes.detailError ?? "Transcript is unavailable.").foregroundStyle(ReelPanelPalette.muted)
                        Button("Retry") { Task { await notes.loadDetail(id: meeting.id) } }
                    }
                }
            } else {
                MeetingSummaryContent(summary: meeting.summary)
            }
        }
    }

    private var signInPrompt: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Your meetings, privately organized").font(ReelTypography.title3.weight(.semibold))
            Text("Record an open call on this Mac, or sign in to connect a calendar and see shared notes.").foregroundStyle(ReelPanelPalette.muted)
            Button("Sign in with Google") { Task { await model.signIn() } }.buttonStyle(.borderedProminent)
        }.padding(.vertical, 28)
    }

    private func refreshVisibleNotes() async {
        guard let window = workspaceWindow, window.isVisible, !window.isMiniaturized else { return }
        await refresh(includeCalendar: false)
    }

    private func refresh(includeCalendar: Bool = true) async {
        let accountGeneration = model.accountGeneration
        guard !Task.isCancelled, notesAccountGeneration == accountGeneration, !refreshing, !notes.loading else { return }
        refreshGeneration = accountGeneration
        defer { if refreshGeneration == accountGeneration { refreshGeneration = nil } }
        model.reloadLibrary()
        if model.account == nil && ReelProduct.current == .notetaker {
            lastRefresh = Date()
            return
        }
        async let calendar: Void = includeCalendar ? joining.refresh() : ()
        await notes.refresh()
        await calendar
        if accountGeneration == model.accountGeneration, !Task.isCancelled, notes.error == nil {
            lastRefresh = Date()
        }
    }
    private func matches(_ title: String) -> Bool { search.isEmpty || title.localizedCaseInsensitiveContains(search) }
    private func platformName(_ platform: MeetingPlatform) -> String {
        switch platform { case .googleMeet: "Google Meet"; case .zoom: "Zoom"; case .teams: "Microsoft Teams" }
    }
    static func duration(_ seconds: Double) -> String {
        guard seconds.isFinite, seconds >= 0, seconds < Double(Int.max) else { return "—" }
        let total = Int(seconds)
        return total >= 3600 ? String(format: "%d:%02d:%02d", total / 3600, total / 60 % 60, total % 60) : String(format: "%d:%02d", total / 60, total % 60)
    }
    static func dayLabel(_ date: Date) -> String {
        if Calendar.current.isDateInToday(date) { return "Today" }
        if Calendar.current.isDateInYesterday(date) { return "Yesterday" }
        if Calendar.current.isDateInTomorrow(date) { return "Tomorrow" }
        return date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day().year())
    }
    static func status(_ recording: Recording, saveError: String? = nil) -> String {
        if saveError != nil { return "Couldn’t save audio" }
        if recording.captureState == .recording { return "Recording" }
        if recording.captureState == .finalizing { return "Saving" }
        if recording.meeting?.captureStopReason?.isInterruption == true { return "Partial recording" }
        if recording.transcriptStatus == .pending { return "Preparing notes…" }
        if recording.usesOnDeviceMeetingTranscription {
            switch recording.transcriptStatus {
            case .pending: return "Preparing notes…"
            case .ready: return recording.summary == nil ? "Transcript ready" : "Notes ready on this Mac"
            case .failed: return "Transcription failed"
            case .none: return "No speech detected"
            }
        }
        if MeetingWorkspaceHistory.canView(recording, ownerUserID: nil) { return "Saved on this Mac" }
        if recording.meeting?.needsContentReview == true { return "Review transcript" }
        if recording.meeting?.deliveryStatus == .noSpeech { return "No speech detected" }
        if recording.transcriptStatus == .failed || recording.meeting?.deliveryStatus == .failed { return "Needs attention" }
        if recording.meeting?.deliveryStatus == .confirmed { return "Notes delivered" }
        if recording.transcriptStatus == .ready { return recording.summary == nil ? "Transcript ready" : "Notes ready" }
        return "Saved on this Mac"
    }
}

private struct MeetingLinkEntryView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var joining: MeetingJoinCoordinator
    @Environment(\.dismiss) private var dismiss
    @FocusState private var linkFocused: Bool
    @State private var input = ""
    @State private var consent = false
    @State private var submitted = false
    @State private var accountReady = false

    private var link: MeetingLink? {
        MeetingLinkParser.parse(input.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Join by link").font(ReelTypography.title2.weight(.semibold))
            TextField("Paste a meeting link", text: $input)
                .textFieldStyle(.roundedBorder)
                .accessibilityLabel("Meeting link")
                .focused($linkFocused)
                .disabled(joining.busy)
                .onChange(of: input) { _, _ in consent = false; submitted = false }
            if !input.isEmpty && link == nil {
                Text("Use a direct Google Meet, Zoom, or Microsoft Teams link.")
                    .foregroundStyle(ReelPanelPalette.muted)
            } else {
                Text("Opens Google Meet, Zoom, or Microsoft Teams in Chrome on this Mac.")
                    .foregroundStyle(ReelPanelPalette.muted)
            }
            MeetingProcessingDisclosure(model: model, manual: true)
                .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            Toggle("Participants have agreed to recording", isOn: $consent)
                .disabled(link == nil || joining.busy)
            if submitted && !joining.visibleStatus.isEmpty {
                Text(joining.visibleStatus).font(ReelTypography.callout)
                if let url = joining.accessibilitySettingsURL {
                    Button("Open Accessibility Settings") { NSWorkspace.shared.open(url) }
                }
            }
            HStack {
                Spacer()
                Button(submitted && joining.busy ? "Cancel joining" : "Cancel") {
                    if submitted && joining.busy { joining.cancel() }
                    dismiss()
                }.keyboardShortcut(.cancelAction)
                Button("Join & Record") {
                    guard let link, consent, accountReady, joining.readyForManualLink,
                          !joining.busy, !model.isBusy else { return }
                    let meeting = joining.prepareLink(link)
                    submitted = true
                    joining.join(meeting, confirmed: consent, includeMicrophone: model.meetingMicrophoneEnabled)
                }
                .keyboardShortcut(.defaultAction)
                .disabled(link == nil || !consent || !accountReady || !joining.readyForManualLink || joining.busy || model.isBusy)
            }
        }
        .padding(22)
        .frame(width: 440)
        .onAppear { linkFocused = true }
        .task {
            await model.waitForInitialAccount()
            if !Task.isCancelled, !joining.readyForManualLink { await joining.refresh() }
            if !Task.isCancelled { accountReady = true }
        }
        .onChange(of: model.accountGeneration) { _, _ in dismiss() }
        .onChange(of: model.isBusy) { _, busy in if busy { dismiss() } }
    }
}


private func detailHeading(_ title: String, date: Date, subtitle: String) -> some View {
    VStack(alignment: .leading, spacing: 10) {
        Text(title).font(ReelTypography.title2.weight(.semibold)).textSelection(.enabled)
        Text(date.formatted(date: .abbreviated, time: .shortened)).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
        Text(subtitle).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
    }
}

private func people(_ emails: [String], title: String) -> some View {
    MeetingPeople(emails: Array(Set(emails)).sorted(), title: title)
}

private struct MeetingPeople: View {
    let emails: [String]
    let title: String
    @State private var expanded = false
    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title).font(ReelTypography.caption.weight(.semibold)).foregroundStyle(ReelPanelPalette.muted)
            if emails.isEmpty { Text("No invitee details available").font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted) }
            ForEach(expanded ? emails : Array(emails.prefix(5)), id: \.self) { email in
                Label(email, systemImage: "person.crop.circle").font(ReelTypography.caption).textSelection(.enabled)
            }
            if emails.count > 5 {
                Button(expanded ? "Show fewer" : "Show \(emails.count - 5) more") { expanded.toggle() }
                    .buttonStyle(.link).font(ReelTypography.caption)
            }
        }
    }
}

private struct LocalMeetingDetail: View {
    @ObservedObject var model: AppModel
    let recording: Recording
    let justFinished: Bool
    @Binding var readerFocused: Bool
    @State private var transcriptSelected = false
    @State private var transcript = ""

    private var copyText: String? {
        if recording.usesOnDeviceMeetingTranscription {
            return recording.transcriptStatus == .ready ? (transcriptSelected || recording.summary == nil ? transcript : recording.summary) : nil
        }
        guard recording.meeting?.deliveryStatus != .noSpeech else { return nil }
        if transcriptSelected { return transcript }
        return recording.meeting?.needsContentReview == true ? nil : recording.summary
    }

    private var statusText: String {
        let status = MeetingWorkspaceView.status(recording, saveError: saveError)
        return justFinished ? "Just finished · \(status)" : status
    }

    private var saveError: String? { model.captureSaveErrors[recording.id] }

    private var savingAudio: Bool {
        recording.captureState == .recording || recording.captureState == .finalizing
    }

    var body: some View {
        if saveError != nil || savingAudio || recording.transcriptStatus == .pending {
            processingDetail
        } else {
            notesDetail
        }
    }

    @ViewBuilder private var continuationActions: some View {
        if let reason = recording.meeting?.captureStopReason {
            Text(reason.label).font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
        }
        if let gaps = recording.meeting?.captureGaps {
            ForEach(Array(gaps.enumerated()), id: \.offset) { _, gap in
                Text("Recording gap at \(Transcript.timestamp(gap.mediaOffsetSeconds)) · \(Transcript.timestamp(gap.resumedAt.timeIntervalSince(gap.interruptedAt))) not recorded")
                    .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
        }
        if !model.isBusy,
           let invitation = MeetingJoinCoordinator.shared.visibleMeetings.first(where: { $0.id == recording.meeting?.calendarOccurrenceID }),
           MeetingJoinCoordinator.shared.recoveryCloudID(for: invitation) != nil,
           MeetingResumePolicy.candidate(in: model.recordings, for: invitation, owner: model.account?.userID, now: Date())?.id == recording.id {
            Button("Continue this note", systemImage: "record.circle") {
                (NSApp.delegate as? AppDelegate)?.continueSavedMeetingRecording(recording)
            }.buttonStyle(.borderedProminent)
        }
    }

    private var processingDetail: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(statusText)
                    .font(ReelTypography.callout.weight(.semibold)).foregroundStyle(ReelPanelPalette.salmon)
                Text(recording.title).font(ReelTypography.largeTitle.weight(.semibold))
                    .textSelection(.enabled).accessibilityAddTraits(.isHeader)
                if recording.meeting?.audioOnly == true {
                    Text("Audio only · On this Mac").font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                }
                continuationActions
                Divider()
                if let saveError {
                    Text(saveError).foregroundStyle(ReelPanelPalette.muted)
                    Button("Show recording files") { NSWorkspace.shared.open(model.library.folder(for: recording)) }
                } else if savingAudio {
                    ProgressView("Saving your audio…")
                } else {
                    Text("Your audio is saved").font(ReelTypography.headline)
                    Text("The transcript and summary will appear here when ready.").foregroundStyle(ReelPanelPalette.muted)
                    Button("Show recording files") { NSWorkspace.shared.open(model.library.folder(for: recording)) }
                }
            }
            .frame(maxWidth: 680, alignment: .leading)
            .padding(30)
            .frame(maxWidth: .infinity)
        }
    }

    private var notesDetail: some View {
        MeetingReader(title: recording.title, date: recording.createdAt,
                      duration: MeetingWorkspaceView.duration(recording.durationSeconds),
                      recipients: Array(Set(recording.meeting?.deliveryReceipt?.recipients ?? [])).sorted(),
                      libraryURL: nil,
                      copyText: copyText, transcriptOnly: recording.usesOnDeviceMeetingTranscription && recording.summary == nil,
                      transcriptSelected: $transcriptSelected, focused: $readerFocused) {
            VStack(alignment: .leading, spacing: 20) {
                Label(statusText, systemImage: recording.meeting?.deliveryStatus == .confirmed ? "checkmark.circle" : "clock")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
                continuationActions
                if recording.usesOnDeviceMeetingTranscription && (transcriptSelected || recording.summary == nil) {
                    Text(recording.transcriptStatus == .ready && !transcript.isEmpty
                         ? transcript : LocalMeetingTranscript.text(for: recording, in: model))
                        .font(ReelTypography.ui(15)).lineSpacing(5).textSelection(.enabled)
                } else if model.account == nil, recording.meeting?.ownerUserID == nil, recording.transcriptStatus == .none {
                    Text(LocalMeetingTranscript.audioOnlyMessage).foregroundStyle(ReelPanelPalette.muted)
                } else if recording.meeting?.deliveryStatus == .noSpeech {
                    Text("No speech was detected. The recording is saved, but no notes were sent.").foregroundStyle(ReelPanelPalette.muted)
                } else if transcriptSelected {
                    Text(transcript.isEmpty ? "Transcript is not ready yet." : transcript)
                        .font(ReelTypography.ui(15)).lineSpacing(5).textSelection(.enabled)
                } else if recording.meeting?.needsContentReview == true {
                    Text("Automatic notes delivery is paused. Review the saved transcript and recording; reprocess the recording if speech was missed.")
                        .foregroundStyle(ReelPanelPalette.muted)
                } else if let summary = recording.summary {
                    MeetingSummaryContent(summary: summary)
                } else if model.account != nil {
                    Text("Notes will appear here after transcription finishes.").foregroundStyle(ReelPanelPalette.muted)
                }
                if !recording.usesOnDeviceMeetingTranscription, model.account != nil, let error = recording.meeting?.deliveryError { Text(error).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted) }
                if let copy = recording.meeting?.attendeeCopy { Text(copy.statusText).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted) }
                Divider()
                Button("Show recording files") { NSWorkspace.shared.open(model.library.folder(for: recording)) }
                if recording.usesOnDeviceMeetingTranscription || model.account == nil {
                    if FileManager.default.fileExists(atPath: model.library.videoURL(for: recording).path) {
                        Button("Play recording") { NSWorkspace.shared.open(model.library.videoURL(for: recording)) }
                    }
                    if recording.usesOnDeviceMeetingTranscription, recording.transcriptStatus == .failed || recording.transcriptStatus == .none {
                        Button("Retry transcription") { Publisher.shared.transcribeByUser(recording) }
                    }
                } else if recording.meeting?.needsContentReview == true {
                    Button("Reprocess recording") { Publisher.shared.transcribeByUser(recording) }
                        .disabled(recording.transcriptStatus == .pending || model.account == nil)
                } else if recording.meeting?.deliveryStatus != nil && recording.meeting?.deliveryStatus != .confirmed && recording.meeting?.deliveryStatus != .noSpeech {
                    Button("Retry notes delivery") { Publisher.shared.deliverMeetingByUser(recording) }
                        .disabled(recording.transcriptStatus != .ready || model.account == nil)
                }
                if !recording.usesOnDeviceMeetingTranscription, model.account != nil, recording.meeting?.calendarOccurrenceID == nil {
                    Text("Manual recording: notes are delivered only to the account that recorded it.").font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
                }
            }
        }
        .task(id: recording.transcriptStatus) {
            let url = model.library.transcriptTextURL(for: recording)
            transcript = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
        }
    }
}
