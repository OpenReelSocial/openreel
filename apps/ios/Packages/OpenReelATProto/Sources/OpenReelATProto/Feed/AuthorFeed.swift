import Foundation

extension AppViewClient {
    public static let getAuthorFeedNSID = "social.openreel.feed.getAuthorFeed"
    /// The Lexicon's largest `limit` for `getAuthorFeed`.
    public static let maxAuthorFeedLimit = 100

    /// One page of an account's playable video posts, newest first, as the
    /// same `postView`s `getFeed` returns, including the account's unlisted
    /// posts (unlike feeds). `actor` is a DID or handle. A
    /// `nil` cursor is the last page. A handle the AppView has not seen
    /// throws `ATProtoError.xrpc` with error `NotFound` (see
    /// ``ATProtoError/isNotFound``); a DID with nothing indexed is an empty page.
    ///
    /// `serviceAuth`, a token from the signed-in account's PDS addressed to
    /// this AppView (``serviceDID``) for this method, makes the AppView add
    /// each post's ``VideoPostView/moderationState`` when the account is the
    /// author. A token the AppView refuses throws a 401
    /// (``ATProtoError/isUnauthorized``).
    public func getAuthorFeed(actor: String, limit: Int? = nil, cursor: String? = nil,
                              serviceAuth: String? = nil) async throws -> VideoFeedPage {
        var parameters = ["actor": actor]
        if let limit { parameters["limit"] = String(min(max(limit, 1), Self.maxAuthorFeedLimit)) }
        if let cursor { parameters["cursor"] = cursor }
        let headers = serviceAuth.map { ["Authorization": "Bearer \($0)"] } ?? [:]
        return try await query(Self.getAuthorFeedNSID, parameters: parameters, extraHeaders: headers, as: VideoFeedPage.self)
    }
}

extension ATProtoError {
    /// An XRPC `NotFound` error: for `getProfile` and `getAuthorFeed`, an
    /// account the AppView does not know or that was taken down.
    public var isNotFound: Bool {
        if case let .xrpc(_, error, _) = self { return error == "NotFound" }
        return false
    }
}
