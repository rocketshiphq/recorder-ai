import AppKit
import ApplicationServices
import CoreGraphics
import ReelCore

enum MeetingBrowser: String, CaseIterable, Sendable {
    case chrome = "com.google.Chrome"
    case edge = "com.microsoft.edgemac"
    case safari = "com.apple.Safari"

    // Safari can hide its tab strip for a single tab. Its one exposed top-level
    // web area represents the selected document, including when the strip is hidden.
    var usesPageAsSelection: Bool { self == .safari }
}

// AXUIElements are retained remote handles. Attended discovery and observation
// use their bounded C APIs on one serial queue.
struct ActiveMeeting: Identifiable, @unchecked Sendable {
    var id: CGWindowID { windowID }
    let windowID: CGWindowID
    let title: String
    var platform: MeetingPlatform { link.platform }
    var roomURL: URL { link.url }
    var meetingRoomID: AttendedMeetingID? { AttendedMeetingID(address: address) }
    var attendedMeetingID: AttendedMeetingID? {
        attendedPage == nil ? nil : meetingRoomID
    }

    let browserPID: pid_t
    let browser: MeetingBrowser
    fileprivate let link: MeetingLink
    fileprivate let address: String
    fileprivate let window: AXUIElement
    fileprivate let tab: AXUIElement
    fileprivate let attendedPage: AXUIElement?

    init(windowID: CGWindowID, title: String, browserPID: pid_t, browser: MeetingBrowser = .chrome, link: MeetingLink, address: String,
         window: AXUIElement, tab: AXUIElement, attendedPage: AXUIElement?) {
        self.windowID = windowID
        self.title = title
        self.browserPID = browserPID
        self.browser = browser
        self.link = link
        self.address = address
        self.window = window
        self.tab = tab
        self.attendedPage = attendedPage
    }

    func isSameCall(as other: ActiveMeeting) -> Bool {
        if let page = attendedPage, let otherPage = other.attendedPage, !CFEqual(page, otherPage) { return false }
        return browser == other.browser && browserPID == other.browserPID && windowID == other.windowID &&
            CFEqual(window, other.window) && CFEqual(tab, other.tab) &&
            MeetingLinkParser.matchesObservedPage([other.address], expected: link)
    }

    func matches(_ calendar: CalendarMeeting) -> Bool {
        guard calendar.platform == platform,
              let expected = MeetingLinkParser.parse(calendar.joinURL.absoluteString) else { return false }
        return MeetingLinkParser.matchesObservedPage([address], expected: expected)
    }
}

/// Identifies a room across browser surfaces for this app run. Query strings
/// are used in source verification but do not belong in prompt suppression.
struct AttendedMeetingID: Hashable, Sendable {
    private let room: String

    init?(address: String) {
        guard let link = MeetingLinkParser.observedCallPage(address), link.platform == .googleMeet,
              MeetingLinkParser.matchesObservedPage([address], expected: link) else { return nil }
        room = link.url.lastPathComponent
    }
}

/// Passive observation of the selected page in each supported browser window. It does not
/// create, activate, navigate, or take ownership of browser windows or tabs.
@MainActor
enum ActiveMeetingDetector {
    private static let observationQueue = DispatchQueue(label: "\(Log.subsystem).active-meeting", qos: .userInitiated)

    enum Observation: Sendable, Equatable {
        case samePage, active, activityUnknown, tabChanged, unavailable, ended
    }

    static var accessibilityAvailable: Bool { AXIsProcessTrusted() }

    struct ScanResult {
        var meetings: [ActiveMeeting] = []
        var timedOut = false

        var automaticCandidates: [ActiveMeeting] { timedOut ? [] : meetings }
    }

    static func currentMeetings() -> ScanResult {
        discover(attendedOnly: false)
    }

    static func currentAttendedMeetings() async -> [ActiveMeeting] {
        guard !Task.isCancelled else { return [] }
        let meetings: [ActiveMeeting] = await withCheckedContinuation { continuation in
            observationQueue.async {
                continuation.resume(returning: discover(attendedOnly: true).automaticCandidates)
            }
        }
        return Task.isCancelled ? [] : meetings
    }

    static func currentAttendedTeamsMeetings() async -> [ActiveMeeting] {
        guard !Task.isCancelled else { return [] }
        let meetings: [ActiveMeeting] = await withCheckedContinuation { continuation in
            observationQueue.async {
                continuation.resume(returning: discover(attendedOnly: false).automaticCandidates.filter { $0.platform == .teams })
            }
        }
        return Task.isCancelled ? [] : meetings
    }

    private nonisolated static func discover(attendedOnly: Bool) -> ScanResult {
        guard AXIsProcessTrusted() else { return ScanResult() }
        let apps = MeetingBrowser.allCases.flatMap { browser in
            NSRunningApplication.runningApplications(withBundleIdentifier: browser.rawValue).map {
                (browser: browser, pid: $0.processIdentifier)
            }
        }
        // Independent processes have independent AX budgets. A slow Safari window must
        // not use Chrome's time, or multiply the manual picker's wait by the app count.
        let lock = NSLock()
        var result = ScanResult()
        DispatchQueue.concurrentPerform(iterations: apps.count) { index in
            let (browser, pid) = apps[index]
            let deadline = Date().addingTimeInterval(2)
            let windows = mappedWindows(pid: pid, deadline: deadline, verifyTitles: attendedOnly)
            var found: [ActiveMeeting] = []
            for (window, id) in windows {
                guard Date() < deadline else { break }
                guard let call = activeCall(in: window, browser: browser, deadline: deadline, attendedOnly: attendedOnly) else { continue }
                found.append(ActiveMeeting(windowID: id, title: call.title, browserPID: pid, browser: browser,
                                           link: call.link, address: call.address, window: window, tab: call.tab,
                                           attendedPage: attendedOnly ? call.page : nil))
            }
            let timedOut = Date() >= deadline
            lock.withLock {
                result.meetings.append(contentsOf: found)
                result.timedOut = result.timedOut || timedOut
            }
        }
        result.meetings.sort { $0.windowID < $1.windowID }
        return result
    }

    static func revalidateAttended(_ meeting: ActiveMeeting) async -> Bool {
        guard meeting.attendedPage != nil else { return false }
        return await revalidate(meeting)
    }

    static func revalidate(_ meeting: ActiveMeeting, requireActiveAtEnd: Bool = false) async -> Bool {
        guard !Task.isCancelled else { return false }
        let valid: Bool = await withCheckedContinuation { continuation in
            observationQueue.async {
                continuation.resume(returning: confirmsCaptureSource(meeting, requireActiveAtEnd: requireActiveAtEnd))
            }
        }
        return !Task.isCancelled && valid
    }

    private nonisolated static func confirmsCaptureSource(_ meeting: ActiveMeeting, requireActiveAtEnd: Bool) -> Bool {
        let attended = meeting.attendedPage != nil
        let initial = observation(of: meeting, checkActivity: !attended)
        guard initial == (attended ? .samePage : .active) else { return false }
        let deadline = Date().addingTimeInterval(2)
        // Both independently sampled mappings must agree. Either AX or WindowServer may have
        // been sampled just before overlapping browser windows changed positions.
        for _ in 0..<2 {
            let matches = mappedWindows(pid: meeting.browserPID, deadline: deadline, verifyTitles: true)
            guard matches.contains(where: { $0.id == meeting.windowID && CFEqual($0.window, meeting.window) }) else { return false }
        }
        let checkActivity = attended || requireActiveAtEnd
        return observation(of: meeting, checkActivity: checkActivity) == (checkActivity ? .active : .samePage)
    }

    static func stillShowsCall(_ meeting: ActiveMeeting) async -> Bool {
        await observe(meeting, checkActivity: false) == .samePage
    }

    static func observe(_ meeting: ActiveMeeting, checkActivity: Bool) async -> Observation {
        guard !Task.isCancelled else { return .unavailable }
        return await withCheckedContinuation { continuation in
            observationQueue.async {
                continuation.resume(returning: observation(of: meeting, checkActivity: checkActivity))
            }
        }
    }

    private nonisolated static func windowExists(_ meeting: ActiveMeeting) -> Bool? {
        guard let windows = CGWindowListCopyWindowInfo(.optionIncludingWindow, meeting.windowID) as? [[String: Any]] else { return nil }
        return windows.contains {
            ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == meeting.windowID &&
            ($0[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == meeting.browserPID
        }
    }

    private nonisolated static func observation(of meeting: ActiveMeeting, checkActivity: Bool) -> Observation {
        guard AXIsProcessTrusted() else { return .unavailable }
        guard NSRunningApplication(processIdentifier: meeting.browserPID)?.bundleIdentifier == meeting.browser.rawValue else { return .ended }
        guard let exists = windowExists(meeting) else { return .unavailable }
        guard exists else { return .ended }

        let deadline = Date().addingTimeInterval(checkActivity ? 1.5 : 0.35)
        if !meeting.browser.usesPageAsSelection, tabIsSelected(meeting.tab) == false { return .tabChanged }
        guard let pages = LocalMeetingJoin.chromeTopPages(meeting.window, deadline: deadline, boundAXRequests: true),
              pages.count == 1, let page = pages.first else { return .unavailable }
        guard let selected = selectedDocumentToken(window: meeting.window, page: page.element, browser: meeting.browser, deadline: deadline) else { return .unavailable }
        guard CFEqual(selected, meeting.tab) else { return .tabChanged }
        guard MeetingLinkParser.matchesObservedPage([page.address], expected: meeting.link) else { return .tabChanged }
        if let attendedPage = meeting.attendedPage, !CFEqual(attendedPage, page.element) { return .tabChanged }
        let activity = checkActivity ? callActivity(in: page.element, link: meeting.link, deadline: deadline,
                                                   attendedOnly: meeting.attendedPage != nil) : .samePage
        if !meeting.browser.usesPageAsSelection {
            guard let stillSelected = tabIsSelected(meeting.tab) else { return .unavailable }
            guard stillSelected else { return .tabChanged }
        }
        if checkActivity, activity != .activityUnknown {
            // The browser can replace its page while provider controls are being read.
            let refreshDeadline = Date().addingTimeInterval(0.35)
            guard let fresh = LocalMeetingJoin.chromeTopPages(meeting.window, deadline: refreshDeadline, boundAXRequests: true),
                  fresh.count == 1, let current = fresh.first else { return .unavailable }
            guard CFEqual(current.element, page.element),
                  MeetingLinkParser.matchesObservedPage([current.address], expected: meeting.link) else { return .tabChanged }
            if meeting.attendedPage != nil && !meeting.browser.usesPageAsSelection {
                guard let stillSelected = tabIsSelected(meeting.tab) else { return .unavailable }
                guard stillSelected else { return .tabChanged }
            }
            guard let exists = windowExists(meeting) else { return .unavailable }
            guard exists else { return .ended }
        }
        return activity
    }

    private nonisolated static func tabIsSelected(_ tab: AXUIElement) -> Bool? {
        AXUIElementSetMessagingTimeout(tab, 0.1)
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(tab, kAXValueAttribute as CFString, &value) {
        case .invalidUIElement: return false
        case .success:
            guard let selection = value as? NSNumber, selection.intValue == 0 || selection.intValue == 1 else { return nil }
            return selection.intValue == 1
        default: return nil
        }
    }

    private nonisolated static func mappedWindows(pid: pid_t, deadline: Date,
                                                 verifyTitles: Bool = false) -> [(window: AXUIElement, id: CGWindowID)] {
        guard Date() < deadline else { return [] }
        let application = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(application, 0.1)
        guard let axWindows = LocalMeetingJoin.attribute(application, kAXWindowsAttribute) as? [AXUIElement],
              let serverWindows = LocalMeetingJoin.chromeWindows(pid: pid) else { return [] }
        let windowServer: [(id: CGWindowID, bounds: CGRect, title: String?)] = serverWindows.compactMap { info in
            guard (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let id = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let bounds = info[kCGWindowBounds as String] as? [String: Any],
                  let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
            return (id, frame, info[kCGWindowName as String] as? String)
        }
        guard Set(windowServer.map(\.id)).count == windowServer.count else { return [] }
        var accessibility: [(element: AXUIElement, bounds: CGRect, title: String?)] = []
        for window in axWindows {
            guard Date() < deadline else { return [] }
            AXUIElementSetMessagingTimeout(window, 0.1)
            if let frame = LocalMeetingJoin.windowBounds(window) {
                let title = LocalMeetingJoin.attribute(window, kAXTitleAttribute) as? String
                accessibility.append((window, frame, title))
            }
        }
        let serverIdentities = windowServer.map { ChromeWindowMatching.Window(bounds: $0.bounds, title: $0.title) }
        var titles = accessibility.map(\.title)
        let nativeIdentities = accessibility.map { ChromeWindowMatching.Window(bounds: $0.bounds, title: $0.title) }
        let nativeMatches = ChromeWindowMatching.matches(accessibility: nativeIdentities, windowServer: serverIdentities)
        for index in accessibility.indices {
            guard Date() < deadline else { return [] }
            let window = accessibility[index]
            if let match = nativeMatches[index], !verifyTitles || !titlesContradict(window.title, windowServer[match].title) { continue }
            let overlapping = windowServer.filter { ChromeWindowMatching.boundsMatch($0.bounds, window.bounds) }
            guard !overlapping.isEmpty, let nativeTitle = window.title,
                  let title = corroboratedPageTitle(window.element, nativeTitle: nativeTitle, deadline: deadline),
                  overlapping.contains(where: { $0.title == title }) else { continue }
            titles[index] = title
        }
        let identities = accessibility.indices.map { ChromeWindowMatching.Window(bounds: accessibility[$0].bounds, title: titles[$0]) }
        let matches = ChromeWindowMatching.matches(accessibility: identities, windowServer: serverIdentities)
        guard Date() < deadline else { return [] }
        return accessibility.indices.compactMap { index in
            guard let match = matches[index], !verifyTitles || !titlesContradict(titles[index], windowServer[match].title) else { return nil }
            return (accessibility[index].element, windowServer[match].id)
        }
    }

    private nonisolated static func titlesContradict(_ accessibility: String?, _ windowServer: String?) -> Bool {
        guard let accessibility, !accessibility.isEmpty, let windowServer, !windowServer.isEmpty else { return false }
        return !ChromeWindowMatching.titlesMatch(accessibility, windowServer)
    }

    private nonisolated static func corroboratedPageTitle(_ window: AXUIElement, nativeTitle: String, deadline: Date) -> String? {
        // Chrome may insert accessibility announcements before its app/profile labels. WindowServer
        // keeps the plain title; corroborate it with the sole outer page without reading its contents.
        guard let browserName = ["Google Chrome", "Microsoft Edge"].first(where: { nativeTitle.contains(" - " + $0) }),
              let pages = LocalMeetingJoin.chromeTopPages(window, deadline: deadline, boundAXRequests: true),
              pages.count == 1, let page = pages.first,
              let title = LocalMeetingJoin.attribute(page.element, kAXTitleAttribute) as? String, !title.isEmpty,
              nativeTitle.hasPrefix(title + " - ") else { return nil }
        let adornments = nativeTitle.dropFirst(title.count + 3)
        guard adornments.components(separatedBy: " - ").contains(browserName) else { return nil }
        return title
    }

    private nonisolated static func selectedDocumentToken(window: AXUIElement, page: AXUIElement,
                                                         browser: MeetingBrowser, deadline: Date) -> AXUIElement? {
        browser.usesPageAsSelection ? page : LocalMeetingJoin.selectedBrowserTab(window, deadline: deadline, nestedGroups: browser == .edge)
    }

    private nonisolated static func activeCall(in window: AXUIElement, browser: MeetingBrowser, deadline: Date, attendedOnly: Bool)
        -> (link: MeetingLink, tab: AXUIElement, page: AXUIElement, title: String, address: String)? {
        guard let pages = LocalMeetingJoin.chromeTopPages(window, deadline: deadline, boundAXRequests: true),
              pages.count == 1, let page = pages.first,
              let link = MeetingLinkParser.observedCallPage(page.address),
              !attendedOnly || link.platform == .googleMeet,
              MeetingLinkParser.matchesObservedPage([page.address], expected: link),
              let tab = selectedDocumentToken(window: window, page: page.element, browser: browser, deadline: deadline),
              callActivity(in: page.element, link: link, deadline: deadline, attendedOnly: attendedOnly) == .active else { return nil }
        let title = displayTitle(page: page.element, tab: tab, link: link)
        guard let fresh = LocalMeetingJoin.chromeTopPages(window, deadline: deadline, boundAXRequests: true),
              fresh.count == 1, let currentPage = fresh.first, CFEqual(currentPage.element, page.element),
              MeetingLinkParser.matchesObservedPage([currentPage.address], expected: link),
              let current = selectedDocumentToken(window: window, page: currentPage.element, browser: browser, deadline: deadline),
              CFEqual(current, tab),
              !attendedOnly || browser.usesPageAsSelection || tabIsSelected(tab) == true else { return nil }
        return (link, tab, currentPage.element, title, currentPage.address)
    }

    private nonisolated static func callActivity(in page: AXUIElement, link: MeetingLink, deadline: Date,
                                                attendedOnly: Bool) -> Observation {
        // Keep the time budget even when one chat or participants container has hundreds of children.
        let nodeLimit = attendedOnly ? 5_000 : 1_500
        var queue: [(element: AXUIElement, depth: Int)] = [(page, 0)]
        var index = 0
        var labels: [String] = []
        var departure = false
        var attended = GoogleMeetAttendedControls()
        while index < queue.count, Date() < deadline {
            let (node, depth) = queue[index]
            index += 1
            AXUIElementSetMessagingTimeout(node, 0.1)
            guard let role = LocalMeetingJoin.attribute(node, kAXRoleAttribute) as? String else { return .unavailable }
            // Spoken words in Meet's live caption region cannot attest to the call's status.
            if attendedOnly, role == kAXGroupRole,
               LocalMeetingJoin.string(node, kAXSubroleAttribute) == "AXLandmarkRegion",
               LocalMeetingJoin.label(node) == "captions" { continue }
            if role == "AXWebArea", depth > 0 {
                // Zoom's web client can embed the same call. An unrelated embedded page cannot prove a call.
                guard link.platform == .zoom,
                      let value = LocalMeetingJoin.attribute(node, kAXURLAttribute) ?? LocalMeetingJoin.attribute(node, kAXDocumentAttribute),
                      let address = (value as? URL)?.absoluteString ?? (value as? String),
                      MeetingLinkParser.matchesObservedPage([address], expected: link) else { continue }
            }
            if role == kAXButtonRole {
                let enabled = LocalMeetingJoin.attribute(node, kAXEnabledAttribute) as? Bool
                if attendedOnly {
                    attended.recordButton(LocalMeetingJoin.label(node), enabled: enabled == true)
                } else if enabled != false {
                    labels.append(LocalMeetingJoin.label(node))
                    if MeetingCallControls.active(platform: link.platform, labels: labels) { return .active }
                }
            }
            if role == kAXStaticTextRole || role == "AXHeading" || role == "AXAlert" {
                if attendedOnly {
                    attended.recordStatus(LocalMeetingJoin.label(node))
                    attended.recordStatus(LocalMeetingJoin.string(node, kAXValueAttribute))
                } else if !departure {
                    departure = MeetingCallControls.indicatesDeparture(LocalMeetingJoin.label(node)) ||
                        MeetingCallControls.indicatesDeparture(LocalMeetingJoin.string(node, kAXValueAttribute))
                }
            }
            if attendedOnly, attended.isBlocked { return .ended }
            guard let children = LocalMeetingJoin.checkedChildren(node) else { return .unavailable }
            guard attendedOnly || children.count <= 200,
                  queue.count + children.count <= nodeLimit, depth < 25 || children.isEmpty else { return .activityUnknown }
            queue.append(contentsOf: children.map { ($0, depth + 1) })
        }
        if index == queue.count, departure { return .ended }
        guard index == queue.count, Date() < deadline else { return .unavailable }
        if attendedOnly, attended.isJoined { return .active }
        return .activityUnknown
    }

    private nonisolated static func displayTitle(page: AXUIElement, tab: AXUIElement, link: MeetingLink) -> String {
        for element in [page, tab] {
            let title = LocalMeetingJoin.string(element, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty { return String(title.prefix(120)) }
        }
        switch link.platform {
        case .googleMeet: return "Google Meet"
        case .zoom: return "Zoom"
        case .teams: return "Microsoft Teams"
        }
    }
}

/// English control labels from the Google Meet web app. Other providers and
/// unknown control labels cannot identify an attended call.
struct GoogleMeetAttendedControls {
    private var leave = false
    private var present = false
    private(set) var isBlocked = false

    var isJoined: Bool { leave && present && !isBlocked }

    mutating func recordButton(_ value: String, enabled: Bool) {
        let label = normalized(value)
        if matches(label, ["join now", "join now without camera", "ask to join", "join meeting", "join here too",
                           "switch here", "cancel request", "rejoin", "rejoin meeting", "return to home screen"]) {
            isBlocked = true
        }
        guard enabled else { return }
        leave = leave || matches(label, ["leave call"])
        present = present || matches(label, ["present now", "share screen", "stop presenting", "stop sharing"])
    }

    mutating func recordStatus(_ value: String) {
        let label = normalized(value)
        if MeetingCallControls.indicatesDeparture(label) ||
            ["ready to join", "asking to join", "you're asking to join", "you are asking to join", "asking to be let in",
             "waiting for the host", "waiting for the host to let you in", "waiting to be let in",
             "waiting for someone to let you in", "someone will let you in soon", "please wait until a meeting host lets you in",
             "you'll join the call when someone lets you in", "you're not allowed to join this meeting",
             "your request to join was denied", "request to join was denied", "you can't join this video call",
             "can't join this video call", "you cannot join this meeting", "cannot join this meeting",
             "no one responded to your request"].contains(label) {
            isBlocked = true
        }
    }

    private func normalized(_ value: String) -> String {
        value.lowercased().replacingOccurrences(of: "’", with: "'")
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".!?…")))
    }

    private func matches(_ value: String, _ labels: [String]) -> Bool {
        labels.contains { value == $0 || value.hasPrefix($0 + " (") || value.hasPrefix($0 + ",") }
    }
}
