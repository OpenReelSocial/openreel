import Foundation
import Observation
import OpenReelATProto

/// Drives `AccountMigrationView` from `AccountMigrator`: one step at a time,
/// each started by the user, with the saved phase deciding what comes next.
/// See docs/architecture/account-migration.md and ADR-0011.
@MainActor
@Observable
final class AccountMigrationController {
    /// The saved move, or `nil` before the destination account exists.
    private(set) var state: AccountMigrationState?
    /// The server the user picked, before the account is created there.
    private(set) var destination: MigrationDestination?
    private(set) var copyStage: MigrationCopyStage?
    private(set) var isLoading = true
    private(set) var isWorking = false
    private(set) var errorMessage: String?
    /// The saved destination session was rejected; ask for its password.
    private(set) var needsDestinationPassword = false

    let auth: AuthController
    private let migrator: AccountMigrator

    init(auth: AuthController) {
        self.auth = auth
        self.migrator = AccountMigrator(
            manager: auth.manager,
            identity: AppAuthConfiguration.identity,
            store: auth.migrationStore
        )
    }

    /// Whether the signed-in session may change the DID document.
    var hasIdentityPermission: Bool {
        auth.session?.grants(OAuthClientConfiguration.identityScope) ?? false
    }

    /// Before the identity switch the source account is untouched, so the
    /// move can be dropped.
    var canCancel: Bool {
        (state?.isCancellable ?? true) && (state != nil || destination != nil)
    }

    func load() async {
        defer { isLoading = false }
        do {
            state = try await migrator.load()
        } catch {
            errorMessage = Self.message(for: error)
        }
    }

    func chooseServer(_ address: String) {
        run { [self] in
            destination = try await migrator.describeDestination(address)
        }
    }

    func clearServer() {
        destination = nil
        errorMessage = nil
    }

    func grantPermission() {
        run { [self] in
            try await auth.authorizeAccountMigration()
        }
    }

    /// Creates the account on the destination and copies everything to it.
    func createAccount(handle: String, email: String, password: String, inviteCode: String) {
        guard let destination else { return }
        run { [self] in
            state = try await migrator.start(destination: destination, handle: handle, email: email,
                                             password: password, inviteCode: inviteCode)
            self.destination = nil
            try await performCopy()
        }
    }

    func copy() {
        run { [self] in try await performCopy() }
    }

    func requestCode() {
        run { [self] in try await migrator.requestConfirmation() }
    }

    func switchServers(code: String) {
        run { [self] in try await migrator.switchIdentity(confirmationCode: code) }
    }

    func activate() {
        run { [self] in try await migrator.activate() }
    }

    func reauthenticateDestination(password: String) {
        run { [self] in
            try await migrator.reauthenticateDestination(password: password)
            needsDestinationPassword = false
        }
    }

    func cancel() {
        run { [self] in
            try await migrator.cancel()
            destination = nil
        }
    }

    /// Clears the finished move and signs in to the new server.
    func signInToNewServer() {
        guard let did = state?.did else { return }
        run { [self] in
            try await migrator.finish()
            await auth.signInAfterMigration(did: did)
        }
    }

    // MARK: - Private

    private func performCopy() async throws {
        copyStage = .repository
        defer { copyStage = nil }
        try await migrator.copyData { stage in
            Task { @MainActor [weak self] in self?.copyStage = stage }
        }
    }

    private func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !isWorking else { return }
        isWorking = true
        errorMessage = nil
        Task {
            defer { isWorking = false }
            do {
                try await work()
            } catch {
                if case AccountMigrationError.destinationSignInRequired = error {
                    needsDestinationPassword = true
                }
                errorMessage = Self.message(for: error)
            }
            // Whatever happened, show the phase the migrator saved.
            state = await migrator.state
        }
    }

    static func message(for error: Error) -> String {
        if let error = error as? AccountMigrationError {
            switch error {
            case .sameServer:
                return "Your account is already on that server."
            case let .unsupportedDestination(reason):
                return reason
            case .missingScope:
                return "Your server has not allowed OpenReel to change your identity. Grant permission, then try again."
            case .noMigrationInProgress:
                return "There is no move in progress for the signed-in account."
            case let .anotherAccountMigrating(did):
                return "A move for \(did) is in progress on this device. Sign in as that account to finish or cancel it."
            case .outOfOrder:
                return "That step is not ready yet."
            case let .incompleteCopy(verification):
                if verification.sourceCommit != verification.destinationCommit {
                    return "Your account changed while it was being copied. Copy again."
                }
                let missing = verification.expectedBlobs - verification.importedBlobs
                return "\(missing) \(missing == 1 ? "file has" : "files have") not reached the new server. Copy again; if it keeps failing, the server may not accept files this large."
            case .destinationSignInRequired:
                return "The new server ended OpenReel's session. Enter the password you chose for it."
            case .identityNotUpdated:
                return "The identity change did not take effect. Your account is still on your current server."
            case .notActivated:
                return "The new server has not activated your account yet. Try again."
            case .cannotCancel:
                return "Your identity already points to the new server, so the move can only be finished."
            }
        }
        if case let ATProtoError.xrpc(_, code, message) = error {
            switch code {
            case "InvalidToken", "ExpiredToken":
                return "That code is not valid or has expired. Request a new one."
            case "InvalidInviteCode":
                return "That invite code was not accepted."
            case "HandleNotAvailable", "InvalidHandle", "UnsupportedDomain":
                return message ?? "That handle is not available on the new server."
            default:
                if let message { return message }
            }
        }
        return UserFacingError.message(for: error)
    }
}
