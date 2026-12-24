import ApplicationServices
import Foundation
import ReelCore
import XCTest
@testable import ReelAppRuntime

final class AttendedMeetingMonitorTests: XCTestCase {
    func testSilenceWarnsOncePerQuietPeriodAndRearmsOnSound() {
        var monitor = MeetingSilenceMonitor()
        XCTAssertFalse(monitor.shouldWarn(samples: [0], elapsed: 44))
        XCTAssertTrue(monitor.shouldWarn(samples: [0.0001], elapsed: 45))
        XCTAssertFalse(monitor.shouldWarn(samples: [0], elapsed: 90))
        XCTAssertFalse(monitor.shouldWarn(samples: [-0.8], elapsed: 92))
        XCTAssertFalse(monitor.shouldWarn(samples: [0], elapsed: 136))
        XCTAssertTrue(monitor.shouldWarn(samples: [0], elapsed: 137))
    }

    func testOnlyTransientBrowserReadFailuresCanTriggerARecheck() {
        XCTAssertEqual(RecorderController.callAction(.unavailable, recording: true, rechecking: false), .pauseAndRecheck)
        XCTAssertEqual(RecorderController.callAction(.samePage, recording: false, rechecking: true), .keepState)
        XCTAssertEqual(RecorderController.callAction(.active, recording: false, rechecking: true), .verifyResume)
        for observation in [ActiveMeetingDetector.Observation.tabChanged, .ended, .activityUnknown] {
            XCTAssertEqual(RecorderController.callAction(observation, recording: true, rechecking: false), .requireManualResume)
            XCTAssertEqual(RecorderController.callAction(observation, recording: false, rechecking: true), .requireManualResume)
        }
        // A manual pause remains paused through any number of later browser observations.
        for observation in [ActiveMeetingDetector.Observation.unavailable, .samePage, .active, .tabChanged] {
            XCTAssertEqual(RecorderController.callAction(observation, recording: false, rechecking: false), .keepState)
        }
    }

    @MainActor
    func testPartialScanKeepsConfirmedCallForManualSelectionOnly() throws {
        let call = try MonitorFixture().call()
        let partial = ActiveMeetingDetector.ScanResult(meetings: [call], timedOut: true)
        XCTAssertEqual(partial.meetings.map(\.id), [call.id])
        XCTAssertTrue(partial.automaticCandidates.isEmpty)

        let complete = ActiveMeetingDetector.ScanResult(meetings: [call], timedOut: false)
        XCTAssertEqual(complete.automaticCandidates.map(\.id), [call.id])
    }

    @MainActor
    func testMovingAnAttendedRoomBetweenBrowsersRequiresFreshCaptureBinding() throws {
        let fixture = MonitorFixture()
        let safari = try fixture.call(browser: .safari)
        let edge = try fixture.call(browser: .edge)
        XCTAssertEqual(safari.attendedMeetingID, edge.attendedMeetingID)
        XCTAssertFalse(safari.isSameCall(as: edge))
        XCTAssertTrue(safari.isSameCall(as: try fixture.call(browser: .safari)))
    }

    func testFreshPreferencesEnableDetectionWithoutAutoStart() throws {
        try withIsolatedDefaults { defaults, _ in
            XCTAssertTrue(AttendedMeetingPreferences.enabled(AttendedMeetingPreferences.detectionKey, in: defaults))
            XCTAssertFalse(AttendedMeetingPreferences.enabled(AttendedMeetingPreferences.autoStartKey, in: defaults))
        }
    }

    func testUpgradeIgnoresLegacyAutoStartAndPreservesDetectionOptOut() throws {
        try withIsolatedDefaults { defaults, domain in
            let detection = AttendedMeetingPreferences.detectionKey
            let autoStart = AttendedMeetingPreferences.autoStartKey
            defaults.setPersistentDomain(["existingLegacySetting": true], forName: domain)
            XCTAssertTrue(AttendedMeetingPreferences.enabled(detection, in: defaults))
            defaults.set(true, forKey: autoStart)
            XCTAssertFalse(AttendedMeetingPreferences.enabled(autoStart, in: defaults))

            defaults.set(false, forKey: autoStart)
            let relaunched = try XCTUnwrap(UserDefaults(suiteName: domain))
            XCTAssertTrue(AttendedMeetingPreferences.enabled(detection, in: relaunched))
            XCTAssertFalse(AttendedMeetingPreferences.enabled(autoStart, in: relaunched))

            relaunched.set(false, forKey: detection)
            XCTAssertFalse(AttendedMeetingPreferences.enabled(detection, in: defaults))
            XCTAssertFalse(AttendedMeetingPreferences.enabled(autoStart, in: defaults))
        }
    }

    func testCountdownUsesOneVisibleSecondPerTickAndNeverGoesNegative() {
        var countdown = AttendedMeetingCountdown(now: 100)
        XCTAssertEqual(countdown.tick(now: 100.9), 5)
        for elapsed in 1...5 {
            XCTAssertEqual(countdown.tick(now: 100 + Double(elapsed)), 5 - elapsed)
        }
        XCTAssertEqual(countdown.tick(now: 106), 0)
    }

    func testInterruptedCountdownRestartsInsteadOfConsumingMissedTime() {
        var countdown = AttendedMeetingCountdown(now: 100)
        XCTAssertEqual(countdown.tick(now: 101), 4)
        XCTAssertEqual(countdown.tick(now: 103), 3)
        XCTAssertEqual(countdown.tick(now: 106), 5)
        XCTAssertEqual(countdown.tick(now: 107), 4)
        XCTAssertEqual(countdown.tick(now: 102), 5)
    }

    @MainActor
    func testAutoStartWaitsForFiveVisibleSecondsAndPreparationKeepsAuthorization() async throws {
        let fixture = MonitorFixture()
        fixture.calls = [try fixture.call()]
        await fixture.monitor.poll()
        XCTAssertEqual(fixture.prompt.secondsRemaining, 5)
        XCTAssertEqual(fixture.prompt.windowID, 42)

        for remaining in (1...4).reversed() {
            let keepsCounting = await fixture.tick()
            XCTAssertTrue(keepsCounting)
            XCTAssertEqual(fixture.prompt.secondsRemaining, remaining)
            XCTAssertTrue(fixture.starts.isEmpty)
        }
        fixture.onStart = { [unowned fixture] in
            fixture.idle = false
            fixture.monitor.recordingStateChanged()
        }
        let keepsCounting = await fixture.tick()
        XCTAssertFalse(keepsCounting)
        XCTAssertFalse(fixture.prompt.isVisible)
        let start = try XCTUnwrap(fixture.starts.first)
        XCTAssertEqual(fixture.starts.count, 1)
        XCTAssertEqual(start.call.windowID, 42)
        XCTAssertTrue(start.automatic)
        XCTAssertTrue(start.authorized())
        fixture.detectionEnabled = false
        XCTAssertFalse(start.authorized())
    }

    @MainActor
    func testAutoStartBindsOnlyTheDisclosedCalendarInvitation() async throws {
        for changesInvitation in [false, true] {
            let fixture = MonitorFixture()
            let call = try fixture.call()
            var invitation = CalendarMeeting(externalID: "test-event", calendarID: "test-calendar", title: "Synthetic meeting",
                start: Date(timeIntervalSince1970: 100), end: Date(timeIntervalSince1970: 600),
                joinURL: call.roomURL, platform: .googleMeet)
            invitation.deliveryCalendar = MeetingCalendarReference(calendarID: "test-calendar", eventID: "test-event",
                occurrenceStart: "2026-12-08T10:00:00Z")
            fixture.sharedInvitation = invitation
            fixture.calls = [call]
            if changesInvitation { fixture.onRevalidate = { [weak fixture] in fixture?.sharedInvitation = nil } }
            await fixture.monitor.poll()
            XCTAssertTrue(fixture.prompt.sharesRecording)
            for _ in 1...5 { _ = await fixture.tick() }
            XCTAssertEqual(fixture.starts.count, 1)
            XCTAssertEqual(fixture.starts.first?.invitation, changesInvitation ? nil : invitation)
        }
    }

    @MainActor
    func testSkipSurvivesTemporaryLossAndAllowsRejoinAfterConfirmedDeparture() async throws {
        let fixture = MonitorFixture()
        let call = try fixture.call()
        fixture.calls = [call]
        await fixture.monitor.poll()
        fixture.prompt.skip()
        XCTAssertFalse(fixture.prompt.isVisible)

        for observation: ActiveMeetingDetector.Observation in [.tabChanged, .unavailable, .activityUnknown] {
            fixture.observation = observation
            fixture.calls = []
            await fixture.monitor.poll()
            fixture.calls = [call]
            await fixture.monitor.poll()
            XCTAssertFalse(fixture.prompt.isVisible)
        }

        fixture.time += 9 * 60 * 60
        await fixture.monitor.poll()
        XCTAssertFalse(fixture.prompt.isVisible)

        fixture.observation = .ended
        fixture.calls = []
        await fixture.monitor.poll()
        fixture.calls = [try fixture.call(windowID: 43)]
        await fixture.monitor.poll()
        XCTAssertTrue(fixture.prompt.isVisible)
        XCTAssertEqual(fixture.prompt.secondsRemaining, 5)
        XCTAssertTrue(fixture.starts.isEmpty)
    }

    @MainActor
    func testManualSelectionSuppressesRoomBeforeAnyOfferAndInvalidatesLateScan() async throws {
        let fixture = MonitorFixture()
        let manual = try fixture.call(attended: false)
        XCTAssertNil(manual.attendedMeetingID)
        fixture.calls = [try fixture.call()]
        fixture.onDiscover = { [unowned fixture] in fixture.monitor.skipIfOffered(manual) }
        await fixture.monitor.poll()
        XCTAssertFalse(fixture.prompt.isVisible)
        fixture.onDiscover = nil
        await fixture.monitor.poll()
        XCTAssertFalse(fixture.prompt.isVisible)
        XCTAssertTrue(fixture.starts.isEmpty)
    }

    @MainActor
    func testHiddenOfferAndSessionInterruptionRequireANewFullCountdown() async throws {
        let fixture = MonitorFixture()
        fixture.calls = [try fixture.call()]
        fixture.prompt.canShow = false
        await fixture.monitor.poll()
        let hiddenTick = await fixture.tick()
        XCTAssertFalse(hiddenTick)
        XCTAssertTrue(fixture.starts.isEmpty)

        fixture.prompt.canShow = true
        await fixture.monitor.poll()
        _ = await fixture.tick()
        XCTAssertEqual(fixture.prompt.secondsRemaining, 4)
        fixture.sessionAvailable = false
        fixture.monitor.cancelOffer()
        fixture.time += 60
        let inactiveTick = await fixture.tick()
        XCTAssertFalse(inactiveTick)
        XCTAssertFalse(fixture.prompt.isVisible)
        fixture.sessionAvailable = true
        await fixture.monitor.poll()
        XCTAssertEqual(fixture.prompt.secondsRemaining, 5)
        XCTAssertTrue(fixture.starts.isEmpty)
    }

    @MainActor
    func testMissingAutomaticPermissionsStillAllowsExplicitStart() async throws {
        let fixture = MonitorFixture()
        fixture.calls = [try fixture.call()]
        fixture.automaticPermissions = false
        await fixture.monitor.poll()
        XCTAssertTrue(fixture.prompt.isVisible)
        XCTAssertNil(fixture.prompt.secondsRemaining)
        XCTAssertFalse(fixture.prompt.showsOptIn)
        await fixture.monitor.beginManualAcceptance().value
        XCTAssertEqual(fixture.starts.count, 1)
        XCTAssertEqual(fixture.starts.first?.automatic, false)
    }

    @MainActor
    func testRevokedPermissionCancelsTheCountdownAndOffersAnExplicitStart() async throws {
        let fixture = MonitorFixture()
        fixture.calls = [try fixture.call()]
        await fixture.monitor.poll()
        for _ in 1...4 { _ = await fixture.tick() }
        XCTAssertEqual(fixture.prompt.secondsRemaining, 1)

        fixture.automaticPermissions = false
        let keepsCounting = await fixture.tick()
        XCTAssertFalse(keepsCounting)
        XCTAssertFalse(fixture.prompt.isVisible)
        XCTAssertTrue(fixture.starts.isEmpty)

        await fixture.monitor.poll()
        XCTAssertTrue(fixture.prompt.isVisible)
        XCTAssertNil(fixture.prompt.secondsRemaining)
    }

    @MainActor
    func testTechnicalFallbackKeepsNotesOnDeviceWithCalendarIdentity() throws {
        let fixture = MonitorFixture()
        let call = try fixture.call()
        let start = Date()
        let invitation = CalendarMeeting(externalID: "cloud-event", calendarID: "reel-cloud", title: "Client call",
            start: start, end: start.addingTimeInterval(600), joinURL: call.roomURL, platform: call.platform)
        var defaults = ReelSettings()
        defaults.autoUpload = true
        let capture = RecorderController.OpenMeetingCapture(target: call, calendar: invitation, title: invitation.title,
            attendees: "", settings: MeetingCapturePolicy.settings(from: defaults), accountGeneration: 0,
            accountID: "fixture-owner", automaticAttendedStart: false, attendedAuthorization: nil,
            privateCloudFallback: true)
        var occurrence = capture.calendar?.id
        var calendar = capture.calendar?.deliveryCalendar
        let meeting = try MeetingCapturePolicy.takeMeeting(attendeeText: "", ownerUserID: capture.accountID,
            occurrenceID: &occurrence, calendar: &calendar, onDeviceTranscription: capture.usesOnDeviceTranscription(preference: false))
        XCTAssertEqual(meeting.deliveryStatus, .onDeviceOnly)
        XCTAssertEqual(meeting.calendarOccurrenceID, invitation.id)
        XCTAssertNil(meeting.attendeeCopy)
        XCTAssertFalse(meeting.permitsReviewedDelivery)
    }

    @MainActor
    func testUnlinkedDetectedStartActionsKeepNotesOnDevice() throws {
        let fixture = MonitorFixture()
        let call = try fixture.call()
        var defaults = ReelSettings()
        defaults.autoUpload = true
        for automatic in [true, false] {
            let capture = RecorderController.OpenMeetingCapture(
                target: call, calendar: nil, title: call.title, attendees: "",
                settings: MeetingCapturePolicy.settings(from: defaults), accountGeneration: 0,
                accountID: "fixture-owner", automaticAttendedStart: automatic, attendedAuthorization: { true }
            )
            var occurrence = capture.calendar?.id
            var calendar = capture.calendar?.deliveryCalendar
            let meeting = try MeetingCapturePolicy.takeMeeting(
                attendeeText: capture.attendees, ownerUserID: capture.accountID, occurrenceID: &occurrence,
                calendar: &calendar, onDeviceTranscription: capture.usesOnDeviceTranscription(preference: false)
            )
            XCTAssertEqual(meeting.deliveryStatus, .onDeviceOnly)
            XCTAssertNil(meeting.calendarOccurrenceID)
            XCTAssertFalse(capture.settings.autoUpload)
        }
    }

    @MainActor
    func testChangedWindowOrAccountRejectedBeforeCapture() async throws {
        let changedWindow = MonitorFixture()
        changedWindow.calls = [try changedWindow.call()]
        await changedWindow.monitor.poll()
        changedWindow.calls = [try changedWindow.call(windowID: 43)]
        await changedWindow.monitor.beginManualAcceptance().value
        XCTAssertTrue(changedWindow.starts.isEmpty)
        XCTAssertEqual(changedWindow.validationCount, 0)

        let changedAccount = MonitorFixture()
        changedAccount.calls = [try changedAccount.call()]
        await changedAccount.monitor.poll()
        changedAccount.onRevalidate = { [unowned changedAccount] in changedAccount.account += 1 }
        await changedAccount.monitor.beginManualAcceptance().value
        XCTAssertTrue(changedAccount.starts.isEmpty)
        XCTAssertEqual(changedAccount.validationCount, 1)
    }

    private func withIsolatedDefaults(_ body: (UserDefaults, String) throws -> Void) throws {
        let domain = "ai.notetaker.tests.attended.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: domain))
        defer { defaults.removePersistentDomain(forName: domain) }
        try body(defaults, domain)
    }
}

@MainActor
private final class MonitorFixture {
    struct Start {
        let call: ActiveMeeting
        let automatic: Bool
        let authorized: () -> Bool
        let invitation: CalendarMeeting?
    }

    let prompt = PromptFixture()
    private let ax = AXUIElementCreateApplication(getpid())
    var time: TimeInterval = 100
    var detectionEnabled = true
    var autoStart = true
    var automaticPermissions = true
    var sessionAvailable = true
    var idle = true
    var account: UInt64 = 0
    var calls: [ActiveMeeting] = []
    var observation: ActiveMeetingDetector.Observation = .active
    var validationCount = 0
    var starts: [Start] = []
    var onDiscover: (() -> Void)?
    var onRevalidate: (() -> Void)?
    var onStart: (() -> Void)?
    var sharedInvitation: CalendarMeeting?

    lazy var monitor = AttendedMeetingMonitor(environment: .init(
        preferences: { [unowned self] in (detectionEnabled, autoStart) },
        enableAutoStart: { [unowned self] in autoStart = true },
        accountGeneration: { [unowned self] in account },
        isIdle: { [unowned self] in idle },
        canUseSession: { [unowned self] in sessionAvailable },
        hasAutomaticPermissions: { [unowned self] in automaticPermissions },
        discover: { [unowned self] in
            let detected = calls
            onDiscover?()
            return detected
        },
        observe: { [unowned self] _ in observation },
        revalidate: { [unowned self] _ in
            validationCount += 1
            onRevalidate?()
            return true
        },
        makePrompt: { [unowned self] _, skip, _ in
            prompt.onSkip = skip
            return prompt
        },
        record: { [unowned self] call, automatic, authorized, invitation in
            starts.append(Start(call: call, automatic: automatic, authorized: authorized, invitation: invitation))
            onStart?()
        },
        now: { [unowned self] in time },
        sharedInvitation: { [unowned self] _ in sharedInvitation }
    ))

    func call(windowID: CGWindowID = 42, attended: Bool = true, browser: MeetingBrowser = .chrome) throws -> ActiveMeeting {
        let address = "https://meet.google.com/abc-defg-hij"
        let link = try XCTUnwrap(MeetingLinkParser.parse(address))
        return ActiveMeeting(windowID: windowID, title: "Synthetic meeting", browserPID: getpid(), browser: browser,
                             link: link, address: address, window: ax, tab: ax, attendedPage: attended ? ax : nil)
    }

    func tick() async -> Bool {
        time += 1
        return await monitor.advanceCountdown(now: time)
    }
}

@MainActor
private final class PromptFixture: AttendedMeetingPresenting {
    var canShow = true
    private(set) var isVisible = false
    private(set) var secondsRemaining: Int?
    private(set) var windowID: CGWindowID?
    private(set) var showsOptIn = false
    private(set) var sharesRecording = false
    var onSkip: (() -> Void)?

    func show(title: String, secondsRemaining: Int?, callWindowID: CGWindowID?, allowsAutoStartOptIn: Bool, sharesRecording: Bool) {
        self.isVisible = canShow
        self.secondsRemaining = secondsRemaining
        self.windowID = callWindowID
        self.showsOptIn = allowsAutoStartOptIn
        self.sharesRecording = sharesRecording
    }

    func update(secondsRemaining: Int) { self.secondsRemaining = secondsRemaining }
    func dismiss() { isVisible = false }

    func skip() {
        guard isVisible else { return }
        dismiss()
        onSkip?()
    }
}
