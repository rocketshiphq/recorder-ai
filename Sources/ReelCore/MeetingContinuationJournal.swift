import Foundation

/// A pending cleanup, kept independently of a draft that may be canceled or recovered.
public struct MeetingContinuationReceipt: Codable, Equatable, Sendable {
    public let claimID: UUID
    public let eventID: String
    public let recordingID: String
    public let ownerID: String
    public let createdAt: Date

    public init(claimID: UUID, eventID: String, recordingID: String, ownerID: String, createdAt: Date = Date()) {
        self.claimID = claimID
        self.eventID = eventID
        self.recordingID = recordingID
        self.ownerID = ownerID
        self.createdAt = createdAt
    }

    private static let journalName = ".meeting-continuation-claims"

    public func persist(in library: LibraryStore) throws {
        guard eventID.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              !recordingID.isEmpty, !ownerID.isEmpty else { throw CocoaError(.fileWriteInvalidFileName) }
        let directory = library.root.appendingPathComponent(Self.journalName, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        try ReelJSON.encoder.encode(self).write(to: Self.location(claimID, in: library), options: .atomic)
    }

    public static func abandoned(owner: String, in library: LibraryStore) -> [Self] {
        let directory = library.root.appendingPathComponent(journalName, isDirectory: true)
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.compactMap { url in
            guard url.pathExtension == "json", let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent),
                  let receipt = read(id, in: library), receipt.ownerID == owner,
                  receipt.eventID.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
                  !receipt.recordingID.isEmpty, !library.isCaptureLive(receipt.recordingID) else { return nil }
            return receipt
        }
    }

    public func remove(from library: LibraryStore) {
        guard let stored = Self.read(claimID, in: library), stored.ownerID == ownerID,
              stored.eventID == eventID, stored.recordingID == recordingID else { return }
        try? FileManager.default.removeItem(at: Self.location(claimID, in: library))
    }

    private static func read(_ id: UUID, in library: LibraryStore) -> Self? {
        guard let data = try? Data(contentsOf: location(id, in: library)),
              let value = try? ReelJSON.decoder.decode(Self.self, from: data), value.claimID == id else { return nil }
        return value
    }

    private static func location(_ id: UUID, in library: LibraryStore) -> URL {
        library.root.appendingPathComponent(journalName, isDirectory: true).appendingPathComponent(id.uuidString + ".json")
    }
}
