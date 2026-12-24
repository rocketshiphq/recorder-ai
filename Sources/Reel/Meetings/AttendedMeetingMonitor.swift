import AppKit
import AVFoundation
import Combine
import ReelCore

/// These are device preferences in the Notetaker app's own defaults domain.
/// Legacy countdown preferences never authorize recording an attended call.
enum AttendedMeetingPreferences {
    static let detectionKey = "meetings.detectAttendedCalls"
    static let autoStartKey = "meetings.autoStartAttendedCalls"

    static func enabled(_ key: String, in defaults: UserDefaults = .standard) -> Bool {
        key == detectionKey && ((defaults.object(forKey: key) as? Bool) ?? true)
    }
}

/// A countdown accumulates only time for which we actually displayed the offer.
/// Slow or interrupted polling must never jump from a fresh notice to recording.
struct AttendedMeetingCountdown {
    static let duration = 5
    private(set) var remaining = duration
    private var lastTick: TimeInterval

    init(now: TimeInterval) { lastTick = now }

    mutating func tick(now: TimeInterval) -> Int {
        let elapsed = now - lastTick
        if elapsed > 2.5 || elapsed < 0 {
            self = Self(now: now)
        } else if elapsed >= 1 {
            remaining = max(0, remaining - 1)
            lastTick = now
        }
        return remaining
    }
}

@MainActor
protocol AttendedMeetingPresenting: AnyObject {
    var isVisible: Bool { get }
    func show(title: String, secondsRemaining: Int?, callWindowID: CGWindowID?, allowsAutoStartOptIn: Bool, sharesRecording: Bool)
    func update(secondsRemaining: Int)
    func dismiss()
}

extension AttendedMeetingPrompt: AttendedMeetingPresenting {}

@MainActor
final class AttendedMeetingMonitor {
    struct Environment {
        let preferences: () -> (detect: Bool, autoStart: Bool)
        let enableAutoStart: () -> Void
        let accountGeneration: () -> UInt64
        let isIdle: () -> Bool
        let canUseSession: () -> Bool
        let hasAutomaticPermissions: () -> Bool
        let discover: () async -> [ActiveMeeting]
        let observe: (ActiveMeeting) async -> ActiveMeetingDetector.Observation
        let revalidate: (ActiveMeeting) async -> Bool
        let makePrompt: (@escaping () -> Void, @escaping () -> Void, @escaping () -> Void) -> any AttendedMeetingPresenting
        let record: (ActiveMeeting, Bool, @escaping () -> Bool, CalendarMeeting?) -> Void
        let now: () -> TimeInterval
        var sharedInvitation: (ActiveMeeting) -> CalendarMeeting? = { _ in nil }
    }

    private struct Offer {
        let call: ActiveMeeting
        let automatic: Bool
        var clock: AttendedMeetingCountdown?
        let sharedInvitation: CalendarMeeting?
    }

    private struct Suppression {
        let call: ActiveMeeting
        let since: TimeInterval
    }

    private let environment: Environment
    private let model: AppModel?
    private var scan: Task<Void, Never>?
    private var countdownTask: Task<Void, Never>?
    private var offered: Offer?
    private var generation = UUID()
    private var suppressed: [AttendedMeetingID: Suppression] = [:]
    private var subscriptions = Set<AnyCancellable>()
    private var sleeping = false
    private var screenLocked = false

    private lazy var prompt = environment.makePrompt(
        { [weak self] in self?.beginManualAcceptance() },
        { [weak self] in self?.cancelOffer(suppressCall: true) },
        { [weak self] in self?.enableAutoStart() }
    )

    init(environment: Environment, model: AppModel? = nil) {
        self.environment = environment
        self.model = model
    }

    convenience init(model: AppModel, canOffer: @escaping () -> Bool) {
        var lastTeamsCheck = Date.distantPast
        self.init(environment: Environment(
            preferences: { (model.detectAttendedCalls, false) },
            enableAutoStart: {},
            accountGeneration: { model.accountGeneration },
            isIdle: { model.phase == .idle },
            canUseSession: {
                guard canOffer(), ActiveMeetingDetector.accessibilityAvailable, !NSScreen.screens.isEmpty,
                      let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
                return session[kCGSessionOnConsoleKey as String] as? Bool == true &&
                    session["CGSSessionScreenIsLocked"] as? Bool != true
            },
            hasAutomaticPermissions: {
                Permissions.screenRecording && (!model.detectedCallMicrophoneEnabled || Permissions.status(.audio) == .authorized)
            },
            discover: {
                let calls = await ActiveMeetingDetector.currentAttendedMeetings()
                let coordinator = MeetingJoinCoordinator.shared
                // Only check the cloud feed while an attended call is present; do not depend
                // on the calendar window being open or reminder scheduling being enabled.
                let now = Date()
                let hasTeamsMeeting = coordinator.visibleCloudMeetings.contains {
                    $0.platform == .teams && $0.start <= now && now < $0.end
                }
                let checkTeams = model.account != nil && (hasTeamsMeeting ||
                    (calls.isEmpty && now.timeIntervalSince(lastTeamsCheck) >= 10))
                if checkTeams { lastTeamsCheck = now }
                let teamsCalls = checkTeams ? await ActiveMeetingDetector.currentAttendedTeamsMeetings() : []
                let attended = calls + teamsCalls
                if attended.count == 1, let call = attended.first, let owner = model.account?.userID, !model.isBusy,
                   !coordinator.busy, model.detectAttendedCalls {
                    let accountGeneration = model.accountGeneration
                    await coordinator.refreshAttendedStatusIfNeeded()
                    guard model.accountGeneration == accountGeneration, model.account?.userID == owner,
                          !model.isBusy, !coordinator.busy, model.detectAttendedCalls else { return [] }
                    let meetings = coordinator.visibleCloudMeetings.filter {
                        call.matches($0.calendarInvitation) && $0.start <= Date() && Date() < $0.end
                    }
                    if meetings.count == 1, let meeting = meetings.first, meeting.captureNotice(at: Date()) != nil,
                       await ActiveMeetingDetector.revalidate(call, requireActiveAtEnd: true),
                       model.accountGeneration == accountGeneration, model.account?.userID == owner,
                       !model.isBusy, !coordinator.busy, model.detectAttendedCalls {
                        await Notifier.shared.offerCloudStatus(for: meeting, owner: owner)
                    }
                }
                // A scheduled bot may still be requesting entry. Do not offer a second recorder
                // while it is pending, even before a worker confirms room ownership.
                return calls.filter { call in
                    !coordinator.blocksAttendedRoom(call) && !coordinator.visibleCloudMeetings.contains {
                        $0.start <= Date().addingTimeInterval(300) && $0.end > Date() && call.matches($0.calendarInvitation)
                    }
                }
            },
            observe: { await ActiveMeetingDetector.observe($0, checkActivity: true) },
            revalidate: {
                guard await MeetingJoinCoordinator.shared.confirmAttendedRoom($0) else { return false }
                return await ActiveMeetingDetector.revalidateAttended($0)
            },
            makePrompt: { AttendedMeetingPrompt(onRecord: $0, onSkip: $1, onAlwaysRecord: $2) },
            record: { call, automatic, permitted, copy in
                RecorderController.shared.startOpenMeeting(call, calendar: nil, title: call.title, attendees: "",
                                                           automaticAttendedStart: automatic,
                                                           attendedAuthorization: permitted, attendedInvitation: copy)
            },
            now: { ProcessInfo.processInfo.systemUptime },
            sharedInvitation: { call in
                guard !model.onDeviceMeetingTranscription, CloudConfig.default.isConfigured else { return nil }
                return MeetingJoinCoordinator.shared.attendedDeliveryInvitation(for: call)
            }
        ), model: model)
    }

    func start() {
        guard let model, scan == nil else { return }
        let workspace = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification,
                     NSWorkspace.sessionDidResignActiveNotification] {
            workspace.publisher(for: name).receive(on: DispatchQueue.main).sink { [weak self] _ in
                self?.sleeping = true
                self?.cancelOffer()
            }.store(in: &subscriptions)
        }
        for name in [NSWorkspace.didWakeNotification, NSWorkspace.screensDidWakeNotification,
                     NSWorkspace.sessionDidBecomeActiveNotification] {
            workspace.publisher(for: name).receive(on: DispatchQueue.main).sink { [weak self] _ in self?.sleeping = false }
                .store(in: &subscriptions)
        }
        for (name, locked) in [("com.apple.screenIsLocked", true), ("com.apple.screenIsUnlocked", false)] {
            DistributedNotificationCenter.default().publisher(for: Notification.Name(name))
                .receive(on: DispatchQueue.main).sink { [weak self] _ in
                    self?.screenLocked = locked
                    self?.cancelOffer()
                }.store(in: &subscriptions)
        }
        model.$detectAttendedCalls.combineLatest(model.$autoStartAttendedCalls, model.$detectedCallMicrophoneEnabled).dropFirst()
            .sink { [weak self] _ in self?.cancelOffer() }.store(in: &subscriptions)
        model.$phase.filter { $0 != .idle }.sink { [weak self] _ in self?.recordingStateChanged() }
            .store(in: &subscriptions)
        scan = Task { [weak self] in
            while !Task.isCancelled {
                await self?.poll()
                do { try await Task.sleep(for: .seconds(2)) } catch { return }
            }
        }
    }

    private var canUseSession: Bool {
        !sleeping && !screenLocked && environment.canUseSession()
    }

    private var available: Bool {
        environment.preferences().detect && canUseSession && environment.isIdle()
    }

    func poll() async {
        guard available else { if offered != nil { cancelOffer() }; return }
        let epoch = generation
        let calls = await environment.discover()
        guard epoch == generation, available else { return }

        // A tab switch, minimized window or an uncertain AX read is not a departure.
        // Release a skip after confirmed departure so recurring room URLs can be reused.
        let now = environment.now()
        let currentIDs = Set(calls.compactMap(\.attendedMeetingID))
        for call in calls {
            if let id = call.attendedMeetingID, suppressed[id] != nil {
                suppressed[id] = Suppression(call: call, since: now)
            }
        }
        suppressed = suppressed.filter { now - $0.value.since < 8 * 60 * 60 }
        for (id, prior) in suppressed where !currentIDs.contains(id) {
            let observation = await environment.observe(prior.call)
            guard epoch == generation, available else { return }
            if observation == .ended { suppressed.removeValue(forKey: id) }
        }

        guard calls.count == 1, let call = calls.first, let id = call.attendedMeetingID,
              suppressed[id] == nil else { if offered != nil { cancelOffer() }; return }
        let autoStartEnabled = environment.preferences().autoStart
        let automatic = autoStartEnabled && environment.hasAutomaticPermissions()
        let copy = environment.sharedInvitation(call)
        if let offered, offered.call.isSameCall(as: call), offered.automatic == automatic,
           offered.sharedInvitation == copy, prompt.isVisible { return }
        cancelOffer()
        prompt.show(title: call.title, secondsRemaining: automatic ? AttendedMeetingCountdown.duration : nil,
                    callWindowID: call.windowID, allowsAutoStartOptIn: false, sharesRecording: copy != nil)
        offered = Offer(call: call, automatic: automatic,
                        clock: automatic && prompt.isVisible ? AttendedMeetingCountdown(now: environment.now()) : nil,
                        sharedInvitation: copy)
        if automatic, scan != nil { startCountdown() }
    }

    private func startCountdown() {
        let epoch = generation
        countdownTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self, epoch == self.generation else { return }
                if !(await self.advanceCountdown(now: self.environment.now())) { return }
            }
        }
    }

    /// Returns whether the current visible offer has another countdown tick.
    func advanceCountdown(now: TimeInterval) async -> Bool {
        guard let offer = offered, offer.automatic else { return false }
        guard available, prompt.isVisible, environment.preferences().autoStart, environment.hasAutomaticPermissions() else {
            cancelOffer()
            return false
        }
        var clock = offer.clock ?? AttendedMeetingCountdown(now: now)
        let remaining = clock.tick(now: now)
        offered?.clock = clock
        if remaining > 0 {
            prompt.update(secondsRemaining: remaining)
            return true
        }

        // Acceptance must survive our own countdown task ending.
        countdownTask = nil
        await accept(automatic: true, epoch: generation)
        return false
    }

    @discardableResult
    func beginManualAcceptance() -> Task<Void, Never> {
        let epoch = generation
        return Task { [weak self] in await self?.accept(automatic: false, epoch: epoch) }
    }

    private func enableAutoStart() {
        cancelOffer()
        environment.enableAutoStart()
        Task { [weak self] in await self?.poll() }
    }

    private func accept(automatic: Bool, epoch: UUID) async {
        guard epoch == generation, let offer = offered, let id = offer.call.attendedMeetingID else { return }
        guard available else { cancelOffer(); return }
        let account = environment.accountGeneration()
        // Suppress immediately to prevent duplicate offers while checking the source or saving.
        cancelOffer(suppressCall: true)
        let acceptedEpoch = generation
        let permitted = { [weak self] in
            guard let self else { return false }
            let preferences = self.environment.preferences()
            return self.generation == acceptedEpoch && preferences.detect && self.canUseSession &&
                (!automatic || (preferences.autoStart && self.environment.hasAutomaticPermissions())) &&
                self.environment.accountGeneration() == account
        }
        let current = await environment.discover()
        guard permitted(), available, current.count == 1, let exact = current.first,
              exact.attendedMeetingID == id, offer.call.isSameCall(as: exact),
              await environment.revalidate(exact), permitted(), available else { return }
        let confirmed = environment.sharedInvitation(exact)
        environment.record(exact, automatic, permitted, offer.sharedInvitation == confirmed ? confirmed : nil)
    }

    /// The manually selected call may have arrived before discovery ever showed an offer.
    func skipIfOffered(_ call: ActiveMeeting?) {
        guard let call, let id = call.meetingRoomID else { return }
        suppress(call, id: id)
        // A manual selection wins over a scan or startup still awaiting evidence.
        cancelOffer()
    }

    func recordingStateChanged() {
        if offered != nil { cancelOffer(suppressCall: true) }
    }

    func cancelOffer(suppressCall: Bool = false) {
        if suppressCall, let call = offered?.call, let id = call.attendedMeetingID {
            suppress(call, id: id)
        }
        generation = UUID()
        countdownTask?.cancel()
        countdownTask = nil
        if offered != nil { prompt.dismiss() }
        offered = nil
    }

    private func suppress(_ call: ActiveMeeting, id: AttendedMeetingID) {
        suppressed[id] = Suppression(call: call, since: environment.now())
        if suppressed.count > 64, let oldest = suppressed.min(by: { $0.value.since < $1.value.since }) {
            suppressed.removeValue(forKey: oldest.key)
        }
    }

    deinit { scan?.cancel(); countdownTask?.cancel() }
}
