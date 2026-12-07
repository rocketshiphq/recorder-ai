import XCTest
@testable import ReelAppRuntime

final class GoogleMeetAttendedControlsTests: XCTestCase {
    func testRoomIdentityIsIndependentOfRoutingAndQuery() throws {
        let room = try XCTUnwrap(AttendedMeetingID(address: "https://meet.google.com/abc-defg-hij"))
        XCTAssertEqual(room, AttendedMeetingID(address: "https://meet.google.com/meet/abc-defg-hij/?pli=1&authuser=2"))
        XCTAssertNotEqual(room, AttendedMeetingID(address: "https://meet.google.com/abc-defg-hik"))
        XCTAssertNil(AttendedMeetingID(address: "https://meet.google.com.evil.example/abc-defg-hij"))
        XCTAssertNil(AttendedMeetingID(address: "https://app.zoom.us/wc/12345678901/join"))
    }

    func testJoinedRequiresBothEnabledCallControls() {
        for controls in [
            [("Leave call", true), ("Present now", true)],
            [("Leave call (keyboard shortcut)", true), ("Stop presenting", true)],
            [("Leave call", true), ("Share screen", true)],
        ] {
            var evidence = GoogleMeetAttendedControls()
            for (label, enabled) in controls { evidence.recordButton(label, enabled: enabled) }
            XCTAssertTrue(evidence.isJoined)
        }

        for controls in [
            [("Present now", true)],
            [("Leave call", true)],
            [("Leave call", false), ("Present now", true)],
            [("Leave call", true), ("Present now", false)],
            [("Leave call controls", true), ("Present now", true)],
            [("Leave", true), ("Share screen", true)],
            [("Turn off microphone", true), ("Turn on camera", true)],
        ] {
            var evidence = GoogleMeetAttendedControls()
            for (label, enabled) in controls { evidence.recordButton(label, enabled: enabled) }
            XCTAssertFalse(evidence.isJoined)
            XCTAssertFalse(evidence.isBlocked)
        }
    }

    func testPreviewLobbyDenialAndDepartureOverrideStaleJoinedControls() {
        for status in ["Ready to join?", "You’re asking to join…", "Waiting for the host to let you in",
                       "Your request to join was denied.", "You can’t join this video call",
                       "You left the meeting.", "This meeting has ended", "You were removed from the meeting"] {
            var evidence = joinedControls()
            evidence.recordStatus(status)
            XCTAssertFalse(evidence.isJoined, status)
            XCTAssertTrue(evidence.isBlocked, status)
        }

        for button in ["Join now", "Ask to join", "Join here too", "Rejoin meeting"] {
            var evidence = joinedControls()
            evidence.recordButton(button, enabled: false)
            XCTAssertFalse(evidence.isJoined, button)
            XCTAssertTrue(evidence.isBlocked, button)
        }
    }

    func testGuestAdmissionNoticeConfirmingAHostIsInTheCallDoesNotBlock() {
        var evidence = joinedControls()
        evidence.recordStatus("Alex is asking to join")
        evidence.recordButton("Admit", enabled: true)
        XCTAssertTrue(evidence.isJoined)
    }

    private func joinedControls() -> GoogleMeetAttendedControls {
        var evidence = GoogleMeetAttendedControls()
        evidence.recordButton("Leave call", enabled: true)
        evidence.recordButton("Present now", enabled: true)
        return evidence
    }
}
