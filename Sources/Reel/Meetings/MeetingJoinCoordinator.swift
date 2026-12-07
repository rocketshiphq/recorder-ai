import AppKit
import ApplicationServices
import Combine
import CryptoKit
import EventKit
import ReelCore
import ScreenCaptureKit
import UserNotifications
import os

/// Desktop calendar reminders and local capture respect server-owned cloud occurrences.
@MainActor
final class MeetingJoinCoordinator: ObservableObject {
    static let shared = MeetingJoinCoordinator()
    private let log = Logger(subsystem: Log.subsystem, category: "meeting_join")
    @Published private(set) var meetings: [CalendarMeeting] = []
    @Published var selectedID: String?
    @Published var showsMeetingLinkEntry = false
    @Published var consent = false {
        // Per-meeting consent governs manual joins only. Clearing it, or re-clearing it while
        // browsing meetings, must not cancel an automatic join that runs on standing consent.
        didSet { if oldValue, !consent, !automaticJoinInFlight { joinTask?.cancel() } }
    }
    @Published private(set) var status = ""
    @Published private(set) var busy = false
    @Published private(set) var calendarStatus = "Checking meeting calendars…"
    @Published private(set) var cloudMeetings: [CloudCalendarMeeting] = []
    @Published private(set) var cloudCalendarStatus = "Checking cloud calendar meetings…"
    @Published private(set) var accessibilitySettingsURL: URL?
    @Published var reminders = OrganizationState.defaults.bool(forKey: "meetingCalendar.localReminders") {
        didSet {
            OrganizationState.defaults.set(reminders, forKey: "meetingCalendar.localReminders")
            if reminders { Notifier.shared.requestPermission() }
            updateBackgroundMonitoring()
            Task { await refresh() }
        }
    }
    @Published private(set) var autoJoin = OrganizationState.defaults.bool(forKey: "meetingCalendar.localAutoJoin")
    @Published private(set) var standingConsent = OrganizationState.defaults.bool(forKey: "meetingCalendar.standingConsent")
    @Published private(set) var desktopCalendarSelection = CalendarSelection.load(from: OrganizationState.defaults)
    @Published private var googleCalendarIDs: Set<String> = []
    @Published private var googleCalendarVerified = false
    var linkedGoogleCalendarIDs: Set<String> { hasCurrentAccount && googleCalendarVerified ? googleCalendarIDs : [] }
    private var hasScopedGoogleConsent: Bool {
        let saved = OrganizationState.defaults.stringArray(forKey: "meetingCalendar.standingGoogleCalendars")
        return !linkedGoogleCalendarIDs.isEmpty && saved.map(Set.init) == linkedGoogleCalendarIDs
    }
    @Published private var skippedOccurrences = MeetingOccurrenceSkips(owner: nil, defaults: OrganizationState.defaults)
    private var automaticJoinKey: String?
    private var requiredEntryMeetings = Set<String>()
    private var localFirstEntries = Set<String>()
    @Published private var localFirstApproved = false
    private var verifiedAttendedRouting: DesktopCalendarRouting?
    private var verifiedGoogleScopeRevision: String?

    var localAutomationEnabled: Bool {
        MeetingSetupJoining.allowsAutomaticJoining(localOptIn: autoJoin,
            localFirstApproved: localFirstApproved && hasScopedGoogleConsent,
            standingConsent: hasStandingConsentForCurrentScope, manuallyPaused: macJoiningPaused)
    }

    var needsGoogleConsentForLocalPriority: Bool {
        localFirstApproved && !linkedGoogleCalendarIDs.isEmpty && !hasScopedGoogleConsent
    }

    private var macJoiningPaused: Bool {
        MeetingSetupJoining.manuallyPaused(owner: AppModel.shared.account?.userID, defaults: OrganizationState.defaults)
    }

    private var macIsAvailable: Bool {
        guard AXIsProcessTrusted(), Permissions.screenRecording,
              NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") != nil,
              let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return session[kCGSessionOnConsoleKey as String] as? Bool == true &&
            session["CGSSessionScreenIsLocked"] as? Bool != true && CGDisplayIsAsleep(CGMainDisplayID()) == 0
    }

    var localAutomationAvailable: Bool { localAutomationEnabled && macIsAvailable }

    func blocksAttendedRoom(_ call: ActiveMeeting) -> Bool {
        hasCurrentAccount && verifiedAttendedRouting?.blocksAttendedRoom(call.roomURL, now: Date()) == true
    }

    func confirmAttendedRoom(_ call: ActiveMeeting) async -> Bool {
        let generation = AppModel.shared.accountGeneration
        if AppModel.shared.account != nil { await refresh() }
        return !Task.isCancelled && generation == AppModel.shared.accountGeneration && !blocksAttendedRoom(call)
    }
    private var desktopEntries: [String: String] = [:]

    func isSkipped(_ meeting: CalendarMeeting) -> Bool {
        hasCurrentAccount && skippedOccurrences.contains(Self.key(meeting))
    }

    func setSkipped(_ value: Bool, for meeting: CalendarMeeting) {
        guard hasCurrentAccount, accountIdentity != nil, visibleMeetings.contains(where: { $0.id == meeting.id }),
              meeting.calendarID != "manual", meeting.end > Date() else { return }
        let key = Self.key(meeting)
        skippedOccurrences.set(value, occurrence: key, end: meeting.end, defaults: OrganizationState.defaults)
        if value, automaticJoinKey == key { joinTask?.cancel() }
    }

    private let discovery = CalendarDiscovery()
    private var loop: Task<Void, Never>?
    private var joinTask: Task<Void, Never>?
    private var captureWatch: Task<Void, Never>?
    private var cloudIDs: [String: String] = [:]
    private var desktopRouting: DesktopCalendarRouting?
    private var automaticJoinInFlight = false
    // After the server advertises claims, a failed refresh must not restore uncoordinated joins.
    private var desktopClaimsRequired = OrganizationState.defaults.bool(forKey: "meetingCalendar.desktopClaimsRequired")
    private var routingRevision = 0
    private var scheduled = Set<String>()
    private var schedule = MeetingJoinSchedule()
    private struct RefreshScope: Equatable {
        let generation: UInt64
        let selection: CalendarSelection
    }
    private struct DesktopClaim {
        let eventID: String
        let hybridEntry: Bool
        let localFirst: Bool
        let id = UUID().uuidString.lowercased()
        let ownerID: String
        let cleanupToken: String
    }
    private enum DesktopClaimAction: String { case reserve, begin, release, deny }
    private enum DesktopClaimResponse { case accepted, waiting, unavailable }
    private var reconciledReminderScope: RefreshScope?
    private var refreshTask: (scope: RefreshScope, task: Task<Void, Never>)?
    private var refreshing: Bool { refreshTask != nil }
    private var manualMeetings: [CalendarMeeting] = []
    private var accountIdentity: String?
    private var calendarAccountGeneration: UInt64 = 0
    private var consentOwner: String?
    private var automaticConsentRevision = 0
    private let base = CloudConfig.default.meetingServiceURL

    var selected: CalendarMeeting? { visibleMeetings.first { $0.id == selectedID } }

    private var hasCurrentAccount: Bool {
        accountIdentity == AppModel.shared.account?.userID && calendarAccountGeneration == AppModel.shared.accountGeneration
    }
    var visibleMeetings: [CalendarMeeting] {
        guard hasCurrentAccount else { return [] }
        let available = includedCalendars(refreshScope)
        let hasAccess = EKEventStore.authorizationStatus(for: .event) == .fullAccess
        return meetings.filter { $0.calendarID == "manual" || $0.calendarID == "reel-cloud" ||
            (hasAccess && available.contains($0.calendarID)) }
    }
    var visibleCloudMeetings: [CloudCalendarMeeting] { hasCurrentAccount ? cloudMeetings : [] }
    var visibleCloudCalendarStatus: String {
        hasCurrentAccount ? cloudCalendarStatus : "Checking cloud calendar meetings for this account…"
    }
    var visibleStatus: String { hasCurrentAccount ? status : "" }
    var visibleCalendarStatus: String {
        hasCurrentAccount ? calendarStatus : "Refreshing calendars for this account…"
    }

    var hasStandingConsentForCurrentScope: Bool {
        let scope = refreshScope
        guard standingConsent, hasCurrentAccount, let selected = scope.selection.savedIDs else { return false }
        let owner = AppModel.shared.account?.userID ?? "local:\(getuid())"
        let defaults = OrganizationState.defaults
        guard defaults.string(forKey: "meetingCalendar.standingConsentOwner") == owner else { return false }
        let hasAppleCalendarAccess = EKEventStore.authorizationStatus(for: .event) == .fullAccess
        guard defaults.object(forKey: "meetingCalendar.standingConsentUseAll") as? Bool == false,
              defaults.stringArray(forKey: "meetingCalendar.standingConsentSelection").map(Set.init) == selected else { return false }
        return !hasAppleCalendarAccess ||
            defaults.stringArray(forKey: "meetingCalendar.standingConsentCalendars").map(Set.init) == includedCalendars(scope)
    }

    /// Pasted links always require explicit per-meeting consent.
    func hasStandingConsent(for meeting: CalendarMeeting) -> Bool {
        guard meeting.calendarID != "manual", hasStandingConsentForCurrentScope else { return false }
        if meeting.calendarID == "reel-cloud" {
            let selected = OrganizationState.defaults.stringArray(forKey: "meetingCalendar.standingGoogleCalendars")
            guard let selected else { return true } // Existing users enabled all linked Google calendars.
            return !googleCalendarIDs.isEmpty && Set(selected) == googleCalendarIDs
        }
        return EKEventStore.authorizationStatus(for: .event) == .fullAccess &&
            includedCalendars(refreshScope).contains(meeting.calendarID)
    }

    @Published private(set) var savingScheduledMeetingSettings = false

    func beginScheduledMeetingSettingsChange() -> Bool {
        guard !savingScheduledMeetingSettings else { return false }
        savingScheduledMeetingSettings = true
        return true
    }

    func finishScheduledMeetingSettingsChange() {
        savingScheduledMeetingSettings = false
    }

    func cloudScheduledMeetingSettings(
        generation: UInt64, consentMode: CloudScheduledMeetingSettings.ConsentMode? = nil, scopeRevision: String? = nil
    ) async throws -> CloudScheduledMeetingSettings {
        let model = AppModel.shared
        guard generation == model.accountGeneration, let owner = model.account?.userID
        else { throw CancellationError() }
        let session = try await CloudAuth.shared.validSession()
        guard generation == model.accountGeneration, owner == model.account?.userID, owner == session.userID
        else { throw CancellationError() }
        var request = URLRequest(url: base.appendingPathComponent("calendar/settings"), timeoutInterval: 15)
        request.setValue("Bearer \(session.idToken)", forHTTPHeaderField: "Authorization")
        if let consentMode {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            var body: [String: Any] = ["consent_mode": consentMode.rawValue]
            if consentMode == .approved, let scopeRevision {
                body["scope_revision"] = scopeRevision
                body["participant_consent_attested"] = true
            }
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: request, delegate: DesktopCalendarRedirectBlocker())
        guard generation == model.accountGeneration, owner == model.account?.userID
        else { throw CancellationError() }
        if (response as? HTTPURLResponse)?.statusCode == 409 {
            throw CloudError.message("Calendar selection changed. Review the current selection and confirm consent again.")
        }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw CloudError.message("Calendar settings couldn’t be confirmed. Refresh and try again.")
        }
        return try JSONDecoder().decode(CloudScheduledMeetingSettings.self, from: data)
    }

    func setAutomaticJoining(_ enabled: Bool) {
        guard !enabled || hasStandingConsentForCurrentScope else { return }
        let defaults = OrganizationState.defaults
        if let owner = AppModel.shared.account?.userID {
            MeetingSetupJoining.setManuallyPaused(!enabled, owner: owner, defaults: defaults)
        }
        defaults.set(enabled, forKey: "meetingCalendar.localAutoJoin")
        autoJoin = enabled
        if !enabled {
            automaticConsentRevision += 1
            if automaticJoinInFlight { joinTask?.cancel() }
        }
        updateBackgroundMonitoring()
        Task { await refresh() }
    }

    func invalidateStandingConsent() {
        guard standingConsent || autoJoin else { return }
        standingConsent = false
        autoJoin = false
        automaticConsentRevision += 1
        joinTask?.cancel()
        OrganizationState.defaults.set(false, forKey: "meetingCalendar.standingConsent")
        updateBackgroundMonitoring()
    }

    func saveDesktopCalendarSelection(_ ids: Set<String>) {
        let selection = CalendarSelection.saved(ids)
        guard refreshScope.selection != selection else { return }
        invalidateStandingConsent()
        CalendarSelection.save(ids, to: OrganizationState.defaults)
        desktopCalendarSelection = selection
        updateBackgroundMonitoring()
        let excluded = meetings.filter { $0.calendarID != "manual" && $0.calendarID != "reel-cloud" && !ids.contains($0.calendarID) }
        removeReminders(Set(excluded.map(Self.reminderIdentifier)))
        Task { await refresh() }
    }

    private func includedCalendars(_ scope: RefreshScope) -> Set<String> {
        scope.selection.identifiers(available: Set(discovery.calendars.map(\.id)))
    }

    private func saveConsentScope(_ selected: Set<String>, included: Set<String>?) {
        let defaults = OrganizationState.defaults
        defaults.set(false, forKey: "meetingCalendar.standingConsentUseAll")
        defaults.set(selected.sorted(), forKey: "meetingCalendar.standingConsentSelection")
        defaults.set(included?.sorted(), forKey: "meetingCalendar.standingConsentCalendars")
    }

    /// Setup saves consent only against the exact scope that the user reviewed.
    func completeSetup(expectedOwner: String, expectedGeneration: UInt64,
                       selectedCalendarIDs: Set<String>,
                       includedCalendarIDs: Set<String>, googleCalendarIDs: Set<String>) -> Bool {
        let scope = refreshScope
        let appOwner = AppModel.shared.account?.userID ?? "local:\(getuid())"
        guard AppModel.shared.account != nil, !refreshing, consentOwner == expectedOwner, appOwner == expectedOwner,
              hasCurrentAccount, scope.generation == expectedGeneration,
              (scope.selection.savedIDs ?? []) == selectedCalendarIDs,
              includedCalendars(scope) == includedCalendarIDs, linkedGoogleCalendarIDs == googleCalendarIDs,
              (!googleCalendarIDs.isEmpty || (!includedCalendarIDs.isEmpty && EKEventStore.authorizationStatus(for: .event) == .fullAccess)),
              AXIsProcessTrusted(), LocalMeetingJoin.chromeControlsReady,
              AppModel.shared.phase == .idle else { return false }
        let defaults = OrganizationState.defaults
        if scope.selection.savedIDs == nil {
            CalendarSelection.save(selectedCalendarIDs, to: defaults)
            desktopCalendarSelection = .saved(selectedCalendarIDs)
        }
        defaults.set(googleCalendarIDs.sorted(), forKey: "meetingCalendar.standingGoogleCalendars")
        defaults.set(expectedOwner, forKey: "meetingCalendar.standingConsentOwner")
        saveConsentScope(selectedCalendarIDs, included: includedCalendarIDs)
        defaults.set(true, forKey: "meetingCalendar.standingConsent")
        standingConsent = true
        setAutomaticJoining(true)
        return true
    }

    func updateBackgroundMonitoring() {
        // Only the app that owns meetings watches the calendar and joins.
        guard !ProductOwnership.localOnlyNotetaker, ProductOwnership.ownsMeetings, MeetingSetupJoining.shouldMonitorInBackground(defaults: OrganizationState.defaults) else {
            loop?.cancel()
            loop = nil
            return
        }
        guard loop == nil else { return }
        loop = Task {
            while !Task.isCancelled {
                await refresh()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    func refresh() async {
        if let refreshTask {
            await refreshTask.task.value
            if !Task.isCancelled, refreshTask.scope != refreshScope { await refresh() }
            return
        }
        let scope = refreshScope
        let task = Task {
            defer { self.refreshTask = nil }
            await self.reloadCalendars(scope: scope)
        }
        refreshTask = (scope, task)
        await task.value
        if !Task.isCancelled, scope != refreshScope { await refresh() }
    }

    private var refreshScope: RefreshScope {
        RefreshScope(generation: AppModel.shared.accountGeneration,
                     selection: CalendarSelection.load(from: OrganizationState.defaults))
    }

    private func reloadCalendars(scope: RefreshScope) async {
        let owner = await CloudAuth.shared.current?.userID
        guard refreshScope == scope, AppModel.shared.account?.userID == owner else { return }
        let currentConsentOwner = owner ?? "local:\(getuid())"
        consentOwner = currentConsentOwner
        if OrganizationState.defaults.string(forKey: "meetingCalendar.standingConsentOwner") != currentConsentOwner {
            invalidateStandingConsent()
        }
        if owner != accountIdentity || calendarAccountGeneration != scope.generation {
            automaticConsentRevision += 1
            joinTask?.cancel(); selectedID = nil; consent = false; manualMeetings = []; meetings = []; cloudMeetings = []
            cloudCalendarStatus = "Checking cloud calendar meetings…"
            status = ""; accessibilitySettingsURL = nil
            if accountIdentity != nil, owner != accountIdentity {
                invalidateStandingConsent()
            }
            removeReminders(scheduled)
            reconciledReminderScope = nil
            schedule.reset(); cloudIDs = [:]; desktopRouting = nil
            routingRevision += 1; accountIdentity = owner; calendarAccountGeneration = scope.generation
            requiredEntryMeetings = []; localFirstEntries = []; desktopEntries = [:]
            localFirstApproved = false; verifiedAttendedRouting = nil
            googleCalendarIDs = []; googleCalendarVerified = false; verifiedGoogleScopeRevision = nil
            skippedOccurrences = MeetingOccurrenceSkips(owner: owner, defaults: OrganizationState.defaults)
        }
        // Never retain another refresh/account's authority while a routing request is pending.
        desktopRouting = nil; cloudIDs = [:]
        discovery.refresh()
        if let selected = scope.selection.savedIDs, standingConsent {
            let defaults = OrganizationState.defaults
            let hasAppleCalendarAccess = EKEventStore.authorizationStatus(for: .event) == .fullAccess
            // Earlier releases invalidated consent on every in-app selection change.
            // Preserve that scope for existing users, even if they only use Google Calendar.
            if defaults.object(forKey: "meetingCalendar.standingConsentUseAll") == nil {
                saveConsentScope(selected, included: hasAppleCalendarAccess ? includedCalendars(scope) : nil)
            } else if hasAppleCalendarAccess,
                      defaults.stringArray(forKey: "meetingCalendar.standingConsentCalendars") == nil,
                      defaults.object(forKey: "meetingCalendar.standingConsentUseAll") as? Bool == false,
                      defaults.stringArray(forKey: "meetingCalendar.standingConsentSelection").map(Set.init) == selected {
                defaults.set(includedCalendars(scope).sorted(), forKey: "meetingCalendar.standingConsentCalendars")
            }
        }
        if !hasStandingConsentForCurrentScope { invalidateStandingConsent() }
        var found = discovery.meetings + manualMeetings
        var cloudFound: [CloudCalendarMeeting] = []
        var cloudFailure = false
        var verifiedGoogleIDs = Set<String>()
        var entryMeetings = Set<String>()
        var firstEntries = Set<String>()
        var googleScopeRevision: String?
        var readinessAttempted = false
        if let session = await CloudAuth.shared.current {
            guard session.userID == owner else { return }
            do {
                let current = try await CloudAuth.shared.validSession()
                guard current.userID == session.userID else { return }
                let localFirst = hasStandingConsentForCurrentScope && hasScopedGoogleConsent && !macJoiningPaused && macIsAvailable
                if localFirst && localFirstApproved {
                    readinessAttempted = true
                    await sendDesktopReadiness(token: current.idToken, scope: scope, scopeRevision: verifiedGoogleScopeRevision)
                }
                guard refreshScope == scope, AppModel.shared.account?.userID == owner else { return }
                let coordinated = localFirst && !macJoiningPaused && hasStandingConsentForCurrentScope && macIsAvailable
                var request = URLRequest(url: ScheduledDesktopCalendarRequest.feed(base: base, localFirst: coordinated), timeoutInterval: 15)
                request.setValue("Bearer \(current.idToken)", forHTTPHeaderField: "Authorization")
                let (data, response) = try await URLSession.shared.data(for: request, delegate: DesktopCalendarRedirectBlocker())
                guard await CloudAuth.shared.current?.userID == current.userID, refreshScope == scope else { return }
                if (response as? HTTPURLResponse)?.statusCode == 200,
                   let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let events = body["events"] as? [[String: Any]],
                   let routing = DesktopCalendarRouting(payload: body, now: Date()) {
                    verifiedGoogleIDs = Set(body["calendar_ids"] as? [String] ?? [])
                    googleScopeRevision = body["scope_revision"] as? String
                    desktopRouting = routing; routingRevision += 1
                    localFirstApproved = routing.localFirstApproved
                    verifiedAttendedRouting = routing
                    if let advertised = routing.desktopClaimsCapability, desktopClaimsRequired != advertised {
                        desktopClaimsRequired = advertised
                        OrganizationState.defaults.set(advertised, forKey: "meetingCalendar.desktopClaimsRequired")
                    }
                    cloudFound = routing.cloudMeetings
                    for event in events {
                        guard let id = event["id"] as? String, let title = event["title"] as? String,
                              let start = Self.date(event["start"]), let end = Self.date(event["end"]),
                              let raw = event["join_url"] as? String, let link = MeetingLinkParser.parse(raw) else { continue }
                        var meeting = CalendarMeeting(externalID: id, calendarID: "reel-cloud", title: title,
                            start: start, end: end, joinURL: link.url, platform: link.platform,
                            attendeeEmails: event["attendees"] as? [String] ?? [])
                        meeting.deliveryCalendar = discovery.meetings.first(where: { Self.key($0) == Self.key(meeting) })?.deliveryCalendar
                            ?? MeetingCalendarReference(legacyOccurrenceID: id, occurrenceStart: ISO8601DateFormatter().string(from: start))
                        if event["desktop_entry_required"] as? Bool == true {
                            entryMeetings.insert(meeting.id)
                            if event["desktop_local_first"] as? Bool == true { firstEntries.insert(meeting.id) }
                        }
                        cloudIDs[id] = meeting.id
                        found.insert(meeting, at: 0)
                    }
                } else { cloudFailure = true }
            } catch { cloudFailure = true }
        } else {
            // There is no cloud account to own local-only calendar occurrences.
            desktopRouting = DesktopCalendarRouting(payload: ["events": []], now: Date())
            routingRevision += 1
        }
        guard await CloudAuth.shared.current?.userID == owner, refreshScope == scope else { return }
        requiredEntryMeetings = entryMeetings
        localFirstEntries = firstEntries
        googleCalendarVerified = owner != nil && !cloudFailure
        if !cloudFailure {
            googleCalendarIDs = verifiedGoogleIDs
            verifiedGoogleScopeRevision = googleScopeRevision
        }
        if !cloudFailure, standingConsent,
           let saved = OrganizationState.defaults.stringArray(forKey: "meetingCalendar.standingGoogleCalendars"),
           verifiedGoogleIDs != Set(saved) { invalidateStandingConsent() }
        if !readinessAttempted, !cloudFailure, localFirstApproved, hasScopedGoogleConsent,
           localAutomationAvailable, let session = await CloudAuth.shared.current, session.userID == owner {
            await sendDesktopReadiness(token: session.idToken, scope: scope, scopeRevision: googleScopeRevision)
        }
        guard refreshScope == scope, AppModel.shared.account?.userID == owner else { return }
        found = found.filter { DesktopCalendarRouting.allowsLocal($0, routing: desktopRouting) }
        cloudMeetings = cloudFound.sorted { $0.start < $1.start }
        if owner == nil { cloudCalendarStatus = "Sign in to see cloud calendar meetings." }
        else if cloudFailure { cloudCalendarStatus = "Cloud calendar meetings are unavailable. Check your connection and refresh." }
        else if cloudFound.isEmpty { cloudCalendarStatus = "No upcoming meetings for the cloud notetaker." }
        else { cloudCalendarStatus = "\(cloudFound.count) upcoming or ongoing \(cloudFound.count == 1 ? "meeting" : "meetings") for the cloud notetaker." }
        var seen = Set<String>()
        meetings = found.filter { $0.end > Date() && seen.insert(Self.key($0)).inserted }.sorted { $0.start < $1.start }
        if let selectedID, !meetings.contains(where: { $0.id == selectedID }) {
            if !automaticJoinInFlight { joinTask?.cancel() }
            self.selectedID = nil; consent = false
        }
        await updateReminders(scope: scope)
        guard await CloudAuth.shared.current?.userID == owner, refreshScope == scope else { return }
        if cloudFailure { calendarStatus = "\(ReelProduct.current.displayName) couldn’t check which meetings it is handling. Chrome joining is available for Zoom. Check your connection and sign-in." }
        else if EKEventStore.authorizationStatus(for: .event) != .fullAccess &&
                    verifiedGoogleIDs.isEmpty {
            calendarStatus = discovery.authorizationMessage
        }
        else if !hasStandingConsentForCurrentScope { calendarStatus = "Set up automatic joining for your selected calendars." }
        else if !localAutomationEnabled { calendarStatus = "Joining in Chrome on this Mac is paused." }
        else if !AXIsProcessTrusted() { calendarStatus = "To join in Chrome, allow \(ReelProduct.current.displayName) in System Settings → Privacy & Security → Accessibility." }
        else if includedCalendars(scope).isEmpty && verifiedGoogleIDs.isEmpty { calendarStatus = discovery.authorizationMessage }
        else { calendarStatus = "Joining in Chrome is on while this Mac is awake. \(meetings.filter { $0.calendarID != "manual" }.count) upcoming or ongoing meetings found." }
        if !ProductOwnership.localOnlyNotetaker && localAutomationAvailable && !busy && AppModel.shared.phase == .idle {
            if let due = meetings.first(where: {
                canScheduleAutomaticJoin($0) &&
                !isSkipped($0) && hasStandingConsent(for: $0) && schedule.shouldAttempt(key: Self.key($0), start: $0.start, end: $0.end, now: Date()) && AppModel.shared.existingMeeting(forOccurrence: $0.id) == nil
            }) {
                schedule.begin(key: Self.key(due), now: Date())
                join(due, confirmed: true, includeMicrophone: false, automatic: true)
            }
        }
    }

    func select(id: String) async {
        await refresh()
        selectedID = cloudIDs[id] ?? visibleMeetings.first { Self.key($0) == id || $0.id == id }?.id
        consent = false
    }

    var readyForManualLink: Bool {
        hasCurrentAccount && consentOwner == (accountIdentity ?? "local:\(getuid())")
    }

    func prepareLink(_ raw: String) {
        guard let link = MeetingLinkParser.parse(raw.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            if selected?.calendarID == "manual" { selectedID = nil; consent = false }
            status = "Use a direct Google Meet, Zoom or Teams meeting link."
            return
        }
        prepareLink(link)
    }

    @discardableResult
    func prepareLink(_ link: MeetingLink) -> CalendarMeeting {
        let meeting = CalendarMeeting(externalID: UUID().uuidString, calendarID: "manual", title: "Meeting",
            start: Date(), end: Date().addingTimeInterval(3 * 3600), joinURL: link.url, platform: link.platform)
        manualMeetings.append(meeting); meetings.append(meeting); selectedID = meeting.id; consent = false
        return meeting
    }

    func join(_ meeting: CalendarMeeting, confirmed: Bool, includeMicrophone: Bool = true, automatic: Bool = false) {
        guard confirmed, !busy, AppModel.shared.phase == .idle else { return }
        guard AppModel.shared.existingMeeting(forOccurrence: meeting.id) == nil else { status = "This meeting is already in your \(ReelProduct.current.displayName) library."; return }
        busy = true; accessibilitySettingsURL = nil; status = "Preparing to join"
        automaticJoinInFlight = automatic
        automaticJoinKey = automatic ? Self.key(meeting) : nil
        log.notice("Meeting entry started; automatic=\(automatic, privacy: .public)")
        let entryWasRequired = requiredEntryMeetings.contains(meeting.id)
        let localFirstWasRequired = localFirstEntries.contains(meeting.id)
        let consentRevision = automaticConsentRevision
        let accountGeneration = AppModel.shared.accountGeneration
        joinTask = Task {
            var captureHandedOff = false
            var joinedWindowID: CGWindowID?
            var retryable = false
            var waitingForRecorder = false
            var desktopClaim: DesktopClaim?
            // Set once an attempt fails for a reason the person can act on.
            var reportFailure = false
            defer {
                if !captureHandedOff, let joinedWindowID { LocalMeetingJoin.closeOwned(windowID: joinedWindowID) }
                if !captureHandedOff, let desktopClaim { releaseDesktopClaim(desktopClaim) }
                if automatic && !captureHandedOff {
                    if waitingForRecorder { schedule.deferForRecorder(key: Self.key(meeting), now: Date()) }
                    else {
                        schedule.finish(key: Self.key(meeting), now: Date(), retryable: retryable)
                        if reportFailure, schedule.isTerminal(key: Self.key(meeting)) { notifyMissedJoin(meeting, reason: status) }
                    }
                }
                busy = false; joinTask = nil; automaticJoinInFlight = false; automaticJoinKey = nil
            }
            let owner = await CloudAuth.shared.current?.userID
            do {
                guard owner == accountIdentity,
                      AppModel.shared.accountGeneration == accountGeneration,
                      consentOwner == (owner ?? "local:\(getuid())") else {
                    consent = false
                    status = "Your account changed. Refresh meetings and confirm consent again."
                    return
                }
                if meeting.platform == .teams || meeting.platform == .googleMeet || meeting.calendarID == "manual" ||
                    desktopClaimsRequired {
                    let previousRevision = routingRevision
                    // Recheck stale selections, notification links and manual objects before any AX action.
                    // busy prevents refresh from recursively scheduling another automatic join.
                    await refresh()
                    guard await CloudAuth.shared.current?.userID == owner,
                          AppModel.shared.account?.userID == owner, accountIdentity == owner,
                          AppModel.shared.accountGeneration == accountGeneration else {
                        status = "Your account changed. Refresh meetings and confirm consent again."
                        return
                    }
                    let routing = routingRevision != previousRevision ? desktopRouting : nil
                    guard routing != nil || meeting.platform == .zoom else {
                        status = "Cloud routing could not be verified. Refresh meetings before joining Meet or Teams on this Mac."
                        // A single failed or overlapping refresh is transient; nothing was opened.
                        retryable = automatic; reportFailure = true
                        return
                    }
                    if meeting.calendarID == "manual", visibleMeetings.contains(where: {
                        requiredEntryMeetings.contains($0.id) && $0.start <= Date().addingTimeInterval(30) &&
                        $0.joinURL.host == meeting.joinURL.host && $0.joinURL.path == meeting.joinURL.path
                    }) {
                        status = "Select this meeting in Upcoming to join it from your calendar."
                        return
                    }
                    if meeting.calendarID != "manual", !visibleMeetings.contains(where: { $0.id == meeting.id }) {
                        status = "The calendar entry changed. Select the current meeting in Upcoming."
                        return
                    }
                    guard DesktopCalendarRouting.allowsLocal(meeting, routing: routing) else {
                        status = "This meeting occurrence is handled by the cloud bot. Desktop joining is paused for this occurrence."
                        return
                    }
                }
                try Task.checkCancellation()
                if automatic {
                    guard visibleMeetings.contains(where: { $0.id == meeting.id }), isAutomaticCaptureAuthorized(for: meeting, consentRevision: consentRevision) else { return }
                    guard AXIsProcessTrusted() else { throw LocalMeetingJoin.JoinError.accessibilityPermissionRequired }
                    // Ask the API that captures; CG preflight can disagree with it.
                    do { _ = try await ScreenCapture.shareableContent() }
                    catch {
                        retryable = true; reportFailure = true
                        status = "Automatic recording cannot read screen content. Check \(ReelProduct.current.displayName)’s Screen & System Audio Recording access. \(ReelProduct.current.displayName) will retry within five minutes."
                        return
                    }
                }
                guard !automatic || isAutomaticCaptureAuthorized(for: meeting, consentRevision: consentRevision) else { return }
                let hybridEntry = entryWasRequired || requiredEntryMeetings.contains(meeting.id)
                if (desktopClaimsRequired || hybridEntry), meeting.calendarID != "manual" {
                    let localFirst = localFirstWasRequired || localFirstEntries.contains(meeting.id)
                    guard !localFirst || hasScopedGoogleConsent,
                          let owner, let eventID = verifiedDesktopEventID(for: meeting, hybridEntry: hybridEntry) else {
                        status = "Sign in and select this meeting’s Google calendar in \(ReelProduct.current.displayName) to coordinate recording."
                        return
                    }
                    let session = try await CloudAuth.shared.validSession()
                    try Task.checkCancellation()
                    guard session.userID == owner, AppModel.shared.accountGeneration == accountGeneration,
                          await captureAuthorized(meeting, expectedOwner: owner, automatic: automatic,
                                                  consentRevision: consentRevision) else { return }
                    let claim = DesktopClaim(eventID: eventID, hybridEntry: hybridEntry,
                                             localFirst: localFirst,
                                             ownerID: owner, cleanupToken: session.idToken)
                    desktopClaim = claim
                    retryable = automatic
                    let reservation = try await requestDesktopClaim(claim, action: .reserve, token: session.idToken)
                    retryable = false
                    switch reservation {
                    case .accepted: break
                    case .waiting:
                        desktopClaim = nil
                        waitingForRecorder = true
                        status = "Another Mac is preparing to record this meeting."
                        return
                    case .unavailable:
                        desktopClaim = nil
                        status = "This meeting is unavailable for coordinated recording."
                        return
                    }
                    try Task.checkCancellation()
                    guard AppModel.shared.accountGeneration == accountGeneration,
                          await captureAuthorized(meeting, expectedOwner: owner, automatic: automatic,
                                                  consentRevision: consentRevision) else { return }
                }
                if let desktopClaim, desktopClaim.hybridEntry {
                    // This lease protects entry. Publish calendar metadata only after capture begins.
                    desktopEntries[meeting.id] = desktopClaim.id
                } else {
                    await markCloud(meeting, state: "requesting_entry", expectedOwner: owner)
                }
                try Task.checkCancellation()
                reportFailure = true
                guard AppModel.shared.accountGeneration == accountGeneration,
                      await captureAuthorized(meeting, expectedOwner: owner, automatic: automatic,
                                              consentRevision: consentRevision) else { return }
                let result = try await LocalMeetingJoin.join(url: meeting.joinURL, consentConfirmed: true,
                                                            closeOnFailure: desktopClaim != nil) { self.status = $0 }
                if case .joined(let id) = result { joinedWindowID = id }
                try Task.checkCancellation()
                guard AppModel.shared.account?.userID == owner, AppModel.shared.phase == .idle else { status = "Account or recording changed. Start again."; return }
                switch result {
                case .joined(let id):
                    let content = try await ScreenCapture.shareableContent()
                    try Task.checkCancellation()
                    guard await CloudAuth.shared.current?.userID == owner, AppModel.shared.phase == .idle,
                          AppModel.shared.accountGeneration == accountGeneration else { return }
                    guard let window = content.windows.first(where: { $0.windowID == id }) else {
                        status = "The meeting window is unavailable. Choose it in \(ReelProduct.current.displayName)."
                        await markCloud(meeting, state: "failed", expectedOwner: owner)
                        return
                    }
                    let model = AppModel.shared
                    let occurrenceID = meeting.calendarID == "manual" ? nil : meeting.id
                    model.meetingMode = true; model.meetingTitle = meeting.title
                    model.meetingAttendees = meeting.attendeeEmails.joined(separator: ", ")
                    model.meetingCalendarOccurrenceID = occurrenceID
                    model.meetingCalendarReference = occurrenceID == nil ? nil : meeting.deliveryCalendar
                    model.meetingMicrophoneEnabled = includeMicrophone
                    let locallyAuthorized = {
                        self.accountIdentity == owner && model.account?.userID == owner &&
                        model.accountGeneration == accountGeneration &&
                        (!automatic || self.isAutomaticCaptureAuthorized(for: meeting, consentRevision: consentRevision))
                    }
                    var retryClaim = false
                    var claimFailure: String?
                    var cleanupToken = desktopClaim?.cleanupToken
                    let authorizeStart: (() async -> Bool)? = desktopClaim.map { claim in
                        return {
                            do {
                                guard locallyAuthorized(), !Task.isCancelled else { return false }
                                let session = try await CloudAuth.shared.validSession()
                                guard session.userID == claim.ownerID, locallyAuthorized(), !Task.isCancelled else { return false }
                                cleanupToken = session.idToken
                                switch try await self.requestDesktopClaim(claim, action: .begin, token: session.idToken) {
                                case .accepted: return locallyAuthorized() && !Task.isCancelled
                                case .waiting:
                                    retryClaim = true
                                    claimFailure = "Another Mac is preparing to record this meeting."
                                case .unavailable:
                                    claimFailure = "This Mac no longer has the meeting recording claim."
                                }
                            } catch {
                                retryClaim = true
                                claimFailure = "Couldn’t confirm the recording claim. \(ReelProduct.current.displayName) did not start recording."
                            }
                            return false
                        }
                    }
                    let claimSetupFinished: ((Bool) -> Void)? = desktopClaim.map { claim in
                        return { started in
                            if !started { self.releaseDesktopClaim(claim, token: cleanupToken) }
                            guard self.accountIdentity == owner, model.accountGeneration == accountGeneration else { return }
                            if automatic {
                                if started { self.schedule.complete(key: Self.key(meeting)) }
                                else if retryClaim { self.schedule.deferForRecorder(key: Self.key(meeting), now: Date()) }
                                else { self.schedule.finish(key: Self.key(meeting), now: Date(), retryable: false) }
                            }
                            if !started {
                                self.status = claimFailure ?? model.lastError ?? "Capture did not start."
                                if claimFailure == nil { Task { await self.markCloud(meeting, state: "failed", expectedOwner: owner) } }
                            }
                        }
                    }
                    var captureID: String?
                    guard RecorderController.shared.start(window: window, focusWindowOnStart: false,
                                                          authorization: locallyAuthorized, authorizeStart: authorizeStart,
                                                          captureSetupFinished: { started in
                        if started { captureID = RecorderController.shared.currentRecordingID }
                        claimSetupFinished?(started)
                    }) else {
                        status = "A previous recording is still finishing setup cleanup. Try again shortly."
                        retryable = automatic
                        await markCloud(meeting, state: "failed", expectedOwner: owner)
                        return
                    }
                    captureHandedOff = true
                    watchCapture(meeting, windowID: id, expectedOwner: owner, automatic: automatic,
                                 consentRevision: consentRevision, coordinated: desktopClaim != nil, captureID: { captureID })
                    status = "Joined. Starting local meeting capture."
                case .awaitingAdmission:
                    status = desktopClaim == nil ? "Still waiting for the host. Join manually, then start meeting capture in \(ReelProduct.current.displayName)."
                        : "The host didn’t admit this Mac. Another eligible Mac can try to join."
                    await markCloud(meeting, state: "awaiting_admission", expectedOwner: owner)
                case .signInRequired:
                    status = "Sign in to the meeting in Chrome, then try again."
                    await markCloud(meeting, state: "failed", expectedOwner: owner)
                case .manualInteractionRequired:
                    status = desktopClaim == nil ? "Finish joining in Chrome, then start meeting capture in \(ReelProduct.current.displayName)."
                        : "Chrome needed help joining. Another eligible Mac can try to join."
                    await markCloud(meeting, state: "failed", expectedOwner: owner)
                case .timedOut:
                    status = "Meeting entry was not confirmed. Join manually and choose the meeting window in \(ReelProduct.current.displayName)."
                    await markCloud(meeting, state: "failed", expectedOwner: owner)
                }
            } catch is CancellationError { status = "Meeting setup cancelled."; reportFailure = false }
            catch {
                reportFailure = true
                if let joinError = error as? LocalMeetingJoin.JoinError {
                    switch joinError {
                    // No meeting URL has been opened when dedicated-window setup fails,
                    // so the existing bounded scheduler can safely retry it.
                    case .accessibilityPermissionRequired, .chromeUnavailable, .dedicatedWindowUnavailable, .browserBusy: retryable = true
                    case .admissionDenied:
                        if let claim = desktopClaim, claim.localFirst {
                            desktopClaim = nil
                            await reportDeniedDesktopClaim(claim)
                        }
                    default: break
                    }
                }
                status = error.localizedDescription
                if automatic && retryable { status += " \(ReelProduct.current.displayName) retries within the first five minutes while attempts remain (up to three attempts)." }
                accessibilitySettingsURL = (error as? LocalMeetingJoin.JoinError)?.settingsURL
                let failure = (error as? LocalMeetingJoin.JoinError).map { String(describing: $0) } ?? "unexpected_error"
                log.error("Meeting entry failed; automatic=\(automatic, privacy: .public) retryable=\(retryable, privacy: .public): \(failure, privacy: .public)")
                await markCloud(meeting, state: "failed", expectedOwner: owner)
            }
        }
    }

    func cancel() { joinTask?.cancel() }

    /// Joins the meeting again in a fresh window and moves the active recording onto it.
    /// The old window stays open until then because closing a captured window ends capture.
    private func rejoinForCapture(_ meeting: CalendarMeeting, recordingID: String) async -> CGWindowID? {
        do {
            let result = try await LocalMeetingJoin.join(url: meeting.joinURL, consentConfirmed: true,
                                                         closeOnFailure: true) { self.status = $0 }
            guard case .joined(let id) = result else { return nil }
            guard RecorderController.shared.currentRecordingID == recordingID,
                  let window = try await ScreenCapture.shareableContent().windows.first(where: { $0.windowID == id }),
                  await RecorderController.shared.retargetMeeting(window: window) else {
                LocalMeetingJoin.closeOwned(windowID: id)
                return nil
            }
            return id
        } catch {
            log.error("Rejoin failed")
            return nil
        }
    }

    /// An automatic join that gives up must say so; the status line is only visible in the active product.
    private func notifyMissedJoin(_ meeting: CalendarMeeting, reason: String) {
        log.notice("Automatic join gave up; notifying")
        var url = URLComponents(); url.scheme = ReelProduct.current.urlScheme; url.host = "join-meeting"
        url.queryItems = [URLQueryItem(name: "id", value: Self.key(meeting))]
        Notifier.post(title: "\(ReelProduct.current.displayName) is not recording “\(meeting.title)”",
                      body: reason.isEmpty ? "Open \(ReelProduct.current.displayName) to join and record this meeting." : reason, url: url.url)
    }

    func canScheduleAutomaticJoin(_ meeting: CalendarMeeting) -> Bool {
        let entryRequired = requiredEntryMeetings.contains(meeting.id)
        return (!desktopClaimsRequired && !entryRequired) || verifiedDesktopEventID(for: meeting, hybridEntry: entryRequired) != nil
    }

    private func verifiedDesktopEventID(for meeting: CalendarMeeting, hybridEntry: Bool = false) -> String? {
        guard hybridEntry || desktopRouting?.requiresDesktopClaims == true else { return nil }
        return cloudIDs.first { $0.value == meeting.id && $0.key.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil }?.key
    }

    private func sendDesktopReadiness(token: String, scope: RefreshScope, scopeRevision: String?) async {
        guard !busy, AppModel.shared.phase == .idle, localAutomationAvailable, hasScopedGoogleConsent else { return }
        do {
            _ = try await ScreenCapture.shareableContent()
            guard refreshScope == scope, localAutomationAvailable, hasScopedGoogleConsent, !busy, AppModel.shared.phase == .idle else { return }
            let request = try ScheduledDesktopCalendarRequest.readiness(base: base, token: token, scopeRevision: scopeRevision)
            _ = try await URLSession.shared.data(for: request, delegate: DesktopCalendarRedirectBlocker())
        } catch {
            // Missing readiness must not block reading ownership or manually joining.
            log.debug("Desktop calendar readiness could not be refreshed")
        }
    }

    private func requestDesktopClaim(_ claim: DesktopClaim, action: DesktopClaimAction,
                                     token: String) async throws -> DesktopClaimResponse {
        let request = try ScheduledDesktopCalendarRequest.claim(base: base, eventID: claim.eventID, entry: claim.hybridEntry,
            localFirst: claim.localFirst, action: action.rawValue, claimID: claim.id, token: token)
        let (data, response) = try await URLSession.shared.data(for: request, delegate: DesktopCalendarRedirectBlocker())
        let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        let expected: String
        switch action {
        case .reserve: expected = "reserved"
        case .begin: expected = "begun"
        case .release: expected = "released"
        case .deny: expected = "denied"
        }
        switch (response as? HTTPURLResponse)?.statusCode {
        case 200 where body?["status"] as? String == expected: return .accepted
        case 409:
            if let retryable = body?["retryable"] as? Bool { return retryable ? .waiting : .unavailable }
        default: break
        }
        throw CloudError.message("\(ReelProduct.current.displayName) couldn’t verify which Mac should record this meeting.")
    }

    private func reportDeniedDesktopClaim(_ claim: DesktopClaim) async {
        // A confirmed denial must never fall back to a normal release that invites the cloud to ask again.
        let report = Task {
            for attempt in 0..<2 {
                do {
                    if try await requestDesktopClaim(claim, action: .deny, token: claim.cleanupToken) == .accepted { return }
                } catch {
                    if attempt == 0 { try? await Task.sleep(for: .seconds(1)) }
                }
            }
            log.info("Could not confirm the denied meeting claim")
        }
        await report.value
    }

    private func releaseDesktopClaim(_ claim: DesktopClaim, token: String? = nil) {
        // Cleanup is for the exact attempt and keeps its original authorization across a refresh or account switch.
        Task {
            for attempt in 0..<2 {
                do {
                    _ = try await requestDesktopClaim(claim, action: .release, token: token ?? claim.cleanupToken)
                    return
                } catch {
                    if attempt == 0 { try? await Task.sleep(for: .seconds(1)) }
                }
            }
            log.info("Desktop meeting claim cleanup unavailable")
        }
    }

    @discardableResult
    private func markCloud(_ meeting: CalendarMeeting, state: String, expectedOwner: String?) async -> Bool {
        // A pre-entry lease has no owner-calendar side effects until capture actually starts.
        if desktopEntries[meeting.id] != nil && !["joined", "recording", "completed"].contains(state) { return false }
        guard let id = cloudIDs.first(where: { $0.value == meeting.id })?.key,
              let owner = await CloudAuth.shared.current, owner.userID == expectedOwner else { return false }
        do {
            try Task.checkCancellation()
            let session = try await CloudAuth.shared.validSession()
            try Task.checkCancellation()
            guard owner.userID == session.userID,
                  await CloudAuth.shared.current?.userID == expectedOwner else { return false }
            var request = URLRequest(url: base.appendingPathComponent("calendar/desktop/\(id)/state"), timeoutInterval: 10)
            request.httpMethod = "POST"
            request.setValue("Bearer \(session.idToken)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            var body: [String: Any] = ["state": state, "recording_enabled_by_user": true]
            if let entryID = desktopEntries[meeting.id] { body["entry_id"] = entryID }
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (_, response) = try await URLSession.shared.data(for: request, delegate: DesktopCalendarRedirectBlocker())
            return (response as? HTTPURLResponse)?.statusCode == 200
        } catch { return false }
    }

    private func isAutomaticCaptureAuthorized(for meeting: CalendarMeeting, consentRevision: Int) -> Bool {
        consentRevision == automaticConsentRevision && localAutomationEnabled && !isSkipped(meeting) && hasStandingConsent(for: meeting)
    }

    private func captureAuthorized(_ meeting: CalendarMeeting, expectedOwner: String?,
                                   automatic: Bool, consentRevision: Int) async -> Bool {
        guard await CloudAuth.shared.current?.userID == expectedOwner,
              AppModel.shared.account?.userID == expectedOwner else { return false }
        return !automatic || isAutomaticCaptureAuthorized(for: meeting, consentRevision: consentRevision)
    }

    @discardableResult
    private func stopRevokedCaptureIfOwned(_ meeting: CalendarMeeting, windowID: CGWindowID,
                                           expectedOwner: String?, automatic: Bool,
                                           authorizationValid: Bool) -> Bool {
        guard AppModel.shared.phase == .recording || AppModel.shared.phase == .paused,
              let recordingID = RecorderController.shared.currentRecordingID,
              let recording = AppModel.shared.recording(id: recordingID),
              MeetingCapturePolicy.shouldStopOnRevocation(
                automatic: automatic, authorizationValid: authorizationValid,
                recording: recording, occurrenceID: meeting.id, ownerUserID: expectedOwner) else { return false }
        RecorderController.shared.stop() // Finishes and saves the matching local recording.
        LocalMeetingJoin.closeOwned(windowID: windowID)
        return true
    }

    private func watchCapture(_ meeting: CalendarMeeting, windowID initialWindowID: CGWindowID, expectedOwner: String?,
                              automatic: Bool, consentRevision: Int, coordinated: Bool, captureID: @escaping () -> String?) {
        captureWatch?.cancel()
        captureWatch = Task {
            let occurrenceID = meeting.calendarID == "manual" ? nil : meeting.id
            // Replaced when Reel follows the meeting into a new window after being moved out.
            var windowID = initialWindowID
            defer { LocalMeetingJoin.forget(windowID: windowID) }
            var captureStarted = false
            defer {
                if !captureStarted {
                    LocalMeetingJoin.closeOwned(windowID: windowID)
                    if automatic && !coordinated { schedule.finish(key: Self.key(meeting), now: Date(), retryable: false) }
                }
            }
            while !Task.isCancelled {
                let authorized = await captureAuthorized(meeting, expectedOwner: expectedOwner, automatic: automatic,
                                                         consentRevision: consentRevision)
                if !authorized {
                    status = "Meeting setup cancelled because the account or automatic-recording consent changed."
                    if !automatic { return }
                    if stopRevokedCaptureIfOwned(meeting, windowID: windowID, expectedOwner: expectedOwner,
                                                 automatic: automatic, authorizationValid: false) { return }
                    if AppModel.shared.phase == .recording || AppModel.shared.phase == .paused { return }
                    // Preparation can cross its final authorization check just as consent changes.
                    // Keep watching until it becomes idle or a matching recording can be stopped.
                    if AppModel.shared.phase == .idle { return }
                    try? await Task.sleep(for: .milliseconds(100))
                    continue
                }
                if AppModel.shared.phase == .idle {
                    if !coordinated {
                        if automatic { schedule.finish(key: Self.key(meeting), now: Date(), retryable: false) }
                        status = AppModel.shared.lastError ?? "Capture did not start. Check \(ReelProduct.current.displayName)'s recording permissions."
                        if automatic { notifyMissedJoin(meeting, reason: status) }
                        await markCloud(meeting, state: "failed", expectedOwner: expectedOwner)
                    }
                    return
                }
                if AppModel.shared.phase == .recording || AppModel.shared.phase == .paused { break }
                try? await Task.sleep(for: .milliseconds(100))
            }
            guard !Task.isCancelled,
                  let recordingID = captureID(), RecorderController.shared.currentRecordingID == recordingID,
                  let recording = AppModel.shared.recording(id: recordingID),
                  recording.isMeeting, recording.meeting?.calendarOccurrenceID == occurrenceID,
                  recording.meeting?.ownerUserID == expectedOwner,
                  AppModel.shared.phase == .recording || AppModel.shared.phase == .paused else { return }
            guard await captureAuthorized(meeting, expectedOwner: expectedOwner, automatic: automatic,
                                                         consentRevision: consentRevision) else {
                status = "Meeting setup cancelled because the account or automatic-recording consent changed."
                _ = stopRevokedCaptureIfOwned(meeting, windowID: windowID, expectedOwner: expectedOwner,
                                              automatic: automatic, authorizationValid: false)
                return
            }
            captureStarted = true
            if automatic { schedule.complete(key: Self.key(meeting)) }
            // Metadata must not delay the local consent/account watcher.
            let joinedUpdate = Task { await markCloud(meeting, state: "joined", expectedOwner: expectedOwner) }
            defer { joinedUpdate.cancel() }
            status = "Joined and capturing meeting audio locally."
            let deadline = min(meeting.end.addingTimeInterval(300), Date().addingTimeInterval(3 * 3600))
            var watchdog = MeetingCallWatchdog()
            var recoveries = 0
            let model = AppModel.shared
            while !Task.isCancelled, RecorderController.shared.currentRecordingID == recordingID,
                  AppModel.shared.phase == .recording || AppModel.shared.phase == .paused {
                let authorized = await captureAuthorized(meeting, expectedOwner: expectedOwner, automatic: automatic,
                                                         consentRevision: consentRevision)
                if !authorized {
                    status = "Meeting setup cancelled because the account or automatic-recording consent changed."
                    _ = stopRevokedCaptureIfOwned(meeting, windowID: windowID, expectedOwner: expectedOwner,
                                                  automatic: automatic, authorizationValid: false)
                    return
                }
                let active = LocalMeetingJoin.isStillInCall(windowID: windowID)
                let now = Date()
                if now >= deadline || watchdog.shouldStop(active: active, now: now) {
                    // Reel joins with the person's own Google account, so choosing "Switch here"
                    // in their window moves the call away from Reel's. While they are still in
                    // the call, rejoin beside them and keep the same recording.
                    if automatic, !coordinated, active == false, now < deadline, recoveries < 3,
                       meeting.platform == .googleMeet, meeting.end.timeIntervalSince(now) > 120,
                       LocalMeetingJoin.personAppearsInMeetCall(meeting, excluding: windowID) {
                        recoveries += 1
                        log.notice("Call left \(ReelProduct.current.displayName)'s window while the meeting continues; rejoining attempt=\(recoveries, privacy: .public)")
                        status = "\(ReelProduct.current.displayName) was moved out of the call. Rejoining."
                        if let replacement = await rejoinForCapture(meeting, recordingID: recordingID) {
                            LocalMeetingJoin.forget(windowID: windowID)
                            windowID = replacement
                            watchdog = MeetingCallWatchdog()
                            status = "Rejoined and capturing meeting audio locally."
                            log.notice("Rejoined; recording continues in the new window")
                            continue
                        }
                        log.notice("Rejoin unavailable; stopping the recording")
                        Notifier.post(title: "\(ReelProduct.current.displayName) left “\(meeting.title)” early",
                                      body: "\(ReelProduct.current.displayName) could not rejoin. Open \(ReelProduct.current.displayName) to record the rest of this meeting.", url: nil)
                    }
                    RecorderController.shared.stop()
                    if automatic { LocalMeetingJoin.closeOwned(windowID: windowID) }
                    // Preserve provider completion timing while the local file finalizes.
                    _ = await joinedUpdate.value
                    await markCloud(meeting, state: "completed", expectedOwner: expectedOwner)
                    break
                }
                try? await Task.sleep(for: .seconds(2))
            }
            while !Task.isCancelled, model.captureSaveErrors[recordingID] == nil,
                  let clip = model.recording(id: recordingID),
                  clip.captureState == .finalizing || model.phase == .finishing {
                try? await Task.sleep(for: .milliseconds(100))
            }
            guard !Task.isCancelled, model.account?.userID == expectedOwner else { return }
            if let error = model.captureSaveErrors[recordingID] {
                if model.phase == .idle && !busy { status = "Couldn’t save the meeting recording. " + error }
                return
            }
            guard MeetingCapturePolicy.isSavedCapture(model.recording(id: recordingID), occurrenceID: occurrenceID) else { return }
            if model.phase == .idle && !busy { status = "Recording saved locally." }
        }
    }

    private static let reminderPrefix = "reel-meeting-"

    private static func reminderIdentifier(_ meeting: CalendarMeeting) -> String {
        reminderPrefix + key(meeting)
    }

    private func removeReminders(_ identifiers: Set<String>) {
        guard !identifiers.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: Array(identifiers))
        center.removeDeliveredNotifications(withIdentifiers: Array(identifiers))
        scheduled.subtract(identifiers)
    }

    private func updateReminders(scope: RefreshScope) async {
        let center = UNUserNotificationCenter.current()
        let enabled = reminders
        let upcoming = enabled ? Array(visibleMeetings.prefix(32)) : []
        let wanted = Set(upcoming.map(Self.reminderIdentifier))
        if reconciledReminderScope != scope {
            // macOS persists requests and delivered alerts across application launches.
            let pending = await center.pendingNotificationRequests()
            let delivered = await center.deliveredNotifications()
            guard refreshScope == scope, reminders == enabled else { return }
            let existing = pending.map(\.identifier) + delivered.map(\.request.identifier)
            scheduled.formUnion(existing.filter { $0.hasPrefix(Self.reminderPrefix) })
            reconciledReminderScope = scope
        }
        removeReminders(scheduled.subtracting(wanted))
        for meeting in upcoming {
            let id = Self.reminderIdentifier(meeting)
            guard !scheduled.contains(id), schedule.shouldAttempt(key: Self.key(meeting), start: meeting.start, end: meeting.end, now: meeting.start) else { continue }
            var url = URLComponents(); url.scheme = ReelProduct.current.urlScheme; url.host = "join-meeting"
            url.queryItems = [URLQueryItem(name: "id", value: Self.key(meeting))]
            let content = UNMutableNotificationContent()
            content.title = "Your meeting is starting"; content.body = meeting.title
            content.userInfo = ["url": url.url!.absoluteString]
            let trigger: UNNotificationTrigger? = meeting.start > Date()
                ? UNCalendarNotificationTrigger(dateMatching: Calendar.current.dateComponents([.year,.month,.day,.hour,.minute,.second], from: meeting.start), repeats: false) : nil
            do {
                try await center.add(UNNotificationRequest(identifier: id, content: content, trigger: trigger))
                guard refreshScope == scope, reminders == enabled else {
                    removeReminders([id])
                    return
                }
                scheduled.insert(id)
            } catch {
                guard refreshScope == scope, reminders == enabled else { return }
            }
        }
    }

    private static func date(_ value: Any?) -> Date? {
        guard let text = value as? String else { return nil }
        let formatter = ISO8601DateFormatter()
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions.insert(.withFractionalSeconds)
        return formatter.date(from: text)
    }

    private static func key(_ meeting: CalendarMeeting) -> String {
        let input = meeting.occurrenceIdentity
        return SHA256.hash(data: Data(input.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}

private final class DesktopCalendarRedirectBlocker: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}
