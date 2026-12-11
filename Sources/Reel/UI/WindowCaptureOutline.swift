import AppKit
import ReelCore

/// A desktop-only outline. The window capture filter includes only the selected window.
@MainActor
final class WindowCaptureOutline: NSPanel {
    private var target: (id: CGWindowID, owner: pid_t)?
    private var tracking: Task<Void, Never>?

    init() {
        super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue - 1)
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        hidesOnDeactivate = false
        ignoresMouseEvents = true
        isReleasedWhenClosed = false
        contentView = OutlineView(frame: .zero)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    func follow(windowID: CGWindowID, ownerPID: pid_t) {
        guard target?.id != windowID || target?.owner != ownerPID else { return }
        stopFollowing()
        target = (windowID, ownerPID)
        refresh()
        tracking = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(67), tolerance: .milliseconds(12))
                guard !Task.isCancelled, let self else { return }
                self.refresh()
            }
        }
    }

    func stopFollowing() {
        tracking?.cancel()
        tracking = nil
        target = nil
        orderOut(nil)
    }

    private func refresh() {
        guard let target, let primary = NSScreen.screens.first,
              let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]],
              let index = windows.firstIndex(where: { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value == target.id }),
              case let window = windows[index],
              window[kCGWindowOwnerPID as String] as? pid_t == target.owner,
              window[kCGWindowIsOnscreen as String] as? Bool == true,
              let bounds = window[kCGWindowBounds as String] as? [String: Any],
              let cgFrame = CGRect(dictionaryRepresentation: bounds as CFDictionary), !cgFrame.isEmpty else {
            if isVisible { orderOut(nil) }
            return
        }
        // A floating outline over a covering window would identify the wrong content.
        let covered = windows[..<index].contains { info in
            guard (info[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue != 0,
                  let bounds = info[kCGWindowBounds as String] as? [String: Any],
                  let other = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return cgFrame.intersects(other)
        }
        if covered {
            if isVisible { orderOut(nil) }
            return
        }
        let rect = VideoGeometry.appKitRect(
            fromCG: Rect(x: cgFrame.minX, y: cgFrame.minY, width: cgFrame.width, height: cgFrame.height),
            primaryHeight: primary.frame.height)
        let liveFrame = NSRect(x: rect.x, y: rect.y, width: rect.width, height: rect.height)
        if frame != liveFrame {
            setFrame(liveFrame, display: true)
            contentView?.needsDisplay = true
        }
        if !isVisible { orderFrontRegardless() }
    }

    private final class OutlineView: NSView {
        override func draw(_ dirtyRect: NSRect) {
            guard bounds.width > 4, bounds.height > 4 else { return }
            NSColor(ReelPanelPalette.Dark.salmon).setStroke()
            let outline = NSBezierPath(roundedRect: bounds.insetBy(dx: 2, dy: 2), xRadius: 8, yRadius: 8)
            outline.lineWidth = 4
            outline.stroke()
        }
    }
}
