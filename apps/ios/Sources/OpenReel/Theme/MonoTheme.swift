import SwiftUI

/// OpenReel's only color scheme: pure black chrome and white controls so the
/// video carries all the color. Dark-only by design; there is no light variant.
enum MonoTheme {
    static let background = Color.black
    static let primary = Color.white
    /// Unselected tab bar items and other low-emphasis chrome on black.
    static let secondary = Color(white: 0.54)
    /// Unselected feed tabs, drawn over video.
    static let inactiveOverlay = Color.white.opacity(0.7)
    /// Caption and other body text drawn over video.
    static let overlayText = Color.white.opacity(0.92)
    static let accent = Color.white
    static let onAccent = Color.black
    static let chipFill = Color.white.opacity(0.12)
    static let progressTrack = Color.white.opacity(0.2)
    /// Gradient base behind overlay text so it stays legible on bright video.
    static let scrim = Color.black
}

extension MonoTheme {
    /// Rows of settings-style lists, a step up from the black page.
    static let rowFill = Color(white: 0.1)
    /// Destructive actions and errors, softened for black.
    static let destructive = Color(red: 1, green: 0.36, blue: 0.4)
}

extension View {
    /// A settings-style list in the Mono theme: black page, dark rows, no
    /// system gray. Rows take `MonoTheme.rowFill` via `monoRows()`.
    func monoList() -> some View {
        scrollContentBackground(.hidden)
            .background(MonoTheme.background.ignoresSafeArea())
            .listStyle(.insetGrouped)
            .tint(MonoTheme.primary)
    }

    /// Dark row background for a `Section` in a `monoList()`.
    func monoRows() -> some View {
        listRowBackground(MonoTheme.rowFill)
            .listRowSeparatorTint(Color.white.opacity(0.08))
    }
}

/// A settings row: a fixed-width icon, a title, and an optional subtitle.
struct MonoRowLabel: View {
    let title: String
    let systemImage: String
    var subtitle: String?

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: systemImage)
                .font(.system(size: 17, weight: .medium))
                .frame(width: 24)
                .foregroundStyle(MonoTheme.primary)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(MonoTheme.primary)
                if let subtitle {
                    Text(subtitle)
                        .font(.footnote)
                        .foregroundStyle(MonoTheme.secondary)
                }
            }
        }
        .padding(.vertical, 4)
    }
}
