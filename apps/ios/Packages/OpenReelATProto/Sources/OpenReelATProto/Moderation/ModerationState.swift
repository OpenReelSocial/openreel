import Foundation

/// `social.openreel.video.defs#moderationState`: where the author's own post
/// stands in screening before feed discovery. The AppView sends it only to
/// the post's author (service auth from the author's PDS), so it never says
/// anything about other people's posts.
public enum ModerationState: String, Sendable, Hashable, Decodable, CaseIterable {
    /// Still processing, or not screened yet.
    case pending
    /// Screened and labeled safe: discovery feeds may show it.
    case approved
    /// Flagged by automated screening; a moderator will look at it.
    case review
    /// A moderator labeled it (such as adult content) instead of approving it.
    case labeled
    /// Taken down or hidden by moderation: not shown in feeds.
    case blocked
    /// Could not be processed or screened; a moderator has been asked to look.
    case failed

    /// A value this client does not know is read as `pending`, as the
    /// Lexicon asks: never as approved.
    public init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ModerationState(rawValue: raw) ?? .pending
    }

    /// Screening has finished one way or another; polling can stop.
    public var isSettled: Bool { self != .pending }

    /// A few words for the author, or `nil` when there is nothing to say.
    public var authorLabel: String? {
        switch self {
        case .pending: "Screening…"
        case .approved: nil
        case .review: "In review"
        case .labeled: "Has a content label"
        case .blocked: "Not shown in feeds"
        case .failed: "Couldn't be checked"
        }
    }

    /// One sentence on what it means for the author's video.
    public var authorExplanation: String {
        switch self {
        case .pending:
            "Videos are checked automatically before they're recommended in feeds."
        case .approved:
            "Your video passed screening and can appear in feeds."
        case .review:
            "A moderator is taking a look. Until then it may not appear in feeds."
        case .labeled:
            "Viewers may see a content warning before it plays."
        case .blocked:
            "Moderation removed it from feeds."
        case .failed:
            "Something went wrong checking it, so a moderator will look instead. Until then it may not appear in feeds."
        }
    }
}

/// Output of `social.openreel.video.getModerationStates`.
struct ModerationStatesOutput: Decodable {
    struct PostState: Decodable {
        let uri: String
        let state: ModerationState
    }

    let states: [PostState]

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        // One malformed entry drops that entry, not the answer.
        states = try container.decode([Lenient<PostState>].self, forKey: .states).compactMap(\.value)
    }

    private enum CodingKeys: String, CodingKey {
        case states
    }
}

extension AppViewClient {
    public static let getModerationStatesNSID = "social.openreel.video.getModerationStates"
    /// The Lexicon's largest number of URIs per `getModerationStates` call.
    public static let maxModerationStateURIs = 25

    /// The screening state of some of the signed-in author's own posts,
    /// including ones that do not play yet (processing, failed, taken down).
    /// `serviceAuth` is a token from the author's PDS whose audience is this
    /// AppView (``serviceDID``) and whose `lxm` is this method. Posts that are
    /// not the author's, or that the AppView has not seen yet, are absent.
    /// An AppView that does not screen answers 501 (`MethodNotImplemented`),
    /// which arrives as ``ATProtoError/serverUnavailable(_:)`` like any 5xx.
    public func getModerationStates(uris: [String], serviceAuth: String) async throws -> [String: ModerationState] {
        let items = uris.prefix(Self.maxModerationStateURIs).map { URLQueryItem(name: "uris", value: $0) }
        let output = try await query(Self.getModerationStatesNSID, queryItems: Array(items),
                                     extraHeaders: ["Authorization": "Bearer \(serviceAuth)"],
                                     as: ModerationStatesOutput.self)
        return Dictionary(output.states.map { ($0.uri, $0.state) }, uniquingKeysWith: { first, _ in first })
    }

    /// `did:web` of the AppView's host (`https://dev.openreel.social/appview`
    /// is `did:web:dev.openreel.social`), the audience of service-auth tokens
    /// addressed to it, as the AppView's `APPVIEW_DID` is set where it runs.
    /// A port is percent-encoded, as `did:web` requires.
    public static func didWeb(for url: URL) -> String? {
        guard let host = url.host?.lowercased(), !host.isEmpty else { return nil }
        if let port = url.port { return "did:web:\(host)%3A\(port)" }
        return "did:web:\(host)"
    }
}

extension ATProtoError {
    /// HTTP 401: a service-auth token the AppView refused.
    public var isUnauthorized: Bool {
        if case let .xrpc(status, _, _) = self { return status == 401 }
        return false
    }
}
