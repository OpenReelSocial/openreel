import Foundation
import OpenReelATProto

/// Proves to the AppView that the signed-in account is asking, so it shows
/// the account's own posts with their screening state (`moderationState`).
/// Service-auth tokens come from the account's PDS, addressed to the AppView's
/// DID, one per method, reused until shortly before they expire. Signed out,
/// or when the PDS will not issue one, reads go out anonymously and simply
/// carry no states.
struct AuthorTokens: Sendable {
    private let manager: ATProtoSessionManager
    private let audience: String?
    private let tokens: ServiceAuthTokens

    init(manager: ATProtoSessionManager, appView: AppViewClient) {
        self.manager = manager
        audience = appView.serviceDID
        tokens = ServiceAuthTokens { audience, lxm, expiresAt in
            try await manager.getServiceAuth(audience: audience, lxm: lxm, expiresAt: expiresAt)
        }
    }

    /// A token for `lxm`, or `nil` to ask anonymously.
    func token(for lxm: String) async -> String? {
        guard let audience, let account = await manager.session?.did.rawValue else { return nil }
        do {
            return try await tokens.token(account: account, audience: audience, lxm: lxm)
        } catch {
            print("[screening] could not get a service-auth token for \(audience): \(error)")
            return nil
        }
    }

    /// The account's own author feed, with screening states when the AppView
    /// accepts the token. A refused token (an AppView with another DID, say)
    /// falls back to the anonymous feed rather than failing the profile.
    func authorFeed(_ appView: AppViewClient, actor: String, limit: Int, cursor: String? = nil) async throws -> VideoFeedPage {
        guard let token = await token(for: AppViewClient.getAuthorFeedNSID) else {
            return try await appView.getAuthorFeed(actor: actor, limit: limit, cursor: cursor)
        }
        do {
            return try await appView.getAuthorFeed(actor: actor, limit: limit, cursor: cursor, serviceAuth: token)
        } catch let error as ATProtoError where error.isUnauthorized {
            print("[screening] the AppView refused the token: \(error)")
            return try await appView.getAuthorFeed(actor: actor, limit: limit, cursor: cursor)
        }
    }

    /// Screening states of the account's own posts, or `nil` when they are
    /// not available (signed out, no token, an AppView that does not screen,
    /// or the request failed).
    func states(_ appView: AppViewClient, uris: [String]) async -> [String: ModerationState]? {
        guard let token = await token(for: AppViewClient.getModerationStatesNSID) else { return nil }
        do {
            return try await appView.getModerationStates(uris: uris, serviceAuth: token)
        } catch {
            print("[screening] could not get moderation states: \(error)")
            return nil
        }
    }
}
