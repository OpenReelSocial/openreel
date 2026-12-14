import AuthenticationServices
import Foundation
import Observation
import OpenReelATProto

/// Drives the sign-in and create-account UI from the session manager. Owns
/// the browser handoff and maps protocol failures to the phases the views
/// render.
@MainActor
@Observable
final class AuthController {
    enum Phase: Equatable {
        /// Reading the Keychain and, if needed, refreshing on launch.
        case restoring
        case signedOut(message: String?)
        case signingIn
        case signedIn(OAuthSession)
        /// A stored session exists but its server could not be reached. The
        /// user stays signed in locally and can retry or sign out.
        case unavailable(ServerUnavailability, session: OAuthSession)
    }

    private(set) var phase: Phase = .restoring

    let manager: ATProtoSessionManager
    /// A move to another PDS in progress on this device (ADR-0011).
    let migrationStore: any AccountMigrationStore
    private let presenter = WebAuthenticationPresenter()
    private var signInTask: Task<Void, Never>?

    init(manager: ATProtoSessionManager, migrationStore: any AccountMigrationStore = KeychainAccountMigrationStore()) {
        self.manager = manager
        self.migrationStore = migrationStore
    }

    convenience init() {
        self.init(manager: ATProtoSessionManager(
            client: AppAuthConfiguration.client,
            identity: AppAuthConfiguration.identity,
            store: KeychainSessionStore()
        ))
    }

    var session: OAuthSession? {
        switch phase {
        case let .signedIn(session), let .unavailable(_, session): return session
        default: return nil
        }
    }

    // MARK: - Lifecycle

    func restore() async {
        if case .signingIn = phase { return }
        if session == nil { phase = .restoring }
        do {
            if let session = try await manager.restore() {
                phase = .signedIn(session)
                await signOutIfMoved(session)
            } else {
                phase = .signedOut(message: nil)
            }
        } catch let ATProtoError.serverUnavailable(unavailability) {
            if let kept = await manager.session {
                phase = .unavailable(unavailability, session: kept)
            } else {
                phase = .signedOut(message: UserFacingError.message(for: unavailability))
            }
        } catch {
            // `sessionExpired` and anything else that cleared the session.
            phase = .signedOut(message: UserFacingError.message(for: error))
        }
    }

    func signIn(identifier: String) {
        start(.signIn(identifier: identifier, scope: nil))
    }

    /// Creates an account on `server` (a PDS address) through the server's
    /// own sign-up page (OAuth `prompt=create`), then signs in to it. The
    /// handle, password, and any invite code are entered there, never here.
    func createAccount(server: String) {
        start(.createAccount(server: server))
    }

    func cancelSignIn() {
        signInTask?.cancel()
        presenter.cancel()
    }

    func signOut() async {
        await manager.signOut()
        phase = .signedOut(message: nil)
    }

    // MARK: - Account migration

    /// Asks the user's server to approve `identity:*` on top of the usual
    /// scope, which moving the account needs (ADR-0011). The session is
    /// replaced only when the server grants it, so a cancelled or refused
    /// request leaves the user signed in as before.
    func authorizeAccountMigration() async throws {
        guard let current = session else { throw ATProtoError.notSignedIn }
        let upgraded = try await authorize(.signIn(
            identifier: current.did.rawValue,
            scope: OAuthClientConfiguration.accountMigrationScope
        ))
        phase = .signedIn(upgraded)
    }

    /// After a move: drop the session on the old PDS (it still works there,
    /// but nothing reads that PDS for this account any more) and sign in to
    /// the new one by DID, which now resolves to it.
    func signInAfterMigration(did: DID) async {
        await manager.signOut()
        phase = .signedOut(message: nil)
        signIn(identifier: did.rawValue)
    }

    // MARK: - Private

    /// An account moved from another device, or by an operator, keeps a
    /// working session on its old PDS, whose writes no one reads any more.
    /// Sign out so the next sign-in goes to the new one. A move in progress
    /// on this device is left alone; Account finishes it.
    private func signOutIfMoved(_ session: OAuthSession) async {
        guard let moved = try? await manager.movedPDS() else { return }
        if let pending = try? migrationStore.load(), pending.did == session.did { return }
        await manager.signOut()
        phase = .signedOut(message: "Your account moved to \(moved.host() ?? moved.absoluteString). Sign in again to continue.")
    }

    /// What the browser handoff is for: an existing account, or a new one
    /// the server registers first.
    private enum AuthorizationRequest {
        case signIn(identifier: String, scope: String?)
        case createAccount(server: String)

        var isAccountCreation: Bool {
            if case .createAccount = self { return true }
            return false
        }
    }

    private func start(_ request: AuthorizationRequest) {
        guard signInTask == nil else { return }
        phase = .signingIn
        signInTask = Task {
            defer { signInTask = nil }
            do {
                let session = try await authorize(request)
                phase = .signedIn(session)
            } catch let error where Self.isUserCancellation(error) || Task.isCancelled {
                // Closing the browser sheet or tapping Cancel is not a failure.
                phase = .signedOut(message: nil)
            } catch ATProtoError.invalidIdentifier where request.isAccountCreation {
                // The generic message asks for a handle, which does not apply here.
                phase = .signedOut(message: "Enter a server address like pds.example.com.")
            } catch {
                phase = .signedOut(message: UserFacingError.message(for: error))
            }
        }
    }

    /// The user closed the browser sheet (`canceledLogin`, also what the
    /// loopback flow sees when its sheet is dismissed) or the in-app Cancel
    /// cancelled the task.
    private static func isUserCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin { return true }
        return false
    }

    private func begin(_ request: AuthorizationRequest, redirectURI: String? = nil) async throws -> PendingAuthorization {
        switch request {
        case let .signIn(identifier, scope):
            return try await manager.beginSignIn(identifier: identifier, redirectURI: redirectURI, scope: scope)
        case let .createAccount(server):
            return try await manager.beginAccountCreation(server: server, redirectURI: redirectURI)
        }
    }

    private func authorize(_ request: AuthorizationRequest) async throws -> OAuthSession {
        #if DEBUG
        if AppAuthConfiguration.client.isLoopbackClient {
            return try await authorizeWithLoopback(request)
        }
        #endif
        let pending = try await begin(request)
        let callbackURL = try await presenter.authenticate(
            url: pending.authorizationURL,
            callbackURLScheme: AppAuthConfiguration.callbackURLScheme
        )
        return try await manager.completeSignIn(callbackURL: callbackURL, pending: pending)
    }

    #if DEBUG
    /// Loopback flow: the browser cannot deliver an `http://127.0.0.1` redirect
    /// to the app, so a one-shot local listener receives it and the browser
    /// sheet is dismissed programmatically.
    private func authorizeWithLoopback(_ request: AuthorizationRequest) async throws -> OAuthSession {
        let listener = try LoopbackRedirectListener(path: AppAuthConfiguration.callbackPath)
        defer { listener.stop() }
        let port = try await listener.start()
        let pending = try await begin(
            request,
            redirectURI: "http://127.0.0.1:\(port)\(AppAuthConfiguration.callbackPath)"
        )

        let presenter = self.presenter
        let callbackURL = try await withThrowingTaskGroup(of: URL.self) { group in
            group.addTask { try await listener.callbackURL() }
            group.addTask { try await presenter.authenticate(url: pending.authorizationURL, callbackURLScheme: nil) }
            // Whichever finishes first wins: the listener on success, the
            // browser when the user dismisses it.
            guard let first = try await group.next() else { throw CancellationError() }
            group.cancelAll()
            return first
        }
        return try await manager.completeSignIn(callbackURL: callbackURL, pending: pending)
    }
    #endif
}
