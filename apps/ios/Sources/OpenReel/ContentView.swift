import OpenReelATProto
import SwiftUI

@MainActor
struct ContentView: View {
    @State private var auth: AuthController
    @State private var likes: LikeStore
    @State private var follows: FollowStore
    @State private var posts: PostStore
    @State private var moderation: ModerationController
    @State private var feed: FeedStore
    @State private var playback = FeedPlaybackController()
    @State private var selectedTab = AppTab.home

    init() {
        let auth = AuthController()
        _auth = State(initialValue: auth)
        _likes = State(initialValue: LikeStore(auth: auth))
        _follows = State(initialValue: FollowStore(auth: auth, appView: Backend.current.appViewClient()))
        _posts = State(initialValue: PostStore(auth: auth, appView: Backend.current.appViewClient()))
        let moderation = ModerationController(auth: auth, baselineLabelerDID: Backend.current.baselineLabelerDID)
        _moderation = State(initialValue: moderation)
        _feed = State(initialValue: FeedStore(
            client: Backend.current.appViewClient(),
            moderation: moderation,
            viewerToken: Self.viewerToken(manager: auth.manager)
        ))
    }

    /// Service-auth tokens that tell a feed generator who is asking, for
    /// feeds such as Following. Signed out, or if the PDS will not issue one,
    /// feeds are requested anonymously.
    private static func viewerToken(manager: ATProtoSessionManager) -> FeedStore.ViewerToken {
        let tokens = ServiceAuthTokens { audience, lxm, expiresAt in
            try await manager.getServiceAuth(audience: audience, lxm: lxm, expiresAt: expiresAt)
        }
        return { audience in
            guard let account = await manager.session?.did.rawValue else { return nil }
            do {
                return try await tokens.token(account: account, audience: audience,
                                              lxm: FeedConfiguration.getFeedSkeletonNSID)
            } catch {
                print("[feed] could not get a service-auth token for \(audience): \(error)")
                return nil
            }
        }
    }

    var body: some View {
        Group {
            switch auth.phase {
            case .restoring:
                ProgressView("Signing in…")
            // One case so the view keeps its state (typed text, a pushed
            // screen) while the browser handoff runs and when it fails.
            case .signedOut, .signingIn:
                SignInView(auth: auth)
            case .signedIn, .unavailable:
                tabs
            }
        }
        .tint(MonoTheme.primary)
        .preferredColorScheme(.dark)
        .task {
            let recorder = WatchEventRecorder(auth: auth)
            playback.onWatchFinished = { recorder.record($0) }
            await auth.restore()
        }
        // Hearts show the signed-in account's own likes.
        .task(id: auth.session?.did.rawValue) { await likes.sync() }
        // Follow buttons and profile counts are the signed-in account's.
        .task(id: auth.session?.did.rawValue) { await follows.sync() }
    }

    private var tabs: some View {
        MainTabView(
            selection: $selectedTab,
            // The scrubber and the 2× swipes need sideways and vertical
            // movement for themselves.
            isSwipeDisabled: playback.isScrubbing || playback.isSpeedHeld,
            badgedTab: unavailability == nil ? nil : .profile
        ) { tab in
            switch tab {
            case .home:
                FeedView(
                    store: feed,
                    playback: playback,
                    likes: likes,
                    follows: follows,
                    comments: CommentsFactory(appView: Backend.current.appViewClient(), auth: auth, moderation: moderation)
                )
            case .create:
                CreateView(store: posts, auth: auth) { uri in
                    selectedTab = .home
                    Task { await feed.showDefaultFeed(revealing: uri) }
                }
            case .profile:
                profile
            case .discover, .inbox:
                PlaceholderTabView(tab: tab)
            }
        }
        // Every page stays alive, so the feed plays only while it is the
        // page on screen.
        .onChange(of: selectedTab, initial: true) { _, tab in
            if tab == .home {
                playback.resume(.hidden)
            } else {
                playback.suspend(.hidden)
            }
        }
        .onDisappear { playback.suspend(.hidden) }
    }

    @ViewBuilder
    private var profile: some View {
        if let session = auth.session {
            ProfileView(
                auth: auth,
                session: session,
                unavailability: unavailability,
                reels: feed.reels.filter { $0.authorDID == session.did.rawValue },
                moderation: moderation,
                follows: follows
            )
        } else {
            PlaceholderTabView(tab: .profile)
        }
    }

    private var unavailability: ServerUnavailability? {
        if case let .unavailable(unavailability, _) = auth.phase { return unavailability }
        return nil
    }
}

#Preview {
    ContentView()
}
