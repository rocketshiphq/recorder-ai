import Foundation
import CryptoKit
import ReelCore

/// Indexes Mac meetings. Private content sync is separate from attendee delivery.
@MainActor
enum MeetingPortalIndex {
    private static let endpoint = CloudConfig.default.meetingServiceURL.appendingPathComponent("meetings")
    private static var operationTails: [String: Task<Bool, Never>] = [:]
    private static var operationIDs: [String: UUID] = [:]
    private static var removedIDs = Set<String>()

    private static var backfill: Task<Void, Never>?
    private static var synced = Set<String>()

    static func syncEnabled(_ owner: String) -> Bool {
        OrganizationState.defaults.bool(forKey: "privateMeetingSync." + owner)
    }

    static func setSync(_ enabled: Bool, owner: String) {
        guard owner == AppModel.shared.account?.userID else { return }
        OrganizationState.defaults.set(enabled, forKey: "privateMeetingSync." + owner)
        if enabled { syncExisting(owner) }
    }

    static func syncExisting(_ owner: String) {
        guard syncEnabled(owner), backfill == nil else { return }
        backfill = Task { @MainActor in
            defer { backfill = nil }
            let model = AppModel.shared
            let recordings = model.recordings.filter {
                $0.meeting?.ownerUserID == owner && !$0.usesOnDeviceMeetingTranscription &&
                $0.discardRequested != true && $0.meeting?.resumeTake == nil &&
                ($0.captureState == .complete || $0.captureState == .recovered)
            }.sorted { $0.createdAt > $1.createdAt }.prefix(200)
            for recording in recordings where !synced.contains(recording.id) {
                guard owner == model.account?.userID, syncEnabled(owner) else { break }
                if await publish(recording) { synced.insert(recording.id) }
            }
        }
    }

    @discardableResult
    static func publish(_ recording: Recording) async -> Bool {
        let id = recording.id
        guard !recording.usesOnDeviceMeetingTranscription, !removedIDs.contains(id) else { return false }
        let previous = operationTails[id]
        let token = UUID()
        let task = Task { @MainActor in
            _ = await previous?.value
            guard !removedIDs.contains(id), recording.isMeeting,
                  let latest = AppModel.shared.recording(id: id), latest.isMeeting,
                  latest.meeting?.ownerUserID != nil,
                  UUID(uuidString: latest.id) != nil,
                  await CloudAuth.shared.current != nil else { return false }
            return await sendPublish(latest)
        }
        operationTails[id] = task
        operationIDs[id] = token
        let result = await task.value
        clearOperation(id, token: token)
        return result
    }

    @discardableResult
    static func remove(_ recording: Recording) async -> Bool {
        let id = recording.id
        guard !recording.usesOnDeviceMeetingTranscription else { return false }
        removedIDs.insert(id)
        let previous = operationTails[id]
        let token = UUID()
        let task = Task { @MainActor in
            _ = await previous?.value
            return await sendRemove(recording)
        }
        operationTails[id] = task
        operationIDs[id] = token
        let result = await task.value
        clearOperation(id, token: token)
        return result
    }

    private static func sendPublish(_ latest: Recording) async -> Bool {
        do {
            let session = try await CloudAuth.shared.validSession()
            guard !removedIDs.contains(latest.id),
                  let current = AppModel.shared.recording(id: latest.id), current.isMeeting,
                  !current.usesOnDeviceMeetingTranscription, current.discardRequested != true,
                  current.meeting?.ownerUserID == session.userID,
                  !current.hasPublishableShareID || current.matchesPublisher(session.userID) else { return false }
            var payload: [String: Any] = [
                "id": current.id,
                "title": current.title,
                "started_at": ISO8601DateFormatter().string(from: current.createdAt),
                "duration_seconds": current.durationSeconds,
                "transcript_status": current.transcriptStatus.rawValue,
                "recording_source": "mac",
            ]
            if current.hasPublishableShareID, ShareLinks.isValidShareID(current.shareID) {
                payload["share_id"] = current.shareID.lowercased()
            }
            if syncEnabled(session.userID) {
                payload["interrupted"] = current.meeting?.captureStopReason?.isInterruption == true
            }
            guard await send(payload: payload, method: "POST", id: latest.id, token: session.idToken,
                             successMessage: "Meeting portal metadata synced") else { return false }
            guard syncEnabled(session.userID) else { return true }
            return try await syncContent(current, owner: session.userID)
        } catch {
            // Avoid logging request data, titles, tokens, or server response details.
            Log.cloud.info("Meeting portal metadata sync failed")
            return false
        }
    }

    private static func syncContent(_ recording: Recording, owner: String) async throws -> Bool {
        let model = AppModel.shared
        let generation = model.accountGeneration
        let id = recording.id
        let base = endpoint.appendingPathComponent(id.lowercased()).appendingPathComponent("private")
        let library = model.library
        let audio = library.videoURL(for: recording)
        let info = try? audio.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey])
        let bytes = recording.meeting?.audioOnly == true ? (info?.fileSize ?? 0) : 0
        let version = SHA256.hash(data: Data("\(id)-\(bytes)-\(info?.contentModificationDate?.timeIntervalSince1970 ?? 0)".utf8))
            .map { String(format: "%02x", $0) }.joined()
        let text = (try? String(contentsOf: library.transcriptTextURL(for: recording), encoding: .utf8)) ?? ""
        let body: [String: Any] = ["summary": recording.summary ?? "", "transcript": text,
                                   "audio_bytes": bytes, "audio_version": version]
        func upload(_ url: URL, data: Data, type: String) async throws -> Int {
            let session = try await CloudAuth.shared.validSession()
            guard owner == session.userID, model.accountGeneration == generation, syncEnabled(owner),
                  !removedIDs.contains(id), let latest = model.recording(id: id),
                  latest.meeting?.ownerUserID == owner, latest.discardRequested != true,
                  !latest.usesOnDeviceMeetingTranscription else { throw CancellationError() }
            var request = URLRequest(url: url, timeoutInterval: 90)
            request.httpMethod = "POST"
            request.setValue("Bearer " + session.idToken, forHTTPHeaderField: "Authorization")
            request.setValue(type, forHTTPHeaderField: "Content-Type")
            request.httpBody = data
            let (response, status) = try await URLSession.shared.data(for: request, delegate: RedirectBlocker())
            guard (status as? HTTPURLResponse)?.statusCode == 200,
                  let fields = try JSONSerialization.jsonObject(with: response) as? [String: Int],
                  let offset = fields["uploaded"] else { throw URLError(.badServerResponse) }
            return offset
        }
        var offset = try await upload(base, data: JSONSerialization.data(withJSONObject: body), type: "application/json")
        if offset == bytes { return true }
        let size = 4 * 1024 * 1024
        guard offset >= 0, offset < bytes, offset % size == 0 else { return false }
        let file = try FileHandle(forReadingFrom: audio)
        defer { try? file.close() }
        try file.seek(toOffset: UInt64(offset))
        while offset < bytes {
            guard let data = try file.read(upToCount: min(size, bytes - offset)), !data.isEmpty else { return false }
            let url = base.appendingPathComponent(String(offset / size)).appending(queryItems: [URLQueryItem(name: "version", value: version)])
            let next = try await upload(url, data: data, type: "audio/mp4")
            guard next == offset + data.count else { return false }
            offset = next
        }
        return true
    }

    private static func sendRemove(_ recording: Recording) async -> Bool {
        guard recording.isMeeting, UUID(uuidString: recording.id) != nil,
              let owner = recording.meeting?.ownerUserID else { return false }
        do {
            let session = try await CloudAuth.shared.validSession()
            guard owner == session.userID else { return false }
            return await send(payload: nil, method: "DELETE", id: recording.id, token: session.idToken,
                              successMessage: "Meeting portal metadata removed")
        } catch {
            Log.cloud.info("Meeting portal metadata removal failed")
            return false
        }
    }

    private static func send(payload: [String: Any]?, method: String, id: String, token: String,
                             successMessage: String) async -> Bool {
        let url = method == "DELETE" ? endpoint.appendingPathComponent(id) : endpoint
        var request = URLRequest(url: url, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        if let payload {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: payload)
            guard request.httpBody != nil else {
                Log.cloud.info("Meeting portal metadata sync failed")
                return false
            }
        }
        do {
            let (_, response) = try await URLSession.shared.data(for: request, delegate: RedirectBlocker())
            guard let response = response as? HTTPURLResponse,
                  (200..<300).contains(response.statusCode) else {
                Log.cloud.info("Meeting portal metadata request failed")
                return false
            }
            Log.cloud.info("\(successMessage, privacy: .public)")
            return true
        } catch {
            // Avoid logging request data, titles, tokens, or server response details.
            Log.cloud.info("Meeting portal metadata request failed")
            return false
        }
    }

    private static func clearOperation(_ id: String, token: UUID) {
        guard operationIDs[id] == token else { return }
        operationIDs[id] = nil
        operationTails[id] = nil
    }
}

/// Prevents URLSession from forwarding the bearer token to a redirect destination.
private final class RedirectBlocker: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
