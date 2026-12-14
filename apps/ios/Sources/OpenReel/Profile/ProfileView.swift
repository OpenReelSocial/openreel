import OpenReelATProto
import SwiftUI

/// The signed-in account's own profile, with what only it has: account and
/// settings entry points, the server-unavailable banner, and the Liked tab.
struct OwnProfile {
    let auth: AuthController
    let session: OAuthSession
    /// Set when the server could not be reached on launch.
    let unavailability: ServerUnavailability?
}

/// An account's profile: avatar, name, follow counts, actions, and a grid of
/// their videos that opens into a vertical player.
///
/// The same view serves the signed-in account (`own` set, in the Profile tab)
/// and anyone else (opened from a reel's author, with `onClose`). There is no
/// profile record yet, so the name comes from the handle. Counts and videos
/// come from the AppView (`ProfileStore`); whether the viewer follows the
/// account, and the viewer's own follows count, from `FollowStore`.
struct ProfileView: View {
    let store: ProfileStore
    let follows: FollowStore
    let likes: LikeStore
    /// The signed-in account's extras; `nil` for anyone else's profile.
    var own: OwnProfile?
    /// Builds a reel's comment section in the player; `nil` hides comments.
    var comments: CommentsFactory?
    /// Shows a back button that calls this; for a profile opened over the app.
    var onClose: (() -> Void)?
    /// Reports each finished watch in the player.
    var onWatchFinished: (@MainActor (WatchSession) -> Void)?

    @State private var section: ContentTab = .videos
    @State private var isShowingAccount = false
    @State private var playingReel: Reel?
    @State private var deletingReel: Reel?

    enum ContentTab: CaseIterable, Identifiable {
        case videos
        case liked

        var id: Self { self }

        var title: String {
            switch self {
            case .videos: "Videos"
            case .liked: "Liked"
            }
        }

        var systemImage: String {
            switch self {
            case .videos: "square.grid.3x3"
            case .liked: "heart"
            }
        }
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                if let unavailability = own?.unavailability {
                    unavailableBanner(unavailability)
                }
                switch store.phase {
                // A new account the AppView has not seen yet is still the
                // viewer's own profile, just empty.
                case .notFound where own == nil:
                    emptyState("Account not found",
                               detail: "This account isn't on OpenReel, or is no longer available.",
                               systemImage: "person.crop.circle.badge.questionmark")
                        .padding(.top, 40)
                case let .failed(message) where own == nil:
                    failure(message)
                default:
                    header
                        .padding(.top, 24)
                        .padding(.horizontal, 20)
                    sectionPicker
                        .padding(.top, 28)
                    content
                }
            }
        }
        .scrollIndicators(.hidden)
        .background(MonoTheme.background)
        .safeAreaInset(edge: .top, spacing: 0) { topBar }
        .refreshable { await reload() }
        // Counts change as follows are indexed; reload them on each visit.
        .task { await reload() }
        // Whether the viewer follows this account, for the button.
        .task(id: store.did) {
            if own == nil { await follows.lookUp([store.did]) }
        }
        .sheet(isPresented: $isShowingAccount) {
            if let own {
                AccountView(auth: own.auth, session: own.session, unavailability: own.unavailability,
                            moderation: store.moderation)
                    .preferredColorScheme(.dark)
            }
        }
        .modifier(DeleteOwnVideoConfirmation(reel: $deletingReel, store: store, manager: own?.auth.manager))
        .fullScreenCover(item: $playingReel) { reel in
            ProfileReelsView(
                store: store,
                startID: reel.id,
                likes: likes,
                follows: follows,
                comments: comments,
                onWatchFinished: onWatchFinished
            )
            .preferredColorScheme(.dark)
        }
    }

    private func reload() async {
        // The viewer's own counts come from FollowStore, which adds their
        // follows the AppView has not indexed yet.
        if own != nil { await follows.refreshProfile() }
        await store.reload()
    }

    // MARK: - Header

    private var topBar: some View {
        ZStack {
            Text(store.displayHandle)
                .font(.headline)
                .lineLimit(1)
                .truncationMode(.middle)
                .padding(.horizontal, 56)
            HStack {
                if let onClose {
                    Button(action: onClose) {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 20, weight: .regular))
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Back")
                }
                Spacer()
                if own != nil {
                    Button {
                        isShowingAccount = true
                    } label: {
                        Image(systemName: "gearshape")
                            .font(.system(size: 20, weight: .regular))
                            .frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("Account settings")
                }
            }
            .padding(.horizontal, 8)
        }
        .foregroundStyle(MonoTheme.primary)
        .frame(height: 44)
        .background(MonoTheme.background)
    }

    private var header: some View {
        VStack(spacing: 14) {
            avatar
            VStack(spacing: 4) {
                Text(displayName)
                    .font(.title2.weight(.bold))
                Text(store.displayHandle)
                    .font(.subheadline)
                    .foregroundStyle(MonoTheme.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .foregroundStyle(MonoTheme.primary)

            stats
                .padding(.top, 6)

            HStack(spacing: 10) {
                if own != nil {
                    Button {
                        isShowingAccount = true
                    } label: {
                        actionLabel("Account")
                    }
                } else if let isFollowing {
                    Button {
                        store.willToggleFollow(wasFollowing: isFollowing)
                        follows.toggle(store.did)
                    } label: {
                        actionLabel(isFollowing ? "Following" : "Follow", isProminent: !isFollowing)
                    }
                    .accessibilityLabel(isFollowing ? "Unfollow \(store.displayHandle)" : "Follow \(store.displayHandle)")
                }
                ShareLink(item: shareText) {
                    actionLabel("Share profile")
                }
            }
            .buttonStyle(.plain)
            .padding(.top, 4)

            if let session = own?.session {
                Label("Identity hosted on \(session.pdsURL.host() ?? session.pdsURL.absoluteString)", systemImage: "globe")
                    .font(.caption)
                    .foregroundStyle(MonoTheme.secondary)
                    .lineLimit(1)
            }
        }
    }

    /// Whether the viewer follows this account; `nil` hides the button (the
    /// viewer's own profile, signed out, or not known yet).
    private var isFollowing: Bool? {
        own == nil ? follows.isFollowing(store.did) : nil
    }

    private var shareText: String {
        own == nil ? "\(store.displayHandle) on OpenReel" : "Find me on OpenReel: \(store.displayHandle)"
    }

    private var avatar: some View {
        Circle()
            .fill(Color(white: 0.16))
            .overlay(
                Text(initial)
                    .font(.system(size: 40, weight: .semibold, design: .rounded))
                    .foregroundStyle(MonoTheme.primary)
            )
            .overlay(Circle().stroke(MonoTheme.primary.opacity(0.9), lineWidth: 2))
            .frame(width: 96, height: 96)
            .accessibilityHidden(true)
    }

    private var stats: some View {
        HStack(spacing: 0) {
            stat(videoCount, "Videos")
            divider
            stat(Text(followingCount, format: .number), "Following")
            divider
            stat(Text(followersCount, format: .number), "Followers")
        }
        .fixedSize()
    }

    /// Videos loaded so far; the AppView does not count posts, so a profile
    /// with more pages to load shows a plus.
    private var videoCount: Text {
        let count = Text(store.reels.count, format: .number)
        return store.hasMore ? count + Text("+") : count
    }

    private var followingCount: Int {
        own == nil ? store.profile?.followsCount ?? 0 : follows.followsCount
    }

    private var followersCount: Int {
        own == nil ? store.followersCount(isFollowing: follows.isFollowing(store.did)) : follows.followersCount
    }

    private func stat(_ value: Text, _ label: String) -> some View {
        VStack(spacing: 2) {
            value
                .font(.headline.monospacedDigit())
                .foregroundStyle(MonoTheme.primary)
            Text(label)
                .font(.caption)
                .foregroundStyle(MonoTheme.secondary)
        }
        .frame(minWidth: 84)
        .accessibilityElement(children: .combine)
    }

    private var divider: some View {
        Rectangle()
            .fill(MonoTheme.secondary.opacity(0.4))
            .frame(width: 1, height: 22)
    }

    private func actionLabel(_ title: String, isProminent: Bool = false) -> some View {
        Text(title)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(isProminent ? MonoTheme.onAccent : MonoTheme.primary)
            .frame(width: 140, height: 38)
            .background(isProminent ? MonoTheme.accent : MonoTheme.chipFill, in: RoundedRectangle(cornerRadius: 10))
    }

    private func unavailableBanner(_ unavailability: ServerUnavailability) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "wifi.exclamationmark")
            Text(UserFacingError.message(for: unavailability))
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Retry") {
                Task { await own?.auth.restore() }
            }
            .font(.footnote.weight(.semibold))
        }
        .foregroundStyle(.orange)
        .padding(12)
        .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }

    private func failure(_ message: String) -> some View {
        VStack(spacing: 16) {
            emptyState("Couldn't load this profile", detail: message, systemImage: "wifi.exclamationmark")
            Button("Try again") {
                Task { await store.reload() }
            }
            .buttonStyle(.bordered)
            .tint(MonoTheme.primary)
        }
        .padding(.top, 40)
    }

    // MARK: - Videos

    /// Liked videos are the viewer's own; anyone else's profile has only videos.
    private var tabs: [ContentTab] {
        own == nil ? [.videos] : ContentTab.allCases
    }

    private var sectionPicker: some View {
        HStack(spacing: 0) {
            ForEach(tabs) { item in
                let isSelected = item == section
                Button {
                    withAnimation(.snappy) { section = item }
                } label: {
                    Image(systemName: item.systemImage)
                        .symbolVariant(isSelected ? .fill : .none)
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(isSelected ? MonoTheme.primary : MonoTheme.secondary)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .overlay(alignment: .bottom) {
                            Rectangle()
                                .fill(isSelected ? MonoTheme.accent : .clear)
                                .frame(height: 2)
                        }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.title)
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(MonoTheme.chipFill).frame(height: 1)
        }
    }

    @ViewBuilder
    private var content: some View {
        switch section {
        case .videos where store.phase == .idle || store.phase == .loading:
            ProgressView()
                .tint(MonoTheme.primary)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 56)
        case .videos where store.reels.isEmpty:
            if let error = store.pagingError {
                emptyState("Couldn't load videos", detail: error, systemImage: "wifi.exclamationmark")
            } else {
                emptyState("No videos yet",
                           detail: own == nil ? "Videos \(store.displayHandle) posts will show up here." : "Videos you post will show up here.",
                           systemImage: "video")
            }
        case .videos:
            videoGrid
        case .liked:
            emptyState("No liked videos yet", detail: "Videos you like will show up here.", systemImage: "heart")
        }
    }

    private var videoGrid: some View {
        let reels = store.reels
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 2), count: 3), spacing: 2) {
            ForEach(Array(reels.enumerated()), id: \.element.id) { index, reel in
                Button {
                    playingReel = reel
                } label: {
                    ProfileVideoCell(reel: reel, isCovered: store.moderation.isCovered(reel))
                }
                .buttonStyle(.plain)
                .contextMenu {
                    if own != nil {
                        Button("Delete Video", systemImage: "trash", role: .destructive) { deletingReel = reel }
                    }
                }
                .onAppear {
                    Task { await store.loadMoreIfNeeded(currentIndex: index) }
                }
            }
        }
        .padding(.top, 2)
    }

    private func emptyState(_ title: String, detail: String, systemImage: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: systemImage)
                .font(.system(size: 34, weight: .light))
                .foregroundStyle(MonoTheme.secondary)
            Text(title)
                .font(.headline)
                .foregroundStyle(MonoTheme.primary)
            Text(detail)
                .font(.subheadline)
                .foregroundStyle(MonoTheme.secondary)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 56)
        .padding(.horizontal, 24)
        .accessibilityElement(children: .combine)
    }

    // MARK: - Identity

    /// The handle's first label, capitalized, until profiles have names.
    private var displayName: String {
        let handle = store.displayHandle
        guard handle.hasPrefix("@"), let first = handle.dropFirst().split(separator: ".").first
        else { return "OpenReel user" }
        return first.prefix(1).uppercased() + first.dropFirst()
    }

    private var initial: String {
        String(displayName.prefix(1)).uppercased()
    }
}

/// One video in the profile grid: its poster in a 9:16 tile with its length.
/// A video the viewer's moderation preferences cover shows no poster.
private struct ProfileVideoCell: View {
    let reel: Reel
    let isCovered: Bool

    var body: some View {
        Color(white: 0.12)
            .aspectRatio(9 / 16, contentMode: .fit)
            .overlay {
                if isCovered {
                    Image(systemName: "eye.slash")
                        .font(.title3)
                        .foregroundStyle(MonoTheme.secondary)
                } else {
                    AsyncImage(url: reel.posterURL) { image in
                        image.resizable().scaledToFill()
                    } placeholder: {
                        Image(systemName: "play.rectangle")
                            .font(.title3)
                            .foregroundStyle(MonoTheme.secondary)
                    }
                }
            }
            .overlay(alignment: .bottomLeading) {
                if let durationMs = reel.durationMs {
                    Label(ReelScrubber.timestamp(TimeInterval(durationMs) / 1000), systemImage: "play.fill")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(MonoTheme.primary)
                        .shadow(color: MonoTheme.scrim.opacity(0.7), radius: 2)
                        .padding(6)
                }
            }
            .overlay(alignment: .topLeading) {
                // Only the author's own videos carry a screening state.
                if let status = reel.moderationState?.authorLabel {
                    Text(status)
                        .font(.caption2.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .foregroundStyle(MonoTheme.primary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(MonoTheme.scrim.opacity(0.7), in: Capsule())
                        .padding(5)
                }
            }
            .clipped()
            .contentShape(Rectangle())
            .accessibilityElement()
            .accessibilityLabel(accessibilityLabel)
            .accessibilityAddTraits(.isButton)
    }

    private var accessibilityLabel: String {
        let base = isCovered ? "Video with a content warning" : (reel.caption.isEmpty ? "Video" : reel.caption)
        guard let status = reel.moderationState?.authorLabel else { return base }
        return "\(base), \(status)"
    }
}
