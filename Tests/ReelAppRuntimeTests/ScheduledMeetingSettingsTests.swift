import Foundation
import XCTest
@testable import ReelAppRuntime

final class ScheduledMeetingSettingsTests: XCTestCase {
    func testApprovedSettingsRetainConsentScope() throws {
        let settings = try decode("""
        {"enabled": true, "consent_mode": "approved", "scope_revision": "new-scope", "calendar_ids": ["primary"]}
        """)
        XCTAssertTrue(settings.cloudApproved)
        XCTAssertTrue(settings.canEnableCloud)
        XCTAssertEqual(settings.config?.scopeRevision, "new-scope")
        XCTAssertEqual(settings.config?.calendarIDs, ["primary"])
    }

    func testUnlinkedAccountAndRevokedGrantDoNotReportCloudApproval() throws {
        let unlinked = try decode("null")
        let revoked = try decode("""
        {"enabled": false, "consent_mode": "ask", "scope_revision": "legacy", "calendar_ids": ["primary"]}
        """)
        for settings in [unlinked, revoked] {
            XCTAssertFalse(settings.cloudApproved)
            XCTAssertFalse(settings.canEnableCloud)
        }
    }

    func testCloudApprovalIsSeparateFromProviderAvailability() throws {
        let settings = try decode("""
        {"enabled": true, "consent_mode": "approved", "scope_revision": "legacy", "calendar_ids": ["primary"]}
        """, providers: "[]")
        XCTAssertTrue(settings.cloudApproved)
        XCTAssertFalse(settings.canEnableCloud)
    }

    func testCalendarSettingsReadBackANewOrPreviouslyApprovedAutomaticSetup() throws {
        let approved = try decode("""
        {"enabled": true, "consent_mode": "approved", "scope_revision": "new-scope", "calendar_ids": ["primary"]}
        """)
        XCTAssertEqual(ScheduledMeetingMode.current(settingsChecked: true, local: true, cloud: approved.cloudApproved), .automatic)
        XCTAssertEqual(ScheduledMeetingMode.current(settingsChecked: true, local: false, cloud: approved.cloudApproved), .automatic)
        XCTAssertEqual(ScheduledMeetingMode.current(settingsChecked: true, local: false, cloud: false), .manual)
        XCTAssertEqual(ScheduledMeetingMode.current(settingsChecked: true, local: true, cloud: false), .manual)
        XCTAssertNil(ScheduledMeetingMode.current(settingsChecked: false, local: true, cloud: false))
    }

    func testLocalFirstWireContractDistinguishesReadinessAndLegacyEntry() throws {
        let base = URL(string: "https://calendar-fixture.example")!
        XCTAssertEqual(ScheduledDesktopCalendarRequest.feed(base: base, localFirst: true, botFirst: true).query, "local_entry=1&bot_first=1")
        XCTAssertEqual(ScheduledDesktopCalendarRequest.feed(base: base, localFirst: true).query, "local_entry=1&local_first=1")
        XCTAssertEqual(ScheduledDesktopCalendarRequest.feed(base: base, localFirst: false).query, "local_entry=1")
        let ready = try ScheduledDesktopCalendarRequest.readiness(base: base, token: "fixture-token", scopeRevision: "selected-scope")
        XCTAssertEqual(ready.url?.path, "/calendar/desktop/ready")
        XCTAssertEqual(ready.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-token")
        let readyBody = try requestBody(ready)
        XCTAssertEqual(readyBody["recording_enabled_by_user"] as? Bool, true)
        XCTAssertEqual(readyBody["scope_revision"] as? String, "selected-scope")

        let denied = try ScheduledDesktopCalendarRequest.claim(base: base, eventID: "scheduled", entry: true, localFirst: true,
            action: "deny", claimID: "attempt", token: "fixture-token")
        XCTAssertEqual(denied.url?.path, "/calendar/desktop/scheduled/entry")
        let deniedBody = try requestBody(denied)
        XCTAssertEqual(deniedBody["local_first"] as? Bool, true)
        XCTAssertEqual(deniedBody["action"] as? String, "deny")

        let legacy = try ScheduledDesktopCalendarRequest.claim(base: base, eventID: "scheduled", entry: true, localFirst: false,
            action: "reserve", claimID: "attempt", token: "fixture-token")
        XCTAssertNil(try requestBody(legacy)["local_first"])
    }

    private func requestBody(_ request: URLRequest) throws -> [String: Any] {
        let body = try XCTUnwrap(request.httpBody)
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: body) as? [String: Any])
    }

    private func decode(_ config: String, providers: String = #"["google_meet"]"#) throws -> CloudScheduledMeetingSettings {
        try JSONDecoder().decode(CloudScheduledMeetingSettings.self, from: Data("""
        {"config": \(config), "capabilities": {"bot": true, "cloud_providers": \(providers)}}
        """.utf8))
    }
}
