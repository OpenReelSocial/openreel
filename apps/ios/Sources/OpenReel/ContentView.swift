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
    @State private var watchEvents: WatchEventRecorder
    /// The signed-in account's profile, for the Profile tab.
    @State private var ownProfile: ProfileStore?
    /// Another account's profile, open over the tabs.
    @State private var openProfile: ProfileStore?

    init() {
        let auth = AuthController()
        _auth = State(initialValue: auth)
        _watchEvents = State(initialValue: WatchEventRecorder(auth: auth))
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
            let recorder = watchEvents
            playback.onWatchFinished = { recorder.record($0) }
            await auth.restore()
        }
        // Hearts show the signed-in account's own likes.
        .task(id: auth.session?.did.rawValue) { await likes.sync() }
        // Follow buttons and profile counts are the signed-in account's.
        .task(id: auth.session?.did.rawValue) { await follows.sync() }
        // Nothing one account started carries over to the next: a draft,
        // an upload in progress, or a feed built for the viewer.
        .onChange(of: auth.session?.did.rawValue) { _, _ in
            posts.reset()
            Task { await feed.accountDidChange() }
        }
        .onChange(of: auth.session?.did.rawValue, initial: true) { _, _ in
            ownProfile = auth.session.map { session in
                ProfileStore(
                    target: ProfileTarget(did: session.did.rawValue,
                                          displayHandle: session.handle.map { "@\($0.rawValue)" } ?? session.did.rawValue),
                    appView: Backend.current.appViewClient(),
                    moderation: moderation,
                    // Your own videos show where they stand in screening.
                    authorTokens: AuthorTokens(manager: auth.manager, appView: Backend.current.appViewClient())
                )
            }
            openProfile = nil
        }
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
                    comments: comments,
                    onOpenProfile: showProfile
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
            // Pages stay alive, so the profile picks up new posts and counts here.
            if tab == .profile, let ownProfile {
                Task {
                    await follows.refreshProfile()
                    await ownProfile.reload()
                }
            }
        }
        .onDisappear { playback.suspend(.hidden) }
        .fullScreenCover(item: $openProfile) { store in
            ProfileView(
                store: store,
                follows: follows,
                likes: likes,
                comments: comments,
                onClose: { openProfile = nil },
                onWatchFinished: profileWatchFinished
            )
            .preferredColorScheme(.dark)
        }
        // The feed keeps its players and place underneath, paused.
        .onChange(of: openProfile != nil) { _, isOpen in
            if isOpen {
                playback.suspend(.profile)
            } else {
                playback.resume(.profile)
            }
        }
    }

    private var comments: CommentsFactory {
        CommentsFactory(appView: Backend.current.appViewClient(), auth: auth, moderation: moderation)
    }

    private var profileWatchFinished: @MainActor (WatchSession) -> Void {
        let recorder = watchEvents
        return { recorder.record($0, context: "profile") }
    }

    /// Opens an author's profile over the feed; the viewer's own goes to the
    /// Profile tab instead.
    private func showProfile(_ target: ProfileTarget) {
        if target.did == auth.session?.did.rawValue {
            selectedTab = .profile
            return
        }
        openProfile = ProfileStore(target: target, appView: Backend.current.appViewClient(), moderation: moderation)
    }

    @ViewBuilder
    private var profile: some View {
        if let session = auth.session, let ownProfile, ownProfile.did == session.did.rawValue {
            ProfileView(
                store: ownProfile,
                follows: follows,
                likes: likes,
                own: OwnProfile(auth: auth, session: session, unavailability: unavailability),
                comments: comments,
                onWatchFinished: profileWatchFinished
            )
            // A new store per account, so nothing of the last one shows.
            .id(session.did.rawValue)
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
