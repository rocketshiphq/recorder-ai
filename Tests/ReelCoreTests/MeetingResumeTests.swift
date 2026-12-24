import XCTest
@testable import ReelCore

final class MeetingResumeTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    private func fixture() throws -> (CalendarMeeting, Recording) {
        let meeting = CalendarMeeting(externalID: "event", calendarID: "calendar", title: "Test", start: start,
                                      end: start.addingTimeInterval(600), joinURL: try XCTUnwrap(URL(string: "https://meet.google.com/abc-defg-hij")),
                                      platform: .googleMeet)
        var details = MeetingDetails(calendarOccurrenceID: meeting.id, ownerUserID: "owner")
        details.audioOnly = true
        details.captureStopReason = .sourceLost
        details.captureStoppedAt = start.addingTimeInterval(60)
        let recording = Recording(title: "Test", createdAt: start, durationSeconds: 30, width: 0, height: 0,
                                  mode: .window, folderName: "one", upload: .localOnly, meeting: details)
        return (meeting, recording)
    }

    func testOnlyUniqueOwnedSavedNoteForOngoingOccurrenceCanResume() throws {
        let (meeting, recording) = try fixture()
        let now = start.addingTimeInterval(90)
        XCTAssertEqual(MeetingResumePolicy.candidate(in: [recording], for: meeting, owner: "owner", now: now)?.id, recording.id)
        XCTAssertNil(MeetingResumePolicy.candidate(in: [recording], for: meeting, owner: "another", now: now))
        XCTAssertNil(MeetingResumePolicy.candidate(in: [recording], for: meeting, owner: "owner", now: meeting.end))
        var duplicate = recording
        duplicate.id = "different"
        XCTAssertNil(MeetingResumePolicy.candidate(in: [recording, duplicate], for: meeting, owner: "owner", now: now))
        duplicate.captureState = .recording
        XCTAssertNil(MeetingResumePolicy.candidate(in: [recording, duplicate], for: meeting, owner: "owner", now: now))
    }

    func testEndedCallCannotResumeAndRecoveryStateRoundTrips() throws {
        let (meeting, original) = try fixture()
        var recording = original
        recording.meeting?.captureStopReason = .callEnded
        XCTAssertNil(MeetingResumePolicy.candidate(in: [recording], for: meeting, owner: "owner", now: start.addingTimeInterval(90)))
        let take = MeetingResumeTake(id: UUID(), previousState: .recovered, resumedAt: start.addingTimeInterval(90))
        recording.meeting?.resumeTake = take
        recording.meeting?.captureGaps = [.init(interruptedAt: start, resumedAt: start.addingTimeInterval(90), mediaOffsetSeconds: 30)]
        let decoded = try ReelJSON.decoder.decode(Recording.self, from: ReelJSON.encoder.encode(recording))
        XCTAssertEqual(decoded.meeting?.resumeTake, take)
        XCTAssertEqual(decoded.meeting?.captureGaps, recording.meeting?.captureGaps)
        XCTAssertEqual(decoded.meeting?.captureStopReason, .callEnded)
    }

    func testResumeCommitsIntoSameManifestAndCancellationKeepsPriorState() throws {
        let (_, original) = try fixture()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = LibraryStore(root: root)
        _ = try store.insert(original)

        let canceled = MeetingResumeTake(previousState: .complete)
        let active = try store.beginMeetingResume(original, take: canceled)
        XCTAssertEqual(active.id, original.id)
        XCTAssertEqual(active.captureState, .recording)
        XCTAssertThrowsError(try store.beginMeetingResume(original, take: .init(previousState: .complete)))
        XCTAssertEqual(try store.endMeetingResume(active, takeID: canceled.id), original)

        let take = MeetingResumeTake(previousState: .complete)
        let resumed = try store.beginMeetingResume(original, take: take)
        let resumedAt = start.addingTimeInterval(95)
        _ = try store.markMeetingResumeStarted(resumed, takeID: take.id, at: resumedAt)
        let inTakeGap = MeetingCaptureGap(interruptedAt: start.addingTimeInterval(101),
                                          resumedAt: start.addingTimeInterval(107), mediaOffsetSeconds: 36)
        _ = try store.appendMeetingCaptureGap(resumed, gap: inTakeGap)
        XCTAssertNil(store.load().first?.meeting?.captureGaps)
        XCTAssertThrowsError(try store.endMeetingResume(resumed, takeID: canceled.id, duration: 63))
        let finished = try store.endMeetingResume(resumed, takeID: take.id, duration: 63,
                                                  stop: .userStopped, stoppedAt: start.addingTimeInterval(128))
        XCTAssertEqual(store.load().map(\.id), [original.id])
        XCTAssertEqual(finished.shareID, original.shareID)
        XCTAssertEqual(finished.meeting?.captureGaps, [
            .init(interruptedAt: start.addingTimeInterval(60), resumedAt: resumedAt, mediaOffsetSeconds: 30),
            inTakeGap
        ])
        XCTAssertEqual(finished.meeting?.captureStopReason, .userStopped)
        XCTAssertEqual(finished.transcriptStatus, .pending)
        XCTAssertNil(finished.meeting?.resumeTake)
    }

    func testFallbackOnlyDuringFreshAdmissionFailure() throws {
        let (invitation, _) = try fixture()
        func failure(_ category: String, status: String = "failed") -> CloudCalendarMeeting {
            CloudCalendarMeeting(id: "example", title: invitation.title, start: invitation.start,
                                 end: invitation.end, platform: invitation.platform, status: status,
                                 attendeeEmails: [], joinURL: invitation.joinURL, failureCategory: category,
                                 failedAt: start.addingTimeInterval(30))
        }
        let fresh = start.addingTimeInterval(60)
        XCTAssertTrue(failure("lobby_denied").permitsLocalFallback(at: fresh))
        XCTAssertTrue(failure("lobby_timeout").permitsLocalFallback(at: fresh))
        XCTAssertFalse(failure("auth").permitsLocalFallback(at: fresh))
        XCTAssertFalse(failure("lobby_denied", status: "joined").permitsLocalFallback(at: fresh))
        XCTAssertTrue(failure("lobby_denied").shouldNotifyOfFailure(at: fresh))
        XCTAssertFalse(failure("lobby_denied").shouldNotifyOfFailure(at: start.addingTimeInterval(211)))
        XCTAssertTrue(failure("lobby_denied").permitsLocalFallback(at: start.addingTimeInterval(211)))
        var handled = failure("lobby_denied")
        handled.continuationStatus = "begun"
        XCTAssertFalse(handled.shouldNotifyOfFailure(at: fresh))
        XCTAssertFalse(handled.permitsLocalFallback(at: fresh))
        XCTAssertEqual(failure("lobby_timeout").admissionMessage, "No response from host")
        XCTAssertFalse(failure("lobby_denied").permitsLocalFallback(at: invitation.end))
    }

    func testTechnicalFallbackRequiresServerApprovalAndDoesNotFollowPendingStatus() throws {
        let (invitation, _) = try fixture()
        let now = start.addingTimeInterval(60)
        for category in ["startup", "capture_interrupted", "auth"] {
            var meeting = CloudCalendarMeeting(id: "example", title: invitation.title, start: invitation.start,
                end: invitation.end, platform: invitation.platform, status: "failed", attendeeEmails: [],
                joinURL: invitation.joinURL, failureCategory: category, failedAt: start.addingTimeInterval(30))
            XCTAssertTrue(meeting.isTechnicalFailure)
            XCTAssertFalse(meeting.permitsLocalFallback(at: now))
            XCTAssertEqual(meeting.captureNotice(at: now), .failure)
            meeting.localFallbackAllowed = true
            XCTAssertTrue(meeting.permitsLocalFallback(at: now))
            meeting.continuationStatus = "begun"
            XCTAssertFalse(meeting.permitsLocalFallback(at: now))
            XCTAssertNil(meeting.captureNotice(at: now))
            meeting.continuationStatus = nil
            meeting.localFallbackAllowed = false
            XCTAssertFalse(meeting.permitsLocalFallback(at: now))
        }
        let pending = CloudCalendarMeeting(id: "example", title: invitation.title, start: invitation.start,
            end: invitation.end, platform: invitation.platform, status: "awaiting_admission", attendeeEmails: [],
            joinURL: invitation.joinURL, failureCategory: "startup", failedAt: start.addingTimeInterval(30),
            localFallbackAllowed: true)
        XCTAssertFalse(pending.permitsLocalFallback(at: now))
        XCTAssertEqual(pending.captureNotice(at: now), .awaitingAdmission)
        XCTAssertNil(pending.captureNotice(at: start.addingTimeInterval(-10)))
        XCTAssertNil(pending.captureNotice(at: invitation.end))
    }

    func testCloudNoticeUsesRealOccurrenceEndAndPreservesCloudOwnership() throws {
        let (invitation, _) = try fixture()
        let iso = ISO8601DateFormatter()
        let event: [String: Any] = ["id": "example", "title": invitation.title, "capture_provider": "cloud",
            "join_url": invitation.joinURL.absoluteString, "start": iso.string(from: invitation.start),
            "end": iso.string(from: invitation.end.addingTimeInterval(300)), "occurrence_end": iso.string(from: invitation.end),
            "status": "recording", "cloud_owns_entry": true, "audio_warning": "prolonged_silence", "capture_stale": false]
        let now = start.addingTimeInterval(60)
        let routing = try XCTUnwrap(DesktopCalendarRouting(payload: ["events": [], "cloud_events": [event],
            "cloud_providers": [invitation.platform.rawValue]], now: now))
        var meeting = try XCTUnwrap(routing.cloudMeetings.first)
        XCTAssertEqual(meeting.end, invitation.end)
        XCTAssertEqual(meeting.captureNotice(at: now), .silence)
        XCTAssertFalse(meeting.permitsLocalFallback(at: now))
        meeting.captureStale = true
        XCTAssertEqual(meeting.captureNotice(at: now), .stale)
        XCTAssertNil(meeting.captureNotice(at: invitation.end))
        XCTAssertTrue(routing.blocksAttendedRoom(invitation.joinURL, now: invitation.end.addingTimeInterval(60)))
    }

    func testClaimCleanupSurvivesProcessAndDraftLossAndRespectsCaptureLock() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let library = LibraryStore(root: root)
        let receipt = MeetingContinuationReceipt(claimID: UUID(), eventID: String(repeating: "a", count: 64),
                                                 recordingID: "draft", ownerID: "owner", createdAt: start)
        try receipt.persist(in: library)
        var lease: LibraryStore.CaptureLease? = try XCTUnwrap(library.beginCapture("draft"))
        XCTAssertNotNil(lease)
        XCTAssertTrue(MeetingContinuationReceipt.abandoned(owner: "owner", in: library).isEmpty)
        lease = nil
        let reopened = LibraryStore(root: root)
        XCTAssertTrue(MeetingContinuationReceipt.abandoned(owner: "another owner", in: reopened).isEmpty)
        XCTAssertEqual(MeetingContinuationReceipt.abandoned(owner: "owner", in: reopened), [receipt])
        receipt.remove(from: reopened)
        receipt.remove(from: reopened)
        XCTAssertTrue(MeetingContinuationReceipt.abandoned(owner: "owner", in: reopened).isEmpty)
    }

    func testTransientSourceLossIsNotAConfirmedDeparture() {
        var watchdog = MeetingCallWatchdog()
        XCTAssertNil(watchdog.stopReason(active: nil, now: start))
        XCTAssertNil(watchdog.stopReason(active: false, now: start.addingTimeInterval(119)))
        XCTAssertEqual(watchdog.stopReason(active: false, now: start.addingTimeInterval(120)), .sourceLost)
        XCTAssertNil(watchdog.stopReason(active: true, now: start.addingTimeInterval(121)))
        XCTAssertNil(watchdog.stopReason(active: false, now: start.addingTimeInterval(122)))
        XCTAssertEqual(watchdog.stopReason(active: false, now: start.addingTimeInterval(130)), .callEnded)
    }
}
