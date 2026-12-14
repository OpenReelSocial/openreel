import OpenReelATProto
import SwiftUI

/// A profile's videos as a vertical, page-snapped player, opened from the
/// profile grid at the video tapped. Pages in more of the account's videos as
/// the viewer nears the end.
///
/// It has its own `FeedPlaybackController`, so the home feed's players keep
/// their items and positions; the feed is paused while a profile is open
/// (`ContentView`). Players are released when the player closes.
@MainActor
struct ProfileReelsView: View {
    let store: ProfileStore
    let likes: LikeStore
    let follows: FollowStore
    var comments: CommentsFactory?
    var onWatchFinished: (@MainActor (WatchSession) -> Void)?

    @State private var playback = FeedPlaybackController()
    @State private var visibleReelID: String?
    @State private var reportingReel: Reel?
    @State private var commentingReel: Reel?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase

    init(store: ProfileStore, startID: String, likes: LikeStore, follows: FollowStore,
         comments: CommentsFactory? = nil, onWatchFinished: (@MainActor (WatchSession) -> Void)? = nil) {
        self.store = store
        self.likes = likes
        self.follows = follows
        self.comments = comments
        self.onWatchFinished = onWatchFinished
        _visibleReelID = State(initialValue: startID)
    }

    var body: some View {
        GeometryReader { geometry in
            ScrollView(.vertical) {
                LazyVStack(spacing: 0) {
                    ForEach(store.reels) { reel in
                        ReelCellView(
                            reel: reel,
                            player: playback.players[reel.id],
                            isFocused: reel.id == playback.focusedID,
                            isPaused: playback.isPausedByUser && !playback.isFastForwarding,
                            hasFailed: playback.failedIDs.contains(reel.id),
                            isScrubbing: playback.isScrubbing && reel.id == playback.focusedID,
                            isSpeedLocked: playback.isSpeedLocked && reel.id == playback.focusedID,
                            bottomInset: geometry.safeAreaInsets.bottom,
                            onTap: { playback.togglePause() },
                            onScrub: playback.scrub,
                            onSpeedHold: playback.holdForSpeed,
                            onSpeedLock: playback.lockSpeed,
                            isLiked: likes.isLiked(reel),
                            likeCount: likes.likeCount(reel),
                            onToggleLike: { likes.toggle(reel) },
                            // The profile above already has the follow button.
                            isFollowing: nil,
                            onAction: { perform($0, on: reel) },
                            moderation: store.moderation.decision(for: reel),
                            isCovered: store.moderation.isCovered(reel),
                            sourceName: store.moderation.sourceName(for:),
                            onReveal: { store.moderation.reveal(reel) }
                        )
                        .containerRelativeFrame(.vertical)
                        .id(reel.id)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollPosition(id: $visibleReelID)
            .scrollTargetBehavior(.paging)
            .scrollIndicators(.hidden)
            .scrollDisabled(playback.isSpeedHeld)
            .ignoresSafeArea()
        }
        .background(MonoTheme.background.ignoresSafeArea())
        .overlay(alignment: .topLeading) {
            Button {
                dismiss()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 20, weight: .semibold))
                    .foregroundStyle(MonoTheme.primary)
                    .shadow(color: MonoTheme.scrim.opacity(0.6), radius: 2)
                    .frame(width: 44, height: 44)
            }
            .padding(.leading, 8)
            .accessibilityLabel("Back to profile")
            .opacity(playback.isScrubbing ? 0 : 1)
        }
        .sheet(item: $reportingReel) { reel in
            ReportView(reel: reel, moderation: store.moderation)
                .preferredColorScheme(.dark)
        }
        .sheet(item: $commentingReel) { reel in
            if let comments {
                CommentsView(store: comments.store(for: reel))
                    .presentationDetents([.fraction(0.65), .large])
                    .presentationDragIndicator(.visible)
                    .presentationBackground(MonoTheme.background)
                    .preferredColorScheme(.dark)
            }
        }
        .onChange(of: reportingReel != nil) { _, isShown in
            if isShown {
                playback.suspend(.covered)
            } else {
                playback.resume(.covered)
            }
        }
        .onChange(of: isFocusedReelCovered) { _, isCovered in
            if isCovered {
                playback.suspend(.moderated)
            } else {
                playback.resume(.moderated)
            }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active {
                playback.resume(.background)
            } else {
                playback.suspend(.background)
            }
        }
        .onAppear {
            playback.onWatchFinished = onWatchFinished
            focusVisibleReel()
        }
        .onChange(of: visibleReelID) { _, _ in focusVisibleReel() }
        .onChange(of: store.reels) { _, _ in focusVisibleReel() }
        // Reports the last watch and stops the audio before the profile shows.
        .onDisappear { playback.releaseAll() }
    }

    private var isFocusedReelCovered: Bool {
        guard let id = playback.focusedID, let reel = store.reels.first(where: { $0.id == id }) else { return false }
        return store.moderation.isCovered(reel)
    }

    private func perform(_ action: ReelAction, on reel: Reel) {
        switch action {
        case .comments:
            if comments != nil { commentingReel = reel }
        case .report:
            reportingReel = reel
        case .repost, .share, .showLess:
            break
        }
    }

    /// Points playback at the visible reel and pages in more when near the
    /// end. A reload can remove the visible reel; fall back to the first, and
    /// close when nothing is left.
    private func focusVisibleReel() {
        let reels = store.reels
        guard !reels.isEmpty else {
            playback.releaseAll()
            dismiss()
            return
        }
        guard let id = visibleReelID, let index = reels.firstIndex(where: { $0.id == id }) else {
            visibleReelID = reels[0].id
            return
        }
        playback.focus(on: index, in: reels)
        Task { await store.loadMoreIfNeeded(currentIndex: index) }
    }
}
