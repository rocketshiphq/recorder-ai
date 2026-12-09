import Foundation
import ReelCore

@MainActor
enum MeetingAttendeeCopyService {
    private struct Request: Encodable {
        var action: String
        var recording_id: String
        var calendar: MeetingCalendarReference
        var size: Int?
        var content_type: String?
    }

    private struct Response: Decodable {
        var status: String
        var upload_url: URL?
        var delivered_count: Int?
        var unresolved_count: Int?
        var retryable: Bool?
        var retry_after_seconds: Int?
    }

    static func send(_ recording: Recording, file: URL, stillCurrent: @MainActor () -> Bool) async throws -> MeetingAttendeeCopy {
        guard var copy = recording.meeting?.attendeeCopy, let owner = recording.meeting?.ownerUserID,
              let id = UUID(uuidString: recording.id) else { throw CancellationError() }
        let endpoint = CloudConfig.default.meetingServiceURL.appendingPathComponent("calendar/attendee-copy")
        let values = try file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard values.isRegularFile == true, let size = values.fileSize, size > 0 else { throw Failure.unavailable }
        let contentType = recording.meeting?.audioOnly == true ? "audio/mp4" : "video/mp4"
        let session = URLSession(configuration: .ephemeral, delegate: AttendeeCopyRedirectBlocker(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }

        func checkCurrent() async throws {
            try Task.checkCancellation()
            guard stillCurrent(), await CloudAuth.shared.current?.userID == owner else { throw CancellationError() }
        }

        func post(_ action: String) async throws -> Response {
            try await checkCurrent()
            let auth = try await CloudAuth.shared.validSession()
            try await checkCurrent()
            guard auth.userID == owner else { throw CancellationError() }
            var request = URLRequest(url: endpoint, timeoutInterval: 90)
            request.httpMethod = "POST"
            request.setValue("Bearer \(auth.idToken)", forHTTPHeaderField: "Authorization")
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(Request(action: action, recording_id: id.uuidString.lowercased(),
                calendar: copy.calendar, size: action == "prepare" ? size : nil, content_type: action == "prepare" ? contentType : nil))
            let (body, response) = try await session.data(for: request)
            try await checkCurrent()
            guard response.url == endpoint, (response as? HTTPURLResponse)?.statusCode == 200 else { throw Failure.unavailable }
            return try JSONDecoder().decode(Response.self, from: body)
        }

        var result = try await post("prepare")
        if result.status == "upload_required" {
            guard let url = result.upload_url, isStorageUpload(url) else { throw Failure.unavailable }
            try await checkCurrent()
            var request = URLRequest(url: url, timeoutInterval: 600)
            request.httpMethod = "PUT"
            request.setValue(contentType, forHTTPHeaderField: "Content-Type")
            request.setValue(String(size), forHTTPHeaderField: "Content-Length")
            let (_, response) = try await session.upload(for: request, fromFile: file)
            guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else { throw Failure.unavailable }
            result = try await post("complete")
        } else if result.status == "uploaded" {
            result = try await post("complete")
        }

        guard let status = MeetingAttendeeCopy.Status(rawValue: result.status), !status.canRetry else { throw Failure.unavailable }
        let sent = status == .delivered || status == .partiallyDelivered
        guard !sent || (result.delivered_count ?? 0) > 0 else { throw Failure.unavailable }
        copy.status = result.retryable == true && !sent ? .failed : status
        copy.deliveredCount = sent ? result.delivered_count : nil
        copy.unresolvedCount = result.unresolved_count
        let retrySeconds = min(3_600, max(60, result.retry_after_seconds ?? 300))
        copy.retryAt = result.retryable == true ? Date().addingTimeInterval(TimeInterval(retrySeconds)) : nil
        return copy
    }

    private static func isStorageUpload(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "https", parts.host == "storage.googleapis.com", parts.port == nil,
              parts.user == nil, parts.password == nil, parts.fragment == nil,
              parts.percentEncodedPath.range(of: #"^/upload/storage/v1/b/[a-z0-9._-]+/o$"#, options: .regularExpression) != nil,
              let query = parts.queryItems else { return false }
        return query.filter { $0.name == "uploadType" }.map(\.value) == ["resumable"] &&
            query.filter { $0.name == "upload_id" }.count == 1 &&
            query.first { $0.name == "upload_id" }?.value?.isEmpty == false
    }

    private enum Failure: Error { case unavailable }
}

private final class AttendeeCopyRedirectBlocker: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
