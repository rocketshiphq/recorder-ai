import AppKit
import ReelCore
import XCTest
@testable import ReelAppRuntime

final class StoppedClipShareTests: XCTestCase {
    @MainActor
    func testStopWritesOwnerBoundURLBeforeReadinessAndDoesNotCopyAgain() async throws {
        let model = AppModel.shared
        await model.waitForInitialAccount()
        let previous = (model.settings, model.recordings, model.account, model.finishedClip, model.persistSettings)
        let board = NSPasteboard.withUniqueName()
        defer {
            board.releaseGlobally()
            (model.settings, model.recordings, model.account, model.finishedClip, model.persistSettings) = previous
        }
        model.persistSettings = false
        model.settings.autoUpload = true
        model.settings.copyLinkOnStop = true
        let owner = CloudSession(userID: "fixture-owner", email: "owner@example.test", displayName: nil,
                                 refreshToken: "fixture", idToken: "fixture", expiresAt: .distantFuture)
        model.account = owner
        let config = CloudConfig(projectID: "fixture-project", bucket: "fixture-bucket", apiKey: "fixture",
                                 viewerBase: URL(string: "https://recorder.example.test")!,
                                 googleClientID: "fixture", allowedEmailDomain: "example.test")
        let controller = RecorderController.shared
        let at = Date(timeIntervalSince1970: 1_800_000_000)
        var clip = Recording(title: "Fixture", createdAt: at, durationSeconds: 0, width: 640, height: 480,
                             mode: .window, folderName: "fixture", recordingNonce: ShareLinks.newRecordingNonce())
        clip.captureState = .recording
        XCTAssertTrue(clip.bindToPublisher(owner.userID))
        model.recordings = [clip]
        let expected = try XCTUnwrap(URL(string: clip.shareURL(config: config).absoluteString + "#pending=1800000000"))
        XCTAssertFalse(clip.hasReadyShareLink())
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config),
                       .publishing(expected, .copied))
        XCTAssertEqual(board.string(forType: .string), expected.absoluteString)
        XCTAssertEqual(model.finishedClip?.sharing.url, expected)

        board.clearContents()
        XCTAssertTrue(board.setString("copied something else", forType: .string))
        let changeCount = board.changeCount
        clip.playback.hls = true
        clip.upload = .uploading
        model.recordings = [clip]
        controller.shareDidBecomePlayable(clip, delayedCopyChangeCount: nil, pasteboard: board)
        controller.shareDidBecomePlayable(clip, delayedCopyChangeCount: nil, pasteboard: board)
        XCTAssertEqual(model.finishedClip?.sharing, .ready(expected, .copied))

        let next = Recording(title: "Next take", createdAt: at, durationSeconds: 0, width: 640, height: 480,
                             mode: .window, folderName: "next-take", upload: .localOnly)
        model.recordings.append(next)
        controller.beginStoppedClipShare(next, stoppedAt: at, pasteboard: board, config: config)
        controller.shareDidBecomePlayable(clip, delayedCopyChangeCount: nil, pasteboard: board)
        XCTAssertEqual(model.finishedClip?.id, next.id)
        XCTAssertEqual(model.finishedClip?.sharing, .local)
        XCTAssertEqual(board.string(forType: .string), "copied something else")
        XCTAssertEqual(board.changeCount, changeCount)

        model.settings.copyLinkOnStop = false
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config),
                       .publishing(expected, .unchanged))
        controller.markStopShareFailed(clip.id)
        XCTAssertEqual(model.finishedClip?.sharing, .shareFailed)
        XCTAssertNil(model.finishedClip?.sharing.url)
        XCTAssertEqual(board.changeCount, changeCount)

        model.settings.copyLinkOnStop = true
        model.settings.autoUpload = false
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .local)
        XCTAssertNil(model.finishedClip?.sharing.url)
        model.settings.autoUpload = true
        model.account = nil
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .local)
        model.account = CloudSession(userID: "different-owner", email: owner.email, displayName: nil,
                                     refreshToken: "fixture", idToken: "fixture", expiresAt: .distantFuture)
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .local)
        model.account = owner
        clip.upload = .localOnly
        model.recordings = [clip]
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .local)
        clip.upload = .pending
        clip.access.expiresAt = at
        model.recordings = [clip]
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .shareFailed)
        clip.access = ShareAccess(location: .keyed(String(repeating: "a", count: 48)), passwordSalt: "fixture")
        model.recordings = [clip]
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .preparing)
        let fixtureRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: fixtureRoot) }
        let store = LibraryStore(root: fixtureRoot)
        clip.access = ShareAccess()
        let saved = try store.insert(clip)
        model.recordings = [try store.requestDiscard(saved)]
        XCTAssertEqual(controller.beginStoppedClipShare(clip, stoppedAt: at, pasteboard: board, config: config), .local)
        XCTAssertEqual(board.changeCount, changeCount)
    }
}
