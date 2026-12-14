        isChoosingFeed || reportingReel != nil || consentFeed != nil
import OpenReelATProto
import SwiftUI

/// Vertical, page-snapped short-form feed backed by the AppView. Only the
/// visible reel plays; `FeedPlaybackController` preloads the ones around it.
@MainActor
struct FeedView: View {
    let store: FeedStore
    let playback: FeedPlaybackController
    let likes: LikeStore
    let follows: FollowStore
    /// Builds a reel's comment section; `nil` in previews.
    var comments: CommentsFactory?
    /// Opens a reel author's profile; `nil` in previews.
    var onOpenProfile: ((ProfileTarget) -> Void)?

    @State private var visibleReelID: String?
    @State private var isChoosingFeed = false
    @State private var reportingReel: Reel?
    @State private var commentingReel: Reel?
    /// A personalized feed waiting on its confirmation sheet (ADR-0014).
    @State private var consentFeed: FeedGeneratorView?
    /// Turns the feed wheel back to the playing feed after the sheet.
    @State private var switcherRecenter = 0
    /// The 2× badge is briefly confirming a lock; see `isShowingSpeedBadge`.
    @State private var isConfirmingSpeedLock = false
    /// 2× was locked during the current hold, as opposed to a hold that began
    /// on a reel already locked.
    @State private var lockedDuringHold = false
    @Environment(\.scenePhase) private var scenePhase

    private static let speedLockConfirmation: Duration = .milliseconds(750)

    var body: some View {
        // The tabs sit above every state, so a feed that is loading, empty,
        // or failed can still be switched away from.
        ZStack(alignment: .top) {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            VStack(spacing: 12) {
                if !store.tabFeeds.isEmpty {
                    FeedSwitcherView(
                        feeds: store.tabFeeds,
                        selection: store.selectedFeedURI,
                        onSelect: select,
                        onChooseFeeds: { isChoosingFeed = true },
                        recenter: switcherRecenter
                    )
                }
                // A failed refresh or next page keeps the reels playing.
                if let pagingError = store.pagingError, store.phase == .loaded {
                    pagingErrorBanner(pagingError)
                }
                if isShowingSpeedBadge {
                    ReelSpeedBadge(isHeld: playback.isSpeedHeld, isLocked: playback.isSpeedLocked)
                        .transition(.opacity.combined(with: .scale(scale: 0.9)))
                }
            }
            .animation(.easeOut(duration: 0.2), value: isShowingSpeedBadge)
            .sensoryFeedback(.impact(weight: .light), trigger: playback.isSpeedHeld) { _, held in held }
            .sensoryFeedback(.impact(weight: .medium), trigger: playback.isSpeedLocked)
            .opacity(playback.isScrubbing ? 0 : 1)
            .allowsHitTesting(!playback.isScrubbing)
            .animation(.easeOut(duration: 0.2), value: playback.isScrubbing)
        }
        .background(MonoTheme.background.ignoresSafeArea())
        .sheet(isPresented: $isChoosingFeed) {
            MyFeedsView(store: store, onSelect: select)
                .preferredColorScheme(.dark)
        }
        // Shown before a personalized feed is first used; see `select`.
        .sheet(item: $consentFeed, onDismiss: { switcherRecenter += 1 }) { feed in
            FeedConsentView(feed: feed) {
                store.grantConsent(feed)
                consentFeed = nil
                select(feed)
            } onDecline: {
                consentFeed = nil
            }
            .presentationDetents([.large])
            .presentationBackground(MonoTheme.background)
            .preferredColorScheme(.dark)
        }
        .sheet(item: $reportingReel) { reel in
            ReportView(reel: reel, moderation: store.moderation)
                .preferredColorScheme(.dark)
        }
        // The reel keeps playing above the comments, as in other short-video apps.
        .sheet(item: $commentingReel) { reel in
            if let comments {
                CommentsView(store: comments.store(for: reel))
                    .presentationDetents([.fraction(0.65), .large])
                    .presentationDragIndicator(.visible)
                    .presentationBackground(MonoTheme.background)
                    .preferredColorScheme(.dark)
            }
        }
        .onChange(of: isShowingSheet) { _, isShown in
            if isShown {
                playback.suspend(.covered)
            } else {
                playback.resume(.covered)
            }
        }
        // A blurred reel stays paused, and silent, until the viewer reveals it.
        .onChange(of: isFocusedReelCovered) { _, isCovered in
            if isCovered {
                playback.suspend(.moderated)
            } else {
                playback.resume(.moderated)
            }
        }
        .task { await store.loadIfNeeded() }
        // Follow buttons show once the viewer's follows of these authors are known.
        .task(id: store.reels.map(\.authorDID)) { await follows.lookUp(store.reels.map(\.authorDID)) }
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active {
                playback.resume(.background)
            } else {
                playback.suspend(.background)
            }
        }
        .onChange(of: playback.isSpeedHeld) { _, held in
            if !held { lockedDuringHold = false }
        }
        .task(id: playback.isSpeedLocked) {
            guard playback.isSpeedLocked else {
                isConfirmingSpeedLock = false
                return
            }
            if playback.isSpeedHeld { lockedDuringHold = true }
            isConfirmingSpeedLock = true
            try? await Task.sleep(for: Self.speedLockConfirmation)
            guard !Task.isCancelled else { return }
            isConfirmingSpeedLock = false
        }
    }

    private var isShowingSheet: Bool {
        isChoosingFeed || reportingReel != nil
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

    /// While holding unlocked, to show the swipe-down hint; briefly after
    /// locking, to confirm it; and while holding a reel locked earlier, to
    /// show the swipe-up hint. A locked reel otherwise plays without it.
    private var isShowingSpeedBadge: Bool {
        guard playback.isFastForwarding else { return false }
        if isConfirmingSpeedLock { return true }
        return playback.isSpeedHeld && !(playback.isSpeedLocked && lockedDuringHold)
    }

    @ViewBuilder
    private var content: some View {
        switch store.phase {
        case .idle, .loading:
            ProgressView()
                .tint(.white)
        case let .failed(message):
            statusMessage(message, systemImage: "wifi.exclamationmark")
        case .loaded where store.reels.isEmpty:
            statusMessage("No videos yet. Pull down or try again once something has been posted.", systemImage: "film.stack")
        case .loaded:
            feed
        }
    }

    private var feed: some View {
        // Each reel fills the whole screen, including behind the tab bar, so
        // the next reel never peeks through a translucent bar. The overlays
        // are lifted by the bottom safe area instead.
        GeometryReader { geometry in
            ScrollView(.vertical) {
                LazyVStack(spacing: 0) {
                    ForEach(store.reels) { reel in
                        ReelCellView(
                            reel: reel,
                            player: playback.players[reel.id],
                            isFocused: reel.id == playback.focusedID,
                            // Holding for 2× plays a paused reel.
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
                            isFollowing: follows.isFollowing(reel.authorDID),
                            onToggleFollow: { follows.toggle(reel.authorDID) },
                            onOpenAuthor: openAuthor(of: reel),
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
            // The swipes that lock and release 2× must not page the feed.
            .scrollDisabled(playback.isSpeedHeld)
            .refreshable { await store.refresh() }
            .ignoresSafeArea()
        }
        .onAppear(perform: focusVisibleReel)
        .onChange(of: visibleReelID) { _, _ in focusVisibleReel() }
        .onChange(of: store.reels) { _, _ in focusVisibleReel() }
        .onChange(of: store.revealedReelID, initial: true) { _, id in
            guard let id else { return }
            visibleReelID = id
            store.didReveal()
        }
    }

    private func openAuthor(of reel: Reel) -> (() -> Void)? {
        guard let onOpenProfile else { return nil }
        return { onOpenProfile(ProfileTarget(author: reel)) }
    }

    /// The scroll view leaves the hierarchy while the new feed loads, so the
    /// outgoing reel is stopped here rather than by `focusVisibleReel`. A
    /// personalized feed the viewer has not agreed to asks first.
    private func select(_ feed: FeedGeneratorView) {
        guard feed.uri != store.selectedFeedURI else { return }
        if store.needsConsent(feed) {
            // My feeds is a sheet too; only the wheel asks.
            if !isChoosingFeed { consentFeed = feed }
            return
        }
        playback.releaseAll()
        visibleReelID = nil
        Task { await store.select(feed) }
    }

    private func statusMessage(_ text: String, systemImage: String) -> some View {
        VStack(spacing: 16) {
            Image(systemName: systemImage)
                .font(.largeTitle)
            Text(text)
                .multilineTextAlignment(.center)
            Button("Try again") {
                Task { await store.refresh() }
            }
            .buttonStyle(.bordered)
            .tint(.white)
        }
        .foregroundStyle(.white)
        .padding(32)
    }

    /// Same shape as the profile's unavailable banner, on a solid backing so
    /// it reads over video.
    private func pagingErrorBanner(_ message: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "wifi.exclamationmark")
            Text(message)
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Retry") {
                Task { await store.retryAfterPagingError() }
            }
            .font(.footnote.weight(.semibold))
        }
        .foregroundStyle(.orange)
        .padding(12)
        .background(MonoTheme.background.opacity(0.85), in: RoundedRectangle(cornerRadius: 12))
        .padding(.horizontal, 16)
    }

    /// Points playback at the visible reel and pages in more when near the
    /// end. A refresh can remove the visible reel; fall back to the first.
    private func focusVisibleReel() {
        let reels = store.reels
        guard !reels.isEmpty else {
            playback.releaseAll()
            return
        }
        guard let id = visibleReelID, let index = reels.firstIndex(where: { $0.id == id }) else {
            // Setting the position re-enters through onChange(of: visibleReelID).
            visibleReelID = reels[0].id
            return
        }
        playback.focus(on: index, in: reels)
        Task { await store.loadMoreIfNeeded(currentIndex: index) }
    }
}

#Preview {
    FeedView(
        store: FeedStore(loadFeeds: { MockReelProvider.feeds }, loadPage: { _, _, _ in MockReelProvider.page }),
        playback: FeedPlaybackController(),
        likes: LikeStore(auth: AuthController()),
        follows: FollowStore(auth: AuthController(), appView: Backend.current.appViewClient())
    )
    .preferredColorScheme(.dark)
}
