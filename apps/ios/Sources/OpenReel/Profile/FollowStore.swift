import Foundation
import Observation
import OpenReelATProto

/// Whom the signed-in viewer follows, kept as `app.bsky.graph.follow`
/// records in their own repository, and their profile's follow counts.
///
/// Which authors on screen the viewer follows comes from the AppView
/// (`getRelationships`), which also gives the record to delete to unfollow;
/// the viewer may follow thousands of accounts from Bluesky, so their whole
/// collection is not listed. The AppView learns of a follow a moment after it
/// is written, so, as `LikeStore` does for likes, this adds the viewer's own
/// change to the counts until the count it was applied to moves.
@MainActor
@Observable
final class FollowStore {
    /// Follow record URIs by followed DID, for the accounts whose state is
    /// known. An empty list is a follow still being written; a missing key
    /// is not yet looked up.
    private(set) var follows: [String: [String]] = [:]
    /// DIDs known not to be followed.
    private(set) var notFollowed: Set<String> = []
    /// The viewer's profile, for the counts.
    private(set) var profile: ActorProfileView?
    /// The viewer's change to their follows count, and the AppView count it
    /// was made against.
    private var adjustment: Adjustment?

    /// DIDs with a write in flight; taps on them wait for it to land.
    @ObservationIgnored private var pending: Set<String> = []
    /// The account whose follows are loaded.
    @ObservationIgnored private var loadedDID: String?
    /// The authors last asked about, looked up again after a sign-in.
    @ObservationIgnored private var wanted: [String] = []

    private let auth: AuthController
    private let appView: AppViewClient

    private struct Adjustment {
        let base: Int
        let delta: Int
    }

    init(auth: AuthController, appView: AppViewClient) {
        self.auth = auth
        self.appView = appView
    }

    /// Whether the viewer follows `did`; `nil` when there is nothing to show:
    /// signed out, the viewer's own account, or not looked up yet.
    func isFollowing(_ did: String) -> Bool? {
        guard let viewer = auth.session?.did.rawValue, viewer == loadedDID, did != viewer else { return nil }
        if follows[did] != nil { return true }
        if notFollowed.contains(did) { return false }
        return nil
    }

    var followsCount: Int {
        let base = profile?.followsCount ?? 0
        guard let adjustment, adjustment.base == base else { return base }
        return max(0, base + adjustment.delta)
    }

    var followersCount: Int {
        profile?.followersCount ?? 0
    }

    /// Forgets the follows of an account that signed out and loads the
    /// signed-in account's profile. Call whenever the account changes.
    func sync() async {
        let did = auth.session?.did.rawValue
        guard did != loadedDID else { return }
        follows = [:]
        notFollowed = []
        profile = nil
        adjustment = nil
        pending = []
        loadedDID = did
        await refreshProfile()
        await lookUp(wanted)
    }

    /// Reloads the signed-in account's follow counts.
    func refreshProfile() async {
        guard let did = loadedDID else { return }
        do {
            let loaded = try await appView.getProfile(actor: did)
            guard loadedDID == did else { return }
            profile = loaded
        } catch {
            // Counts stay as they were; the next visit tries again.
            print("[follows] could not load profile: \(error)")
        }
    }

    /// Looks up whether the viewer follows each of `dids` it has not seen yet.
    func lookUp(_ dids: [String]) async {
        wanted = dids
        guard let viewer = loadedDID, viewer == auth.session?.did.rawValue else { return }
        var seen = Set<String>()
        let unknown = dids.filter {
            $0 != viewer && follows[$0] == nil && !notFollowed.contains($0) && seen.insert($0).inserted
        }
        var start = unknown.startIndex
        while start < unknown.endIndex {
            let end = min(start + AppViewClient.maxRelationshipsPerRequest, unknown.endIndex)
            let batch = Array(unknown[start..<end])
            start = end
            do {
                let output = try await appView.getRelationships(actor: viewer, others: batch)
                guard loadedDID == viewer else { return }
                for relationship in output.relationships where !pending.contains(relationship.did) {
                    if let uri = relationship.following {
                        follows[relationship.did] = [uri]
                        notFollowed.remove(relationship.did)
                    } else if follows[relationship.did] == nil {
                        notFollowed.insert(relationship.did)
                    }
                }
            } catch {
                // The buttons for these authors stay hidden; a later page retries.
                print("[follows] could not look up follows: \(error)")
                return
            }
        }
    }

    func toggle(_ did: String) {
        guard let viewer = auth.session?.did, viewer.rawValue == loadedDID, did != viewer.rawValue,
              !pending.contains(did)
        else { return }
        if let uris = follows[did] {
            unfollow(did, records: uris, as: viewer)
        } else {
            follow(did, as: viewer)
        }
    }

    /// Tied to `account` the same way as `LikeStore`'s writes.
    private func follow(_ did: String, as account: DID) {
        follows[did] = []
        notFollowed.remove(did)
        adjust(by: 1)
        pending.insert(did)
        let manager = auth.manager
        Task {
            defer { if loadedDID == account.rawValue { pending.remove(did) } }
            do {
                let output = try await ATProtoSessionManager.withAccount(account) {
                    try await manager.follow(did)
                }
                guard loadedDID == account.rawValue else { return }
                follows[did] = [output.uri]
            } catch {
                print("[follows] could not follow \(did): \(error)")
                guard loadedDID == account.rawValue else { return }
                follows[did] = nil
                notFollowed.insert(did)
                adjust(by: -1)
            }
        }
    }

    private func unfollow(_ did: String, records uris: [String], as account: DID) {
        follows[did] = nil
        notFollowed.insert(did)
        adjust(by: -1)
        pending.insert(did)
        let manager = auth.manager
        Task {
            defer { if loadedDID == account.rawValue { pending.remove(did) } }
            do {
                try await ATProtoSessionManager.withAccount(account) {
                    for uri in uris {
                        try await manager.unfollow(recordURI: uri)
                    }
                }
            } catch {
                print("[follows] could not unfollow \(did): \(error)")
                guard loadedDID == account.rawValue else { return }
                follows[did] = uris
                notFollowed.remove(did)
                adjust(by: 1)
            }
        }
    }

    private func adjust(by change: Int) {
        let base = profile?.followsCount ?? 0
        let current = adjustment.flatMap { $0.base == base ? $0.delta : nil } ?? 0
        let delta = current + change
        adjustment = delta == 0 ? nil : Adjustment(base: base, delta: delta)
    }
}
