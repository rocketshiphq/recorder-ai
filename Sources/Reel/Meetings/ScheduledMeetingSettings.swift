import Foundation

enum ScheduledMeetingMode: String, CaseIterable, Identifiable {
    case automatic, manual

    var id: Self { self }

    var title: String {
        switch self {
        case .automatic: "Record with the Notetaker bot"
        case .manual: "Let me start notes myself"
        }
    }

    var explanation: String {
        switch self {
        case .automatic:
            "The bot joins supported Google Calendar calls as a visible participant and records audio after admission, even when your Mac is asleep. Your Mac never starts recording automatically."
        case .manual:
            "You decide when to start taking notes for scheduled meetings."
        }
    }

    static func current(settingsChecked: Bool, local: Bool, cloud: Bool) -> Self? {
        guard settingsChecked else { return nil }
        return cloud ? .automatic : .manual
    }
}

enum ScheduledDesktopCalendarRequest {
    static func feed(base: URL, localFirst: Bool, botFirst: Bool = false) -> URL {
        var query = [URLQueryItem(name: "local_entry", value: "1")]
        if botFirst { query.append(URLQueryItem(name: "bot_first", value: "1")) }
        else if localFirst { query.append(URLQueryItem(name: "local_first", value: "1")) }
        return base.appendingPathComponent("calendar/desktop").appending(queryItems: query)
    }

    static func readiness(base: URL, token: String, scopeRevision: String?) throws -> URLRequest {
        var body: [String: Any] = ["recording_enabled_by_user": true]
        if let scopeRevision { body["scope_revision"] = scopeRevision }
        return try post(url: base.appendingPathComponent("calendar/desktop/ready"), token: token, body: body, timeout: 5)
    }

    static func claim(base: URL, eventID: String, entry: Bool, localFirst: Bool,
                      action: String, claimID: String, token: String) throws -> URLRequest {
        let endpoint = entry ? "entry" : "claim"
        var body: [String: Any] = ["action": action, "claim_id": claimID, "recording_enabled_by_user": true]
        if localFirst { body["local_first"] = true }
        return try post(url: base.appendingPathComponent("calendar/desktop/\(eventID)/\(endpoint)"),
                        token: token, body: body, timeout: 12)
    }

    private static func post(url: URL, token: String, body: [String: Any], timeout: TimeInterval) throws -> URLRequest {
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return request
    }
}

struct CloudScheduledMeetingSettings: Decodable {
    enum ConsentMode: String, Decodable {
        case ask, approved
    }

    struct CalendarConfiguration: Decodable {
        let enabled: Bool
        let consentMode: ConsentMode
        let scopeRevision: String
        let calendarIDs: [String]

        enum CodingKeys: String, CodingKey {
            case enabled
            case consentMode = "consent_mode"
            case scopeRevision = "scope_revision"
            case calendarIDs = "calendar_ids"
        }
    }

    struct Capabilities: Decodable {
        let bot: Bool
        let cloudProviders: [String]
        let desktopLocalFirst: Bool?

        enum CodingKeys: String, CodingKey {
            case bot
            case cloudProviders = "cloud_providers"
            case desktopLocalFirst = "desktop_local_first"
        }
    }

    let config: CalendarConfiguration?
    let capabilities: Capabilities

    var cloudApproved: Bool { config?.enabled == true && config?.consentMode == .approved }
    var canEnableCloud: Bool { config?.enabled == true && capabilities.bot && !capabilities.cloudProviders.isEmpty }
}
