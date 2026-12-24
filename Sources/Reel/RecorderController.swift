import AppKit
import AVFoundation
import ReelCore
import ScreenCaptureKit

/// Start → (window pick / area select) → countdown (capture warms up meanwhile) → record (with
/// live segment upload) → pause/resume, drawing → stop/cancel/restart → assemble MP4 →
/// transcript + summary + remaining uploads + link.
@MainActor
final class RecorderController {
    /// Held while a recording is captured and saved, so the other Reel app never recovers it.
    private var captureLeases: [String: LibraryStore.CaptureLease] = [:]
    static let shared = RecorderController()
    private var model: AppModel { AppModel.shared }

    let camera = CameraCapture()
    private(set) var bubble: BubbleWindow?
    private var controlBar: ControlBarWindow?
    private var countdown: CountdownWindow?
    private var drawingOverlay: DrawingOverlay?
    private var windowOutline: WindowCaptureOutline?
    private let clickMonitor = ClickMonitor()
    private var session: RecordingSession?
    private var liveUpload: Task<SegmentUploader?, Never>?
    private var pending: Recording?
    private var localSaveTail: Task<Void, Never>?
    private var openMeetingCapture: OpenMeetingCapture?
    private var openMeetingWatch: Task<Void, Never>?
    private var openMeetingAction: Task<Void, Never>?
    private var sourceInterruptedAt: Date?
    private var verifyCalendarCapture: (() -> Bool)?
    var currentRecordingID: String? { pending?.id }

    private(set) var overlays = OverlayStore()
    /// Set by the CLI verification path to observe completion.
    var onFinished: ((Recording?) -> Void)?
    /// CLI: called once recording has begun (for scripted drawing/clicks/crash tests).
    var onRecordingStarted: ((RecordingSession) -> Void)?
    var skipCountdown = false
    /// CLI runs: no modal alerts.
    var headless = false
    /// CLI: preselected area (AppKit global) for area mode.
    var presetArea: CGRect?
    /// Seconds from pressing stop to the local MP4 being saved, per recording id.
    private(set) var stopToSaved: [String: Double] = [:]
    private(set) var stopToReady: [String: Double] = [:]
    private(set) var lastStopAt: Date?

    // MARK: Bubble preview

    var isBubbleVisible: Bool { bubble?.isVisible ?? false }

    func showBubble() {
        guard model.effectiveSettings().cameraEnabled || model.effectiveSettings().mode == .camera else { return }
        Task {
            guard await Permissions.request(.video) else {
                self.alertPermission("Camera", pane: "Privacy_Camera")
                return
            }
            let current = self.model.effectiveSettings()
            guard current.cameraEnabled || current.mode == .camera else { return }
            guard let device = CaptureDevices.defaultCamera(savedID: current.cameraID) else {
                Toast.show("No camera found", isError: true)
                return
            }
            do { try self.camera.start(device: device) } catch {
                Toast.show(error.localizedDescription, isError: true)
                return
            }
            self.applyCameraEffect()
            self.presentBubble(on: self.targetScreen())
        }
    }

    /// Applies Settings ▸ Camera background to the running camera and the bubble.
    func applyCameraEffect() {
        let s = model.effectiveSettings()
        camera.setBackground(s.cameraBackground, imagePath: s.backgroundImagePath)
        if s.cameraBackground == .none {
            camera.onProcessedFrame = nil
            bubble?.showProcessed(nil)
            panelFrameSink?(nil)
        } else {
            camera.onProcessedFrame = { buffer in
                DispatchQueue.main.async {
                    MainActor.assumeIsolated {
                        RecorderController.shared.bubble?.showProcessed(buffer)
                        RecorderController.shared.panelFrameSink?(buffer)
                    }
                }
            }
        }
    }

    private func presentBubble(on screen: NSScreen) {
        if bubble == nil {
            bubble = BubbleWindow(session: camera.session)
            bubble?.onMove = { [weak self] frame in self?.session?.updateBubbleFrame(frame) }
        }
        let previewSettings = model.effectiveSettings()
        let diameter = previewSettings.mode == .camera ? 360 : previewSettings.bubbleSize.diameter
        bubble?.present(diameter: diameter, on: screen)
        session?.updateBubbleFrame(bubble?.frame)
    }

    func hideBubble() {
        bubble?.orderOut(nil)
        bubble?.showProcessed(nil)
        session?.updateBubbleFrame(nil)
        if session == nil { camera.stop() }
    }

    func toggleBubble() { isBubbleVisible ? hideBubble() : showBubble() }

    // MARK: Recorder panel preview

    /// Receives effect-processed camera frames for the recorder panel (nil = show the raw preview).
    var panelFrameSink: ((CVPixelBuffer?) -> Void)?

    /// Starts the camera for the recorder panel's preview without showing the bubble.
    /// Returns the running session, or nil (no permission, no camera, camera off).
    func startPanelPreview() async -> AVCaptureSession? {
        let s = model.effectiveSettings()
        guard s.cameraEnabled || s.mode == .camera else { return nil }
        guard await Permissions.request(.video) else { return nil }
        let current = model.effectiveSettings()
        guard current.cameraEnabled || current.mode == .camera else { return nil }
        guard let device = CaptureDevices.defaultCamera(savedID: s.cameraID) else { return nil }
        do { try camera.start(device: device) } catch { return nil }
        applyCameraEffect()
        return camera.session
    }

    /// Stops the panel's camera unless the bubble or a recording still needs it.
    func stopPanelPreview() {
        panelFrameSink = nil
        if session == nil && !isBubbleVisible { camera.stop() }
    }

    /// The chosen display changed (Settings / menu): the bubble follows it.
    func displayChanged() {
        guard session == nil, isBubbleVisible else { return }
        presentBubble(on: targetScreen())
    }

    // MARK: Start / stop

    func previewWindow(_ window: SCWindow?) {
        guard model.phase == .idle else { return }
        updateWindowOutline(window)
    }

    private func updateWindowOutline(_ window: SCWindow?) {
        guard let window, let owner = window.owningApplication else {
            windowOutline?.stopFollowing()
            windowOutline = nil
            return
        }
        let outline = windowOutline ?? WindowCaptureOutline()
        windowOutline = outline
        outline.follow(windowID: window.windowID, ownerPID: owner.processID)
    }

    func toggle() {
        switch model.phase {
        case .idle: start()
        case .recording, .paused: stop()
        case .countdown: cancel(confirm: false)
        default: break
        }
    }

    // Countdown cancellation can show idle while its asynchronous preparation is
    // still cleaning up. Keep that flow exclusive until it relinquishes ownership.
    private var startFlowActive = false

    struct OpenMeetingCapture {
        let target: ActiveMeeting?
        let calendar: CalendarMeeting?
        let title: String
        let attendees: String
        let settings: ReelSettings
        let accountGeneration: UInt64
        let accountID: String?
        let automaticAttendedStart: Bool
        let attendedAuthorization: (() -> Bool)?
        var resumeRecordingID: String? = nil
        var continuationClaim: MeetingContinuationClaim? = nil
        var attendedInvitation: CalendarMeeting? = nil
        var privateCloudFallback = false

        func usesOnDeviceTranscription(preference: Bool) -> Bool {
            privateCloudFallback || attendedAuthorization != nil || preference
        }
    }

    @discardableResult
    func startInPersonMeeting() -> Bool {
        var settings = MeetingCapturePolicy.settings(from: model.settings)
        settings.audio = .micOnly
        settings.countdownSeconds = 0
        return start(openMeeting: OpenMeetingCapture(
            target: nil, calendar: nil, title: "In-person conversation", attendees: "",
            settings: settings, accountGeneration: model.accountGeneration, accountID: model.account?.userID,
            automaticAttendedStart: false, attendedAuthorization: nil))
    }

    @discardableResult
    func startOpenMeeting(_ target: ActiveMeeting?, calendar: CalendarMeeting?, title: String, attendees: String,
                          automaticAttendedStart: Bool = false, attendedAuthorization: (() -> Bool)? = nil,
                          resumeRecordingID: String? = nil, continuationClaim: MeetingContinuationClaim? = nil,
                          attendedInvitation: CalendarMeeting? = nil, privateCloudFallback: Bool = false) -> Bool {
        if resumeRecordingID != nil || continuationClaim != nil || privateCloudFallback {
            guard target != nil, calendar != nil, continuationClaim != nil else { return false }
        }
        if let calendar {
            guard target?.matches(calendar) == true, calendar.calendarID != "manual", model.account != nil else { return false }
        }
        if let attendedInvitation {
            guard target?.matches(attendedInvitation) == true, model.account != nil else { return false }
        }
        var settings = MeetingCapturePolicy.settings(from: model.settings)
        let includeMic = attendedAuthorization == nil ? model.meetingMicrophoneEnabled : model.detectedCallMicrophoneEnabled
        if !includeMic { settings.audio = .systemOnly }
        if attendedAuthorization != nil { settings.countdownSeconds = 0 }
        let authorizeStart: (() async -> Bool)? = continuationClaim.map { claim in
            return {
                guard await claim.begin() else {
                    Toast.show("Couldn’t claim this meeting. No recording was started.", isError: true)
                    return false
                }
                guard let target, await ActiveMeetingDetector.revalidate(target, requireActiveAtEnd: true) else {
                    Toast.show("Join the original call before taking notes.", isError: true)
                    return false
                }
                return true
            }
        }
        let setupFinished: ((Bool) -> Void)? = continuationClaim.map { claim in
            return { started in
                if !started { Task { await claim.release(reason: .captureFailed) } }
            }
        }
        return start(focusWindowOnStart: attendedAuthorization == nil, authorizeStart: authorizeStart,
                     captureSetupFinished: setupFinished,
                     attendeeCopy: privateCloudFallback ? nil : attendeeCopy(for: attendedInvitation ?? calendar),
                     openMeeting: OpenMeetingCapture(target: target, calendar: calendar,
            title: title, attendees: attendees, settings: settings, accountGeneration: model.accountGeneration,
            accountID: model.account?.userID, automaticAttendedStart: automaticAttendedStart,
            attendedAuthorization: attendedAuthorization, resumeRecordingID: resumeRecordingID,
            continuationClaim: continuationClaim, attendedInvitation: attendedInvitation,
            privateCloudFallback: privateCloudFallback))
    }

    func attendeeCopy(for invitation: CalendarMeeting?) -> MeetingAttendeeCopy? {
        guard !model.onDeviceMeetingTranscription, CloudConfig.default.isConfigured, model.account != nil,
              let invitation, let calendar = invitation.deliveryCalendar else { return nil }
        return MeetingAttendeeCopy(calendar: calendar, retryAt: invitation.end)
    }

    @discardableResult
    func start(window preselected: SCWindow? = nil, area preselectedArea: CGRect? = nil,
               focusWindowOnStart: Bool = true, authorization: (() -> Bool)? = nil,
               authorizeStart: (() async -> Bool)? = nil, captureSetupFinished: ((Bool) -> Void)? = nil,
               attendeeCopy: MeetingAttendeeCopy? = nil,
               openMeeting: OpenMeetingCapture? = nil) -> Bool {
        guard model.phase == .idle, !startFlowActive else {
            model.meetingCalendarOccurrenceID = nil
            model.meetingCalendarReference = nil
            return false
        }
        // Reel Recorder records screen clips and Reel Notetaker records meetings.
        let isMeeting = openMeeting != nil || model.meetingMode
        guard isMeeting ? ProductOwnership.ownsMeetings : ProductOwnership.ownsClips else {
            model.meetingCalendarOccurrenceID = nil
            model.meetingCalendarReference = nil
            model.lastError = isMeeting ? "Meetings are recorded by Notetaker AI." : "Screen recordings are made in Recorder AI."
            return false
        }
        startFlowActive = true
        model.finishedClip = nil
        if !headless { (NSApp.delegate as? AppDelegate)?.dismissFinishedScreenClip() }
        let requestedArea = preselectedArea ?? presetArea
        model.phase = .preparing
        updateWindowOutline(!isMeeting && model.settings.mode == .window ? preselected : nil)
        Task {
            defer { self.startFlowActive = false }
            await self.startFlow(preselected: preselected, requestedArea: requestedArea,
                                 focusWindowOnStart: focusWindowOnStart, authorization: authorization,
                                 authorizeStart: authorizeStart, captureSetupFinished: captureSetupFinished,
                                 attendeeCopy: attendeeCopy, openMeeting: openMeeting, isMeeting: isMeeting)
        }
        return true
    }

    private func startFlow(preselected: SCWindow?, requestedArea: CGRect?,
                           focusWindowOnStart: Bool, authorization: (() -> Bool)?,
                           authorizeStart: (() async -> Bool)?, captureSetupFinished: ((Bool) -> Void)?,
                           attendeeCopy: MeetingAttendeeCopy?, openMeeting: OpenMeetingCapture?, isMeeting: Bool) async {
        var captureStarted = false
        defer { captureSetupFinished?(captureStarted) }
        let s = openMeeting?.settings ?? model.effectiveSettings()
        let captureOwnerUserID = await CloudAuth.shared.current?.userID
        let autoUpload = s.autoUpload && captureOwnerUserID != nil && openMeeting?.privateCloudFallback != true
        let changedCall = "Couldn’t verify the selected call. Return to its browser tab and click Record again."
        let authorizationChanged = "Meeting setup cancelled because authorization changed."
        func authorized() -> Bool {
            guard authorization?() != false else { return false }
            guard let openMeeting else { return true }
            return openMeeting.attendedAuthorization?() != false && model.accountGeneration == openMeeting.accountGeneration &&
                ((openMeeting.calendar == nil && openMeeting.attendedInvitation == nil) || captureOwnerUserID == openMeeting.accountID)
        }
        func bail(_ message: String?) {
            updateWindowOutline(nil)
            if let message { Toast.show(message, isError: true); model.lastError = message }
            model.phase = .idle
            onFinished?(nil)
        }
        if openMeeting != nil, !authorized() { return bail(authorizationChanged) }
        var meeting: MeetingDetails?
        var continuation: Recording?
        let requestedTitle = openMeeting.map { ($0.calendar ?? $0.attendedInvitation)?.title ?? $0.title } ?? model.meetingTitle
        if isMeeting {
            let onDevice = openMeeting?.usesOnDeviceTranscription(preference: model.onDeviceMeetingTranscription)
                ?? model.onDeviceMeetingTranscription
            do {
                if let openMeeting {
                    let attendedInvite = model.onDeviceMeetingTranscription ? nil : openMeeting.attendedInvitation
                    let invitation = openMeeting.calendar ?? attendedInvite
                    var occurrenceID = invitation?.id
                    var reference = invitation?.deliveryCalendar
                    let attendees = invitation.map { calendar in
                        Set(calendar.attendeeEmails + [calendar.organizer].compactMap { $0 }).sorted().joined(separator: ", ")
                    } ?? openMeeting.attendees
                    meeting = try MeetingCapturePolicy.takeMeeting(attendeeText: attendees, ownerUserID: captureOwnerUserID,
                        occurrenceID: &occurrenceID, calendar: &reference, onDeviceTranscription: onDevice && attendedInvite == nil)
                    if attendedInvite != nil { meeting?.localSpeechForCalendarRecap = true }
                } else {
                    meeting = try MeetingCapturePolicy.takeMeeting(attendeeText: model.meetingAttendees, ownerUserID: captureOwnerUserID,
                        occurrenceID: &model.meetingCalendarOccurrenceID, calendar: &model.meetingCalendarReference, onDeviceTranscription: onDevice)
                }
            } catch { return bail(error.localizedDescription) }
            if let captureOwnerUserID, model.account?.userID == captureOwnerUserID, !model.onDeviceMeetingTranscription {
                meeting?.attendeeCopy = attendeeCopy
            }
            if let resumeID = openMeeting?.resumeRecordingID {
                guard let invitation = openMeeting?.calendar,
                      let candidate = MeetingResumePolicy.candidate(in: model.library.load(), for: invitation,
                                                                   owner: captureOwnerUserID, now: Date()),
                      candidate.id == resumeID,
                      openMeeting?.privateCloudFallback != true || candidate.usesOnDeviceMeetingTranscription else {
                    return bail("No single saved note can be continued for this meeting.")
                }
                continuation = candidate
                meeting = candidate.meeting
            } else if let existing = model.existingMeeting(forOccurrence: meeting?.calendarOccurrenceID) {
                model.phase = .idle
                Toast.show("This calendar meeting is already in your Library.")
                onFinished?(existing)
                return
            }
            hideBubble()
        } else { meeting = nil }
        // Ask the API that actually captures. CoreGraphics preflight can disagree with
        // ScreenCaptureKit (or reflect the launching terminal's grant in CLI runs).
        let automaticAttended = openMeeting?.automaticAttendedStart == true
        if automaticAttended && (!Permissions.screenRecording || (s.audio.usesMic && Permissions.status(.audio) != .authorized)) {
            return bail("Recording skipped. Check Notetaker’s recording permissions in Settings.")
        }
        let microphoneOnly = isMeeting && s.audio == .micOnly
        var content: SCShareableContent?
        if s.mode != .camera && !microphoneOnly {
            do { content = try await ScreenCapture.shareableContent() }
            catch {
                let e = error as NSError
                Log.capture.error("Screen content unavailable: \(e.domain, privacy: .public) \(e.code) \(e.localizedDescription, privacy: .public)")
                if e.domain == SCStreamErrorDomain && e.code == SCStreamError.Code.userDeclined.rawValue {
                    if automaticAttended { return bail("Recording skipped. Screen recording permission is required.") }
                    alertPermission("Screen Recording", pane: "Privacy_ScreenCapture",
                                    extra: "If \(ReelProduct.current.displayName) is already on, remove its old entry with the minus button, add it from Applications again, then restart it.", canRestart: true)
                    return bail(nil)
                }
                return bail("Can't read screen content: \(error.localizedDescription)")
            }
        }
        guard authorized() else { return bail(authorizationChanged) }
        let wantsCamera = !isMeeting && (s.mode == .camera || s.cameraEnabled)
        if wantsCamera, !(await Permissions.request(.video)) {
            alertPermission("Camera", pane: "Privacy_Camera")
            return bail(nil)
        }
        if automaticAttended, s.audio.usesMic, Permissions.status(.audio) != .authorized {
            return bail("Recording skipped. Microphone permission is required.")
        }
        if !automaticAttended, s.audio.usesMic, !(await Permissions.request(.audio)) {
            alertPermission("Microphone", pane: "Privacy_Microphone")
            return bail(nil)
        }
        let mic = s.audio.usesMic ? CaptureDevices.defaultMicrophone(savedID: s.microphoneID) : nil
        if s.audio.usesMic && mic == nil {
            return bail("No microphone is available. Connect a microphone or turn it off before recording.")
        }

        // What to capture.
        var display: SCDisplay?
        var window: SCWindow? = preselected
        if let target = openMeeting?.target {
            guard let match = content?.windows.first(where: { window in
                window.windowID == target.windowID && window.owningApplication?.processID == target.browserPID &&
                    window.owningApplication?.bundleIdentifier == target.browser.rawValue
            }) else { return bail(changedCall) }
            window = match
        }
        var area: CGRect?
        var screen = targetScreen()
        if s.mode != .camera && !microphoneOnly {
            switch s.mode {
            case .window where window == nil:
                guard let content else { return bail("No windows available") }
                window = await WindowPicker.pick(from: content)
                guard window != nil else { return bail(nil) }
                if !isMeeting { updateWindowOutline(window) }
            case .area:
                if let requestedArea {
                    guard let sourceScreen = NSScreen.screens.first(where: { $0.frame.intersects(requestedArea) }) else {
                        return bail("The selected area is no longer available. Choose an area again.")
                    }
                    screen = sourceScreen
                    area = requestedArea
                } else {
                    bubble?.orderOut(nil)
                    guard let pick = await AreaSelector.select(previous: s.lastArea?.cg) else {
                        if wantsCamera, bubble != nil { presentBubble(on: screen) }
                        return bail(nil)
                    }
                    screen = pick.screen
                    area = pick.rect
                    model.settings.lastArea = Rect(pick.rect)
                }
            default: break
            }
            if let selected = window {
                do { window = try await ScreenCapture.refreshedWindow(selected) }
                catch { return bail(error.localizedDescription) }
            }
            if let w = window {
                let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
                let rect = VideoGeometry.appKitRect(fromCG: Rect(w.frame), primaryHeight: primaryHeight).cg
                screen = NSScreen.screens.max { $0.frame.intersection(rect).width * $0.frame.intersection(rect).height < $1.frame.intersection(rect).width * $1.frame.intersection(rect).height } ?? screen
            }
            let id = Self.displayID(of: screen)
            display = content?.displays.first { $0.displayID == id } ?? content?.displays.first
        }

        if let target = openMeeting?.target, !(await ActiveMeetingDetector.stillShowsCall(target)) { return bail(changedCall) }
        guard authorized() else { return bail(authorizationChanged) }

        // Camera (bubble or camera-only source), on the recorded display / inside the area.
        if wantsCamera {
            if let device = CaptureDevices.defaultCamera(savedID: s.cameraID) {
                do { try camera.start(device: device) } catch { return bail(error.localizedDescription) }
                applyCameraEffect()
                presentBubble(on: screen)
                if let area, let b = bubble, !area.contains(b.frame) {
                    b.place(VideoGeometry.bubbleInside(area: Rect(area), diameter: s.bubbleSize.diameter).cg)
                }
            } else if s.mode == .camera {
                return bail("No camera found")
            }
        }

        // Library entry + session. The manifest is written now (captureState .recording) so an
        // interrupted recording is found and rebuilt on the next launch.
        var recording: Recording
        if let continuation {
            guard await Publisher.shared.prepareForMeetingContinuation(continuation.id), authorized(),
                  let invitation = openMeeting?.calendar, let owner = captureOwnerUserID,
                  let lease = model.library.beginCapture(continuation.id) else {
                return bail("This note is still being saved or delivered. Try again shortly.")
            }
            guard let current = MeetingResumePolicy.candidate(in: model.library.load(), for: invitation, owner: owner, now: Date()),
                  current.id == continuation.id else { return bail("This meeting can no longer be continued.") }
            let mediaDuration = await PostProcessor.duration(of: model.library.videoURL(for: current))
            guard authorized(), mediaDuration.isFinite, mediaDuration > 0 else {
                return bail("Couldn’t open the original audio for continuation.")
            }
            do {
                recording = try MeetingContinuation.prepare(current, model: model)
                captureLeases[current.id] = lease
            } catch {
                return bail("Couldn’t open the original audio for continuation.")
            }
        } else {
            let now = Date()
            let shareID = ShareLinks.newShareID()
            recording = Recording(shareID: shareID, title: Recording.defaultTitle(for: now), createdAt: now, durationSeconds: 0,
                                      width: 0, height: 0, mode: s.mode, folderName: Recording.folderName(for: now, shareID: shareID),
                                      upload: autoUpload ? .pending : .localOnly, recordingNonce: ShareLinks.newRecordingNonce())
            if let captureOwnerUserID { recording.bindToPublisher(captureOwnerUserID) }
            recording.meeting = meeting
            if meeting != nil {
                let title = Recording.cleanTitle(requestedTitle) ?? openMeeting.flatMap {
                    Recording.cleanTitle($0.target?.title ?? window?.title ?? "")
                }
                recording.title = title ?? MeetingDetails.defaultTitle(for: now)
                recording.titleIsCustom = title != nil
            }
            recording.captureState = .recording
            do {
                try model.insertRecording(recording)
            } catch {
                return bail("Cannot create the recording: \(error.localizedDescription)")
            }
            captureLeases[recording.id] = model.library.beginCapture(recording.id)
        }
        openMeeting?.continuationClaim?.bind(recordingID: recording.id)
        let folder = model.library.folder(for: recording)
        overlays = OverlayStore()
        model.drawing = DrawingState()
        let request = RecordingRequest(mode: s.mode, display: display, window: window, area: area, content: content,
                                       camera: wantsCamera ? camera : nil, microphone: mic, audio: s.audio,
                                       quality: s.quality, fps: s.fps, showsCursor: s.showCursor, showClicks: s.highlightClicks,
                                       requiresFreshWindowContent: openMeeting?.target != nil, audioOnly: isMeeting)
        let segmentsDirectory = recording.meeting?.resumeTake.map {
            MeetingContinuation.segments(for: $0, recording: recording, in: model.library)
        } ?? folder.appendingPathComponent(SegmentLog.directoryName, isDirectory: true)
        let session = RecordingSession(request: request, segmentsDirectory: segmentsDirectory, overlays: overlays)
        session.onProlongedSilence = { [weak self, weak session] in
            Task { @MainActor in
                guard let self, let session, self.session === session, self.model.phase == .recording else { return }
                let message = session.request.audio == .micOnly
                    ? "No sound detected for 45 seconds. Check your microphone."
                    : "No sound detected for 45 seconds. Check your call audio and microphone."
                Toast.show(message, isError: true)
                Notifier.post(title: "Check your recording", body: message, url: nil)
            }
        }
        session.onFatalError = { [weak self, weak session] error in
            Task { @MainActor in
                guard let self, let session, self.session === session,
                      self.model.phase == .recording || self.model.phase == .paused else { return }
                Toast.show("Recording stopped: \(error.localizedDescription)", isError: true)
                let failure = error as NSError
                let permissionRevoked = failure.domain == SCStreamErrorDomain &&
                    failure.code == SCStreamError.Code.userDeclined.rawValue
                self.stop(meetingReason: permissionRevoked ? .permissionRevoked : .captureFailed)
            }
        }
        self.session = session
        session.updateBubbleFrame(isBubbleVisible && s.mode != .camera ? bubble?.frame : nil)

        // Reel must own its recording windows before the capture filter is built, so that
        // ScreenCaptureKit lists the app and excludes all of them.
        controlBar = ControlBarWindow(showsWindow: s.mode == .window && !microphoneOnly)
        if !isMeeting && s.mode != .camera { drawingOverlay = DrawingOverlay(screen: screen, store: overlays) }
        // Countdown while the local capture devices warm up.
        let seconds = skipCountdown ? 0 : s.countdownSeconds
        let prepare = Task { try await session.prepare() }
        var callChangedDuringCountdown = false
        if seconds > 0 {
            let cd = CountdownWindow()
            countdown = cd
            for n in stride(from: seconds, through: 1, by: -1) {
                model.phase = .countdown(n)
                cd.show(number: n, on: screen)
                try? await Task.sleep(for: .seconds(1))
                if model.phase == .idle { break }
                if let target = openMeeting?.target,
                   await ActiveMeetingDetector.observe(target, checkActivity: false) == .tabChanged {
                    callChangedDuringCountdown = true
                    break
                }
                if !authorized() { model.phase = .idle }
                if model.phase == .idle { break }   // cancelled during countdown
            }
            cd.close()
            countdown = nil
        }
        if callChangedDuringCountdown { prepare.cancel() }
        do {
            try await prepare.value
            if let selected = window { window = try await ScreenCapture.refreshedWindow(selected) }
        } catch {
            await abandonPreparation(session, recording: recording)
            return bail(callChangedDuringCountdown ? changedCall : "Couldn't start recording: \(error.localizedDescription)")
        }
        if model.phase != .idle, authorized(), let authorizeStart, !(await authorizeStart()) {
            await abandonPreparation(session, recording: recording)
            return bail(nil)
        }
        if let target = openMeeting?.target, model.phase != .idle {
            let verified = callChangedDuringCountdown ? false : await ActiveMeetingDetector.revalidate(target)
            if !verified {
                await abandonPreparation(session, recording: recording)
                return bail(changedCall)
            }
        }
        guard model.phase != .idle, authorized() else {   // cancelled
            await abandonPreparation(session, recording: recording)
            return bail(!authorized() ? authorizationChanged : nil)
        }
        recording = model.recording(id: recording.id) ?? recording
        if let take = recording.meeting?.resumeTake {
            guard let invitation = openMeeting?.calendar, Date() < invitation.end else {
                await abandonPreparation(session, recording: recording)
                return bail("This calendar occurrence has ended.")
            }
            do {
                recording = try model.library.markMeetingResumeStarted(recording, takeID: take.id, at: Date())
                model.updateRecordingList(recording)
            } catch {
                await abandonPreparation(session, recording: recording)
                return bail("Couldn’t continue the original note.")
            }
        } else {
            recording.width = session.outputSize.width
            recording.height = session.outputSize.height
            recording.captureState = .recording
            model.update(recording)
        }
        pending = recording
        if recording.allowsAutomaticCloudDelivery && autoUpload && s.liveUpload {
            let upload = Publisher.shared.beginLive(recording)
            liveUpload = upload
            session.onSegment = { entry, log in
                Task {
                    if let uploader = await upload.value { await uploader.segmentWritten(entry, log: log) }
                }
            }
        }
        if s.mode == .window, let window {
            let title = window.title?.trimmingCharacters(in: .whitespacesAndNewlines)
            let appName = window.owningApplication?.applicationName
            model.recordingWindowName = title.flatMap { $0.isEmpty ? nil : $0 }
                ?? appName.flatMap { $0.isEmpty ? nil : $0 }
                ?? "selected window"
            if focusWindowOnStart { (NSApp.delegate as? AppDelegate)?.dismissWindowRecordingSetup() }
        }
        session.begin()
        captureStarted = true
        openMeetingCapture = openMeeting
        model.phase = .recording
        if let target = openMeeting?.target { watchOpenMeeting(target, recordingID: recording.id) }
        Sound.play(.start)
        HotKeys.shared.registerRecordingKeys(s)
        if !isMeeting && s.highlightClicks && s.mode != .camera { clickMonitor.start(store: overlays) }
        controlBar?.present(on: screen)
        Log.app.info("Recording started: \(s.mode.rawValue, privacy: .public) \(recording.width)x\(recording.height)")
        onRecordingStarted?(session)
        if focusWindowOnStart, s.mode == .window, let window {
            let recordingID = recording.id
            Task { @MainActor in
                if let target = openMeeting?.target, !(await ActiveMeetingDetector.stillShowsCall(target)) { return }
                let stillRecording = { self.currentRecordingID == recordingID && self.model.phase == .recording }
                let result = await WindowActivation.activate(window, stillRecording: stillRecording)
                guard stillRecording() else { return }
                self.model.recordingWindowFocus = result
            }
        }
    }

    private func abandonPreparation(_ session: RecordingSession, recording: Recording) async {
        teardownUI()
        await session.cancel()
        await camera.stopAndWait()
        self.session = nil
        if recording.meeting?.resumeTake != nil {
            defer { captureLeases[recording.id] = nil }
            do { try MeetingContinuation.cancel(recording, model: model) }
            catch { noteSaveFailure(recording, error: error) }
        } else {
            removeUnpublished(recording)
        }
    }

    enum CallAction { case keepState, pauseAndRecheck, requireManualResume, verifyResume }

    /// Only a temporary failure to read the browser can recover automatically.
    /// A user pause or a different tab must never be treated as a temporary failure.
    nonisolated static func callAction(_ observation: ActiveMeetingDetector.Observation,
                                       recording: Bool, rechecking: Bool) -> CallAction {
        switch observation {
        case .unavailable: return recording ? .pauseAndRecheck : .keepState
        case .samePage: return .keepState
        case .active: return !recording && rechecking ? .verifyResume : .keepState
        case .tabChanged, .ended, .activityUnknown:
            return recording || rechecking ? .requireManualResume : .keepState
        }
    }

    private func watchOpenMeeting(_ target: ActiveMeeting, recordingID: String) {
        openMeetingWatch?.cancel()
        openMeetingWatch = Task { [weak self] in
            var watchdog = MeetingCallWatchdog()
            var nextActivityCheck = ContinuousClock.now.advanced(by: .seconds(2))
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                guard let self, self.currentRecordingID == recordingID else { return }
                if let capture = self.openMeetingCapture {
                    if !ActiveMeetingDetector.accessibilityAvailable ||
                        capture.accountGeneration != self.model.accountGeneration {
                        self.stop(meetingReason: .permissionRevoked)
                        return
                    }
                    if capture.continuationClaim != nil, let end = capture.calendar?.end, Date() >= end {
                        self.stop(meetingReason: .scheduledEnd)
                        return
                    }
                }
                let checkActivity = ContinuousClock.now >= nextActivityCheck
                let observation = await ActiveMeetingDetector.observe(target, checkActivity: checkActivity)
                guard !Task.isCancelled, self.currentRecordingID == recordingID,
                      self.model.phase == .recording || self.model.phase == .paused else { return }
                if checkActivity { nextActivityCheck = .now.advanced(by: .seconds(2)) }
                if observation == .samePage { continue }
                switch Self.callAction(observation, recording: self.model.phase == .recording,
                                       rechecking: self.model.recordingWindowFocus == .recheckingMeeting) {
                case .keepState: break
                case .pauseAndRecheck:
                    self.pauseForUnverifiedSource(recordingID: recordingID, rechecking: true)
                case .requireManualResume:
                    self.pauseForUnverifiedSource(recordingID: recordingID)
                case .verifyResume:
                    let verified = await ActiveMeetingDetector.revalidate(target, requireActiveAtEnd: true)
                    guard !Task.isCancelled, self.currentRecordingID == recordingID,
                          self.model.phase == .paused, self.model.recordingWindowFocus == .recheckingMeeting else { return }
                    guard verified, let capture = self.openMeetingCapture, let session = self.session,
                          capture.accountGeneration == self.model.accountGeneration,
                          capture.attendedAuthorization?() != false, ActiveMeetingDetector.accessibilityAvailable,
                          capture.continuationClaim == nil || (capture.calendar?.end ?? .distantPast) > Date(),
                          self.sourceInterruptedAt != nil, self.persistSourceGap(session) else {
                        self.pauseForUnverifiedSource(recordingID: recordingID)
                        continue
                    }
                    self.model.recordingWindowFocus = nil
                    session.resume()
                    self.model.phase = .recording
                    Sound.play(.start)
                    Toast.show("Original call verified. Recording resumed.")
                }
                let active: Bool? = observation == .active ? true : observation == .ended ? false : nil
                if let reason = watchdog.stopReason(active: active, now: Date()) {
                    Toast.show(reason == .callEnded ? "The call ended. Saving your recording."
                        : "Couldn’t confirm the original call. Saving the recorded audio.")
                    self.stop(meetingReason: reason)
                    return
                }
            }
        }
    }

    func protectCalendarCapture(recordingID: String, verify: @escaping () -> Bool) {
        guard currentRecordingID == recordingID else { return }
        verifyCalendarCapture = verify
    }

    func pauseForUnverifiedSource(recordingID: String, rechecking: Bool = false) {
        guard currentRecordingID == recordingID else { return }
        if model.phase == .recording {
            sourceInterruptedAt = Date()
            session?.pause()
            model.phase = .paused
            Sound.play(.pause)
        } else if model.phase != .paused || model.recordingWindowFocus != .recheckingMeeting { return }
        model.recordingWindowFocus = rechecking ? .recheckingMeeting : .meetingTabChanged
        Toast.show(rechecking ? "Audio paused. Checking the original call before resuming."
                   : "Recording paused. Return to the original call tab, then resume.", isError: true)
    }

    private func withVerifiedOpenMeeting(_ target: ActiveMeeting, failure: String, action: @escaping () -> Void) {
        guard openMeetingAction == nil, let recordingID = currentRecordingID else { return }
        openMeetingAction = Task { [weak self] in
            let verified = await ActiveMeetingDetector.revalidate(target)
            guard let self, !Task.isCancelled, self.currentRecordingID == recordingID else { return }
            self.openMeetingAction = nil
            guard self.model.phase == .recording || self.model.phase == .paused else { return }
            guard verified else { Toast.show(failure, isError: true); return }
            action()
        }
    }

    private func persistSourceGap(_ session: RecordingSession) -> Bool {
        guard let interrupted = sourceInterruptedAt, let recording = pending, recording.isMeeting else { return true }
        let offset = (recording.meeting?.resumeTake == nil ? 0 : recording.durationSeconds) + session.elapsed
        do {
            let updated = try model.library.appendMeetingCaptureGap(recording,
                gap: .init(interruptedAt: interrupted, resumedAt: Date(), mediaOffsetSeconds: offset))
            model.updateRecordingList(updated)
            pending = updated
            sourceInterruptedAt = nil
            return true
        } catch {
            Toast.show("Couldn’t save the recording gap. The audio is still paused.", isError: true)
            return false
        }
    }

    func pauseResume() {
        guard let session else { return }
        if model.phase == .recording {
            session.pause(); model.phase = .paused; Sound.play(.pause)
        } else if model.phase == .paused {
            if let target = openMeetingCapture?.target, let recordingID = currentRecordingID {
                withVerifiedOpenMeeting(target, failure: "Return to the original call tab before resuming.") {
                    guard self.model.phase == .paused, self.persistSourceGap(session) else { return }
                    self.model.recordingWindowFocus = nil
                    session.resume(); self.model.phase = .recording; Sound.play(.start)
                    self.watchOpenMeeting(target, recordingID: recordingID)
                }
            } else {
                if let verifyCalendarCapture, !verifyCalendarCapture() {
                    Toast.show("Return to the original call tab before resuming.", isError: true)
                    return
                }
                guard persistSourceGap(session) else { return }
                model.recordingWindowFocus = nil
                session.resume(); model.phase = .recording; Sound.play(.start)
            }
        }
    }

    var elapsed: Double { session?.elapsed ?? 0 }

    func stop(meetingReason: MeetingStopReason = .userStopped) {
        guard let session, let recording = pending, model.phase == .recording || model.phase == .paused else { return }
        let stoppedAt = Date()
        let audioEndedAt = sourceInterruptedAt ?? stoppedAt
        let continuationClaim = openMeetingCapture?.continuationClaim
        let explicitlyRecordedCalendar = continuationClaim == nil ? openMeetingCapture?.calendar : nil
        lastStopAt = stoppedAt
        let share = beginStoppedClipShare(recording, stoppedAt: stoppedAt)
        if case .publishing(_, .copied) = share {
            Log.app.info("Share link copied \(Date().timeIntervalSince(stoppedAt), format: .fixed(precision: 3)) s after stop")
        }
        let slowStop = beginStoppingUI()
        Sound.play(.stop)
        let upload = liveUpload
        liveUpload = nil
        let finished = onFinished
        let accountGeneration = model.accountGeneration
        let delayedCopyChangeCount = share == .preparing && model.settings.copyLinkOnStop ? NSPasteboard.general.changeCount : nil
        if !recording.isMeeting && !headless { (NSApp.delegate as? AppDelegate)?.showFinishedScreenClip(id: recording.id) }
        let onPlayable: (Recording) -> Void = { [weak self] published in
            self?.shareDidBecomePlayable(published, delayedCopyChangeCount: delayedCopyChangeCount)
        }
        Task {
            let result: RecordingResult
            do {
                result = try await session.stop()
                let continuation = recording.meeting?.resumeTake != nil
                try model.updateCapture(recording, state: .finalizing,
                                        duration: continuation ? recording.durationSeconds : result.log.totalDuration,
                                        meetingStop: recording.isMeeting && !continuation ? meetingReason : nil,
                                        stoppedAt: recording.isMeeting && !continuation ? audioEndedAt : nil)
            } catch {
                noteSaveFailure(recording, error: error)
                await releaseCapture(slowStop)
                captureLeases[recording.id] = nil
                await continuationClaim?.release(reason: .captureFailed)
                if let explicitlyRecordedCalendar {
                    await MeetingJoinCoordinator.shared.reportLocalCaptureEnd(explicitlyRecordedCalendar, owner: recording.meeting?.ownerUserID,
                                                                              reason: .captureFailed, saved: false)
                }
                upload?.cancel()
                Task { await Publisher.shared.cancelLiveStart(for: recording.id) }
                markStopShareFailed(recording.id)
                finished?(nil)
                return
            }
            await releaseCapture(slowStop)
            stopToReady[recording.id] = Date().timeIntervalSince(stoppedAt)
            Log.app.info("Recorder ready \(self.stopToReady[recording.id] ?? 0, format: .fixed(precision: 3)) s after stop")
            await finishRecording(recording, result: result, upload: upload, stoppedAt: stoppedAt,
                                  autoUpload: share.awaitsPlayback, accountGeneration: accountGeneration,
                                  onPlayable: onPlayable, finished: finished, meetingReason: meetingReason, audioEndedAt: audioEndedAt,
                                  explicitlyRecordedCalendar: explicitlyRecordedCalendar, continuationClaim: continuationClaim)
        }
    }

    private func finishRecording(_ recording: Recording, result: RecordingResult, upload: Task<SegmentUploader?, Never>?,
                                 stoppedAt: Date, autoUpload: Bool, accountGeneration: UInt64,
                                 onPlayable: @escaping (Recording) -> Void, finished: ((Recording?) -> Void)?,
                                 meetingReason: MeetingStopReason, audioEndedAt: Date, explicitlyRecordedCalendar: CalendarMeeting?,
                                 continuationClaim: MeetingContinuationClaim?) async {
        defer { captureLeases[recording.id] = nil }
        let liveReady = Task { () -> Bool in
            if (!autoUpload || model.accountGeneration != accountGeneration), let upload {
                upload.cancel()
                await Publisher.shared.cancelLiveStart(for: recording.id)
                if var clip = model.recording(id: recording.id), clip.upload == .uploading {
                    // Some objects may already exist. Preserve the ability to delete or retry them.
                    clip.upload = .failed("Automatic sharing stopped.")
                    model.update(clip)
                }
                return false
            }
            guard let uploader = await upload?.value, let latest = model.recording(id: recording.id) else {
                Publisher.shared.clearFinishedLiveStart(for: recording.id)
                return false
            }
            guard model.accountGeneration == accountGeneration, !latest.access.isExpired() else {
                await Publisher.shared.cancelLiveStart(for: recording.id)
                return false
            }
            return await Publisher.shared.finishLive(latest, uploader: uploader, log: result.log,
                                                     stoppedAt: stoppedAt, onPlayable: onPlayable).value
        }
        let saved: Recording
        do {
            if recording.meeting?.resumeTake != nil {
                try await MeetingContinuation.finish(recording, log: result.log, stop: meetingReason, stoppedAt: audioEndedAt, model: model)
            } else {
                try await finalizeLocal(recording, log: result.log, segments: result.segmentsDirectory)
            }
            stopToSaved[recording.id] = Date().timeIntervalSince(stoppedAt)
            guard let current = model.recording(id: recording.id) else {
                await continuationClaim?.release(reason: .captureFailed)
                finished?(nil)
                return
            }
            saved = current
        } catch {
            noteSaveFailure(recording, error: error)
            await continuationClaim?.release(reason: .captureFailed)
            if let explicitlyRecordedCalendar {
                await MeetingJoinCoordinator.shared.reportLocalCaptureEnd(explicitlyRecordedCalendar, owner: recording.meeting?.ownerUserID,
                                                                          reason: .captureFailed, saved: false)
            }
            finished?(nil)
            if !(await liveReady.value) { markStopShareFailed(recording.id) }
            return
        }
        captureLeases[recording.id] = nil
        if !headless, model.accountGeneration == accountGeneration,
           let notice = Self.meetingSaveNotice(saved, reason: meetingReason) {
            Toast.show(notice, isError: meetingReason.isInterruption)
        }
        if let continuationClaim { await continuationClaim.release(reason: meetingReason) }
        if let explicitlyRecordedCalendar {
            Task { await MeetingJoinCoordinator.shared.reportLocalCaptureEnd(explicitlyRecordedCalendar, owner: saved.meeting?.ownerUserID,
                                                                            reason: meetingReason, saved: true) }
        }
        if saved.isMeeting {
            Task { _ = await MeetingPortalIndex.publish(saved) }
            if let owner = saved.meeting?.ownerUserID { Publisher.shared.deliverAttendeeCopy(saved, owner: owner) }
        }
        let transcription = Publisher.shared.transcribe(saved)
        if autoUpload {
            let liveIsReady = await liveReady.value
            if model.accountGeneration == accountGeneration,
               let current = model.recording(id: saved.id), !current.access.isExpired() {
                await Publisher.shared.publish(current, copyLink: false, onPlayable: liveIsReady ? nil : onPlayable).value
                // A manual upload from the library may already own the shared publish task.
                if let published = model.recording(id: saved.id), published.hasReadyShareLink() { onPlayable(published) }
            }
            markStopShareFailed(saved.id)
        } else if !saved.isMeeting {
            Notifier.post(title: "Recording saved", body: saved.title, url: nil)
        }
        await transcription.value
        finished?(model.recording(id: recording.id))
    }

    nonisolated static func meetingSaveNotice(_ saved: Recording, reason: MeetingStopReason) -> String? {
        guard saved.isMeeting, saved.captureState == .complete, saved.discardRequested != true,
              saved.durationSeconds.isFinite, saved.durationSeconds > 0 else { return nil }
        let duration = Transcript.timestamp(saved.durationSeconds)
        if reason.isInterruption { return "\(reason.label)\nSaved \(duration) of audio." }
        return "Recording saved · \(duration)\nNice work getting that down."
    }

    /// Runs on the Stop action before the task that drains and finalizes media.
    func beginStoppedClipShare(_ recording: Recording, stoppedAt: Date, pasteboard: NSPasteboard = .general,
                               config: CloudConfig = .default) -> AppModel.FinishedClipState.Sharing {
        guard !recording.isMeeting else { return .local }
        let sharing = model.recording(id: recording.id).map {
            Publisher.shared.prepareStoppedClipShare($0, stoppedAt: stoppedAt, pasteboard: pasteboard, config: config)
        } ?? .local
        model.finishedClip = .init(id: recording.id, accountGeneration: model.accountGeneration, sharing: sharing)
        return sharing
    }

    func shareDidBecomePlayable(_ published: Recording, delayedCopyChangeCount: Int?, pasteboard: NSPasteboard = .general) {
        guard var finishedClip = model.finishedClip, finishedClip.id == published.id,
              finishedClip.accountGeneration == model.accountGeneration, let owner = model.account?.userID,
              let current = model.recording(id: published.id), current.matchesPublisher(owner),
              current.shareID == published.shareID, current.access == published.access,
              current.hasReadyShareLink(confirmedReadyMetadata: true) else { return }
        switch finishedClip.sharing {
        case .publishing(let url, let clipboard):
            // Playback becoming ready must never overwrite a later clipboard write.
            finishedClip.sharing = .ready(url, clipboard)
        case .preparing:
            // A protected clip can be shared once the password prompt is available.
            var clipboard = AppModel.FinishedClipState.Clipboard.unchanged
            if model.settings.autoUpload, model.settings.copyLinkOnStop,
               pasteboard.changeCount == delayedCopyChangeCount {
                clipboard = Publisher.shared.copyLinkToClipboard(current, pasteboard: pasteboard, announce: false) ? .copied : .failed
            }
            finishedClip.sharing = .ready(current.shareURL(), clipboard)
        default:
            return
        }
        model.finishedClip = finishedClip
    }

    func markStopShareFailed(_ id: String) {
        guard model.finishedClip?.id == id, model.finishedClip?.sharing.awaitsPlayback == true else { return }
        model.finishedClip?.sharing = .shareFailed
    }

    /// Segments → video.mp4, duration, thumbnail; marks the capture complete.
    func finalizeLocal(_ recording: Recording, log: SegmentLog, segments: URL, recovered: Bool = false) async throws {
        let previous = localSaveTail
        let video = model.library.videoURL(for: recording)
        let thumbnail = model.library.thumbnailURL(for: recording)
        let save = Task.detached(priority: .utility) {
            await previous?.value
            try await PostProcessor.assemble(segments: segments, log: log, output: video)
            let duration = await PostProcessor.duration(of: video)
            guard duration.isFinite, duration > 0 else { throw CocoaError(.fileReadCorruptFile) }
            let hasThumbnail = recording.meeting?.audioOnly == true ? false : await PostProcessor.makeThumbnail(video: video, to: thumbnail)
            return (duration, hasThumbnail)
        }
        localSaveTail = Task { _ = try? await save.value }
        let (duration, hasThumbnail) = try await save.value
        try model.updateCapture(recording, state: recovered ? .recovered : .complete,
                                duration: duration, hasThumbnail: hasThumbnail)
        model.captureSaveErrors.removeValue(forKey: recording.id)
        Log.app.info("Saved clip (\(duration)s)")
    }

    func cancel(confirm: Bool = true) {
        if case .countdown = model.phase {
            model.phase = .idle   // startFlow notices and cleans up
            countdown?.close()
            updateWindowOutline(nil)
            hideBubbleIfIdle()
            return
        }
        guard let session, let recording = pending, model.phase == .recording || model.phase == .paused else { return }
        if confirm && elapsed > 3 && !headless {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            let continuation = recording.meeting?.resumeTake != nil
            alert.messageText = continuation ? "Discard this continuation?" : "Discard this recording?"
            alert.informativeText = continuation ? "The original meeting audio is kept."
                : "The \(Transcript.timestamp(elapsed)) you've recorded will be deleted."
            alert.addButton(withTitle: "Discard")
            alert.addButton(withTitle: "Keep Recording")
            alert.alertStyle = .warning
            guard alert.runModal() == .alertFirstButtonReturn else { return }
        }
        if recording.meeting?.resumeTake != nil {
            let continuationClaim = openMeetingCapture?.continuationClaim
            let finishing = beginStoppingUI()
            Task {
                await session.cancel()
                await releaseCapture(finishing)
                defer { captureLeases[recording.id] = nil }
                do { try MeetingContinuation.cancel(recording, model: model) }
                catch { noteSaveFailure(recording, error: error) }
                await continuationClaim?.release(reason: .userStopped)
            }
        } else {
            stopDiscarding(session, recording: recording, restart: false)
        }
    }

    private func removeUnpublished(_ recording: Recording) {
        captureLeases[recording.id] = nil
        do { try model.library.delete(recording, recoverable: false) }
        catch { model.lastError = error.localizedDescription }
        model.reloadLibrary()
    }

    func restart() {
        guard let session, let recording = pending, model.phase == .recording || model.phase == .paused else { return }
        guard openMeetingCapture?.continuationClaim == nil else {
            Toast.show("Stop or discard this continuation before starting another.", isError: true)
            return
        }
        if let attempt = openMeetingCapture {
            guard model.accountGeneration == attempt.accountGeneration else {
                Toast.show("The account changed. Stop this recording and start again.", isError: true)
                return
            }
            if let target = attempt.target {
                withVerifiedOpenMeeting(target, failure: "Return to the original call tab before restarting.") {
                    guard self.model.accountGeneration == attempt.accountGeneration else {
                        Toast.show("The account changed. Stop this recording and start again.", isError: true)
                        return
                    }
                    self.stopDiscarding(session, recording: recording, restart: true)
                }
                return
            }
        }
        stopDiscarding(session, recording: recording, restart: true)
    }

    private func stopDiscarding(_ session: RecordingSession, recording: Recording, restart: Bool) {
        do { try model.requestDiscard(recording) }
        catch {
            if !headless { Toast.show("Couldn't discard this take: \(error.localizedDescription)", isError: true) }
            model.lastError = error.localizedDescription
            return
        }
        let openMeeting = openMeetingCapture
        let slowStop = beginStoppingUI(keepBubble: restart)
        let upload = liveUpload
        upload?.cancel()
        liveUpload = nil
        let finished = onFinished
        Task {
            await session.cancel()
            await releaseCapture(slowStop)
            if restart {
                start(window: session.request.window, area: session.request.area, openMeeting: openMeeting)
            } else {
                Toast.show("Recording discarded")
            }
            await Publisher.shared.cancelLiveStart(for: recording.id)
            let latest = model.recording(id: recording.id) ?? recording
            if latest.upload.mayHaveRemote { await Publisher.shared.delete(latest) }
            else { removeUnpublished(latest) }
            if !restart {
                await openMeeting?.continuationClaim?.release(reason: .userStopped)
                finished?(nil)
            }
        }
    }

    private func beginStoppingUI(keepBubble: Bool = false) -> Task<Void, Never> {
        model.phase = .finishing
        teardownUI(keepBubble: keepBubble)
        return Task {
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            model.captureStopSlow = true
            if !headless { Toast.show("Still stopping capture. If it stays stuck, reopen \(ReelProduct.current.displayName) to recover the clip.") }
        }
    }

    private func releaseCapture(_ slowStop: Task<Void, Never>) async {
        await camera.stopAndWait()
        slowStop.cancel()
        model.captureStopSlow = false
        session = nil
        pending = nil
        model.phase = .idle
    }

    private func noteSaveFailure(_ recording: Recording, error: Error) {
        guard model.recording(id: recording.id) != nil else { return }
        model.captureSaveErrors[recording.id] = error.localizedDescription
        if model.phase == .idle { model.lastError = error.localizedDescription }
        if !headless { Toast.show("Couldn't save this clip: \(error.localizedDescription)", isError: true) }
    }

    private func teardownUI(keepBubble: Bool = false) {
        openMeetingWatch?.cancel()
        openMeetingWatch = nil
        openMeetingAction?.cancel()
        openMeetingAction = nil
        openMeetingCapture = nil
        sourceInterruptedAt = nil
        verifyCalendarCapture = nil
        controlBar?.close()
        controlBar = nil
        updateWindowOutline(nil)
        model.recordingWindowName = nil
        model.recordingWindowFocus = nil
        clickMonitor.stop()
        overlays.updateDrawing { $0.setActive(false) }
        model.drawing = overlays.drawingState
        drawingOverlay?.close()
        drawingOverlay = nil
        HotKeys.shared.unregisterRecordingKeys()
        if !keepBubble { hideBubble() }
    }

    private func hideBubbleIfIdle() { if session == nil { hideBubble() } }

    // MARK: Drawing

    func toggleDrawing() {
        guard session != nil, model.settings.mode != .camera else { return }
        updateDrawing { $0.toggle() }
    }
    func setDrawTool(_ t: DrawTool) { updateDrawing { $0.tool = t; if !$0.isActive { $0.setActive(true) } } }
    func setDrawColor(_ c: DrawColor) { updateDrawing { $0.color = c } }
    func undoDrawing() { updateDrawing { $0.undo() } }
    func clearDrawing() { updateDrawing { $0.clear() } }

    func updateDrawing(_ change: (inout DrawingState) -> Void) {
        overlays.updateDrawing(change)
        model.drawing = overlays.drawingState
        drawingOverlay?.refresh()
        controlBar?.setExpanded(model.drawing.isActive)
    }

    /// For verification: whether the drawing overlay currently lets clicks through.
    var drawingOverlayIgnoresMouse: Bool? { drawingOverlay?.ignoresMouseEvents }

    // MARK: Displays

    /// Display to record: saved choice, else the screen with the mouse pointer (Loom-style).
    func targetScreen() -> NSScreen {
        if let id = model.settings.displayID, let s = NSScreen.screens.first(where: { Self.displayID(of: $0) == id }) {
            return s
        }
        let mouse = NSEvent.mouseLocation
        return NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main ?? NSScreen.screens[0]
    }

    static func displayID(of screen: NSScreen) -> UInt32? {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }

    private func alertPermission(_ name: String, pane: String, extra: String = "", canRestart: Bool = false) {
        if headless {
            model.lastError = "\(name) permission not granted for \(ReelProduct.current.displayName) (System Settings ▸ Privacy & Security ▸ \(name))"
            return
        }
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "\(ReelProduct.current.displayName) needs \(name) access"
        alert.informativeText = "Turn on \(ReelProduct.current.displayName) in System Settings ▸ Privacy & Security ▸ \(name). \(extra)"
        alert.addButton(withTitle: "Open System Settings")
        if canRestart { alert.addButton(withTitle: "Restart \(ReelProduct.current.displayName)") }
        alert.addButton(withTitle: "Cancel")
        let response = alert.runModal()
        if response == .alertFirstButtonReturn { Permissions.openSettings(pane) }
        else if canRestart && response == .alertSecondButtonReturn { AppDelegate.relaunch() }
    }
}
