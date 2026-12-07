import AppKit
import ApplicationServices
import CoreImage
import ScreenCaptureKit

// Requires Screen Recording access and a normal app window on another desktop/Space.
// Build ReelCore first, then set PRODUCTS to the build products directory containing
// ReelCore.swiftmodule and ReelCore.o. Run from the repository root:
// swiftc -parse-as-library -I "$PRODUCTS" "$PRODUCTS/ReelCore.o" \
//   Sources/Reel/Log.swift Sources/Reel/Capture/ScreenCapture.swift Sources/Reel/WindowActivation.swift \
//   Sources/Reel/UI/WindowPicker.swift Sources/Reel/UI/WindowCaptureOutline.swift \
//   scripts/tests/WindowPickerSmoke.swift -o /tmp/reel-window-picker-smoke
// /tmp/reel-window-picker-smoke
// Add --desktop-hit-test-only to run without the other-Space fixture.
// Add --exercise-select-button to check stale hover state with an additional small fixture window.
// Add --show-picker to inspect the production picker with a generated, non-private fixture.
// Add --window-activation-only to test exact activation during capture of a generated window.
// Add --window-outline-only to check the persistent outline against a synthetic window.
@main @MainActor
struct WindowPickerSmoke {
    static func main() {
        let app = NSApplication.shared
        if CommandLine.arguments.contains("--activation-fixture") {
            app.setActivationPolicy(.regular)
            let selected = activationFixture(title: "Reel test blue target", color: NSColor(srgbRed: 0.1, green: 0.4, blue: 0.9, alpha: 1))
            let sibling = activationFixture(title: "Reel test red sibling", color: .systemRed)
            selected.orderFrontRegardless()
            sibling.orderFrontRegardless()
            print(selected.windowNumber)
            fflush(stdout)
            withExtendedLifetime([selected, sibling]) { app.run() }
            return
        }
        if CommandLine.arguments.contains("--accessory-fixture") {
            app.setActivationPolicy(.accessory)
            let window = NSWindow(contentRect: NSRect(x: 160, y: 160, width: 480, height: 300),
                                  styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "Reel accessory window fixture"
            window.isReleasedWhenClosed = false
            window.orderFrontRegardless()
            let passthrough = floatingFixture(frame: window.frame, ignoresMouseEvents: true)
            let blocker = floatingFixture(frame: NSRect(x: window.frame.minX, y: window.frame.minY,
                                                        width: window.frame.width / 2, height: window.frame.height),
                                          ignoresMouseEvents: false)
            withExtendedLifetime([window, passthrough, blocker]) { app.run() }
            return
        }
        let outlineOnly = CommandLine.arguments.contains("--window-outline-only")
        app.setActivationPolicy(outlineOnly ? .accessory : .regular)
        Task {
            do { try await run(); exit(0) }
            catch {
                FileHandle.standardError.write(Data("Window picker smoke failed: \(error)\n".utf8))
                exit(1)
            }
        }
        app.run()
    }

    static func activationFixture(title: String, color: NSColor) -> NSWindow {
        let screen = NSScreen.screens.first?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1200, height: 800)
        let window = NSWindow(contentRect: NSRect(x: screen.midX - 360, y: screen.minY + 24, width: 720, height: 420),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = title
        window.isReleasedWhenClosed = false
        window.animationBehavior = .none
        window.backgroundColor = color
        return window
    }

    static func floatingFixture(frame: NSRect, ignoresMouseEvents: Bool) -> NSWindow {
        let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.level = .floating
        window.ignoresMouseEvents = ignoresMouseEvents
        window.backgroundColor = ignoresMouseEvents ? NSColor.systemOrange.withAlphaComponent(0.08) : .systemOrange
        window.isOpaque = !ignoresMouseEvents
        window.hasShadow = false
        window.orderFrontRegardless()
        return window
    }

    static func run() async throws {
        if CommandLine.arguments.contains("--window-outline-only") {
            try await checkWindowOutline()
            return
        }
        if CommandLine.arguments.contains("--window-activation-only") {
            try await checkWindowActivation()
            return
        }
        if CommandLine.arguments.contains("--desktop-hit-test-only") {
            try await checkAccessoryWindow()
            return
        }
        let all = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        let pid = ProcessInfo.processInfo.processIdentifier
        let items = WindowPicker.candidates(all)
        let helpers = items.filter { item in
            !item.window.isOnScreen && item.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        guard helpers.isEmpty else {
            throw Failure(message: "Picker offered \(helpers.count) hidden untitled windows as recording sources.")
        }
        let eligible = all.windows.filter {
            $0.windowLayer == 0 && $0.frame.width >= 160 && $0.frame.height >= 100
                && $0.owningApplication != nil && $0.owningApplication?.processID != pid
                && !($0.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        let offScreen = eligible.filter { !$0.isOnScreen }
        guard !offScreen.isEmpty else {
            throw Failure(message: "No off-screen fixture: open an app window on another desktop/Space and rerun.")
        }

        // Exercise both boundaries separately: broad content must reach the picker, and
        // the app's discovery request must include it in the first place.
        let pickerIDs = Set(items.map(\.id))
        let missingFromPicker = offScreen.filter { !pickerIDs.contains($0.windowID) }
        let discovered = try await ScreenCapture.shareableContent()
        let discoveredIDs = Set(discovered.windows.map(\.windowID))
        let missingFromDiscovery = offScreen.filter { !discoveredIDs.contains($0.windowID) }
        let excludedIDs = Set(all.windows.filter {
            $0.windowLayer != 0 || $0.frame.width < 160 || $0.frame.height < 100
                || $0.owningApplication == nil || $0.owningApplication?.processID == pid
        }.map(\.windowID))
        guard pickerIDs.isDisjoint(with: excludedIDs) else {
            throw Failure(message: "Picker included Reel, unowned, tiny, or nonstandard-layer windows.")
        }
        guard missingFromPicker.isEmpty && missingFromDiscovery.isEmpty else {
            throw Failure(message: "Off-screen windows missing: picker=\(missingFromPicker.count), discovery=\(missingFromDiscovery.count), eligible=\(offScreen.count).")
        }
        try await checkAccessoryWindow()
        try await checkFrameTimeout()
        try await checkResizedWindowCapture()
        try await checkWindowOutline()
        print("Window picker smoke passed: \(offScreen.count) off-screen windows discovered and selectable; exclusions preserved.")
    }

    static func checkWindowOutline() async throws {
        guard WindowActivation.Result.accessibilityRequired.warning == nil,
              WindowActivation.Result.unavailable.warning == nil else {
            throw Failure(message: "Window focus advice should not be presented as a requirement for recording.")
        }
        guard let visibleFrame = NSScreen.screens.first?.visibleFrame else {
            throw Failure(message: "A macOS desktop is required for the outline smoke.")
        }
        let fixture = NSWindow(contentRect: NSRect(x: visibleFrame.minX + 24, y: visibleFrame.minY + 24, width: 320, height: 180),
                               styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        fixture.title = "Reel test outline target"
        fixture.isReleasedWhenClosed = false
        fixture.animationBehavior = .none
        fixture.backgroundColor = .systemBlue
        fixture.orderFrontRegardless()
        defer { fixture.close() }
        let pid = ProcessInfo.processInfo.processIdentifier
        let id = CGWindowID(fixture.windowNumber)
        let outline = WindowCaptureOutline()
        defer { outline.stopFollowing() }
        outline.follow(windowID: id, ownerPID: pid)
        try await waitForOutline("Outline did not appear around the selected window.") {
            outline.isVisible && outline.frame == fixture.frame
        }
        guard outline.ignoresMouseEvents && !outline.canBecomeKey else {
            throw Failure(message: "The recording outline can intercept interaction with the selected window.")
        }
        guard let view = outline.contentView, let preview = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
            throw Failure(message: "Could not render the recording outline.")
        }
        view.cacheDisplay(in: view.bounds, to: preview)
        guard let rendered = preview.cgImage, try mintPixelCount(in: rendered) > 0 else {
            throw Failure(message: "The outline panel did not draw a mint border.")
        }
        let newFrame = fixture.frame.offsetBy(dx: 40, dy: 32).insetBy(dx: 40, dy: 24)
        fixture.setFrame(newFrame, display: true)
        try await waitForOutline("Outline did not follow the moved and resized window.") {
            outline.frame == newFrame
        }

        let content = try await ScreenCapture.shareableContent()
        guard let selected = content.windows.first(where: { $0.windowID == id }) else {
            throw Failure(message: "Generated outline fixture was not discoverable.")
        }
        let config = SCStreamConfiguration()
        config.width = Int(selected.frame.width)
        config.height = Int(selected.frame.height)
        config.showsCursor = false
        let image = try await SCScreenshotManager.captureImage(
            contentFilter: SCContentFilter(desktopIndependentWindow: selected), configuration: config)
        let mintPixels = try mintPixelCount(in: image)
        guard mintPixels == 0 else {
            throw Failure(message: "Selected-window capture included \(mintPixels) pixels from the outline.")
        }

        let cover = NSWindow(contentRect: newFrame, styleMask: [.titled], backing: .buffered, defer: false)
        cover.title = "Reel synthetic covering window"
        cover.isReleasedWhenClosed = false
        cover.orderFrontRegardless()
        defer { cover.close() }
        try await waitForOutline("Outline appeared over an unrelated covering window.") { !outline.isVisible }
        cover.orderOut(nil)
        try await waitForOutline("Outline did not return after uncovering the target.") { outline.isVisible }

        fixture.orderOut(nil)
        try await waitForOutline("Outline stayed visible when the selected window was hidden.") { !outline.isVisible }
        fixture.orderFrontRegardless()
        try await waitForOutline("Outline did not return when the selected window reappeared.") { outline.isVisible }
        outline.stopFollowing()
        try await Task.sleep(for: .milliseconds(150))
        guard !outline.isVisible else { throw Failure(message: "Stopped outline reappeared from a scheduled update.") }
        print("Window outline appeared, followed movement and resize, hid and recovered with the window, stayed out of capture, and cleared on stop.")
    }

    private static func waitForOutline(_ message: String, ready: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(2)
        while !ready() && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(30))
        }
        guard ready() else { throw Failure(message: message) }
    }

    private static func mintPixelCount(in image: CGImage) throws -> Int {
        var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try bytes.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(data: buffer.baseAddress, width: image.width, height: image.height,
                                          bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                          space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
                throw Failure(message: "Could not read pixels from the captured window.")
            }
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        var mintPixels = 0
        for pixel in stride(from: 0, to: bytes.count, by: 4) {
            let red = Int(bytes[pixel]), green = Int(bytes[pixel + 1]), blue = Int(bytes[pixel + 2])
            if green > 150 && green - red > 60 && green - blue > -25 { mintPixels += 1 }
        }
        return mintPixels
    }

    static func checkWindowActivation() async throws {
        let fixture = Process()
        fixture.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        fixture.arguments = ["--activation-fixture"]
        fixture.standardOutput = FileHandle.nullDevice
        try fixture.run()
        defer { if fixture.isRunning { fixture.terminate() } }
        let foreground = activationFixture(title: "Reel test foreground", color: .gray)
        foreground.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        defer { foreground.close() }

        let pid = fixture.processIdentifier
        let deadline = ContinuousClock.now + .seconds(5)
        while ContinuousClock.now < deadline {
            let content = try await ScreenCapture.shareableContent()
            let items = WindowPicker.candidates(content).filter { $0.window.owningApplication?.processID == pid }
            if let target = items.first(where: { $0.title == "Reel test blue target" }),
               let sibling = items.first(where: { $0.title == "Reel test red sibling" }) {
                guard target.window.frame == sibling.window.frame else {
                    throw Failure(message: "Focus fixture windows must overlap exactly (\(target.window.frame) and \(sibling.window.frame)).")
                }
                let stack = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
                let fixtureIDs = Set(items.map(\.id))
                let visibleOrder = stack.compactMap { row -> CGWindowID? in
                    guard (row[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                          let id = (row[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                          fixtureIDs.contains(id) else { return nil }
                    return id
                }
                guard let frontmostID = visibleOrder.first,
                      WindowPicker.defaultWindow(from: items)?.id == frontmostID else {
                    throw Failure(message: "First Window selection did not choose the frontmost eligible app window.")
                }
                guard WindowPicker.preferredWindow(from: items, existing: target.window,
                                                   frontmostWindowIDs: [sibling.id, target.id])?.id == target.id else {
                    throw Failure(message: "A current-panel explicit selection did not remain preferred.")
                }
                let changed = try await chooseFromList(sibling)
                guard changed.windowID == sibling.id else { throw Failure(message: "The alternate picker returned the wrong window.") }
                let cancelled = try await cancelList(items: [target])
                guard cancelled == nil, changed.windowID == sibling.id else {
                    throw Failure(message: "Cancelling the alternate picker changed the existing selection.")
                }
                guard WindowPicker.preferredWindow(from: [], existing: target.window,
                                                   frontmostWindowIDs: [target.id, sibling.id]) == nil else {
                    throw Failure(message: "An ineligible or vanished window remained selectable.")
                }
                let chosen = try await chooseFromList(target)
                guard chosen.windowID == target.id else { throw Failure(message: "The picker did not return the user's chosen target.") }
                let cancelledActivation = await WindowActivation.activate(chosen, stillRecording: { false })
                guard cancelledActivation == .cancelled else {
                    throw Failure(message: "An inactive recording attempted to focus the selected window.")
                }
                let capture = ScreenCapture()
                try await capture.start(target: .window(chosen), size: chosen.frame.size,
                                        fps: 10, showsCursor: false, showClicks: false, systemAudio: false)
                guard let firstFrame = capture.latestFrame, try bluePixelRatio(in: firstFrame) > 0.7 else {
                    await capture.stop()
                    throw Failure(message: "Recording did not capture the selected synthetic window before focus changed.")
                }
                let frontBeforeActivation = NSWorkspace.shared.frontmostApplication?.processIdentifier
                let activation = await WindowActivation.activate(chosen, stillRecording: { true })
                if AXIsProcessTrusted() {
                    let focused = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
                        && focusedWindowTitle(ownerPID: pid) == chosen.title
                    guard activation == .activated, focused else {
                        await capture.stop()
                        throw Failure(message: "The exact selected window did not become frontmost (\(activation); focused title \(focusedWindowTitle(ownerPID: pid) ?? "none")).")
                    }
                } else {
                    guard activation == .accessibilityRequired,
                          NSWorkspace.shared.frontmostApplication?.processIdentifier == frontBeforeActivation else {
                        await capture.stop()
                        throw Failure(message: "Missing Accessibility permission changed focus or returned the wrong result (\(activation)).")
                    }
                }
                guard activation == .activated || activation == .accessibilityRequired else {
                    await capture.stop()
                    throw Failure(message: "Focus activation interrupted window recording (\(activation)).")
                }
                foreground.makeKeyAndOrderFront(nil)
                NSApp.activate(ignoringOtherApps: true)
                capture.invalidateVideoFrames(before: CMClockGetTime(CMClockGetHostTimeClock()))
                do { try await capture.waitForFirstFrame(timeout: 1.5) }
                catch { await capture.stop(); throw Failure(message: "Window recording stopped delivering frames after focus changed.") }
                guard let unfocusedFrame = capture.latestFrame, try bluePixelRatio(in: unfocusedFrame) > 0.7 else {
                    await capture.stop()
                    throw Failure(message: "Window recording changed targets after focus moved away.")
                }
                await capture.stop()
                guard WindowActivation.Result.unavailable.warning == nil else {
                    throw Failure(message: "Focus failure still appears as a recording requirement.")
                }
                fixture.terminate()
                fixture.waitUntilExit()
                do {
                    _ = try await ScreenCapture.refreshedWindow(chosen)
                    throw Failure(message: "A vanished window was still considered available.")
                } catch let failure as Failure {
                    throw failure
                } catch { }
                print("Frontmost default, explicit choose/Escape, activation authorization, vanished-window fallback, and capture after focus loss passed.")
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        let content = try await ScreenCapture.shareableContent()
        let fixtureWindows = content.windows.filter { $0.owningApplication?.processID == fixture.processIdentifier }
        let fixtureTitles = fixtureWindows.compactMap(\.title).filter { $0.hasPrefix("Reel test") }
        let candidateTitles = WindowPicker.candidates(content).filter { $0.window.owningApplication?.processID == fixture.processIdentifier }.map(\.title)
        throw Failure(message: "Generated window focus fixtures were not discoverable (ScreenCaptureKit titles \(fixtureTitles); eligible titles \(candidateTitles)).")
    }

    static func focusedWindowTitle(ownerPID: pid_t) -> String? {
        let application = AXUIElementCreateApplication(ownerPID)
        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(application, kAXFocusedWindowAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        var title: CFTypeRef?
        guard AXUIElementCopyAttributeValue(focused as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success else { return nil }
        return title as? String
    }

    private static func chooseFromList(_ item: WindowPicker.Item) async throws -> SCWindow {
        let selection = Task { await WindowPicker.pick(items: [item]) }
        let timeout = cancelPickerAfterTimeout()
        let panel: NSWindow
        do { panel = try await waitForPickerPanel() }
        catch {
            timeout.cancel()
            WindowPicker.cancelSelection()
            throw error
        }
        try await Task.sleep(for: .milliseconds(250))
        guard let enter = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                           timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: panel.windowNumber, context: nil,
                                           characters: "\r", charactersIgnoringModifiers: "\r",
                                           isARepeat: false, keyCode: 36) else {
            timeout.cancel()
            WindowPicker.cancelSelection()
            throw Failure(message: "Could not synthesize Return for the one-window picker fixture.")
        }
        NSApp.sendEvent(enter)
        let chosen = await selection.value
        timeout.cancel()
        guard let chosen else { throw Failure(message: "The list picker did not confirm the one eligible fixture window.") }
        return chosen
    }

    private static func cancelList(items: [WindowPicker.Item]) async throws -> SCWindow? {
        let selection = Task { await WindowPicker.pick(items: items) }
        let timeout = cancelPickerAfterTimeout()
        let panel: NSWindow
        do { panel = try await waitForPickerPanel() }
        catch {
            timeout.cancel()
            WindowPicker.cancelSelection()
            throw error
        }
        guard let escape = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
                                            timestamp: ProcessInfo.processInfo.systemUptime,
                                            windowNumber: panel.windowNumber, context: nil,
                                            characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}",
                                            isARepeat: false, keyCode: 53) else {
            WindowPicker.cancelSelection()
            timeout.cancel()
            throw Failure(message: "Could not synthesize Escape for the window picker fixture.")
        }
        NSApp.sendEvent(escape)
        let chosen = await selection.value
        timeout.cancel()
        return chosen
    }

    private static func cancelPickerAfterTimeout() -> Task<Void, Never> {
        Task {
            do { try await Task.sleep(for: .seconds(5)) }
            catch { return }
            WindowPicker.cancelSelection()
        }
    }

    private static func waitForPickerPanel() async throws -> NSWindow {
        let deadline = ContinuousClock.now + .seconds(3)
        while ContinuousClock.now < deadline {
            if let panel = NSApp.keyWindow, panel.isVisible,
               panel.title == "Choose a window to record" { return panel }
            if let panel = NSApp.windows.first(where: { $0.title == "Choose a window to record" && $0.isVisible }) {
                return panel
            }
            try await Task.sleep(for: .milliseconds(20))
        }
        throw Failure(message: "The synthetic list picker did not appear.")
    }

    private static func bluePixelRatio(in frame: CVPixelBuffer) throws -> Double {
        CVPixelBufferLockBaseAddress(frame, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(frame, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(frame)?.assumingMemoryBound(to: UInt8.self) else {
            throw Failure(message: "Synthetic window frame had no pixel data.")
        }
        var blue = 0, samples = 0
        for y in stride(from: 0, to: CVPixelBufferGetHeight(frame), by: 16) {
            for x in stride(from: 0, to: CVPixelBufferGetWidth(frame), by: 16) {
                let offset = y * CVPixelBufferGetBytesPerRow(frame) + x * 4
                if base[offset] > 150 && base[offset] > base[offset + 2] { blue += 1 }
                samples += 1
            }
        }
        return Double(blue) / Double(max(samples, 1))
    }

    static func checkAccessoryWindow() async throws {
        let fixture = Process()
        fixture.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        fixture.arguments = ["--accessory-fixture"]
        try fixture.run()
        defer { if fixture.isRunning { fixture.terminate() } }
        let deadline = Date().addingTimeInterval(5)
        while Date() < deadline {
            let content = try await ScreenCapture.shareableContent()
            if let window = content.windows.first(where: {
                $0.owningApplication?.processID == fixture.processIdentifier && $0.title == "Reel accessory window fixture"
            }) {
                guard NSRunningApplication(processIdentifier: fixture.processIdentifier)?.activationPolicy == .accessory,
                      window.isOnScreen,
                      let item = WindowPicker.candidates(content).first(where: { $0.id == window.windowID }) else {
                    throw Failure(message: "Visible accessory-app window was excluded from the picker.")
                }
                try checkDesktopHitTesting(item, fixturePID: fixture.processIdentifier)
                try await checkPersistentToolbar(item)
                return
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw Failure(message: "Accessory-app fixture window was not discoverable.")
    }

    static func checkDesktopHitTesting(_ item: WindowPicker.Item, fixturePID: pid_t) throws {
        guard let screen = NSScreen.screens.first else { throw Failure(message: "No fixture screen.") }
        let bounds = item.window.frame
        let frame = NSRect(x: bounds.minX, y: screen.frame.height - bounds.maxY,
                           width: bounds.width, height: bounds.height)
        let exposed = NSPoint(x: frame.midX + frame.width / 4, y: frame.midY)
        let blocked = NSPoint(x: frame.midX - frame.width / 4, y: frame.midY)
        let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                              kCGNullWindowID) as? [[String: Any]] ?? []
        // Verify the old bounds sweep would stop at the higher, non-candidate window.
        let quartzPoint = CGPoint(x: exposed.x, y: screen.frame.height - exposed.y)
        let ownPID = ProcessInfo.processInfo.processIdentifier
        let covers = rows.filter { row in
            guard let pid = row[kCGWindowOwnerPID as String] as? pid_t, pid != ownPID,
                  (row[kCGWindowAlpha as String] as? Double ?? 1) > 0,
                  let bounds = row[kCGWindowBounds as String] as? [String: Any],
                  let bounds = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return false }
            return bounds.contains(quartzPoint)
        }
        let fixtureCover = covers.first { $0[kCGWindowOwnerPID as String] as? pid_t == fixturePID }
        guard let firstID = covers.first?[kCGWindowNumber as String] as? CGWindowID,
              let coverID = fixtureCover?[kCGWindowNumber as String] as? CGWindowID,
              firstID != item.id, coverID != item.id else {
            throw Failure(message: "Pass-through fixture did not mask the target in the old bounds sweep.")
        }

        let overlay = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel],
                              backing: .buffered, defer: false)
        overlay.level = .screenSaver
        overlay.backgroundColor = NSColor.black.withAlphaComponent(0.24)
        overlay.orderFrontRegardless()
        defer { overlay.orderOut(nil) }
        let items = [item.id: item]
        guard WindowPicker.desktopItem(at: exposed, below: overlay.windowNumber, items: items)?.item.id == item.id else {
            throw Failure(message: "Desktop pointer did not select the exposed fixture window through its pass-through cover.")
        }
        guard WindowPicker.desktopItem(at: blocked, below: overlay.windowNumber, items: items) == nil else {
            throw Failure(message: "Desktop pointer selected a fixture window behind an interactive cover.")
        }
        print("Desktop hit testing selected fixture \(item.id) through pass-through window \(coverID) and rejected the blocked point.")
    }

    static func checkPersistentToolbar(_ item: WindowPicker.Item) async throws {
        guard let screen = NSScreen.screens.first else { throw Failure(message: "No fixture screen.") }
        let frame = item.window.frame
        let covered = NSPoint(x: frame.midX + frame.width / 4, y: screen.frame.height - frame.midY)
        let exposed = NSPoint(x: covered.x, y: covered.y - 75)
        let toolbar = NSPanel(contentRect: NSRect(x: covered.x - 60, y: covered.y - 24, width: 120, height: 48),
                              styleMask: [.titled, .utilityWindow], backing: .buffered, defer: false)
        toolbar.title = "Reel toolbar fixture"
        toolbar.level = .floating
        NSApp.activate(ignoringOtherApps: true)
        toolbar.makeKeyAndOrderFront(nil)
        defer { WindowPicker.cancelSelection(); toolbar.orderOut(nil) }

        let selection = Task { await WindowPicker.pickOnDesktop(items: [item], keepingAbove: toolbar) }
        let deadline = ContinuousClock.now + .seconds(2)
        var foundOverlay: NSWindow?
        while ContinuousClock.now < deadline {
            let topWindow = NSWindow.windowNumber(at: exposed, belowWindowWithWindowNumber: 0)
            foundOverlay = NSApp.windows.first { $0.windowNumber == topWindow && $0.frame == screen.frame }
            if foundOverlay != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        guard let overlayPanel = foundOverlay, toolbar.isKeyWindow,
              NSWindow.windowNumber(at: covered, belowWindowWithWindowNumber: 0) == toolbar.windowNumber,
              NSWindow.windowNumber(at: covered, belowWindowWithWindowNumber: toolbar.windowNumber) == overlayPanel.windowNumber else {
            throw Failure(message: "Desktop picker blocked the toolbar or took its keyboard focus.")
        }
        let overlay = overlayPanel.windowNumber
        let items = [item.id: item]
        let underlying = WindowPicker.desktopItem(at: covered, below: overlay, items: items)?.item.id
        let throughToolbar = WindowPicker.desktopItem(at: covered, below: overlay, items: items, excluding: toolbar)?.item.id
        let outsideToolbar = WindowPicker.desktopItem(at: exposed, below: overlay, items: items, excluding: toolbar)?.item.id
        guard underlying == item.id, throughToolbar == nil, outsideToolbar == item.id else {
            throw Failure(message: "Desktop picker did not protect the toolbar footprint while preserving exposed targets.")
        }
        toolbar.setFrameOrigin(NSPoint(x: toolbar.frame.minX, y: toolbar.frame.minY - 75))
        guard WindowPicker.desktopItem(at: covered, below: overlay, items: items, excluding: toolbar)?.item.id == item.id,
              WindowPicker.desktopItem(at: exposed, below: overlay, items: items, excluding: toolbar) == nil else {
            throw Failure(message: "Desktop picker did not follow the toolbar after it moved.")
        }
        if CommandLine.arguments.contains("--exercise-select-button") {
            try await checkStaleSelectButton(in: overlayPanel, item: item, formerPoint: covered)
        }
        guard WindowPicker.browseWindows(), toolbar.level == .floating,
              NSApp.windows.contains(where: { $0.isVisible && $0.title == "Choose a window to record" }),
              !WindowPicker.browseWindows() else {
            throw Failure(message: "Toolbar Browse did not switch to the list and restore the toolbar level.")
        }
        WindowPicker.cancelSelection()
        guard await selection.value == nil else { throw Failure(message: "Cancelling Browse selected a window.") }
        print("Desktop picker preserved toolbar focus and hit testing, followed its live frame, and switched to Browse.")
    }

    static func checkStaleSelectButton(in overlay: NSWindow, item: WindowPicker.Item, formerPoint: NSPoint) async throws {
        let items = [item.id: item]
        let pointer = NSEvent.mouseLocation
        let pointerHitsFixture = WindowPicker.desktopItem(at: pointer, below: overlay.windowNumber, items: items) != nil
        let coveredPoint = pointerHitsFixture ? pointer : formerPoint
        let blocker = floatingFixture(frame: NSRect(x: coveredPoint.x - 24, y: coveredPoint.y - 24, width: 48, height: 48),
                                      ignoresMouseEvents: false)
        blocker.level = NSWindow.Level(rawValue: overlay.level.rawValue - 1)
        blocker.orderFrontRegardless()
        defer { blocker.orderOut(nil) }
        let deadline = ContinuousClock.now + .milliseconds(250)
        while NSWindow.windowNumber(at: coveredPoint, belowWindowWithWindowNumber: overlay.windowNumber) != blocker.windowNumber {
            guard ContinuousClock.now < deadline else {
                throw Failure(message: "Small blocker did not cover the previously selectable point.")
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        let candidates = [formerPoint, NSPoint(x: formerPoint.x, y: formerPoint.y + 54)]
        guard let view = overlay.contentView,
              let hoverPoint = candidates.first(where: { WindowPicker.desktopItem(at: $0, below: overlay.windowNumber, items: items) != nil }),
              let hover = NSEvent.mouseEvent(with: .mouseMoved, location: overlay.convertPoint(fromScreen: hoverPoint),
                  modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime + 1, windowNumber: overlay.windowNumber,
                  context: nil, eventNumber: 0, clickCount: 0, pressure: 0) else {
            throw Failure(message: "Could not establish a stale hover with a blocked pointer.")
        }
        view.mouseMoved(with: hover)
        guard let button = view.subviews.compactMap({ $0 as? NSButton }).first, !button.isHidden else {
            throw Failure(message: "Desktop hover did not expose the select button.")
        }
        button.performClick(nil)
        guard button.isHidden else { throw Failure(message: "The select button used its stale target after the point was covered.") }
        print("The select button rejected stale hover state with a small window covering the fixture.")
    }

    static func checkFrameTimeout() async throws {
        let empty = ScreenCapture()
        do {
            try await empty.waitForFirstFrame(timeout: 0.03)
            throw Failure(message: "A source without video frames was allowed to start recording.")
        } catch let error as NSError where error.domain == "Reel" && error.code == 22 {
            // A successful stream start must not hide a source that never supplies video.
        }
        let cancelled = Task { try await empty.waitForFirstFrame() }
        cancelled.cancel()
        do {
            try await cancelled.value
            throw Failure(message: "Cancelling capture preparation did not cancel its frame wait.")
        } catch is CancellationError { }
    }

    static func checkResizedWindowCapture() async throws {
        let fixture = NSWindow(contentRect: NSRect(x: 120, y: 120, width: 480, height: 300),
                               styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        fixture.isReleasedWhenClosed = false
        fixture.animationBehavior = .none
        fixture.title = "Reel capture test — blue window"
        fixture.backgroundColor = NSColor(srgbRed: 0.1, green: 0.4, blue: 0.9, alpha: 1)
        fixture.makeKeyAndOrderFront(nil)
        defer { fixture.close() }
        let content = try await ScreenCapture.shareableContent()
        guard let stale = content.windows.first(where: { $0.windowID == CGWindowID(fixture.windowNumber) }) else {
            throw Failure(message: "Generated window capture fixture was not discoverable.")
        }
        fixture.setContentSize(NSSize(width: 720, height: 420))
        // Wait for WindowServer to finish the fixture's resize before testing a new lookup.
        let resizedBy = Date().addingTimeInterval(2)
        while Date() < resizedBy {
            let snapshot = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
            if let resized = snapshot.windows.first(where: { $0.windowID == stale.windowID }),
               resized.frame.width > stale.frame.width + 120,
               resized.frame.height > stale.frame.height + 60 { break }
            try await Task.sleep(for: .milliseconds(30))
        }
        let current = try await ScreenCapture.refreshedWindow(stale)
        // WindowServer may report inset or animated bounds rather than AppKit's exact frame.
        guard current.frame.width > stale.frame.width + 120,
              current.frame.height > stale.frame.height + 60 else {
            throw Failure(message: "Window selection retained stale bounds after resize: before=\(NSStringFromRect(stale.frame)), refreshed=\(NSStringFromRect(current.frame)), expected=\(NSStringFromRect(fixture.frame)).")
        }
        if CommandLine.arguments.contains("--show-picker") {
            let selected = await WindowPicker.pick(items: [WindowPicker.Item(id: current.windowID, window: current,
                app: "Reel capture test", title: fixture.title, icon: nil)])
            guard selected?.windowID == current.windowID else { throw Failure(message: "Generated picker fixture was not selected.") }
        }
        let capture = ScreenCapture()
        try await capture.start(target: .window(current), size: current.frame.size,
                                fps: 15, showsCursor: false, showClicks: false, systemAudio: false)
        let frame = capture.latestFrame
        await capture.stop()
        guard let frame else { throw Failure(message: "Window capture started without a video frame.") }
        CVPixelBufferLockBaseAddress(frame, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(frame, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(frame)?.assumingMemoryBound(to: UInt8.self) else {
            throw Failure(message: "Captured window frame had no pixels.")
        }
        var blue = 0, samples = 0
        for y in stride(from: 0, to: CVPixelBufferGetHeight(frame), by: 16) {
            for x in stride(from: 0, to: CVPixelBufferGetWidth(frame), by: 16) {
                let offset = y * CVPixelBufferGetBytesPerRow(frame) + x * 4
                if base[offset] > 150 && base[offset] > base[offset + 2] { blue += 1 }
                samples += 1
            }
        }
        guard blue * 10 > samples * 7 else {
            throw Failure(message: "Selected blue window was blank or captured the wrong content (\(blue)/\(samples) blue samples).")
        }
        try CIContext().writePNGRepresentation(of: CIImage(cvPixelBuffer: frame),
            to: URL(fileURLWithPath: "/tmp/reel-window-capture-smoke.png"), format: .RGBA8,
            colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
        print("Resized window capture passed: \(CVPixelBufferGetWidth(frame))x\(CVPixelBufferGetHeight(frame)), \(blue)/\(samples) blue samples; empty-source timeout and cancellation passed.")
    }

    struct Failure: Error, CustomStringConvertible {
        let message: String
        var description: String { message }
    }
}
