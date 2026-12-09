import CoreGraphics
import Foundation

/// Bind Accessibility windows to WindowServer windows after the caller filters by owner.
public enum ChromeWindowMatching {
    public struct Window {
        public let bounds: CGRect
        fileprivate let title: String?

        public init(bounds: CGRect, title: String?) {
            self.bounds = bounds
            self.title = ChromeWindowMatching.normalizedTitle(title)
        }
    }

    public static func matches(accessibility: [Window], windowServer: [Window]) -> [Int: Int] {
        var matches: [Int: Int] = [:]
        for (index, window) in accessibility.enumerated() {
            let geometryMatches = windowServer.indices.filter { boundsMatch(window.bounds, windowServer[$0].bounds) }
            if geometryMatches.count == 1, let serverIndex = geometryMatches.first,
               accessibility.filter({ boundsMatch($0.bounds, windowServer[serverIndex].bounds) }).count == 1 {
                matches[index] = serverIndex
                continue
            }
            guard let title = window.title else { continue }
            let titleMatches = geometryMatches.filter { windowServer[$0].title == title }
            if titleMatches.count == 1, let serverIndex = titleMatches.first,
               accessibility.filter({ $0.title == title && boundsMatch($0.bounds, windowServer[serverIndex].bounds) }).count == 1 {
                matches[index] = serverIndex
            }
        }
        return matches
    }

    public static func boundsMatch(_ first: CGRect, _ second: CGRect) -> Bool {
        abs(first.minX - second.minX) < 2 && abs(first.minY - second.minY) < 2 &&
            abs(first.width - second.width) < 2 && abs(first.height - second.height) < 2
    }

    public static func titlesMatch(_ first: String, _ second: String) -> Bool {
        guard let firstTitle = normalizedTitle(first), let secondTitle = normalizedTitle(second) else { return false }
        return firstTitle == secondTitle
    }

    private static func normalizedTitle(_ title: String?) -> String? {
        guard var title, !title.isEmpty else { return nil }
        if let suffix = [" - Google Chrome", " - Microsoft Edge"].first(where: { title.hasSuffix($0) }) {
            title.removeLast(suffix.count)
        }
        return title.isEmpty ? nil : title
    }
}
