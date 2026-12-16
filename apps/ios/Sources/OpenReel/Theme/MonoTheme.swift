import SwiftUI

/// Black chrome and white controls so the video carries all the color.
/// Dark-only by design.
enum MonoTheme {
    static let background = Color.black
    static let primary = Color.white
    static let secondary = Color(white: 0.54)
    static let inactiveOverlay = Color.white.opacity(0.7)
    static let overlayText = Color.white.opacity(0.92)
    static let accent = Color.white
    static let onAccent = Color.black
    static let chipFill = Color.white.opacity(0.12)
    static let progressTrack = Color.white.opacity(0.2)
    static let scrim = Color.black
}

extension MonoTheme {
    static let rowFill = Color(white: 0.1)
    static let destructive = Color(red: 1, green: 0.36, blue: 0.4)
}

extension View {
    /// Rows take `MonoTheme.rowFill` via `monoRows()`.
    func monoList() -> some View {
        scrollContentBackground(.hidden)
            .background(MonoTheme.background.ignoresSafeArea())
            .listStyle(.insetGrouped)
            .tint(MonoTheme.primary)
    }

    func monoRows() -> some View {
        listRowBackground(MonoTheme.rowFill)
            .listRowSeparatorTint(Color.white.opacity(0.08))
    }
}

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
