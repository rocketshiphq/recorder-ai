import AppKit
import AVFoundation
import Combine
import ReelCore
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSPopoverDelegate, NSMenuItemValidation, NSWindowDelegate {
    private var statusItem: NSStatusItem!
    private let statusMenu = NSMenu()
    private var popover: NSPopover?
    private var desktopRecorder: NSPanel?
    private var finishedClip: NSPanel?
    private var libraryWindow: NSWindow?
    private(set) var workspaceWindow: NSWindow?
    private var settingsWindow: NSWindow?
    private var meetingsWindow: NSWindow?
    private var meetingSetupWindow: NSWindow?
    private var meetingSetupModel: MeetingSetupModel?
    private var attendedMeetings: AttendedMeetingMonitor?
    private var choosingOpenCall = false
    private var timer: Timer?
    private var meetingDeliveryTimer: Timer?
    private var cancellables = Set<AnyCancellable>()
    private var handledLaunchURL = false
    var cliRecordTest: CLI.RecordTest?

    private var model: AppModel { AppModel.shared }
    private let product = ProductOwnership.product
    private var productName: String { product.displayName }
    private var isNotetaker: Bool { product == .notetaker }

    func applicationDidFinishLaunching(_ notification: Notification) {
        ReelFontRegistration.registerBundledFonts()
        let opensRecorder = RecorderLaunchBehavior.opensRecorder(
            for: NSAppleEventManager.shared().currentAppleEvent, arguments: CommandLine.arguments)
        ReelAppearance.shared.apply()
        // New status items go leftmost, which on a crowded notched menu bar hides them behind
        // the notch. Start near the right edge (points from it); ⌘-drag moves it and macOS saves that.
        let positionKey = "NSStatusItem Preferred Position Item-0"
        if UserDefaults.standard.object(forKey: positionKey) == nil {
            UserDefaults.standard.set(420.0, forKey: positionKey)
        }
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusMenu.delegate = self
        statusItem.button?.target = self
        statusItem.button?.action = #selector(statusItemClicked)
        statusItem.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
        model.$phase.sink { [weak self] phase in
            if phase != .idle {
                DispatchQueue.main.async {
                    guard self?.model.phase != .idle else { return }
                    self?.popover?.performClose(nil)
                    self?.desktopRecorder?.close()
                    if phase == .preparing {
                        self?.libraryWindow?.orderOut(nil)
                        self?.settingsWindow?.orderOut(nil)
                    }
                    self?.meetingSetupModel?.cancelPendingActions()
                    self?.meetingSetupWindow?.orderOut(nil)
                }
            }
        }.store(in: &cancellables)
        updateStatusButton()
        model.$phase.sink { [weak self] _ in DispatchQueue.main.async { self?.updateStatusButton() } }.store(in: &cancellables)
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
            MainActor.assumeIsolated { [weak self] in self?.updateStatusButton() }
        }
        if let test = cliRecordTest {
            CLI.runRecordTest(test)
            return
        }
        Notifier.shared.setUp()
        if isNotetaker {
            let monitor = AttendedMeetingMonitor(model: model) { [weak self] in
                guard let self else { return false }
                return !self.choosingOpenCall && !MeetingJoinCoordinator.shared.busy
            }
            attendedMeetings = monitor
            monitor.start()
        }
        if MeetingSetupJoining.shouldMonitorInBackground(defaults: OrganizationState.defaults) {
            MeetingJoinCoordinator.shared.updateBackgroundMonitoring()
        }
        meetingDeliveryTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in
            MainActor.assumeIsolated { Publisher.shared.resumeMeetingProcessing(includeSavedTranscripts: false) }
        }
        Updater.shared.start()
        // The global record shortcut belongs to Reel Recorder.
        if !isNotetaker { HotKeys.shared.registerMain(model.settings.shortcut) }
        installMainMenu()
        Task { _ = await Recovery.run() }
        if opensRecorder {
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.handledLaunchURL else { return }
                if self.isNotetaker { self.showMeetingWorkspace() } else { self.showScreenRecordingPanel() }
            }
        }
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        let meetingRoutes: Set<String> = ["home", "meetings", "meeting-setup", "join-meeting", "meeting-link",
                                          "record-open-call", "resume-meeting"]
        for url in urls where url.scheme == product.urlScheme {
            let route = url.host ?? ""
            // Meeting links belong to Reel Notetaker once it is installed.
            if meetingRoutes.contains(route), ProductOwnership.forwardToNotetaker(url) { handledLaunchURL = true; continue }
            if isNotetaker, !meetingRoutes.contains(route), route != "stop", route != "settings" { continue }
            switch url.host {
            case "record", "toggle": RecorderController.shared.toggle()
            case "stop": RecorderController.shared.stop()
            case "record-open-call", "resume-meeting":
                let fields = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                if route == "record-open-call", fields.isEmpty {
                    recordOpenCall(nil)
                } else if fields.count == 1, fields[0].name == "id", let id = fields[0].value,
                          id.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
                    Task {
                        await model.waitForInitialAccount()
                        await MeetingJoinCoordinator.shared.refresh(allowAutomaticJoin: false)
                        if route == "resume-meeting" {
                            guard let invitation = MeetingJoinCoordinator.shared.invitationForRecovery(cloudID: id),
                                  let note = MeetingResumePolicy.candidate(in: model.library.load(), for: invitation,
                                                                          owner: model.account?.userID, now: Date()) else {
                                Toast.show("No saved note matches this ongoing meeting on this Mac.", isError: true)
                                return
                            }
                            continueSavedMeetingRecording(note)
                        } else {
                            recordAfterCloudFailure(id)
                        }
                    }
                }
            case "library": openWebLibrary()
            case "local-library": showLibrary()
            case "home":
                showMeetingWorkspace()
                let connect = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(URLQueryItem(name: "connect", value: "1")) == true
                if connect, isNotetaker, CloudConfig.default.isConfigured {
                    Task {
                        await model.waitForInitialAccount()
                        if model.account == nil { _ = await model.signIn() }
                    }
                }
            case "settings": showSettings()
            case "meetings": showMeetings()
            case "meeting-setup": showMeetingSetup()
            case "join-meeting":
                if let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "id" })?.value {
                    Task {
                        await model.waitForInitialAccount()
                        await MeetingJoinCoordinator.shared.select(id: id)
                        showMeetingJoinWindow()
                    }
                }
            case "meeting-link":
                if let link = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "url" })?.value {
                    showMeetingJoinWindow()
                    Task {
                        await model.waitForInitialAccount()
                        let joining = MeetingJoinCoordinator.shared
                        await joining.refresh()
                        joining.prepareLink(link)
                    }
                }
            default: continue
            }
            handledLaunchURL = true
        }
    }

    /// The other Reel app may have saved recordings since this one last looked.
    func applicationDidBecomeActive(_ notification: Notification) {
        if cliRecordTest == nil, model.phase == .idle { model.reloadLibrary() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if cliRecordTest == nil { if isNotetaker { showMeetingWorkspace() } else { showScreenRecordingPanel() } }
        return false
    }

    /// A normal application menu, available whenever Reel is the active app.
    private func installMainMenu() {
        let bar = NSMenu()
        func submenu(_ title: String) -> NSMenu {
            let entry = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            entry.submenu = menu
            bar.addItem(entry)
            return menu
        }
        let reel = submenu(productName)
        reel.addItem(item("About \(productName)", #selector(showAbout)))
        reel.addItem(.separator())
        if !isNotetaker { reel.addItem(item("New Screen Recording…", #selector(showRecorder))) }
        let settings = item("Settings…", #selector(showSettings)); settings.keyEquivalent = ","
        reel.addItem(settings)
        if Updater.shared.isAvailable {
            let update = NSMenuItem(title: "Check for Updates…", action: #selector(Updater.checkForUpdates(_:)), keyEquivalent: "")
            update.target = Updater.shared
            reel.addItem(update)
        }
        reel.addItem(.separator())
        let quit = item("Quit \(productName)", #selector(quit)); quit.keyEquivalent = "q"; reel.addItem(quit)
        let file = submenu("File")
        if isNotetaker {
            let meetings = item("Meetings…", #selector(showMeetingWorkspace)); meetings.keyEquivalent = "1"; file.addItem(meetings)
            file.addItem(item("Calendar Settings…", #selector(showMeetings)))
            if CloudConfig.default.isConfigured {
                file.addItem(item("Open Notes on the Web…", #selector(openWebNotes)))
            }
            file.addItem(.separator())
            file.addItem(item("Stop Recording", #selector(stopRecording)))
            file.addItem(item("Pause Recording", #selector(pauseResume)))
        } else {
            file.addItem(item("New Screen Recording…", #selector(showRecorder)))
            file.addItem(item("Stop Recording", #selector(stopRecording)))
            file.addItem(item("Pause Recording", #selector(pauseResume)))
            file.addItem(item("Cancel Recording…", #selector(cancelRecording)))
            file.addItem(.separator())
            let library = item("Screen Recordings…", #selector(showLibrary)); library.keyEquivalent = "l"; file.addItem(library)
            let notetaker = item("Open Notetaker AI…", #selector(openNotetaker)); notetaker.keyEquivalent = "1"; file.addItem(notetaker)
            if ProductOwnership.ownsMeetings { file.addItem(desktopMeetingMenuItem()) }
        }
        let close = NSMenuItem(title: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        file.addItem(close)
        let edit = submenu("Edit")
        for (title, action, key) in [("Undo", "undo:", "z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
            edit.addItem(NSMenuItem(title: title, action: Selector(action), keyEquivalent: key))
        }
        let window = submenu("Window")
        window.addItem(NSMenuItem(title: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m"))
        window.addItem(NSMenuItem(title: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: ""))
        NSApp.windowsMenu = window
        NSApp.mainMenu = bar
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        switch menuItem.action {
        case #selector(showRecorder), #selector(showMeetingSetup): return model.phase == .idle
        case #selector(openNotetaker): return ProductOwnership.notetakerURL != nil || CloudConfig.default.notetakerURL != nil
        case #selector(openWebNotes): return CloudConfig.default.isConfigured
        case #selector(stopRecording): return model.phase == .recording || model.phase == .paused
        case #selector(pauseResume):
            menuItem.title = model.phase == .paused ? "Resume Recording" : "Pause Recording"
            return model.phase == .recording || model.phase == .paused
        case #selector(cancelRecording):
            if case .countdown = model.phase { return true }
            return model.phase == .recording || model.phase == .paused
        default: return true
        }
    }

    @objc private func showRecorder() { showScreenRecordingPanel() }
    @objc private func showAbout() { NSApp.orderFrontStandardAboutPanel(options: [.applicationName: productName]) }

    @objc func openNotetaker() {
        desktopRecorder?.close()
        // Prefer the Notetaker AI app; fall back to its web page.
        if ProductOwnership.openNotetakerApp() { return }
        guard let url = CloudConfig.default.notetakerURL else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func openWebNotes() {
        guard CloudConfig.default.isConfigured,
              let url = CloudConfig.default.notetakerURL else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func openWebLibrary() {
        guard CloudConfig.default.isConfigured else { return }
        NSWorkspace.shared.open(CloudConfig.default.notesBaseURL)
    }

    static func relaunch() {
        HotKeys.shared.unregister(.startStop)
        HotKeys.shared.unregisterRecordingKeys()
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        NSWorkspace.shared.openApplication(at: Bundle.main.bundleURL, configuration: configuration) { _, error in
            Task { @MainActor in
                if error == nil { NSApp.terminate(nil) }
                else {
                    HotKeys.shared.registerMain(AppModel.shared.settings.shortcut)
                    Toast.show("Couldn't restart \(ReelProduct.current.displayName): \(error!.localizedDescription)", isError: true)
                }
            }
        }
    }

    // MARK: Status item click: recorder panel when idle, control menu otherwise (and on right-click)

    @objc private func statusItemClicked() {
        let rightClick = NSApp.currentEvent?.type == .rightMouseUp
        if model.phase == .idle && !rightClick {
            if isNotetaker { showMeetingWorkspace() } else { togglePanel() }
        } else {
            popover?.performClose(nil)
            statusItem.menu = statusMenu
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
        }
    }

    private func togglePanel() {
        if let desktopRecorder, desktopRecorder.isVisible { desktopRecorder.close(); return }
        if let popover, popover.isShown { popover.performClose(nil); return }
        showScreenRecordingPanel()
    }

    func showScreenRecordingPanel() {
        guard !model.isBusy else { return }
        model.meetingMode = false
        model.meetingTitle = ""
        model.meetingAttendees = ""
        model.meetingCalendarOccurrenceID = nil
        model.meetingCalendarReference = nil
        popover?.performClose(nil)
        if let desktopRecorder, desktopRecorder.isVisible {
            NSApp.activate(ignoringOtherApps: true)
            desktopRecorder.makeKeyAndOrderFront(nil)
            return
        }
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: RecorderPanel.desktopWidth, height: 101),
                            styleMask: [.titled, .closable, .utilityWindow], backing: .buffered, defer: false)
        panel.title = "Recorder AI"
        panel.titlebarAppearsTransparent = true
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.backgroundColor = ReelPanelPalette.appKitPanel
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        panel.delegate = self
        var hiddenWindows: [NSWindow] = []
        var selectingOnDesktop = false
        panel.contentView = NSHostingView(rootView: RecorderPanel(model: model, desktop: true,
            start: { [weak panel] window, area in
                if RecorderController.shared.start(window: window, area: area) { panel?.close() }
            },
            signIn: { [weak self, weak panel] in panel?.close(); self?.signIn() },
            copyLastLink: { [weak self] in self?.copyLastLink() },
            recorderWindow: { [weak panel] in panel },
            setDesktopSelection: { [weak self, weak panel] mode in
                if let mode {
                    guard let self, let panel else { return }
                    selectingOnDesktop = true
                    hiddenWindows = [self.workspaceWindow, self.libraryWindow, self.finishedClip].compactMap { $0 }.filter(\.isVisible)
                    hiddenWindows.forEach { $0.orderOut(nil) }
                    panel.alphaValue = mode == .area ? 0 : 1
                    panel.ignoresMouseEvents = mode == .area
                } else if selectingOnDesktop {
                    selectingOnDesktop = false
                    hiddenWindows.reversed().forEach { $0.orderFront(nil) }
                    hiddenWindows.removeAll()
                    guard let self, let panel else { return }
                    panel.alphaValue = 1
                    panel.ignoresMouseEvents = false
                    if self.desktopRecorder === panel, self.model.phase == .idle { panel.makeKeyAndOrderFront(nil) }
                }
            },
            setPanelHeight: { [weak panel] height in
                guard let panel, height > 0, abs((panel.contentView?.bounds.height ?? 0) - height) > 0.5 else { return }
                let origin = panel.frame.origin
                panel.setContentSize(NSSize(width: RecorderPanel.desktopWidth, height: height))
                panel.setFrameOrigin(origin)
            }).reelBrandedFloatingSurface())
        panel.contentView?.layoutSubtreeIfNeeded()
        if let size = panel.contentView?.fittingSize, size.height > 0 {
            panel.setContentSize(NSSize(width: RecorderPanel.desktopWidth, height: size.height))
        }
        desktopRecorder = panel
        placeRecorderPanel(panel)
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
    }

    private func placeRecorderPanel(_ panel: NSPanel, alignRight: Bool = false) {
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(NSEvent.mouseLocation) }) ?? NSScreen.main else { return }
        let available = screen.visibleFrame
        let x = alignRight ? available.maxX - panel.frame.width - 20 : available.midX - panel.frame.width / 2
        var frame = panel.frame
        frame.origin = NSPoint(x: max(x, available.minX + 12), y: available.minY + 24)
        if !alignRight, let finishedClip, frame.intersects(finishedClip.frame) {
            frame.origin.y = min(finishedClip.frame.maxY + 12, available.maxY - frame.height)
        }
        panel.setFrameOrigin(frame.origin)
    }

    func showFinishedScreenClip(id: String) {
        guard cliRecordTest == nil, let clip = model.recording(id: id), !clip.isMeeting else { return }
        finishedClip?.close()
        let panel = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.title = "\(productName) Recording"
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        panel.delegate = self
        let view = NSHostingView(rootView: FinishedClipView(model: model, id: id, showLibrary: { [weak self, weak panel] in
            panel?.close()
            self?.showLibrary()
        }, dismiss: { [weak panel] in panel?.close() }).reelBrandedFloatingSurface())
        panel.contentView = view
        view.layoutSubtreeIfNeeded()
        panel.setContentSize(view.fittingSize)
        finishedClip = panel
        placeRecorderPanel(panel, alignRight: true)
        panel.orderFrontRegardless()
    }

    func dismissFinishedScreenClip() {
        finishedClip?.close()
    }

    func showMeetingRecordingOptions() {
        guard model.phase == .idle, !MeetingJoinCoordinator.shared.busy,
              popover?.isShown != true, let button = statusItem.button else { return }
        model.meetingTitle = ""
        model.meetingAttendees = ""
        let p = NSPopover()
        p.behavior = .transient
        p.delegate = self
        p.contentViewController = NSHostingController(rootView: RecorderPanel(
            model: model,
            start: { [weak self] _, _ in
                self?.popover?.performClose(nil)
                self?.recordOpenCall(nil, useManualDetails: true)
            },
            signIn: { [weak self] in self?.popover?.performClose(nil); self?.signIn() },
            copyLastLink: { [weak self] in self?.popover?.performClose(nil); self?.copyLastLink() }).reelBrandedSurface())
        popover = p
        NSApp.activate(ignoringOtherApps: true)
        p.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
    }

    func popoverDidClose(_ notification: Notification) {
        if model.phase == .idle { RecorderController.shared.stopPanelPreview() }
        popover = nil
    }

    private func recordOpenCall(_ selected: CalendarMeeting?, useManualDetails: Bool = false) {
        guard ProductOwnership.ownsMeetings, !model.isBusy, !MeetingJoinCoordinator.shared.busy,
              !choosingOpenCall else { return }
        choosingOpenCall = true
        defer { choosingOpenCall = false }
        let accountGeneration = model.accountGeneration
        let title = useManualDetails ? model.meetingTitle : ""
        let attendees = useManualDetails ? model.meetingAttendees : ""
        let recorder = RecorderController.shared
        var target: ActiveMeeting?
        while true {
            let scan = ActiveMeetingDetector.currentMeetings()
            let calls = scan.meetings.filter { call in
                selected.map { call.matches($0) } ?? true
            }
            if !calls.isEmpty {
                switch chooseOpenCall(calls, for: selected, timedOut: scan.timedOut) {
                case .call(let choice): target = choice
                case .manual: break
                case .link: showMeetingLinkEntry(); return
                case .cancel: return
                }
                break
            }
            let accessibility = ActiveMeetingDetector.accessibilityAvailable
            let alert = NSAlert()
            alert.messageText = accessibility ? "No open call found" : "Allow Accessibility to find your call"
            if accessibility && scan.timedOut {
                alert.messageText = "Couldn’t finish checking your meeting tabs"
                alert.informativeText = "Choose your meeting window to record now, or select the call tab in your browser and try again."
            } else if accessibility {
                alert.informativeText = selected == nil
                    ? "Join your call in Safari, Chrome, or Edge and select its tab, then try again. For a desktop meeting app, choose its window."
                    : "Open this meeting in Safari, Chrome, or Edge and select its call tab, then try again. Choosing a window starts a manual recording."
            } else {
                alert.informativeText = "Allow \(productName) in System Settings → Privacy & Security → Accessibility, then try again. You can also choose a meeting window manually."
            }
            alert.addButton(withTitle: accessibility ? "Try Again" : "Open System Settings")
            alert.addButton(withTitle: "Join by link…")
            alert.addButton(withTitle: "Choose Meeting Window…")
            alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
            switch alert.runModal() {
            case .alertFirstButtonReturn where accessibility: continue
            case .alertFirstButtonReturn: Permissions.openSettings("Privacy_Accessibility"); return
            case .alertSecondButtonReturn:
                showMeetingLinkEntry()
                return
            case .alertThirdButtonReturn: break
            default: return
            }
            break
        }

        guard accountGeneration == model.accountGeneration, !MeetingJoinCoordinator.shared.busy else {
            Toast.show("The account or recording changed. Click Record to try again.", isError: true)
            return
        }
        var calendar: CalendarMeeting?
        if let target, let selected, selected.calendarID != "manual" {
            let matching = MeetingJoinCoordinator.shared.visibleMeetings.filter { target.matches($0) }
            if model.account != nil, let invitation = CalendarMeeting.currentInvitation(for: selected.id, matchingCall: matching, at: Date()) {
                calendar = invitation
            } else {
                let alert = NSAlert()
                alert.messageText = "Record this call manually?"
                let deliversCloudNotes = !model.onDeviceMeetingTranscription && model.account != nil
                alert.informativeText = deliversCloudNotes
                    ? "The call could not be matched to a single current invitation. The recap will go only to you."
                    : "The call could not be matched to a single current invitation."
                alert.addButton(withTitle: "Record Manually")
                alert.addButton(withTitle: "Cancel")
                guard alert.runModal() == .alertFirstButtonReturn else { return }
            }
        }
        if let calendar, let saved = model.existingMeeting(forOccurrence: calendar.id) {
            continueSavedMeetingRecording(saved)
            return
        }
        if let target, MeetingJoinCoordinator.shared.blocksAttendedRoom(target) {
            Toast.show("Notetaker is already handling this meeting.", isError: true)
            return
        }
        attendedMeetings?.skipIfOffered(target)
        guard accountGeneration == model.accountGeneration, !MeetingJoinCoordinator.shared.busy,
              recorder.startOpenMeeting(target, calendar: calendar, title: title, attendees: attendees) else {
            Toast.show("Couldn’t start yet. Click Record to try again.", isError: true)
            return
        }
    }

    func continueSavedMeetingRecording(_ proposed: Recording) {
        let joining = MeetingJoinCoordinator.shared
        guard let occurrence = proposed.meeting?.calendarOccurrenceID,
              let invitation = joining.visibleMeetings.first(where: { $0.id == occurrence }),
              let cloudID = joining.recoveryCloudID(for: invitation),
              let recording = MeetingResumePolicy.candidate(in: model.library.load(), for: invitation,
                                                             owner: model.account?.userID, now: Date()),
              recording.id == proposed.id else {
            Toast.show("No single saved note can be continued for this meeting.", isError: true)
            return
        }
        beginApprovedLocalCapture(invitation, cloudID: cloudID, resumeID: recording.id)
    }

    private func recordAfterCloudFailure(_ cloudID: String) {
        let joining = MeetingJoinCoordinator.shared
        guard let cloud = joining.visibleCloudMeetings.first(where: { $0.id == cloudID }),
              cloud.permitsLocalFallback(at: Date()) else {
            Toast.show("Local fallback is unavailable for this meeting.", isError: true)
            return
        }
        let invitation = cloud.calendarInvitation
        let candidate = MeetingResumePolicy.candidate(in: model.library.load(), for: invitation,
                                                       owner: model.account?.userID, now: Date())
        if candidate == nil, model.existingMeeting(forOccurrence: invitation.id) != nil {
            Toast.show("This meeting already has a note on this Mac.", isError: true)
            return
        }
        beginApprovedLocalCapture(invitation, cloudID: cloud.id, resumeID: candidate?.id, cloudFallback: true)
    }

    private func beginApprovedLocalCapture(_ invitation: CalendarMeeting, cloudID: String, resumeID: String?,
                                           cloudFallback: Bool = false) {
        let joining = MeetingJoinCoordinator.shared
        let now = Date()
        let expiresAt = invitation.end
        if cloudFallback {
            guard let failure = joining.visibleCloudMeetings.first(where: { $0.id == cloudID }),
                  failure.permitsLocalFallback(at: now) else { return }
        }
        guard ProductOwnership.ownsMeetings, !model.isBusy, !joining.busy, now < expiresAt,
              let claim = joining.continuationClaim(for: cloudID, expiresAt: expiresAt) else { return }
        let scan = ActiveMeetingDetector.currentMeetings()
        let matches = scan.meetings.filter { $0.matches(invitation) }
        guard !scan.timedOut, matches.count == 1, let target = matches.first else {
            let message = scan.timedOut ? "Couldn’t finish checking your meeting tabs. Select the meeting tab and try again."
                : !ActiveMeetingDetector.accessibilityAvailable ? "Allow Accessibility so Notetaker can verify your meeting."
                : "Join this meeting in Safari, Chrome, or Edge and select its call tab before taking notes."
            Toast.show(message, isError: true)
            return
        }
        guard !joining.visibleMeetings.contains(where: {
            $0.id != invitation.id && !$0.cancelled && $0.start <= now && now < $0.end && target.matches($0)
        }) else {
            Toast.show("More than one current invitation matches this call. No recording was started.", isError: true)
            return
        }
        if !cloudFallback, joining.blocksAttendedRoom(target) {
            Toast.show("Notetaker is already handling this meeting.", isError: true)
            return
        }
        let consent = NSAlert()
        consent.messageText = resumeID == nil ? "Take notes on this Mac?" : "Continue the same meeting note?"
        consent.informativeText = "Confirm everyone on the call has given permission to record."
        consent.addButton(withTitle: resumeID == nil ? "Take notes" : "Continue recording")
        consent.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
        let generation = model.accountGeneration
        guard consent.runModal() == .alertFirstButtonReturn, generation == model.accountGeneration,
              Date() < expiresAt else { return }
        if cloudFallback {
            guard joining.visibleCloudMeetings.first(where: { $0.id == cloudID })?.permitsLocalFallback(at: Date()) == true else {
                Toast.show("Local fallback is no longer available for this meeting.", isError: true)
                return
            }
        }
        Task {
            await joining.releaseAbandonedContinuations()
            guard generation == model.accountGeneration, Date() < invitation.end else { return }
            if cloudFallback,
               joining.visibleCloudMeetings.first(where: { $0.id == cloudID })?.permitsLocalFallback(at: Date()) != true {
                Toast.show("Local fallback is no longer available for this meeting.", isError: true)
                return
            }
            attendedMeetings?.skipIfOffered(target)
            if !RecorderController.shared.startOpenMeeting(target, calendar: invitation, title: invitation.title, attendees: "",
                                                          resumeRecordingID: resumeID, continuationClaim: claim) {
                Toast.show("Couldn’t start recording on this Mac.", isError: true)
            }
        }
    }

    private func showMeetingLinkEntry() {
        showMeetingWorkspace()
        MeetingJoinCoordinator.shared.showsMeetingLinkEntry = true
    }

    private enum OpenCallSelection {
        case call(ActiveMeeting), manual, link, cancel
    }

    private func chooseOpenCall(_ calls: [ActiveMeeting], for selected: CalendarMeeting?, timedOut: Bool) -> OpenCallSelection {
        if calls.count == 1, let call = calls.first, selected != nil, !timedOut { return .call(call) }

        let sorted = calls.sorted { ($0.title, $0.id) < ($1.title, $1.id) }
        let alert = NSAlert()
        let choices = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 360, height: 28))
        if sorted.count == 1, let call = sorted.first {
            alert.messageText = "Record this meeting?"
            alert.informativeText = call.title
        } else {
            alert.messageText = "Which meeting do you want to record?"
            for (index, call) in sorted.enumerated() {
                let repeated = sorted.filter { $0.title == call.title }.count > 1
                choices.addItem(withTitle: repeated ? "\(call.title) (window \(index + 1))" : call.title)
            }
            alert.accessoryView = choices
        }
        if timedOut {
            alert.informativeText += (alert.informativeText.isEmpty ? "" : "\n") + "Some meeting windows took too long to check. If your call is missing, choose another window."
        }
        alert.addButton(withTitle: "Record")
        alert.addButton(withTitle: "Join by link…")
        alert.addButton(withTitle: "Choose Another Window…")
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
        switch alert.runModal() {
        case .alertFirstButtonReturn:
            let index = sorted.count == 1 ? 0 : choices.indexOfSelectedItem
            return sorted.indices.contains(index) ? .call(sorted[index]) : .cancel
        case .alertSecondButtonReturn: return .link
        case .alertThirdButtonReturn: return .manual
        default: return .cancel
        }
    }

    /// Only Reel's setup windows should yield to the target. The recording controls stay visible.
    func dismissWindowRecordingSetup() {
        popover?.performClose(nil)
        desktopRecorder?.close()
        finishedClip?.close()
        workspaceWindow?.orderOut(nil)
        libraryWindow?.orderOut(nil)
        settingsWindow?.orderOut(nil)
        meetingsWindow?.orderOut(nil)
    }

    private func updateStatusButton() {
        guard let button = statusItem?.button else { return }
        button.toolTip = model.recordingWindowLabel
        switch model.phase {
        case .recording, .paused:
            let t = Int(RecorderController.shared.elapsed)
            let paused = model.phase == .paused
            button.image = NSImage(systemSymbolName: paused ? "pause.circle.fill" : "record.circle.fill",
                                   accessibilityDescription: model.recordingWindowLabel ?? (paused ? "Recording paused" : "Recording"))
            button.contentTintColor = model.phase == .paused ? .systemOrange : .systemRed
            button.title = String(format: " %d:%02d", t / 60, t % 60)
        case .countdown(let n):
            button.image = NSImage(systemSymbolName: "timer", accessibilityDescription: "Countdown")
            button.contentTintColor = nil
            button.title = " \(n)"
        case .finishing, .preparing:
            button.image = NSImage(systemSymbolName: "record.circle", accessibilityDescription: productName)
            button.contentTintColor = .secondaryLabelColor
            button.title = ""
        case .idle:
            let uploading = !model.uploadProgress.isEmpty
            let idleSymbol = isNotetaker ? "text.bubble" : "record.circle"
            button.image = NSImage(systemSymbolName: uploading ? "icloud.and.arrow.up" : idleSymbol, accessibilityDescription: productName)
            button.contentTintColor = nil
            button.title = ""
        }
        button.imagePosition = .imageLeading
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let s = model.settings
        switch model.phase {
        case .recording, .paused:
            if let target = model.recordingWindowLabel {
                menu.addItem(NSMenuItem(title: target, action: nil, keyEquivalent: ""))
                if let warning = model.recordingWindowFocus?.warning {
                    menu.addItem(NSMenuItem(title: warning, action: nil, keyEquivalent: ""))
                }
                menu.addItem(.separator())
            }
            menu.addItem(item("Stop Recording  (\(s.shortcut.display))", #selector(stopRecording)))
            menu.addItem(item(model.phase == .paused ? "Resume  (\(s.pauseShortcut.display))" : "Pause  (\(s.pauseShortcut.display))", #selector(pauseResume)))
            if s.mode != .camera {
                menu.addItem(item(model.drawing.isActive ? "Stop Drawing  (\(s.drawShortcut.display))" : "Draw on Screen  (\(s.drawShortcut.display))", #selector(toggleDrawing)))
            }
            menu.addItem(item("Restart", #selector(restartRecording)))
            menu.addItem(item("Cancel Recording…", #selector(cancelRecording)))
            return
        case .countdown:
            menu.addItem(item("Cancel Countdown", #selector(cancelRecording)))
            return
        case .preparing:
            menu.addItem(NSMenuItem(title: "Preparing recorder…", action: nil, keyEquivalent: ""))
            return
        case .finishing:
            let message = model.captureStopSlow ? "Still stopping capture…" : "Stopping capture…"
            menu.addItem(NSMenuItem(title: message, action: nil, keyEquivalent: ""))
            if model.captureStopSlow { menu.addItem(item("Quit \(productName)", #selector(quit))) }
            return
        case .idle:
            break
        }
        if isNotetaker {
            menu.addItem(item("Meetings…", #selector(showMeetingWorkspace)))
            menu.addItem(item("Calendar Settings…", #selector(showMeetings)))
            if CloudConfig.default.isConfigured {
                menu.addItem(item("Open Notes on the Web…", #selector(openWebNotes)))
            }
            menu.addItem(.separator())
            let settings = item("Settings…", #selector(showSettings))
            settings.keyEquivalent = ","
            menu.addItem(settings)
            if CloudConfig.default.isConfigured && model.account == nil { menu.addItem(item("Sign in with Google…", #selector(signIn))) }
            menu.addItem(.separator())
            if Updater.shared.isAvailable {
                let update = NSMenuItem(title: "Check for Updates…", action: #selector(Updater.checkForUpdates(_:)), keyEquivalent: "")
                update.target = Updater.shared
                menu.addItem(update)
            }
            let quit = item("Quit \(productName)", #selector(quit))
            quit.keyEquivalent = "q"
            menu.addItem(quit)
            return
        }
        menu.addItem(item("New Screen Recording…", #selector(showRecorder)))
        let library = item("Screen Recordings…", #selector(showLibrary))
        library.keyEquivalent = "l"
        menu.addItem(library)
        menu.addItem(.separator())
        for mode in CaptureMode.allCases {
            let i = item(mode.label, #selector(selectMode(_:)))
            i.representedObject = mode.rawValue
            i.state = s.mode == mode ? .on : .off
            menu.addItem(i)
        }
        if NSScreen.screens.count > 1 || s.displayID != nil {
            let displayMenu = NSMenu()
            let auto = item("Screen with the Pointer", #selector(selectDisplay(_:)))
            auto.state = s.displayID == nil ? .on : .off
            displayMenu.addItem(auto)
            for screen in NSScreen.screens {
                let i = item(screen.localizedName, #selector(selectDisplay(_:)))
                i.representedObject = RecorderController.displayID(of: screen).map { NSNumber(value: $0) }
                i.state = s.displayID != nil && s.displayID == RecorderController.displayID(of: screen) ? .on : .off
                displayMenu.addItem(i)
            }
            let current = s.displayID.flatMap { id in NSScreen.screens.first { RecorderController.displayID(of: $0) == id }?.localizedName } ?? "Pointer"
            let displayItem = NSMenuItem(title: "Display: \(current)", action: nil, keyEquivalent: "")
            displayItem.submenu = displayMenu
            menu.addItem(displayItem)
        }
        menu.addItem(.separator())

        let cameraMenu = NSMenu()
        let off = item("No Camera", #selector(selectCamera(_:)))
        off.state = s.cameraEnabled ? .off : .on
        cameraMenu.addItem(off)
        let currentCamera = CaptureDevices.defaultCamera(savedID: s.cameraID)?.uniqueID
        for cam in CaptureDevices.cameras() {
            let i = item(cam.localizedName, #selector(selectCamera(_:)))
            i.representedObject = cam.uniqueID
            i.state = s.cameraEnabled && cam.uniqueID == currentCamera ? .on : .off
            cameraMenu.addItem(i)
        }
        let cameraItem = NSMenuItem(title: "Camera: \(s.cameraEnabled ? (CaptureDevices.defaultCamera(savedID: s.cameraID)?.localizedName ?? "none") : "Off")", action: nil, keyEquivalent: "")
        cameraItem.submenu = cameraMenu
        menu.addItem(cameraItem)

        let micMenu = NSMenu()
        let currentMic = CaptureDevices.defaultMicrophone(savedID: s.microphoneID)?.uniqueID
        for mic in CaptureDevices.microphones() {
            let i = item(mic.localizedName, #selector(selectMic(_:)))
            i.representedObject = mic.uniqueID
            i.state = mic.uniqueID == currentMic ? .on : .off
            micMenu.addItem(i)
        }
        micMenu.addItem(.separator())
        for source in AudioSource.allCases {
            let i = item(source.label, #selector(selectAudio(_:)))
            i.representedObject = source.rawValue
            i.state = s.audio == source ? .on : .off
            micMenu.addItem(i)
        }
        let micName = s.audio.usesMic ? (CaptureDevices.defaultMicrophone(savedID: s.microphoneID)?.localizedName ?? "none") : "Off"
        let micItem = NSMenuItem(title: "Microphone: \(micName)\(s.audio.usesSystem ? " + system audio" : "")", action: nil, keyEquivalent: "")
        micItem.submenu = micMenu
        menu.addItem(micItem)
        let preview = item(RecorderController.shared.isBubbleVisible ? "Hide Camera Preview" : "Show Camera Preview", #selector(toggleBubble))
        menu.addItem(preview)

        menu.addItem(.separator())
        if let last = model.recordings.first, last.upload == .uploaded {
            menu.addItem(item("Copy Last Link", #selector(copyLastLink)))
        }
        if ProductOwnership.notetakerURL != nil || CloudConfig.default.notetakerURL != nil { menu.addItem(item("Open Notetaker AI…", #selector(openNotetaker))) }
        if ProductOwnership.ownsMeetings { menu.addItem(desktopMeetingMenuItem()) }
        let settings = item("Settings…", #selector(showSettings))
        settings.keyEquivalent = ","
        menu.addItem(settings)
        if model.account == nil {
            menu.addItem(item("Sign in with Google to Save Online…", #selector(signIn)))
        }
        menu.addItem(.separator())
        if Updater.shared.isAvailable {
            let update = NSMenuItem(title: "Check for Updates…", action: #selector(Updater.checkForUpdates(_:)), keyEquivalent: "")
            update.target = Updater.shared
            menu.addItem(update)
        }
        let quit = item("Quit \(productName)", #selector(quit))
        quit.keyEquivalent = "q"
        menu.addItem(quit)
    }

    private func desktopMeetingMenuItem() -> NSMenuItem {
        let entry = NSMenuItem(title: "Desktop Meeting Helper", action: nil, keyEquivalent: "")
        let submenu = NSMenu(title: entry.title)
        submenu.addItem(item("Calendar Settings…", #selector(showMeetings)))
        submenu.addItem(item("Set Up Auto-Join…", #selector(showMeetingSetup)))
        submenu.addItem(item("Meetings on This Mac…", #selector(showMeetingWorkspace)))
        entry.submenu = submenu
        return entry
    }

    private func item(_ title: String, _ action: Selector) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: "")
        i.target = self
        return i
    }

    func handleRecordShortcut() {
        if model.phase == .idle, !model.meetingMode,
           model.settings.mode == .window || model.settings.mode == .area {
            showScreenRecordingPanel()
        } else {
            RecorderController.shared.toggle()
        }
    }
    @objc private func stopRecording() { RecorderController.shared.stop() }
    @objc private func pauseResume() { RecorderController.shared.pauseResume() }
    @objc private func restartRecording() { RecorderController.shared.restart() }
    @objc private func cancelRecording() { RecorderController.shared.cancel() }
    @objc private func toggleBubble() { RecorderController.shared.toggleBubble() }
    @objc private func toggleDrawing() { RecorderController.shared.toggleDrawing() }
    @objc private func selectDisplay(_ sender: NSMenuItem) {
        model.settings.displayID = (sender.representedObject as? NSNumber)?.uint32Value
        RecorderController.shared.displayChanged()
    }
    @objc private func signIn() { showSettings(); Task { await model.signIn() } }
    @objc private func quit() { NSApp.terminate(nil) }
    @objc private func copyLastLink() { if let r = model.recordings.first { Publisher.shared.copyLink(r) } }

    @objc private func selectMode(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let m = CaptureMode(rawValue: raw) { model.settings.mode = m }
    }
    @objc private func selectCamera(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String {
            model.settings.cameraEnabled = true
            model.settings.cameraID = id
            if RecorderController.shared.isBubbleVisible { RecorderController.shared.showBubble() }
        } else {
            model.settings.cameraEnabled = false
            RecorderController.shared.hideBubble()
        }
    }
    @objc private func selectMic(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String {
            model.settings.microphoneID = id
            if !model.settings.audio.usesMic { model.settings.audio = model.settings.audio == .systemOnly ? .micAndSystem : .micOnly }
        }
    }
    @objc private func selectAudio(_ sender: NSMenuItem) {
        if let raw = sender.representedObject as? String, let a = AudioSource(rawValue: raw) { model.settings.audio = a }
    }

    @objc func showMeetingWorkspace() {
        presentMeetingWorkspace(calendarSettings: false)
    }

    private func presentMeetingWorkspace(calendarSettings: Bool) {
        model.showsWorkspaceCalendarSettings = calendarSettings
        popover?.performClose(nil)
        desktopRecorder?.close()
        if workspaceWindow == nil {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1200, height: 780),
                                  styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
            window.title = isNotetaker ? "Notetaker AI" : "Meetings on This Mac"
            window.minSize = NSSize(width: 1060, height: 620)
            window.isReleasedWhenClosed = false
            window.contentView = NSHostingView(rootView: MeetingWorkspaceView(model: model, recordOpenCall: { [weak self] calendar in
                self?.recordOpenCall(calendar)
            }, recordCloudFailure: { [weak self] id in
                self?.recordAfterCloudFailure(id)
            }).reelBrandedSurface())
            window.center()
            window.setFrameAutosaveName("ReelMeetingWorkspace")
            workspaceWindow = window
        }
        model.reloadLibrary()
        NSApp.activate(ignoringOtherApps: true)
        workspaceWindow?.makeKeyAndOrderFront(nil)
    }

    @objc func showLibrary() {
        if libraryWindow == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 760, height: 520), styleMask: [.titled, .closable, .resizable, .miniaturizable], backing: .buffered, defer: false)
            w.title = "Screen Recordings"
            w.isReleasedWhenClosed = false
            w.contentView = NSHostingView(rootView: LibraryView(model: model).reelBrandedSurface())
            w.center()
            w.setFrameAutosaveName("ReelLibrary")
            libraryWindow = w
        }
        model.reloadLibrary()
        NSApp.activate(ignoringOtherApps: true)
        libraryWindow?.makeKeyAndOrderFront(nil)
    }

    @objc func showMeetings() {
        if isNotetaker {
            presentMeetingWorkspace(calendarSettings: true)
        } else {
            showMeetingJoinWindow()
        }
    }

    private func showMeetingJoinWindow() {
        if meetingsWindow == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 420), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
            w.title = "\(productName) Meetings"
            w.contentMinSize = NSSize(width: 460, height: 360)
            w.isReleasedWhenClosed = false
            w.contentView = NSHostingView(rootView: MeetingCalendarsView(model: model, recordOpenCall: { [weak self] calendar in
                self?.recordOpenCall(calendar)
            }).reelBrandedSurface())
            w.center()
            meetingsWindow = w
        }
        NSApp.activate(ignoringOtherApps: true)
        meetingsWindow?.makeKeyAndOrderFront(nil)
    }

    @objc func showMeetingSetup() {
        if isNotetaker {
            showMeetings()
        } else {
            showMacJoiningSetup()
        }
    }

    func dismissMacJoiningSetup() {
        meetingSetupModel?.cancelPendingActions()
        meetingSetupWindow?.close()
    }

    func showMacJoiningSetup() {
        if ProductOwnership.localOnlyNotetaker { showMeetingWorkspace(); return }
        guard model.phase == .idle else { return }
        popover?.performClose(nil)
        meetingSetupModel?.cancelPendingActions()
        let setup = MeetingSetupModel()
        meetingSetupModel = setup
        if meetingSetupWindow == nil {
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 540, height: 390),
                                  styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Set Up Auto-Join"
            window.isReleasedWhenClosed = false
            window.delegate = self
            window.center()
            meetingSetupWindow = window
        }
        let finishSetup: () -> Void = { [weak self] in
            self?.meetingSetupWindow?.close()
            if self?.isNotetaker == true {
                self?.showMeetings()
            } else {
                self?.showMeetingWorkspace()
            }
        }
        meetingSetupWindow?.contentView = NSHostingView(rootView: MeetingSetupView(
            setup: setup,
            onFinish: finishSetup,
            onLater: finishSetup,
            onManageCalendars: { [weak self] in self?.showMeetings() }).reelBrandedSurface())
        NSApp.activate(ignoringOtherApps: true)
        meetingSetupWindow?.makeKeyAndOrderFront(nil)
        // Presentation is separate from permission/recording consent. Closing or Later
        // never enables joining, and the guide stays available from the recorder/menu.
        OrganizationState.defaults.set(MeetingSetupIntroduction.currentVersion, forKey: MeetingSetupIntroduction.defaultsKey)
    }

    func windowWillClose(_ notification: Notification) {
        if let closed = notification.object as? NSWindow, closed === desktopRecorder {
            WindowPicker.cancelSelection()
            AreaSelector.cancelSelection()
            RecorderController.shared.previewWindow(nil)
            desktopRecorder = nil
        }
        if let closed = notification.object as? NSWindow, closed === finishedClip { finishedClip = nil }
        if let window = notification.object as? NSWindow, window === meetingSetupWindow {
            meetingSetupModel?.cancelPendingActions()
        }
    }

    @objc func showSettings() {
        if settingsWindow == nil {
            let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 680), styleMask: [.titled, .closable], backing: .buffered, defer: false)
            w.title = "\(productName) Settings"
            w.isReleasedWhenClosed = false
            w.contentView = NSHostingView(rootView: SettingsView(model: model).reelBrandedSurface())
            w.center()
            settingsWindow = w
        }
        NSApp.activate(ignoringOtherApps: true)
        settingsWindow?.makeKeyAndOrderFront(nil)
    }
}
