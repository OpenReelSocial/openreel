import Foundation

/// Where a post in an OpenReel feed comes from, read from its record's
/// `$type` (ADR-0015). The AppView shows OpenReel's own video posts and,
/// where enabled, Bluesky posts with a video embed, read-only.
public enum PostSource: Sendable, Equatable, Hashable {
    /// A `social.openreel.video.post`, played from the AppView's renditions.
    case openReel
    /// An `app.bsky.feed.post` with a video, played from Bluesky's video CDN.
    case bluesky
    /// A record type this client doesn't know. It is shown as unsupported,
    /// not played, because its fields can't be trusted to mean what ours do.
    case unsupported(String)

    public static let openReelPostType = "social.openreel.video.post"
    public static let blueskyPostType = "app.bsky.feed.post"
    /// Bluesky's moderation service, whose labels the AppView always applies
    /// to Bluesky posts.
    public static let blueskyModerationDID = "did:plc:ar7c4by46qjdydhdevvrndac"

    /// The source of a record with this `$type`. A record without one is an
    /// OpenReel post: older AppViews and fixtures omit it.
    public init(recordType: String?) {
        switch recordType {
        case nil, Self.openReelPostType?: self = .openReel
        case Self.blueskyPostType?: self = .bluesky
        case let other?: self = .unsupported(other)
        }
    }

    public var isSupported: Bool {
        if case .unsupported = self { return false }
        return true
    }

    /// A short attribution for posts from elsewhere; `nil` for OpenReel's own.
    public var attribution: String? {
        switch self {
        case .openReel, .unsupported: return nil
        case .bluesky: return "From Bluesky"
        }
    }

    /// What a reel says instead of playing when its video can't be played:
    /// the playlist failed to load (deleted, removed, or the video service is
    /// down), or the post is of a kind this app can't show.
    public var unavailableMessage: String {
        switch self {
        case .openReel:
            return "This video can't be played right now."
        case .bluesky:
            return "This Bluesky video isn't available. It may have been deleted, or Bluesky's video service may be down."
        case .unsupported:
            return "This post isn't supported in this version of OpenReel."
        }
    }

    /// The name to show for a labeler, when it is one this type knows.
    public static func labelerName(for did: String) -> String? {
        did == blueskyModerationDID ? "Bluesky Moderation" : nil
    }
}
