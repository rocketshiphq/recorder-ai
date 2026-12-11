import AppKit
import CoreText
import SwiftUI

enum ReelPanelPalette {
    static let onAccent = Color(hex: 0x0D1B3E)
    static let ink = onAccent
    static let panel = Color.adaptive(light: 0xF8F6F2, dark: 0x121A2B)
    static let deepest = Dark.deepest
    static let ivory = Color.adaptive(light: 0x0D1B3E, dark: 0xF5F3EF)
    static let muted = Color.adaptive(light: 0x5D6B8A, dark: 0xB8C2D2)
    static let salmon = Color.adaptive(light: 0xF05A3E, dark: 0xFF8067)
    static let boundary = Color.adaptive(light: 0xE4E3DE, dark: 0x718099)
    static let live = Color.adaptive(light: 0x2E7D5B, dark: 0x70D6A8)
    static let warning = Color.adaptive(light: 0xB45309, dark: 0xF5C96B)
    static let danger = Color.adaptive(light: 0xB91C1C, dark: 0xFF7A7A)
    static let mint = Color(hex: 0x72E7D4)
    static let info = Color.adaptive(light: 0x245DAA, dark: 0x8FB7F4)
    static let violet = Color.adaptive(light: 0x6D28D9, dark: 0xBEA3FF)
    static let overlay = Dark.deepest
    static let onDanger = Color.adaptive(light: 0xF5F3EF, dark: 0x0D1B3E)

    enum MeetingPrompt {
        static let panel = ReelPanelPalette.Dark.panel
        static let deepest = ReelPanelPalette.Dark.deepest
        static let ivory = ReelPanelPalette.Dark.ivory
        static let muted = ReelPanelPalette.Dark.muted
        static let salmon = ReelPanelPalette.Dark.salmon
        static let navyInk = ReelPanelPalette.onAccent
        static let boundary = ReelPanelPalette.Dark.boundary
        static let live = ReelPanelPalette.Dark.live
    }

    enum Dark {
        static let onAccent = ReelPanelPalette.onAccent
        static let panel = Color(hex: 0x121A2B)
        static let deepest = Color(hex: 0x080B13)
        static let ivory = Color(hex: 0xF5F3EF)
        static let muted = Color(hex: 0xB8C2D2)
        static let salmon = Color(hex: 0xFF8067)
        static let boundary = Color(hex: 0x718099)
        static let live = Color(hex: 0x70D6A8)
        static let warning = Color(hex: 0xF5C96B)
        static let danger = Color(hex: 0xFF7A7A)
    }

    static func accentText(in scheme: ColorScheme) -> Color {
        scheme == .dark ? Dark.salmon : Color(hex: 0xB9412B)
    }

    static var appKitPanel: NSColor { NSColor(panel) }
    static var appKitDeepest: NSColor { NSColor(deepest) }
    static var appKitIvory: NSColor { NSColor(ivory) }
    static var appKitMuted: NSColor { NSColor(muted) }
    static var appKitSalmon: NSColor { NSColor(salmon) }
    static var appKitBoundary: NSColor { NSColor(boundary) }
}

enum ReelTypography {
    static let body = Font.custom("OpenSans-Regular", size: 13, relativeTo: .body)
    static let callout = Font.custom("OpenSans-Regular", size: 13, relativeTo: .callout)
    static let subheadline = Font.custom("OpenSansRoman-SemiBold", size: 13, relativeTo: .subheadline)
    static let footnote = Font.custom("OpenSans-Regular", size: 12, relativeTo: .footnote)
    static let caption = Font.custom("OpenSans-Regular", size: 11, relativeTo: .caption)
    static let caption2 = Font.custom("OpenSans-Regular", size: 10, relativeTo: .caption2)
    static let headline = Font.custom("OpenSansRoman-SemiBold", size: 15, relativeTo: .headline)
    static let title3 = Font.custom("Spectral-SemiBold", size: 18, relativeTo: .title3)
    static let title2 = Font.custom("Spectral-SemiBold", size: 22, relativeTo: .title2)
    static let title = Font.custom("Spectral-SemiBold", size: 28, relativeTo: .title)
    static let largeTitle = Font.custom("Spectral-SemiBold", size: 32, relativeTo: .largeTitle)
    static let display = Font.custom("Spectral-SemiBold", size: 88, relativeTo: .largeTitle)
    static let mono = Font.custom("IBMPlexMono-Regular", size: 12, relativeTo: .body)

    static func ui(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        Font.custom("OpenSans-Regular", size: size, relativeTo: .body).weight(weight)
    }

    static func appKit(_ size: CGFloat, weight: NSFont.Weight = .regular) -> NSFont {
        let face: String
        switch weight {
        case .ultraLight, .thin, .light: face = "OpenSansRoman-Light"
        case .medium, .semibold: face = "OpenSansRoman-SemiBold"
        case .bold, .heavy, .black: face = "OpenSansRoman-Bold"
        default: face = "OpenSans-Regular"
        }
        return NSFont(name: face, size: size) ?? NSFont.systemFont(ofSize: size, weight: weight)
    }

    static func appKitMono(_ size: CGFloat) -> NSFont {
        NSFont(name: "IBMPlexMono-Regular", size: size) ?? NSFont.monospacedDigitSystemFont(ofSize: size, weight: .regular)
    }
}

enum ReelFontRegistration {
    private static var didRegister = false

    static func registerBundledFonts(directory: URL? = Bundle.main.resourceURL?.appendingPathComponent("Fonts")) {
        guard !didRegister, let directory,
              let urls = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        else { return }
        for url in urls where url.pathExtension.lowercased() == "ttf" {
            var error: Unmanaged<CFError>?
            _ = CTFontManagerRegisterFontsForURL(url as CFURL, .process, &error)
        }
        didRegister = true
    }
}

extension View {
    func reelBrandedSurface() -> some View {
        self
            .font(ReelTypography.body)
            .foregroundStyle(ReelPanelPalette.ivory)
            .tint(ReelPanelPalette.salmon)
            .background(ReelPanelPalette.panel)
    }

    func reelBrandedFloatingSurface() -> some View {
        self
            .font(ReelTypography.body)
            .foregroundStyle(ReelPanelPalette.Dark.ivory)
            .tint(ReelPanelPalette.Dark.salmon)
            .environment(\.colorScheme, .dark)
            .background(ReelPanelPalette.Dark.panel)
    }
}

extension Color {
    static func adaptive(light: UInt32, dark: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor(hex: dark)
                : NSColor(hex: light)
        })
    }

    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: 1
        )
    }
}

private extension NSColor {
    convenience init(hex: UInt32) {
        self.init(
            srgbRed: CGFloat((hex >> 16) & 0xFF) / 255,
            green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255,
            alpha: 1
        )
    }
}

struct ReelProminentButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(ReelTypography.callout.weight(.semibold))
            .foregroundStyle(isEnabled ? ReelPanelPalette.onAccent : ReelPanelPalette.muted)
            .padding(.horizontal, 11)
            .padding(.vertical, 5)
            .background(
                isEnabled ? ReelPanelPalette.salmon.opacity(configuration.isPressed ? 0.78 : 1)
                    : ReelPanelPalette.boundary.opacity(0.12),
                in: RoundedRectangle(cornerRadius: 6)
            )
    }
}

@MainActor
final class ReelAppearance: ObservableObject {
    enum Mode: String, CaseIterable {
        case system = "System"
        case light = "Light"
        case dark = "Dark"
    }

    static let shared = ReelAppearance()
    private static let defaultsKey = "ReelAppearance"

    @Published var mode: Mode {
        didSet {
            UserDefaults.standard.set(mode.rawValue, forKey: Self.defaultsKey)
            apply()
        }
    }

    private init() {
        mode = UserDefaults.standard.string(forKey: Self.defaultsKey)
            .flatMap(Mode.init(rawValue:)) ?? .system
    }

    func apply() {
        switch mode {
        case .system: NSApp.appearance = nil
        case .light: NSApp.appearance = NSAppearance(named: .aqua)
        case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
        }
    }
}

struct ReelAppearancePicker: View {
    @ObservedObject private var appearance = ReelAppearance.shared

    var body: some View {
        Picker("Appearance", selection: $appearance.mode) {
            ForEach(ReelAppearance.Mode.allCases, id: \.self) { mode in
                Text(mode.rawValue).tag(mode)
            }
        }
    }
}

struct ReelAppearanceMenu: View {
    var body: some View {
        Menu {
            ReelAppearancePicker()
        } label: {
            Label("Appearance", systemImage: "circle.lefthalf.filled")
                .labelStyle(.iconOnly)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .help("Appearance")
    }
}
