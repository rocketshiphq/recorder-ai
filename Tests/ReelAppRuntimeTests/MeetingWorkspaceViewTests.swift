import XCTest
@testable import ReelAppRuntime

final class MeetingWorkspaceViewTests: XCTestCase {
    func testOpeningPrefersLatestNotesOverNextCalendarMeeting() {
        let selection = MeetingWorkspaceView.displayedMeeting(
            selected: nil, upcoming: [.cloud("next"), .upcoming("later")], history: [.shared("latest")]
        )
        XCTAssertEqual(selection, .shared("latest"))
    }

    func testOpeningShowsCurrentMeetingBeforeNotesAndUpcoming() {
        let selection = MeetingWorkspaceView.displayedMeeting(
            selected: nil, upcoming: [.upcoming("next")], history: [.local("latest")], current: .local("live")
        )
        XCTAssertEqual(selection, .local("live"))
    }

    func testSelectionFollowsFinishedMeetingFromCurrentToRecentNotes() {
        let meeting: MeetingWorkspaceView.Selection = .local("finished")
        XCTAssertEqual(MeetingWorkspaceView.displayedMeeting(
            selected: meeting, upcoming: [.upcoming("next")], history: [.local("other"), meeting]
        ), meeting)
    }

    func testOpeningShowsLatestPastCallWhenCalendarIsEmpty() {
        let selection = MeetingWorkspaceView.displayedMeeting(
            selected: nil, upcoming: [], history: [.local("latest"), .shared("older")]
        )
        XCTAssertEqual(selection, .local("latest"))
    }

    func testCalendarRefreshKeepsTheManuallySelectedMeeting() {
        let selection = MeetingWorkspaceView.displayedMeeting(
            selected: .shared("chosen"), upcoming: [.upcoming("new")], history: [.local("latest"), .shared("chosen")]
        )
        XCTAssertEqual(selection, .shared("chosen"))
    }

    func testFilteredOrRemovedSelectionFallsBackToAVisibleMeeting() {
        let selection = MeetingWorkspaceView.displayedMeeting(
            selected: .shared("hidden"), upcoming: [], history: [.local("matching")]
        )
        XCTAssertEqual(selection, .local("matching"))
    }

    func testEmptyWorkspaceHasNoSelectedMeeting() {
        XCTAssertNil(MeetingWorkspaceView.displayedMeeting(selected: .upcoming("removed"), upcoming: [], history: []))
    }
}
