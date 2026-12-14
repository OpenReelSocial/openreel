import OpenReelATProto
import SwiftUI

/// Author, caption, and moderation labels in the bottom-left of a reel.
struct ReelInfoView: View {
    let reel: Reel
    /// Labels to show without blurring, such as misinformation or spam.
    var badges: [ReelBadge] = []
    /// Whether the viewer follows the author; `nil` hides the button (signed
    /// out, the viewer's own reel, or not known yet).
    var isFollowing: Bool?
    var onToggleFollow: () -> Void = {}
    /// Opens the author's profile when the handle is tapped; `nil` leaves
    /// the handle as plain text.
    var onOpenAuthor: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                if let onOpenAuthor {
                    Button(action: onOpenAuthor) {
                        Text(reel.authorHandle)
                            .font(.headline)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens their profile")
                } else {
                    Text(reel.authorHandle)
                        .font(.headline)
                }
                if let isFollowing {
                    Button(isFollowing ? "Following" : "Follow", action: onToggleFollow)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isFollowing ? MonoTheme.overlayText : MonoTheme.primary)
                        .padding(.horizontal, 12)
                        .frame(height: 28)
                        .overlay(Capsule().stroke(MonoTheme.primary.opacity(isFollowing ? 0.3 : 0.6)))
                        .accessibilityLabel(isFollowing ? "Unfollow \(reel.authorHandle)" : "Follow \(reel.authorHandle)")
                }
            }

            if let attribution = reel.source.attribution {
                Text(attribution)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(MonoTheme.overlayText)
            }

            if !reel.caption.isEmpty {
                Text(reel.caption)
                    .font(.subheadline)
                    .foregroundStyle(MonoTheme.overlayText)
                    .lineLimit(3)
            }

            if !reel.tags.isEmpty {
                Text(reel.tags.map { "#\($0)" }.joined(separator: " "))
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
            }

            ForEach(badges, id: \.self) { label in
                HStack(spacing: 6) {
                    Image(systemName: "shield")
                    Text("\(label.name) · \(label.labeler)")
                        .lineLimit(1)
                }
                .font(.caption)
                .foregroundStyle(MonoTheme.overlayText)
                .padding(.horizontal, 10)
                .frame(height: 26)
                .background(MonoTheme.chipFill, in: Capsule())
                .accessibilityElement(children: .combine)
                .accessibilityLabel("Labeled \(label.name) by \(label.labeler)")
            }
        }
        .foregroundStyle(MonoTheme.primary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A moderation label shown on a reel, and who applied it.
struct ReelBadge: Hashable {
    let name: String
    let labeler: String
}
