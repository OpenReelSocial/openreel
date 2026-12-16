import Foundation
import OpenReelATProto

/// Publishes finished watches as `social.openreel.engagement.watchEvent`
/// records in the viewer's own repository. Repositories are public, so nothing
/// is written unless the viewer has turned on sharing.
@MainActor
final class WatchEventRecorder {
    static let sharingKey = "shareWatchHistory"
    static let minimumWatchMs = WatchSharingPolicy.minimumWatchMs

    private let auth: AuthController

    init(auth: AuthController) {
        self.auth = auth
    }

    /// `context` is the surface it was watched from, one of the Lexicon's
    /// known values (`feed`, `profile`).
    func record(_ watch: WatchSession, context: String = "feed") {
        guard let record = WatchSharingPolicy.record(
            subject: StrongRef(uri: watch.reel.id, cid: watch.reel.cid),
            watchedMs: watch.watchedMs,
            videoDurationMs: watch.videoDurationMs,
            rewatchCount: watch.rewatchCount,
            context: context,
            sharingEnabled: UserDefaults.standard.bool(forKey: Self.sharingKey),
            signedIn: auth.session != nil
        ), let account = auth.session?.did else { return }

        let manager = auth.manager
        let uri = watch.reel.id
        Task {
            do {
                // Not written to whichever account signs in next.
                _ = try await ATProtoSessionManager.withAccount(account) {
                    try await manager.createRecord(collection: WatchEventRecord.collection, record: record)
                }
            } catch {
                // A lost view is not worth interrupting the viewer over.
                print("[watch] could not publish watch of \(uri): \(error)")
            }
        }
    }
}
