import Foundation

/// Output of `com.atproto.server.getServiceAuth`.
struct ServiceAuthOutput: Decodable {
    let token: String
}

extension ATProtoSessionManager {
    public static let getServiceAuthNSID = "com.atproto.server.getServiceAuth"

    /// A short-lived JWT, signed by the signed-in account's PDS with the
    /// account's key, that proves to `audience` (a service DID) that requests
    /// carrying it come from this account. `lxm` scopes it to one method, and
    /// the PDS refuses an `expiresAt` more than an hour away.
    public func getServiceAuth(audience: String, lxm: String, expiresAt: Date) async throws -> String {
        let parameters = [
            "aud": audience,
            "lxm": lxm,
            "exp": String(Int(expiresAt.timeIntervalSince1970)),
        ]
        return try await query(Self.getServiceAuthNSID, parameters: parameters, as: ServiceAuthOutput.self).token
    }
}

/// Service-auth tokens reused until shortly before they expire, so paging a
/// feed does not ask the PDS for a new token per page. Keyed by account as
/// well as audience and method, so a token never outlives a switch of account.
public actor ServiceAuthTokens {
    public typealias Fetch = @Sendable (_ audience: String, _ lxm: String, _ expiresAt: Date) async throws -> String

    private struct Key: Hashable {
        let account: String
        let audience: String
        let lxm: String
    }

    private var tokens: [Key: (token: String, expiresAt: Date)] = [:]
    private let fetch: Fetch
    private let lifetime: TimeInterval
    private let now: @Sendable () -> Date

    /// Tokens are requested for `lifetime` and replaced in their last minute.
    public init(lifetime: TimeInterval = 30 * 60, now: @escaping @Sendable () -> Date = { Date() }, fetch: @escaping Fetch) {
        self.fetch = fetch
        self.lifetime = lifetime
        self.now = now
    }

    public func token(account: String, audience: String, lxm: String) async throws -> String {
        let key = Key(account: account, audience: audience, lxm: lxm)
        if let cached = tokens[key], cached.expiresAt.timeIntervalSince(now()) > 60 {
            return cached.token
        }
        let expiresAt = now().addingTimeInterval(lifetime)
        let token = try await fetch(audience, lxm, expiresAt)
        tokens[key] = (token, expiresAt)
        return token
    }

    /// Forgets every token, such as on sign-out.
    public func removeAll() {
        tokens = [:]
    }
}
