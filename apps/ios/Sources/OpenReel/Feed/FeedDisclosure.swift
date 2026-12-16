import Foundation
import OpenReelATProto

/// Plain-language text for how a feed ranks, from what its generator discloses.
enum FeedDisclosure {
    static func criteriaName(_ criteria: String) -> String {
        switch criteria {
        case "chronological": return "Chronological: no ranking"
        case "heuristic": return "Weighted by public signals"
        case "social": return "Based on who you follow"
        case "personalized": return "Personalized from your activity"
        case "collaborative": return "Based on similar viewers"
        case "hybrid": return "Mix of methods"
        default: return criteria
        }
    }

    static func signalName(_ signal: String) -> String {
        switch signal {
        case "views": return "Views"
        case "likes": return "Likes"
        case "recency": return "Recency"
        case "completion": return "Completion"
        case "likeRatio": return "Like ratio"
        default: return signal.capitalized
        }
    }

    /// `Completion 40% · Like ratio 30% · Recency 30%` for a weighted feed,
    /// the ranking family otherwise.
    static func summary(_ feed: FeedGeneratorView) -> String {
        guard !feed.weights.isEmpty else { return criteriaName(feed.rankingCriteria) }
        return feed.weights
            .map { "\(signalName($0.signal)) \(Int(($0.fraction * 100).rounded()))%" }
            .joined(separator: " · ")
    }

    static func recordName(_ nsid: String) -> String {
        switch nsid {
        case ViewerRecordCollection.like: return "Your likes"
        case ViewerRecordCollection.watchEvent: return "Your watch history"
        case ViewerRecordCollection.follow: return "Who you follow"
        default: return nsid
        }
    }

    static func recordSymbol(_ nsid: String) -> String {
        switch nsid {
        case ViewerRecordCollection.like: return "heart"
        case ViewerRecordCollection.watchEvent: return "play.rectangle"
        case ViewerRecordCollection.follow: return "person.2"
        default: return "doc"
        }
    }

    /// What the feed declared, or the usual engagement records for a
    /// personalized feed whose generator did not say.
    static func consentRecords(_ feed: FeedGeneratorView) -> [String] {
        feed.consentRecords.isEmpty
            ? [ViewerRecordCollection.like, ViewerRecordCollection.watchEvent]
            : feed.consentRecords
    }

    /// The generator's host, from the feed URI.
    static func host(_ feed: FeedGeneratorView) -> String? {
        guard let authority = feed.authority else { return nil }
        return authority.hasPrefix("did:web:") ? String(authority.dropFirst("did:web:".count)) : authority
    }

    /// `likes and watch history` for a personalized feed.
    static func consentSummary(_ feed: FeedGeneratorView) -> String {
        let names = consentRecords(feed).map { recordName($0).replacingOccurrences(of: "Your ", with: "") }
        return names.formatted(.list(type: .and))
    }

    static func symbol(_ feed: FeedGeneratorView) -> String {
        switch feed.rankingCriteria {
        case "chronological": return "clock"
        case "heuristic": return "chart.line.uptrend.xyaxis"
        case "social": return "person.2"
        case "personalized": return "person.crop.circle"
        case "collaborative": return "person.3"
        default: return "square.stack.3d.up"
        }
    }
}
