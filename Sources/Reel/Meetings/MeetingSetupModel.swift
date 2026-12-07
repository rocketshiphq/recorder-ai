import AppKit
import ApplicationServices
import Combine
import EventKit
import ReelCore

/// All access requests are explicit actions. Foreground observation never requests screen access.
@MainActor
final class MeetingSetupModel: ObservableObject {
    @Published var step = 0
    @Published private(set) var googleCalendarIDs: Set<String> = []
    @Published private(set) var chromeInstalled = false
    @Published private(set) var calendarAccessAllowed = false
    @Published private(set) var calendarNeedsSettings = false
    @Published private(set) var calendars: [CalendarSource] = []
    @Published private(set) var selectedCalendarCount = 0
    @Published private(set) var meetingCount = 0
    @Published private(set) var screenCaptureVerified = false
    @Published private(set) var accessibilityAllowed = false
    @Published private(set) var chromeAvailable = false
    @Published private(set) var busy = false
    @Published private(set) var status = ""
    @Published private(set) var enabled = false
    @Published private(set) var completed = false

    private let discovery = CalendarDiscovery()
    private let joining = MeetingJoinCoordinator.shared
    private var pendingAction: Task<Void, Never>?
    private var generation = UUID()
    private var active = true
    private var observedOwner: String?
    private var observedGeneration: UInt64?
    private var observedScreenPreflight: Bool?
    private var observedScope: CalendarSelection?
    private var observedCalendarIDs: Set<String>?

    init() {}

    var readiness: MeetingSetupReadiness {
        MeetingSetupReadiness(calendarAccessAllowed: calendarAccessAllowed,
            selectedCalendarCount: selectedCalendarCount, screenCaptureVerified: screenCaptureVerified,
            accessibilityAllowed: accessibilityAllowed, chromeAvailable: chromeAvailable, googleCalendarCount: googleCalendarIDs.count)
    }

    func cancelPendingActions() {
        active = false
        generation = UUID()
        pendingAction?.cancel()
        pendingAction = nil
        busy = false
    }

    func connectCalendars() {
        perform { token in
            await self.discovery.connect()
            guard self.isCurrent(token) else { return }
            await self.refreshObservedState()
        }
    }

    func refreshCalendars() {
        perform { token in
            await self.joining.refresh()
            guard self.isCurrent(token) else { return }
            await self.refreshObservedState()
        }
    }

    func checkScreenRecording() {
        perform { token in
            let allowed = await self.verifyScreenRecording()
            guard self.isCurrent(token) else { return }
            self.screenCaptureVerified = allowed
            self.status = allowed ? "Screen and system audio access checked." : "Allow \(ReelProduct.current.displayName) in Screen & System Audio Recording, then check again. macOS may require you to quit and reopen it."
        }
    }

    func requestAccessibility() {
        guard active else { return }
        Permissions.requestCallDetection()
        accessibilityAllowed = AXIsProcessTrusted()
    }

    func openSettings(_ pane: String) {
        guard let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") else { return }
        NSWorkspace.shared.open(url)
    }

    func openCalendar() {
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.iCal") {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
        }
    }

    func openChrome() {
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
        }
    }

    func monitorForeground() async {
        var lastCalendarRefresh = Date.distantPast
        while active && !Task.isCancelled {
            if NSApp.isActive {
                if Date().timeIntervalSince(lastCalendarRefresh) > 20 {
                    await joining.refresh()
                    lastCalendarRefresh = Date()
                }
                await refreshObservedState()
            }
            do { try await Task.sleep(for: .seconds(2)) }
            catch { return }
        }
    }

    func complete() {
        guard !busy, active else { return }
        perform { token in
            let owner = await self.currentOwner()
            let scope = self.currentScope()
            let accountGeneration = AppModel.shared.accountGeneration
            let includedCalendarIDs = self.observedCalendarIDs ?? []
            let googleCalendarIDs = self.googleCalendarIDs
            guard self.isCurrent(token) else { return }
            await self.refreshObservedState()
            guard self.isCurrent(token) else { return }
            guard self.readiness.isReady else {
                self.status = "A setup requirement changed. Check the steps above before completing setup."
                return
            }
            let selected = scope.savedIDs ?? []
            await self.joining.refresh()
            let currentOwner = await self.currentOwner()
            guard self.isCurrent(token),
                  currentOwner == owner, self.currentScope() == scope,
                  AppModel.shared.accountGeneration == accountGeneration,
                  AppModel.shared.phase == .idle else {
                if self.active { self.status = "Your account, calendars or recording state changed. Review setup and try again." }
                return
            }
            // Verify actual capture access after the potentially slow cloud/calendar refresh.
            let screenAllowed = await self.verifyScreenRecording()
            guard self.isCurrent(token) else { return }
            self.screenCaptureVerified = screenAllowed
            guard screenAllowed else {
                self.step = 1
                self.status = "Allow \(ReelProduct.current.displayName) in System Settings → Privacy & Security → Screen & System Audio Recording, then check again. macOS may require you to quit and reopen it."
                return
            }
            // Re-read non-prompting checks after the capture permission check.
            await self.refreshObservedState()
            let finalOwner = await self.currentOwner()
            guard self.isCurrent(token), self.readiness.isReady,
                  finalOwner == owner, self.currentScope() == scope,
                  self.observedCalendarIDs == includedCalendarIDs, self.googleCalendarIDs == googleCalendarIDs,
                  AppModel.shared.accountGeneration == accountGeneration,
                  AppModel.shared.phase == .idle else { return }
            guard self.joining.completeSetup(expectedOwner: owner, expectedGeneration: accountGeneration,
                selectedCalendarIDs: selected,
                includedCalendarIDs: includedCalendarIDs, googleCalendarIDs: googleCalendarIDs) else {
                self.status = "Calendar refresh or account state changed. Wait a moment, then try turning on automatic joining again."
                return
            }
            self.enabled = self.joining.autoJoin
            self.completed = true
        }
    }

    private func perform(_ operation: @escaping (UUID) async -> Void) {
        guard active, !busy else { return }
        let token = UUID()
        generation = token
        busy = true
        status = ""
        pendingAction = Task {
            await operation(token)
            guard self.isCurrent(token) else { return }
            self.busy = false
            self.pendingAction = nil
        }
    }

    private func isCurrent(_ token: UUID) -> Bool {
        active && generation == token && !Task.isCancelled
    }

    private func currentOwner() async -> String {
        await CloudAuth.shared.current?.userID ?? "local:\(getuid())"
    }

    private func currentScope() -> CalendarSelection {
        CalendarSelection.load(from: OrganizationState.defaults)
    }

    private func refreshObservedState() async {
        let owner = await currentOwner()
        guard active, !Task.isCancelled else { return }
        let scope = currentScope()
        let accountGeneration = AppModel.shared.accountGeneration
        let firstObservation = observedOwner == nil
        if !firstObservation,
           observedOwner != owner || observedScope != scope || observedGeneration != accountGeneration {
            resetForScopeChange()
        }
        observedOwner = owner
        observedGeneration = accountGeneration
        observedScope = scope
        let authorization = EKEventStore.authorizationStatus(for: .event)
        calendarAccessAllowed = authorization == .fullAccess
        calendarNeedsSettings = authorization == .denied || authorization == .restricted || authorization == .writeOnly
        accessibilityAllowed = AXIsProcessTrusted()
        chromeInstalled = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") != nil
        chromeAvailable = LocalMeetingJoin.chromeControlsReady
        let preflight = Permissions.screenRecording
        if observedScreenPreflight != preflight {
            screenCaptureVerified = preflight
            observedScreenPreflight = preflight
        }
        googleCalendarIDs = joining.linkedGoogleCalendarIDs
        discovery.refresh()
        calendars = discovery.calendars
        let included = scope.identifiers(available: Set(calendars.map(\.id)))
        if let observedCalendarIDs, observedCalendarIDs != included { resetForScopeChange() }
        observedCalendarIDs = included
        selectedCalendarCount = included.count
        meetingCount = discovery.meetings.count
        let standingConsent = joining.hasStandingConsentForCurrentScope &&
            OrganizationState.defaults.string(forKey: "meetingCalendar.standingConsentOwner") == owner
        let alreadyEnabled = joining.autoJoin && standingConsent &&
            readiness.isReady
        if enabled && !alreadyEnabled {
            status = "Joining in Chrome is paused or a setup requirement changed. Review setup to continue."
            completed = false
        }
        enabled = alreadyEnabled
    }

    private func resetForScopeChange() {
        if enabled || completed {
            status = "Your account or calendar selection changed. Review automatic joining again."
        }
        enabled = false
        completed = false
    }

    private func verifyScreenRecording() async -> Bool {
        do { _ = try await ScreenCapture.shareableContent(); return true }
        catch { return false }
    }
}
