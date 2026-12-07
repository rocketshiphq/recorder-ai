import XCTest
@testable import ReelCore

final class MeetingSetupTests: XCTestCase {
    func testIntroductionOnlyPresentsForNewOrUpgradedVersion() {
        XCTAssertTrue(MeetingSetupIntroduction.shouldPresent(lastPresentedVersion: 0))
        XCTAssertFalse(MeetingSetupIntroduction.shouldPresent(lastPresentedVersion: 1))
        XCTAssertFalse(MeetingSetupIntroduction.shouldPresent(lastPresentedVersion: 2))
        XCTAssertEqual(MeetingSetupIntroduction.currentVersion, 1)
        XCTAssertFalse(MeetingSetupIntroduction.defaultsKey.isEmpty)
    }

    func testReadinessReportsOrderedBlockersWithoutChangingItsInputs() {
        let readiness = MeetingSetupReadiness(calendarAccessAllowed: false, selectedCalendarCount: 0,
            screenCaptureVerified: false, accessibilityAllowed: false, chromeAvailable: false)
        XCTAssertEqual(readiness.blockers, [.calendarPermission, .calendarSelection, .screenRecording, .accessibility, .chrome])
        XCTAssertFalse(readiness.isReady)
        XCTAssertFalse(readiness.screenCaptureVerified)
        XCTAssertFalse(readiness.calendarAccessAllowed)
    }

    func testReadyAndRevokedPermissionsAreRecomputed() {
        let ready = MeetingSetupReadiness(calendarAccessAllowed: true, selectedCalendarCount: 2,
            screenCaptureVerified: true, accessibilityAllowed: true, chromeAvailable: true)
        XCTAssertTrue(ready.isReady)
        XCTAssertEqual(ready.blockers, [])
        let revoked = MeetingSetupReadiness(calendarAccessAllowed: true, selectedCalendarCount: 2,
            screenCaptureVerified: false, accessibilityAllowed: false, chromeAvailable: true)
        XCTAssertEqual(revoked.blockers, [.screenRecording, .accessibility])
        XCTAssertFalse(revoked.isReady)
    }

    func testGoogleOnlyReadiness() {
        let readiness = MeetingSetupReadiness(calendarAccessAllowed: false, selectedCalendarCount: 0,
            screenCaptureVerified: true, accessibilityAllowed: true, chromeAvailable: true, googleCalendarCount: 1)
        XCTAssertTrue(readiness.isReady)
    }

    func testMonitoringDiscoversExistingCloudApprovalOnlyWithSavedStandingConsent() {
        let name = "meeting-monitoring-test-\(UUID())"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertFalse(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))

        defaults.set(true, forKey: "meetingCalendar.localAutoJoin")
        defaults.set(true, forKey: "meetingCalendar.standingConsent")
        XCTAssertFalse(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))
        CalendarSelection.save(["work"], to: defaults)
        XCTAssertTrue(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))

        defaults.set(false, forKey: "meetingCalendar.localAutoJoin")
        defaults.set("fixture-owner", forKey: "meetingCalendar.standingConsentOwner")
        XCTAssertTrue(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))
        MeetingSetupJoining.setManuallyPaused(true, owner: "fixture-owner", defaults: defaults)
        XCTAssertFalse(MeetingSetupJoining.manuallyPaused(owner: "another-owner", defaults: defaults))
        XCTAssertFalse(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))

        defaults.set(false, forKey: "meetingCalendar.standingConsent")
        XCTAssertFalse(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))
        defaults.set(true, forKey: "meetingCalendar.localReminders")
        XCTAssertTrue(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))
        defaults.set(true, forKey: "meetingCalendar.useAll")
        XCTAssertTrue(MeetingSetupJoining.shouldMonitorInBackground(defaults: defaults))
    }

    func testInheritedAutomaticJoiningRequiresCloudApprovalAndCurrentStandingConsent() {
        for localOptIn in [false, true] {
            for cloudApproved in [false, true] {
                XCTAssertEqual(MeetingSetupJoining.allowsAutomaticJoining(localOptIn: localOptIn,
                    localFirstApproved: cloudApproved, standingConsent: true, manuallyPaused: false), localOptIn || cloudApproved)
                XCTAssertFalse(MeetingSetupJoining.allowsAutomaticJoining(localOptIn: localOptIn,
                    localFirstApproved: cloudApproved, standingConsent: false, manuallyPaused: false))
                XCTAssertFalse(MeetingSetupJoining.allowsAutomaticJoining(localOptIn: localOptIn,
                    localFirstApproved: cloudApproved, standingConsent: true, manuallyPaused: true))
            }
        }
    }

    func testSkipIsPerOwnerPerOccurrenceAndCanBeUndone() {
        let suite = "skip-test-\(UUID())"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let now = Date(), end = now.addingTimeInterval(60)
        var skips = MeetingOccurrenceSkips(owner: "a", defaults: defaults, now: now)
        skips.set(true, occurrence: "this-week", end: end, defaults: defaults, now: now)
        let restored = MeetingOccurrenceSkips(owner: "a", defaults: defaults, now: now)
        XCTAssertTrue(restored.contains("this-week"))
        XCTAssertFalse(restored.contains("next-week"))
        XCTAssertFalse(MeetingOccurrenceSkips(owner: "b", defaults: defaults, now: now).contains("this-week"))
        XCTAssertFalse(MeetingOccurrenceSkips(owner: "a", defaults: defaults, now: end).contains("this-week"))
        skips.set(false, occurrence: "this-week", end: end, defaults: defaults, now: now)
        XCTAssertFalse(MeetingOccurrenceSkips(owner: "a", defaults: defaults, now: now).contains("this-week"))
    }

    func testCustomScopeWithNoAvailableSelectedCalendarsIsBlocked() {
        let readiness = MeetingSetupReadiness(calendarAccessAllowed: true, selectedCalendarCount: 0,
            screenCaptureVerified: true, accessibilityAllowed: true, chromeAvailable: true)
        XCTAssertEqual(readiness.blockers, [.calendarSelection])
    }
}
