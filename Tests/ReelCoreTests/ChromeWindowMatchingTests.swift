import CoreGraphics
import XCTest
@testable import ReelCore

final class ChromeWindowMatchingTests: XCTestCase {
    private let sharedBounds = CGRect(x: 0, y: 30, width: 900, height: 700)

    func testMatchesOverlappingChromeWindowsByTitleInBothDirections() {
        let accessibility = [window("Meet - abc-defg-hij"), window("Calendar")]
        let server = [window("Calendar - Google Chrome"), window("Meet - abc-defg-hij - Google Chrome")]
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: accessibility, windowServer: server), [0: 1, 1: 0])
    }

    func testUniqueBoundsWorkWithoutMatchingTitles() {
        let accessibility = [window(nil), window(nil, offset: 100)]
        let server = [window("A title", offset: 100), window(nil)]
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: accessibility, windowServer: server), [0: 1, 1: 0])
    }

    func testOverlappingWindowsRequireMutuallyUniqueExactTitles() {
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: [window("Meet"), window("Meet - Google Chrome")],
                                                     windowServer: [window("Meet"), window("Another tab")]), [:])
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: [window("Meet"), window("Another tab")],
                                                     windowServer: [window("Meet"), window("Meet - Google Chrome")]), [:])
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: [window(nil), window("Meet")],
                                                     windowServer: [window(nil), window(nil)]), [:])
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: [window("A team call"), window("Another tab")],
                                                     windowServer: [window("A team call preview"), window("a team call")]), [:])
    }

    func testEdgeWindowLabelsDisambiguateOverlappingWindowsWithoutMatchingTwoRooms() {
        let accessibility = [window("Standup - Microsoft Edge"), window("Planning - Microsoft Edge")]
        XCTAssertEqual(ChromeWindowMatching.matches(accessibility: accessibility,
                                                    windowServer: [window("Planning"), window("Standup")]), [0: 1, 1: 0])
        XCTAssertTrue(ChromeWindowMatching.matches(accessibility: accessibility,
                                                   windowServer: [window("Standup"), window("Standup")]).isEmpty)
    }

    private func window(_ title: String?, offset: CGFloat = 0) -> ChromeWindowMatching.Window {
        ChromeWindowMatching.Window(bounds: sharedBounds.offsetBy(dx: offset, dy: 0), title: title)
    }
}
