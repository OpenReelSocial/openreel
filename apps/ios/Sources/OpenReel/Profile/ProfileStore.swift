import Foundation
import Observation
import OpenReelATProto

/// An account to open a profile for: its DID, and the handle already on
/// screen so the profile has a title before the AppView answers.
struct ProfileTarget: Identifiable, Hashable {
    let did: String
    /// `@handle`, or the DID for an account without one.
    let displayHandle: String

    var id: String { did }

    init(did: String, displayHandle: String) {
        self.did = did
        self.displayHandle = displayHandle
    }

    init(author reel: Reel) {
        self.init(did: reel.authorDID, displayHandle: reel.authorHandle)
    }
}

/// One account's profile as the AppView has it: handle and follow counts from
/// `social.openreel.actor.getProfile`, and its videos from
/// `social.openreel.feed.getAuthorFeed`, paged as the viewer scrolls.
///
/// Used for the signed-in account's own profile and for anyone else's. Follow
/// state is the viewer's and lives in `FollowStore`.
@MainActor
@Observable
final class ProfileStore: Identifiable {
    enum Phase: Equatable {
        case idle
        case loading
        case loaded
        /// The AppView does not know the account, or it was taken down.
        case notFound
        case failed(String)
    }

    let target: ProfileTarget
    private(set) var phase: Phase = .idle
    private(set) var profile: ActorProfileView?
    /// The account's videos, newest first, including any the viewer's
    /// moderation preferences hide; see `reels`.
    private(set) var loadedReels: [Reel] = []
    /// More videos remain on the AppView.
    private(set) var hasMore = false
    /// Why videos could not be loaded or paged in, for when there are none
    /// to show; cleared by the next page that loads.
    private(set) var pagingError: String?

    /// The followers count the viewer last changed by following or
    /// unfollowing from this profile, and whether they followed before.
    private var followAdjustment: FollowAdjustment?

    @ObservationIgnored private var cursor: String?
    @ObservationIgnored private var isPaging = false
    /// Bumped by each reload so a slow page from before it is dropped.
    @ObservationIgnored private var generation = 0

    static let pageSize = 30
    /// Pages in more when this close to the end of what is loaded.
    static let loadMoreThreshold = 6

    private let appView: AppViewClient
    let moderation: ModerationController
    /// Set for the signed-in account's own profile: its videos are read with
    /// service auth, so each carries its screening state.
    private let authorTokens: AuthorTokens?

    init(target: ProfileTarget, appView: AppViewClient, moderation: ModerationController,
         authorTokens: AuthorTokens? = nil) {
        self.target = target
        self.appView = appView
        self.moderation = moderation
        self.authorTokens = authorTokens
    }

    var did: String { target.did }
    nonisolated var id: String { target.did }

    /// Posts the viewer deleted from this profile. The AppView keeps serving
    /// a post for a moment after its deletion, so they are left out here.
    private(set) var deletedURIs: Set<String> = []

    /// The videos to show: what is loaded, minus what the viewer's moderation
    /// preferences hide and what the viewer deleted.
    var reels: [Reel] {
        loadedReels.filter { !moderation.isHidden($0) && !deletedURIs.contains($0.id) }
    }

    /// Deletes one of the viewer's own posts from their repository.
    func deleteOwnPost(_ reel: Reel, using manager: ATProtoSessionManager) async throws {
        try await manager.deleteVideoPost(uri: reel.id)
        deletedURIs.insert(reel.id)
    }

    /// Followers as the AppView counted them, plus the viewer's own follow
    /// or unfollow until the count it was made against moves (the AppView
    /// indexes a follow a moment after it is written). `isFollowing` is
    /// `FollowStore`'s current answer, so a follow that fails and rolls back
    /// rolls the count back too.
    func followersCount(isFollowing: Bool?) -> Int {
        let base = profile?.followersCount ?? 0
        guard let followAdjustment, followAdjustment.base == base, let isFollowing else { return base }
        let delta = (isFollowing ? 1 : 0) - (followAdjustment.wasFollowing ? 1 : 0)
        return max(0, base + delta)
    }

    /// Call just before toggling the follow of this account, with whether
    /// the viewer followed it then.
    func willToggleFollow(wasFollowing: Bool) {
        let base = profile?.followersCount ?? 0
        if followAdjustment?.base != base {
            followAdjustment = FollowAdjustment(base: base, wasFollowing: wasFollowing)
        }
    }

    private struct FollowAdjustment {
        let base: Int
        let wasFollowing: Bool
    }

    /// `@handle` as the AppView reports it, else what was on screen.
    var displayHandle: String {
        profile?.handle.map { "@\($0)" } ?? target.displayHandle
    }

    /// Loads the profile and the first page of videos. Called on each visit,
    /// since counts change as follows are indexed; what is on screen stays
    /// until the new answer arrives.
    func reload() async {
        generation += 1
        let current = generation
        if profile == nil { phase = .loading }
        let appView = appView
        let did = did
        let limit = Self.pageSize
        let authorTokens = authorTokens
        async let profileResult = Self.fetchProfile(appView, did)
        async let pageResult = Self.fetchFirstPage(appView, did, limit: limit, authorTokens: authorTokens)
        let (loadedProfile, page) = await (profileResult, pageResult)
        guard current == generation else { return }

        var profileError: Error?
        switch loadedProfile {
        case let .success(value):
            profile = value
        case let .failure(error):
            if (error as? ATProtoError)?.isNotFound == true {
                profile = nil
                loadedReels = []
                cursor = nil
                hasMore = false
                phase = .notFound
                return
            }
            // Keep what is on screen; the next visit tries again.
            print("[profile] could not load \(did): \(error)")
            profileError = error
        }

        switch page {
        case let .success(value):
            loadedReels = Self.unique(value.feed.map(Reel.init(post:)))
            cursor = value.cursor
            hasMore = value.cursor != nil
            pagingError = nil
        case let .failure(error):
            print("[profile] could not load videos of \(did): \(error)")
            if loadedReels.isEmpty { pagingError = UserFacingError.message(for: error) }
        }
        // Without counts the profile is a failure, though the videos are
        // still shown where the view can (the viewer's own profile).
        if profile == nil, let profileError {
            phase = .failed(UserFacingError.message(for: profileError))
        } else {
            phase = .loaded
        }
    }

    /// Pages in more videos when `index` is near the end of `reels`.
    func loadMoreIfNeeded(currentIndex index: Int) async {
        guard index >= reels.count - Self.loadMoreThreshold else { return }
        await loadMore()
    }

    func loadMore() async {
        guard hasMore, !isPaging, let cursor else { return }
        isPaging = true
        defer { isPaging = false }
        let current = generation
        do {
            let page = try await Self.authorFeed(appView, did, limit: Self.pageSize, cursor: cursor,
                                                 authorTokens: authorTokens)
            guard current == generation else { return }
            let seen = Set(loadedReels.map(\.id))
            loadedReels += Self.unique(page.feed.map(Reel.init(post:))).filter { !seen.contains($0.id) }
            self.cursor = page.cursor
            hasMore = page.cursor != nil
            pagingError = nil
        } catch {
            guard current == generation else { return }
            print("[profile] could not page videos of \(did): \(error)")
            pagingError = UserFacingError.message(for: error)
        }
    }

    private nonisolated static func fetchProfile(_ appView: AppViewClient, _ did: String) async -> Result<ActorProfileView, Error> {
        do {
            return .success(try await appView.getProfile(actor: did))
        } catch {
            return .failure(error)
        }
    }

    private nonisolated static func fetchFirstPage(_ appView: AppViewClient, _ did: String, limit: Int,
                                                   authorTokens: AuthorTokens?) async -> Result<VideoFeedPage, Error> {
        do {
            return .success(try await authorFeed(appView, did, limit: limit, authorTokens: authorTokens))
        } catch {
            return .failure(error)
        }
    }

    private nonisolated static func authorFeed(_ appView: AppViewClient, _ did: String, limit: Int,
                                               cursor: String? = nil,
                                               authorTokens: AuthorTokens?) async throws -> VideoFeedPage {
        if let authorTokens {
            return try await authorTokens.authorFeed(appView, actor: did, limit: limit, cursor: cursor)
        }
        return try await appView.getAuthorFeed(actor: did, limit: limit, cursor: cursor)
    }

    private static func unique(_ reels: [Reel]) -> [Reel] {
        var seen = Set<String>()
        return reels.filter { seen.insert($0.id).inserted }
    }
}
