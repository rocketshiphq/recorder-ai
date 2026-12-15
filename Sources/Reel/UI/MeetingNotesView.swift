import AppKit
import ReelCore
import SwiftUI

struct MeetingNotesView: View {
    @ObservedObject var model: AppModel
    let recording: Recording
    private var current: Recording? {
        model.recordings.first {
            $0.id == recording.id && (!$0.usesOnDeviceMeetingTranscription || MeetingWorkspaceHistory.canView($0, ownerUserID: model.account?.userID))
        }
    }
    private var transcript: String {
        guard let current else { return "Recording removed." }
        if current.usesOnDeviceMeetingTranscription { return LocalMeetingTranscript.text(for: current, in: model) }
        if current.meeting?.ownerUserID == nil, current.transcriptStatus == .none {
            return LocalMeetingTranscript.audioOnlyMessage
        }
        return (try? String(contentsOf: model.library.transcriptTextURL(for: current), encoding: .utf8)) ?? "Transcript is not ready yet."
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(current?.title ?? "Recording removed").font(ReelTypography.title2)
            if current?.usesOnDeviceMeetingTranscription == true {
                Text("On-device transcription")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
            } else if let meeting = current?.meeting, meeting.ownerUserID != nil {
                Text(meeting.calendarOccurrenceID == nil
                     ? "Cloud notes for manual recordings are saved in private Calls in Notion and the recap goes to the account that recorded it."
                     : "Cloud notes are saved in Notion and recaps go to calendar invitees, including people who did not attend.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
            }
            if let summary = current?.summary { Text(summary).textSelection(.enabled) }
            Divider()
            ScrollView { Text(transcript).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
            Divider()
            if current?.usesOnDeviceMeetingTranscription != true, current?.meeting?.needsContentReview == true {
                Text("Needs review. Automatic delivery is paused because the transcript did not provide clear meeting content. Review the recording or transcript, then reprocess if speech was missed.")
                    .font(ReelTypography.callout).foregroundStyle(ReelPanelPalette.muted)
            }
            if let current, current.usesOnDeviceMeetingTranscription {
                Text(MeetingWorkspaceView.status(current)).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            } else if let receipt = current?.meeting?.deliveryReceipt {
                Text("Meeting notes saved. Summary email sent.")
                    .font(ReelTypography.caption).textSelection(.enabled)
                if !receipt.pageID.isEmpty, let url = URL(string: receipt.url) { Link("Open Notion notes", destination: url) }
            } else if current?.meeting?.needsContentReview == true {
                Text("Recording and transcript saved. No new notes were sent.").font(ReelTypography.caption)
            } else if let current, current.meeting?.deliveryStatus == nil || current.meeting?.ownerUserID == nil {
                Text("This recording has no automatic notes delivery.").font(ReelTypography.caption)
            } else if current?.meeting?.deliveryStatus == .noSpeech {
                Text("No speech was detected. The recording is saved. No notes were sent.").font(ReelTypography.caption)
            } else if let error = current?.meeting?.deliveryError {
                Text(error).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            } else if current != nil {
                Text("Delivery waits for the transcript and AI notes. Failed delivery retries while \(ReelProduct.current.displayName) is open.").font(ReelTypography.caption)
            }
            if let copy = current?.meeting?.attendeeCopy {
                Text(copy.statusText).font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
            }
            HStack {
                Button("Show local files") { if let current { NSWorkspace.shared.open(model.library.folder(for: current)) } }
                Spacer()
                if let current, current.usesOnDeviceMeetingTranscription {
                    if current.transcriptStatus == .failed || current.transcriptStatus == .none {
                        Button("Retry transcription") { Publisher.shared.transcribeByUser(current) }
                    }
                } else if current?.meeting?.ownerUserID == nil {
                    if let current { Button("Play recording") { NSWorkspace.shared.open(model.library.videoURL(for: current)) } }
                } else if current?.meeting?.needsContentReview == true {
                    Button("Reprocess recording") { if let current { Publisher.shared.transcribeByUser(current) } }
                        .disabled(model.account == nil || current?.transcriptStatus == .pending)
                } else {
                    Button(current?.meeting?.deliveryReceipt == nil ? "Deliver notes / retry" : "Verify delivery again") {
                        if let current { Publisher.shared.deliverMeetingByUser(current) }
                    }.disabled(current?.meeting?.deliveryStatus == nil || current?.meeting?.deliveryStatus == .noSpeech || current?.transcriptStatus != .ready || model.account == nil)
                }
            }
        }.padding(20).frame(width: 700, height: 540)
    }
}

extension MeetingAttendeeCopy {
    var statusText: String {
        switch status {
        case .pending: "Attendee copies are checked after the meeting."
        case .failed: "Attendee delivery is pending. Notetaker will retry."
        case .delivered: "Recording shared with \(deliveredCount ?? 0) verified attendees."
        case .partiallyDelivered: "Recording shared with \(deliveredCount ?? 0) verified attendees. Some could not be verified or granted access."
        case .noVerifiedAttendees: "The recording stayed local because no attendees could be verified."
        case .attendanceUnavailable: "The recording stayed local because attendance data was unavailable."
        case .unsupported: "The recording stayed local because attendance copies are unavailable for this meeting."
        }
    }
}

struct MeetingDeliverySettings: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Meeting notes and recaps").font(ReelTypography.headline)
            Text("After a new meeting, \(ReelProduct.current.displayName) saves notes in Notion and emails the summary to the people on its calendar invitation. Verified Google Meet attendees can also receive a private link to the recording.")
                .font(ReelTypography.caption)
            Text("A manual meeting without a calendar invitation is saved in private Calls and emailed only to your signed-in account. Open Meeting notes in Local Recordings to check delivery or retry. Existing recordings are not automatically emailed by this update.")
                .font(ReelTypography.caption).foregroundStyle(ReelPanelPalette.muted)
        }
    }
}

struct MeetingProcessingDisclosure: View {
    @ObservedObject var model: AppModel
    var manual = false

    var body: some View {
        if manual, ReelProduct.current == .notetaker, model.account == nil {
            Toggle("Transcribe meetings on this Mac", isOn: $model.onDeviceMeetingTranscription)
            Text(model.onDeviceMeetingTranscription
                 ? "New recordings get a private transcript and summary on this Mac."
                 : "Only audio will be saved.")
        } else if ReelProduct.current == .notetaker, model.onDeviceMeetingTranscription {
            Text("Meeting audio, transcript and notes stay on this Mac. Notion notes and email recaps are off for these recordings.")
        } else if ProductOwnership.localOnlyNotetaker || model.account == nil {
            Text("Only audio will be saved. Turn on “Transcribe meetings on this Mac” in Settings for automatic transcripts and summaries.")
        } else if manual {
            Text("Meeting audio is sent to OpenAI for transcription and notes. Notes are saved in private Calls in Notion and the recap goes to your signed-in account.")
        } else {
            Text("Calendar invitees receive a summary, including people who missed the call. Verified Google Meet attendees can also receive a private link to the recording.")
        }
    }
}

@MainActor
enum LocalMeetingTranscript {
    static let audioOnlyMessage = "Audio saved on this Mac. Turn on “Transcribe meetings on this Mac” for automatic notes on future recordings."

    static func text(for recording: Recording, in model: AppModel) -> String {
        if recording.captureState == .recording || recording.captureState == .finalizing {
            return "Transcription starts after the recording is saved."
        }
        switch recording.transcriptStatus {
        case .ready:
            return (try? String(contentsOf: model.library.transcriptTextURL(for: recording), encoding: .utf8))
                ?? "The saved transcript is unavailable."
        case .pending:
            return "Transcribing on this Mac…"
        case .failed:
            return "Transcription failed. Retry transcription from this recording."
        case .none:
            return "No speech was detected."
        }
    }
}
