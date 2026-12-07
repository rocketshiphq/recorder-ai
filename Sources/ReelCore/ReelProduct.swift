import Foundation
import Synchronization

/// Recorder AI makes and shares screen recordings. Notetaker AI joins,
/// records and documents meetings.
public enum ReelProduct: String, Sendable {
    case recorder, notetaker

    private static let selected = Mutex<ReelProduct?>(nil)

    public static var current: ReelProduct {
        selected.withLock { $0 ?? .recorder }
    }

    /// The executable selects its product before entering the shared app runtime.
    package static func select(_ product: ReelProduct) {
        selected.withLock {
            precondition($0 == nil, "The executable has already selected a product")
            $0 = product
        }
    }

    public init(infoValue: Any?) {
        self = (infoValue as? String).flatMap(ReelProduct.init(rawValue:)) ?? .recorder
    }

    public var displayName: String { self == .notetaker ? "Notetaker AI" : "Recorder AI" }
    public var urlScheme: String { self == .notetaker ? "reel-notetaker" : "reel" }

    /// Both apps use Recorder AI's preferences and meeting choices. Each app has its own Keychain service.
    public static let stateBundleID = stateBundleID(
        shared: Bundle.main.object(forInfoDictionaryKey: "ReelStateBundleID"), own: Bundle.main.bundleIdentifier)

    public static func stateBundleID(shared: Any?, own: String?) -> String {
        if let shared = shared as? String, !shared.isEmpty { return shared }
        return own ?? "org.reel.app"
    }

    public static func notetakerBundleID(stateBundleID: String) -> String { stateBundleID + ".notetaker" }

    /// Notetaker owns meetings. Recorder owns screen recordings, and keeps
    /// handling meetings only on a Mac where Notetaker is not installed, so an
    /// updated Recorder alone behaves as before.
    public func owns(meeting: Bool, notetakerInstalled: Bool) -> Bool {
        switch self {
        case .notetaker: return meeting
        case .recorder: return !meeting || !notetakerInstalled
        }
    }
}
