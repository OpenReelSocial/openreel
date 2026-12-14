import Foundation

/// Collections a feed can declare in `viewerRecords`.
public enum ViewerRecordCollection {
    public static let follow = "app.bsky.graph.follow"
    public static let like = "social.openreel.engagement.like"
    public static let watchEvent = "social.openreel.engagement.watchEvent"
}

public extension FeedGeneratorView {
    /// Ranking families that personalize from the viewer's engagement
    /// (`rankingCriteria`; ADR-0014).
    static let personalizedCriteria: Set<String> = ["personalized", "collaborative", "hybrid"]

    /// The declared collections the viewer must agree to before the app tells
    /// this feed who they are: everything but the public follow graph, which
    /// tier-1 social feeds read without asking (ADR-0012).
    var consentRecords: [String] {
        viewerRecords.filter { $0 != ViewerRecordCollection.follow }
    }

    /// Whether the viewer must agree before the app identifies them to this
    /// feed: it declares engagement records, or its family is a personalized
    /// one (a generator that does not list `viewerRecords` still asks).
    var needsConsent: Bool {
        !consentRecords.isEmpty || Self.personalizedCriteria.contains(rankingCriteria)
    }
}

/// Which personalized feeds the viewer agreed to be identified to, and what
/// each declared it would read when they agreed (ADR-0014). Agreeing does not
/// publish anything; it lets the app send that feed a service-auth token, so
/// the feed can rank the viewer's public likes and shared watches for them.
/// Kept on the device; revocable at any time.
public struct FeedConsents: Codable, Sendable, Equatable {
    /// Feed URI → the collections it declared when the viewer agreed.
    private var granted: [String: [String]]

    public init() {
        granted = [:]
    }

    /// Whether the app may identify the viewer to `feed`: the feed needs no
    /// consent, or the viewer agreed and it declares nothing beyond what they
    /// agreed to. A feed that starts reading more has to ask again.
    public func allows(_ feed: FeedGeneratorView) -> Bool {
        guard feed.needsConsent else { return true }
        guard let agreed = granted[feed.uri] else { return false }
        return Set(feed.consentRecords).isSubset(of: agreed)
    }

    /// Whether the viewer agreed to the feed at `uri`, even if it has since
    /// declared more than they agreed to.
    public func hasAgreed(to uri: String) -> Bool {
        granted[uri] != nil
    }

    /// Records the viewer's agreement to what `feed` declares now.
    public mutating func grant(_ feed: FeedGeneratorView) {
        granted[feed.uri] = feed.consentRecords
    }

    public mutating func revoke(_ uri: String) {
        granted[uri] = nil
    }
}
