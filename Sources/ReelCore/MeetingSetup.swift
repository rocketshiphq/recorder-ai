import Foundation

/// Presentation history is separate from permission readiness and recording consent.
public enum MeetingSetupIntroduction {
    public static let currentVersion = 1
    public static let defaultsKey = "meetingSetup.lastPresentedVersion"

    public static func shouldPresent(lastPresentedVersion: Int) -> Bool {
        lastPresentedVersion < currentVersion
    }
}

/// A snapshot of prerequisites; evaluating it never requests access or enables recording.
public struct MeetingSetupReadiness: Equatable, Sendable {
    public enum Blocker: Equatable, Sendable {
        case calendarPermission, calendarSelection, screenRecording, accessibility, chrome
    }

    public let calendarAccessAllowed: Bool
    public let googleCalendarCount: Int
    public let selectedCalendarCount: Int
    public let screenCaptureVerified: Bool
    public let accessibilityAllowed: Bool
    public let chromeAvailable: Bool

    public init(calendarAccessAllowed: Bool, selectedCalendarCount: Int, screenCaptureVerified: Bool,
                accessibilityAllowed: Bool, chromeAvailable: Bool, googleCalendarCount: Int = 0) {
        self.googleCalendarCount = googleCalendarCount
        self.calendarAccessAllowed = calendarAccessAllowed
        self.selectedCalendarCount = selectedCalendarCount
        self.screenCaptureVerified = screenCaptureVerified
        self.accessibilityAllowed = accessibilityAllowed
        self.chromeAvailable = chromeAvailable
    }

    public var blockers: [Blocker] {
        var result: [Blocker] = []
        if googleCalendarCount == 0 && !calendarAccessAllowed { result.append(.calendarPermission) }
        if googleCalendarCount == 0 && selectedCalendarCount <= 0 { result.append(.calendarSelection) }
        if !screenCaptureVerified { result.append(.screenRecording) }
        if !accessibilityAllowed { result.append(.accessibility) }
        if !chromeAvailable { result.append(.chrome) }
        return result
    }

    public var isReady: Bool { blockers.isEmpty }
}

public enum MeetingSetupJoining {
    public static func manuallyPaused(owner: String?, defaults: UserDefaults) -> Bool {
        guard let owner else { return false }
        return defaults.bool(forKey: "meetingCalendar.scheduledMacPaused." + owner)
    }

    public static func setManuallyPaused(_ value: Bool, owner: String, defaults: UserDefaults) {
        let key = "meetingCalendar.scheduledMacPaused." + owner
        if value { defaults.set(true, forKey: key) } else { defaults.removeObject(forKey: key) }
    }

    public static func shouldMonitorInBackground(defaults: UserDefaults) -> Bool {
        let owner = defaults.string(forKey: "meetingCalendar.standingConsentOwner")
        return defaults.bool(forKey: "meetingCalendar.localReminders") ||
            (CalendarSelection.load(from: defaults).savedIDs != nil && defaults.bool(forKey: "meetingCalendar.standingConsent") &&
             !manuallyPaused(owner: owner, defaults: defaults))
    }

    /// Standing consent remains essential when inheriting an existing approved cloud setup.
    public static func allowsAutomaticJoining(localOptIn: Bool, localFirstApproved: Bool,
                                              standingConsent: Bool, manuallyPaused: Bool) -> Bool {
        standingConsent && !manuallyPaused && (localOptIn || localFirstApproved)
    }
}

/// Local exceptions are keyed by calendar occurrence so later instances of a series still join.
public struct MeetingOccurrenceSkips {
    private let preference: String?
    private var ends: [String: Double]

    public init(owner: String?, defaults: UserDefaults, now: Date = Date()) {
        preference = owner.map { "meetingCalendar.skipped." + $0 }
        ends = preference.flatMap { defaults.dictionary(forKey: $0) as? [String: Double] } ?? [:]
        ends = ends.filter { $0.value > now.timeIntervalSince1970 }
    }

    public func contains(_ occurrence: String) -> Bool { ends[occurrence] != nil }

    public mutating func set(_ skipped: Bool, occurrence: String, end: Date, defaults: UserDefaults, now: Date = Date()) {
        guard let preference, end > now else { return }
        ends = ends.filter { $0.value > now.timeIntervalSince1970 }
        ends[occurrence] = skipped ? end.timeIntervalSince1970 : nil
        defaults.set(ends, forKey: preference)
    }
}
