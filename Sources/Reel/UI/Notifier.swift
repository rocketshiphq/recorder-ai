import AppKit
import UserNotifications
import ReelCore

/// macOS notifications; clicking one opens its link.
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()
    static var enabled = true

    func setUp() {
        guard Bundle.main.bundleIdentifier != nil else { return }
        let takeNotes = UNNotificationAction(identifier: "takeLocalNotes", title: "Take notes on this Mac", options: [.foreground])
        let category = UNNotificationCategory(identifier: "notetakerAdmission", actions: [takeNotes],
                                              intentIdentifiers: [], options: [])
        UNUserNotificationCenter.current().setNotificationCategories([category])
        UNUserNotificationCenter.current().delegate = self
    }

    func requestPermission() {
        guard Bundle.main.bundleIdentifier != nil else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            Log.app.info("Notifications \(granted ? "allowed" : "not allowed")")
        }
    }

    static func post(title: String, body: String, url: URL?) {
        guard enabled, Bundle.main.bundleIdentifier != nil else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        if let url { content.userInfo = ["url": url.absoluteString] }
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    @MainActor
    func offerCloudStatus(for meeting: CloudCalendarMeeting, owner: String) async {
        let now = Date()
        guard Self.enabled, Bundle.main.bundleIdentifier != nil,
              let notice = meeting.captureNotice(at: now) else { return }
        let key = "meetingCaptureNotices." + owner
        let defaults = OrganizationState.defaults
        let previous = defaults.dictionary(forKey: key) as? [String: Double] ?? [:]
        let fallback = notice == .failure && meeting.permitsLocalFallback(at: now)
        let id = meeting.id + "-" + notice.rawValue + (fallback ? "-fallback" : "")
        guard previous[id] == nil else { return }
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
        } else if settings.authorizationStatus == .denied { return }
        guard AppModel.shared.account?.userID == owner, meeting.captureNotice(at: Date()) == notice else { return }
        let content = UNMutableNotificationContent()
        switch notice {
        case .preparing:
            content.title = "Notetaker is preparing to join"
            content.body = "Check the meeting status before relying on the bot for notes."
        case .awaitingAdmission:
            content.title = "Notetaker is waiting for the host"
            content.body = "If everyone agrees to recording, ask the host to admit the bot."
        case .waitingForAudio:
            content.title = "Notetaker joined the call"
            content.body = "Check that audio recording starts."
        case .silence:
            content.title = "No meeting audio detected"
            content.body = "Check whether Notetaker is receiving audio from the call."
        case .stale:
            content.title = "Meeting recording status is unconfirmed"
            content.body = "Check whether Notetaker is still in the call and recording."
        case .failure:
            content.title = meeting.admissionMessage ?? "Notetaker could not finish this call"
            content.body = "Check the meeting status. Only part of the call may have been recorded."
        }
        if fallback, let failedAt = meeting.failedAt {
            content.body = "Take notes on this Mac while you’re in the call."
            content.categoryIdentifier = "notetakerAdmission"
            content.userInfo = ["event": meeting.id, "owner": owner, "expires": min(meeting.end, failedAt.addingTimeInterval(180)).timeIntervalSince1970]
        } else if let url = CloudConfig.default.notetakerCalendarURL {
            content.userInfo = ["url": url.absoluteString]
        }
        content.sound = .default
        do {
            try await center.add(UNNotificationRequest(identifier: "capture-" + id, content: content, trigger: nil))
            var shown = (defaults.dictionary(forKey: key) as? [String: Double] ?? [:]).filter { $0.value > now.timeIntervalSince1970 }
            shown[id] = meeting.end.timeIntervalSince1970
            defaults.set(shown, forKey: key)
        } catch { /* Notifications can be disabled by the operating system. */ }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler done: @escaping () -> Void) {
        if response.notification.request.content.categoryIdentifier == "notetakerAdmission" {
            let info = response.notification.request.content.userInfo
            let action = response.actionIdentifier
            if (action == UNNotificationDefaultActionIdentifier || action == "takeLocalNotes"),
               let owner = info["owner"] as? String, let id = info["event"] as? String,
               let expiry = info["expires"] as? Double, Date().timeIntervalSince1970 < expiry,
               id.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil {
                Task { @MainActor in
                    guard AppModel.shared.account?.userID == owner else { return }
                    if let url = URL(string: "reel-notetaker://record-open-call?id=" + id) { NSWorkspace.shared.open(url) }
                }
            }
            done()
            return
        }
        if let s = response.notification.request.content.userInfo["url"] as? String, let url = URL(string: s) { NSWorkspace.shared.open(url) }
        done()
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler done: @escaping (UNNotificationPresentationOptions) -> Void) {
        done([.banner, .sound])
    }
}

enum Sound {
    enum Cue { case start, pause, stop }
    static var enabled = true
    static func play(_ cue: Cue) {
        guard enabled else { return }
        let name: String = switch cue {
        case .start: "Tink"
        case .pause: "Pop"
        case .stop: "Glass"
        }
        NSSound(named: NSSound.Name(name))?.play()
    }
}
