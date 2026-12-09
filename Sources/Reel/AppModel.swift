import AppKit
import Combine
import ReelCore

@MainActor
final class AppModel: ObservableObject {
    static let shared = AppModel()
    @Published var showsWorkspaceCalendarSettings = false

    enum Phase: Equatable {
        case idle
        case preparing
        case countdown(Int)
        case recording
        case paused
        case finishing
    }

    struct FinishedClipState {
        enum Clipboard: Equatable {
            case unchanged, copied, failed
        }

        enum Sharing: Equatable {
            case local, preparing, shareFailed
            case publishing(URL, Clipboard)
            case ready(URL, Clipboard)

            var awaitsPlayback: Bool {
                switch self {
                case .preparing, .publishing: true
                default: false
                }
            }

            var url: URL? {
                switch self {
                case .publishing(let url, _), .ready(let url, _): url
                default: nil
                }
            }
        }

        let id: String
        let accountGeneration: UInt64
        var sharing: Sharing
    }

    private let settingsStore = SettingsStore()
    private var activeSignIn: UUID?
    private var accountRestore: Task<Void, Never>?
    let library: LibraryStore

    @Published var settings: ReelSettings { didSet { if persistSettings && settings != oldValue { settingsStore.save(settings) } } }
    @Published var onDeviceMeetingTranscription = OrganizationState.onDeviceMeetingTranscription(for: .current) {
        didSet {
            if persistSettings && oldValue != onDeviceMeetingTranscription {
                OrganizationState.setOnDeviceMeetingTranscription(onDeviceMeetingTranscription, for: .current)
            }
        }
    }
    @Published var detectAttendedCalls = AttendedMeetingPreferences.enabled(AttendedMeetingPreferences.detectionKey) {
        didSet { if persistSettings { UserDefaults.standard.set(detectAttendedCalls, forKey: AttendedMeetingPreferences.detectionKey) } }
    }
    @Published var autoStartAttendedCalls = AttendedMeetingPreferences.enabled(AttendedMeetingPreferences.autoStartKey) {
        didSet { if persistSettings { UserDefaults.standard.set(autoStartAttendedCalls, forKey: AttendedMeetingPreferences.autoStartKey) } }
    }
    @Published var detectedCallMicrophoneEnabled = AttendedMeetingPreferences.enabled("meetings.detectedCallMicrophone") {
        didSet { if persistSettings { UserDefaults.standard.set(detectedCallMicrophoneEnabled, forKey: "meetings.detectedCallMicrophone") } }
    }
    /// Off for CLI verification runs so test overrides don't change the user's settings.
    var persistSettings = true
    @Published var recordings: [Recording] = []
    @Published var account: CloudSession? {
        didSet {
            if oldValue?.userID != account?.userID {
                accountGeneration &+= 1
                if oldValue != nil { Publisher.shared.cancelMeetingProcessing() }
            }
        }
    }
    private(set) var accountGeneration: UInt64 = 0
    @Published var phase: Phase = .idle
    @Published var recordingWindowName: String?
    @Published var recordingWindowFocus: WindowActivation.Result?
    @Published var uploadProgress: [String: Double] = [:]
    @Published var captureSaveErrors: [String: String] = [:]
    @Published var finishedClip: FinishedClipState?
    @Published var captureStopSlow = false
    @Published var meetingMode = false
    @Published var meetingTitle = ""
    @Published var meetingAttendees = ""
    @Published var meetingMicrophoneEnabled = true
    @Published var meetingCalendarOccurrenceID: String?
    @Published var meetingCalendarReference: MeetingCalendarReference?
    @Published var lastError: String?
    /// Mirror of the recording's drawing state for the control bar (the source of truth is the
    /// session's OverlayStore).
    @Published var drawing = DrawingState()
    /// Recordings rebuilt at launch after an interruption.
    @Published var recoveredCount = 0

    init() {
        settings = settingsStore.load()
        library = LibraryStore(root: LibraryStore.defaultRoot)
        try? FileManager.default.createDirectory(at: library.root, withIntermediateDirectories: true)
        reloadLibrary()
        accountRestore = Task { self.account = await CloudAuth.shared.current }
        Task {
            await waitForInitialAccount()
            if self.account != nil {
                await Publisher.shared.syncCloudLibrary()
            }
            Publisher.shared.resumeMeetingProcessing()
        }
    }

    func waitForInitialAccount() async { await accountRestore?.value }

    var isBusy: Bool { phase != .idle }

    var recordingWindowLabel: String? {
        guard let recordingWindowName else { return nil }
        switch phase {
        case .recording: return "Recording \(recordingWindowName)"
        case .paused: return "Paused \(recordingWindowName)"
        default: return nil
        }
    }

    func effectiveSettings() -> ReelSettings {
        guard meetingMode else { return settings }
        var result = MeetingCapturePolicy.settings(from: settings)
        if !meetingMicrophoneEnabled { result.audio = .systemOnly }
        return result
    }

    func existingMeeting(forOccurrence id: String?) -> Recording? {
        MeetingCapturePolicy.existingOccurrence(in: recordings, id: id)
    }

    func reloadLibrary() { recordings = library.load() }

    func update(_ r: Recording) {
        do { try saveRecording(r) } catch {
            Log.app.error("Save recording failed: \(error.localizedDescription, privacy: .public)")
            lastError = error.localizedDescription
            reloadLibrary()
        }
    }

    func insertRecording(_ r: Recording) throws {
        updateRecordingList(try library.insert(r))
    }

    func saveRecording(_ r: Recording) throws {
        updateRecordingList(try library.save(r))
    }

    @discardableResult
    func updateCapture(_ r: Recording, state: CaptureState, duration: Double, hasThumbnail: Bool? = nil,
                       meetingStop: MeetingStopReason? = nil, stoppedAt: Date? = nil) throws -> Recording {
        let updated = try library.updateCapture(r, state: state, duration: duration, hasThumbnail: hasThumbnail,
                                                meetingStop: meetingStop, stoppedAt: stoppedAt)
        updateRecordingList(updated)
        return updated
    }

    func requestDiscard(_ recording: Recording) throws {
        updateRecordingList(try library.requestDiscard(recording))
    }

    /// Bind the current manifest, including the persisted meeting owner, before any share write.
    func bindForPublication(_ r: Recording, ownerUID: String, meetingConsentUID: String?) throws -> Recording {
        let bound = try library.bindForPublication(r, ownerUID: ownerUID, meetingConsentUID: meetingConsentUID)
        updateRecordingList(bound)
        return bound
    }

    func updateRecordingList(_ r: Recording) {
        if let i = recordings.firstIndex(where: { $0.id == r.id }) { recordings[i] = r } else { recordings.insert(r, at: 0) }
    }

    func recording(id: String) -> Recording? { recordings.first { $0.id == id } }

    @discardableResult
    func signIn(useWorkspace: Bool = true) async -> Bool {
        guard activeSignIn == nil else { return false }
        let attempt = UUID()
        activeSignIn = attempt
        defer { if activeSignIn == attempt { activeSignIn = nil } }
        lastError = nil
        do {
            let anchor = NSApp.keyWindow ?? NSApp.windows.first { $0.isVisible } ?? NSWindow()
            NSApp.activate(ignoringOtherApps: true)
            let credential = try await GoogleLogin().signIn(presenting: anchor, useWorkspace: useWorkspace)
            guard activeSignIn == attempt else { return false }
            let session = try await CloudAuth.shared.signInWithGoogle(idToken: credential.token, expectedUID: credential.expectedFirebaseUID)
            guard activeSignIn == attempt else { return false }
            account = session
            await Publisher.shared.syncCloudLibrary()
            Publisher.shared.resumeMeetingProcessing()
            Toast.show("Signed in as \(account?.email ?? "")")
            return true
        } catch is CancellationError {
            return false
        } catch {
            lastError = error.localizedDescription
            Toast.show(error.localizedDescription, isError: true)
            return false
        }
    }

    func signOut() async {
        activeSignIn = nil
        account = nil
        await CloudAuth.shared.signOut()
    }
}
