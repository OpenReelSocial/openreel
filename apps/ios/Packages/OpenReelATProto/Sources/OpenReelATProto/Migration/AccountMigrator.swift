import Foundation

/// Why a move could not continue. Transport and XRPC failures surface as
/// `ATProtoError` instead.
public enum AccountMigrationError: Error, Equatable, Sendable {
    /// The destination is the PDS the account is already on.
    case sameServer
    /// The destination address is not one this build may use.
    case unsupportedDestination(String)
    /// The signed-in session was not granted `scope`; authorize again with
    /// `OAuthClientConfiguration.accountMigrationScope`.
    case missingScope(String)
    /// Nothing is in progress, or the step needs a session for the account
    /// that is moving.
    case noMigrationInProgress
    /// A move for another account is saved on this device.
    case anotherAccountMigrating(did: String)
    /// A step was attempted before the one it depends on.
    case outOfOrder(current: AccountMigrationPhase)
    /// The destination's copy does not match the source.
    case incompleteCopy(MigrationVerification)
    /// The destination no longer accepts the saved session; the user signs in
    /// to it with the password they chose (`reauthenticateDestination`).
    case destinationSignInRequired
    /// After submitting the change, the DID document still names `foundPDS`.
    case identityNotUpdated(foundPDS: String?)
    /// The destination did not report the account active.
    case notActivated
    /// The DID document already names the destination; the move can only
    /// go forward.
    case cannotCancel
}

/// What `copyData` is doing, for progress display.
public enum MigrationCopyStage: Sendable, Equatable {
    case repository
    case blobs(copied: Int, total: Int)
    case verifying
}

/// Moves the signed-in account to another PDS with the protocol's migration
/// sequence (atproto.com/guides/account-migration), keeping its DID:
///
/// 1. `start`: the source PDS issues a service-auth token for
///    `createAccount`; the destination creates a deactivated account with
///    the same DID and a password the user chose for it.
/// 2. `copyData`: the repository (`getRepo` → `importRepo`), every blob the
///    destination lists as missing, then a check that the destination's head
///    commit is the source's and no blob is missing.
/// 3. `requestConfirmation`: the source PDS emails a one-time code that
///    authorizes one change to the DID document.
/// 4. `switchIdentity`: the destination proposes its keys and endpoint, the
///    source signs that PLC operation with the code, the destination submits
///    it, and the DID document is re-read to confirm it names the
///    destination. Then `activate`.
///
/// Calls to the source PDS use the signed-in OAuth session, and steps 3 and 4
/// need it to carry `identity:*`. Calls to the destination use the session
/// tokens `createAccount` returned. The source account is never deactivated:
/// the PDS refuses `deactivateAccount` to every OAuth token (ADR-0011).
///
/// Each completed step is saved to `store`, so a move survives relaunch and
/// can be retried from the step that failed.
public actor AccountMigrator {
    private let manager: ATProtoSessionManager
    private let store: any AccountMigrationStore
    private let identityResolver: IdentityResolver
    private let http: HTTPClient
    private let allowInsecureLocalhost: Bool
    private let now: @Sendable () -> Date

    public private(set) var state: AccountMigrationState?

    public init(manager: ATProtoSessionManager,
                identity: IdentityResolverConfiguration,
                store: any AccountMigrationStore,
                transport: any HTTPTransport = URLSessionTransport(),
                now: @escaping @Sendable () -> Date = { Date() }) {
        self.manager = manager
        self.store = store
        self.identityResolver = IdentityResolver(configuration: identity, transport: transport)
        self.http = HTTPClient(transport: transport)
        self.allowInsecureLocalhost = identity.allowInsecureLocalhost
        self.now = now
    }

    /// Reads a saved move, if any.
    @discardableResult
    public func load() throws -> AccountMigrationState? {
        state = try store.load()
        return state
    }

    // MARK: - 1. Destination account

    /// Checks that `address` is a PDS the account can move to and reads what
    /// it needs for a new account (handle domains, invite requirement).
    public func describeDestination(_ address: String) async throws -> MigrationDestination {
        guard let current = await manager.session else { throw ATProtoError.notSignedIn }
        var text = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.lowercased().hasPrefix("https://") && !text.lowercased().hasPrefix("http://") {
            text = "https://\(text)"
        }
        guard let url = URL(string: text), let origin = url.origin, let originURL = URL(string: origin) else {
            throw AccountMigrationError.unsupportedDestination("Enter a server address like pds.example.com.")
        }
        if url.scheme == "http", !(allowInsecureLocalhost && url.isLoopbackHost) {
            throw AccountMigrationError.unsupportedDestination("The server must use https.")
        }
        guard origin != current.pdsURL.origin else { throw AccountMigrationError.sameServer }

        let server = try await XRPCClient(serviceURL: originURL, transport: http.transport)
            .query(Self.describeServerNSID, as: DescribeServerOutput.self)
        // The service-auth token is minted for this DID. A server claiming
        // another service's DID could replay the token there, so it must be
        // the did:web of the host the user typed.
        let expectedDID = "did:web:\(url.hostName ?? "")"
        guard server.did == expectedDID else {
            throw AccountMigrationError.unsupportedDestination(
                "That server identifies itself as \(server.did), not \(expectedDID)."
            )
        }
        return MigrationDestination(
            url: originURL,
            serviceDID: server.did,
            availableUserDomains: server.availableUserDomains,
            inviteCodeRequired: server.inviteCodeRequired ?? false
        )
    }

    /// Creates the deactivated destination account and saves the move.
    ///
    /// `password` becomes the destination account's password, which the user
    /// will sign in with there. It is sent only to the destination and never
    /// stored. If the account already exists there (a move restarted on a
    /// device that lost its saved state), this signs in to it instead.
    @discardableResult
    public func start(destination: MigrationDestination, handle: String, email: String,
                      password: String, inviteCode: String?) async throws -> AccountMigrationState {
        guard let current = await manager.session else { throw ATProtoError.notSignedIn }
        if let state {
            guard state.did == current.did else {
                throw AccountMigrationError.anotherAccountMigrating(did: state.did.rawValue)
            }
            return state
        }

        let credentials: DestinationCredentials
        let destinationHandle: String
        if let existing = try? await createSession(at: destination.url, did: current.did, password: password) {
            credentials = existing.credentials
            destinationHandle = existing.handle
        } else {
            let serviceAuth = try await manager.query(
                Self.getServiceAuthNSID,
                parameters: ["aud": destination.serviceDID, "lxm": Self.createAccountNSID],
                as: ServiceAuthOutput.self
            )
            let invite = inviteCode?.trimmingCharacters(in: .whitespacesAndNewlines)
            var request = try XRPC.procedureRequest(
                service: destination.url,
                nsid: Self.createAccountNSID,
                input: CreateAccountInput(
                    did: current.did.rawValue,
                    handle: handle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                    email: email.trimmingCharacters(in: .whitespacesAndNewlines),
                    password: password,
                    inviteCode: invite?.isEmpty == false ? invite : nil
                )
            )
            request.setValue("Bearer \(serviceAuth.token)", forHTTPHeaderField: "Authorization")
            let output = try XRPC.decode(try await http.send(request), as: AccountSessionOutput.self)
            guard output.did == current.did.rawValue else {
                throw ATProtoError.accountMismatch(expected: current.did.rawValue, received: output.did)
            }
            credentials = DestinationCredentials(accessJwt: output.accessJwt, refreshJwt: output.refreshJwt)
            destinationHandle = output.handle
        }

        let created = AccountMigrationState(
            did: current.did,
            sourcePDS: current.pdsURL,
            destination: destination,
            handle: destinationHandle,
            phase: .accountCreated,
            verification: nil,
            credentials: credentials,
            updatedAt: now()
        )
        try store.save(created)
        state = created
        return created
    }

    /// Signs in to the destination account again when its saved session is
    /// no longer accepted.
    public func reauthenticateDestination(password: String) async throws {
        guard var current = state else { throw AccountMigrationError.noMigrationInProgress }
        current.credentials = try await createSession(at: current.destination.url, did: current.did, password: password).credentials
        try save(current)
    }

    // MARK: - 2. Data

    /// Copies the repository and the blobs the destination is missing, then
    /// checks the copy. Safe to repeat: a repeat imports what changed since
    /// and uploads only blobs still missing. Throws `incompleteCopy` if the
    /// destination still differs from the source afterwards.
    @discardableResult
    public func copyData(progress: @escaping @Sendable (MigrationCopyStage) -> Void = { _ in }) async throws -> MigrationVerification {
        let current = try requireState()
        guard current.phase < .identityUpdated else { throw AccountMigrationError.outOfOrder(current: current.phase) }

        try await copyRound(progress: progress)
        progress(.verifying)
        var verification = try await verify()
        if !verification.isComplete, verification.sourceCommit != verification.destinationCommit {
            // Something was written to the source while copying: one more
            // round picks it up.
            try await copyRound(progress: progress)
            progress(.verifying)
            verification = try await verify()
        }
        guard verification.isComplete else { throw AccountMigrationError.incompleteCopy(verification) }

        var updated = try requireState()
        updated.verification = verification
        updated.phase = max(updated.phase, .dataCopied)
        try save(updated)
        return verification
    }

    /// Compares the destination with the source without copying anything.
    public func verify() async throws -> MigrationVerification {
        let current = try requireState()
        let latest = try XRPC.decode(
            try await http.get(XRPC.queryRequest(service: current.sourcePDS, nsid: Self.getLatestCommitNSID,
                                                 parameters: ["did": current.did.rawValue]).url!),
            as: LatestCommitOutput.self
        )
        let status = try await destinationStatus()
        return MigrationVerification(
            sourceCommit: latest.cid,
            destinationCommit: status.repoCommit,
            records: status.indexedRecords,
            expectedBlobs: status.expectedBlobs,
            importedBlobs: status.importedBlobs
        )
    }

    // MARK: - 3 and 4. Identity

    /// Asks the source PDS to email the code that authorizes changing the
    /// DID document. Repeatable: each request replaces the previous code.
    public func requestConfirmation() async throws {
        let current = try requireState()
        if try await identityAlreadyUpdated(current) { return }
        guard current.phase >= .dataCopied else { throw AccountMigrationError.outOfOrder(current: current.phase) }
        try await requireSourceSession(current, scope: OAuthClientConfiguration.identityScope)

        let request = XRPC.procedureRequest(service: current.sourcePDS, nsid: Self.requestPlcOperationSignatureNSID)
        try XRPC.ensureSuccess(try await manager.authorizedSend(request))

        var updated = try requireState()
        updated.phase = max(updated.phase, .confirmationRequested)
        try save(updated)
    }

    /// Points the DID document at the destination, then activates the
    /// destination account. Re-checks the copy first, so nothing written to
    /// the source since `copyData` is left behind.
    public func switchIdentity(confirmationCode: String) async throws {
        var current = try requireState()
        let alreadyUpdated = try await identityAlreadyUpdated(current)
        if !alreadyUpdated {
            guard current.phase >= .confirmationRequested else {
                throw AccountMigrationError.outOfOrder(current: current.phase)
            }
            try await requireSourceSession(current, scope: OAuthClientConfiguration.identityScope)

            let verification = try await verify()
            guard verification.isComplete else { throw AccountMigrationError.incompleteCopy(verification) }

            // The destination proposes its own signing key, rotation key, and
            // endpoint; the source, which holds the current rotation key,
            // signs; the destination submits.
            var proposal = try jsonObject(try await destinationSend(
                XRPC.queryRequest(service: current.destination.url, nsid: Self.getRecommendedDidCredentialsNSID)
            ))
            proposal["token"] = confirmationCode.trimmingCharacters(in: .whitespacesAndNewlines)
            var sign = XRPC.procedureRequest(service: current.sourcePDS, nsid: Self.signPlcOperationNSID)
            sign.setValue("application/json", forHTTPHeaderField: "Content-Type")
            sign.httpBody = try JSONSerialization.data(withJSONObject: proposal)
            let signed = try jsonObject(try await manager.authorizedSend(sign))
            guard let operation = signed["operation"] else {
                throw ATProtoError.invalidResponse("signPlcOperation returned no operation")
            }

            var submit = XRPC.procedureRequest(service: current.destination.url, nsid: Self.submitPlcOperationNSID)
            submit.setValue("application/json", forHTTPHeaderField: "Content-Type")
            submit.httpBody = try JSONSerialization.data(withJSONObject: ["operation": operation])
            try XRPC.ensureSuccess(try await destinationSend(submit))

            let document = try await identityResolver.resolveDIDDocument(current.did)
            guard document.pdsEndpoint?.origin == current.destination.url.origin else {
                throw AccountMigrationError.identityNotUpdated(foundPDS: document.pdsEndpoint?.absoluteString)
            }
            current = try requireState()
            current.phase = .identityUpdated
            try save(current)
        }
        try await activate()
    }

    /// Activates the destination account once the DID document names it.
    public func activate() async throws {
        let current = try requireState()
        guard current.phase >= .identityUpdated else { throw AccountMigrationError.outOfOrder(current: current.phase) }
        if current.phase < .activated {
            let request = XRPC.procedureRequest(service: current.destination.url, nsid: Self.activateAccountNSID)
            try XRPC.ensureSuccess(try await destinationSend(request))
        }
        guard try await destinationStatus().activated else { throw AccountMigrationError.notActivated }
        var updated = try requireState()
        updated.phase = .activated
        try save(updated)
    }

    // MARK: - Ending

    /// Forgets a finished move, including the destination's session tokens:
    /// from here the app signs in to the destination with OAuth like any
    /// other account.
    public func finish() throws {
        let current = try requireState()
        guard current.phase == .activated else { throw AccountMigrationError.outOfOrder(current: current.phase) }
        try store.clear()
        state = nil
    }

    /// Abandons a move that has not changed the DID document yet. The source
    /// account is untouched. The deactivated destination account is left
    /// where it is; it is not reachable through the DID, and starting again
    /// with the same password resumes it.
    public func cancel() throws {
        if let current = try store.load() ?? state, !current.isCancellable {
            throw AccountMigrationError.cannotCancel
        }
        try store.clear()
        state = nil
    }

    // MARK: - Private

    private func requireState() throws -> AccountMigrationState {
        guard let state else { throw AccountMigrationError.noMigrationInProgress }
        return state
    }

    private func save(_ updated: AccountMigrationState) throws {
        var updated = updated
        updated.updatedAt = now()
        try store.save(updated)
        state = updated
    }

    /// Calls to the source go through the OAuth session, which must be for
    /// the moving account on the source PDS and carry `scope`.
    private func requireSourceSession(_ current: AccountMigrationState, scope: String) async throws {
        guard let session = await manager.session else { throw ATProtoError.notSignedIn }
        guard session.did == current.did, session.pdsURL.origin == current.sourcePDS.origin else {
            throw AccountMigrationError.noMigrationInProgress
        }
        guard session.grants(scope) else { throw AccountMigrationError.missingScope(scope) }
    }

    /// True (and recorded) when the DID document already names the
    /// destination, e.g. the submit went through but its response was lost.
    private func identityAlreadyUpdated(_ current: AccountMigrationState) async throws -> Bool {
        if current.phase >= .identityUpdated { return true }
        guard current.phase >= .confirmationRequested else { return false }
        let document = try await identityResolver.resolveDIDDocument(current.did)
        guard document.pdsEndpoint?.origin == current.destination.url.origin else { return false }
        var updated = current
        updated.phase = .identityUpdated
        try save(updated)
        return true
    }

    private func copyRound(progress: @Sendable (MigrationCopyStage) -> Void) async throws {
        let current = try requireState()
        progress(.repository)
        let repoURL = XRPC.queryRequest(service: current.sourcePDS, nsid: Self.getRepoNSID,
                                        parameters: ["did": current.did.rawValue]).url!
        let repo = try await http.get(repoURL, accept: "application/vnd.ipld.car")
        try XRPC.ensureSuccess(repo)
        var importRequest = XRPC.procedureRequest(service: current.destination.url, nsid: Self.importRepoNSID)
        importRequest.setValue("application/vnd.ipld.car", forHTTPHeaderField: "Content-Type")
        importRequest.httpBody = repo.body
        try XRPC.ensureSuccess(try await destinationSend(importRequest))

        let status = try await destinationStatus()
        let total = max(0, status.expectedBlobs - status.importedBlobs)
        var copied = 0
        progress(.blobs(copied: copied, total: total))
        var cursor: String?
        repeat {
            var parameters = ["limit": "100"]
            if let cursor { parameters["cursor"] = cursor }
            let page = try XRPC.decode(
                try await destinationSend(XRPC.queryRequest(service: current.destination.url,
                                                            nsid: Self.listMissingBlobsNSID, parameters: parameters)),
                as: MissingBlobsOutput.self
            )
            for blob in page.blobs {
                try Task.checkCancellation()
                let blobURL = XRPC.queryRequest(service: current.sourcePDS, nsid: Self.getBlobNSID,
                                                parameters: ["did": current.did.rawValue, "cid": blob.cid]).url!
                let source = try await http.get(blobURL, accept: "*/*")
                try XRPC.ensureSuccess(source)
                var upload = XRPC.procedureRequest(service: current.destination.url, nsid: ATProtoSessionManager.uploadBlobNSID)
                upload.setValue(source.header("content-type") ?? "application/octet-stream", forHTTPHeaderField: "Content-Type")
                upload.httpBody = source.body
                try XRPC.ensureSuccess(try await destinationSend(upload))
                copied += 1
                progress(.blobs(copied: copied, total: max(total, copied)))
            }
            cursor = page.cursor
        } while cursor != nil
    }

    private func destinationStatus() async throws -> AccountStatusOutput {
        let current = try requireState()
        return try XRPC.decode(
            try await destinationSend(XRPC.queryRequest(service: current.destination.url, nsid: Self.checkAccountStatusNSID)),
            as: AccountStatusOutput.self
        )
    }

    /// Sends with the destination session's bearer token, refreshing it once
    /// when the PDS reports it expired.
    private func destinationSend(_ request: URLRequest) async throws -> HTTPResponse {
        var current = try requireState()
        var authorized = request
        authorized.setValue("Bearer \(current.credentials.accessJwt)", forHTTPHeaderField: "Authorization")
        let response = try await http.send(authorized)
        guard Self.isExpiredToken(response) else { return response }

        var refresh = XRPC.procedureRequest(service: current.destination.url, nsid: Self.refreshSessionNSID)
        refresh.setValue("Bearer \(current.credentials.refreshJwt)", forHTTPHeaderField: "Authorization")
        let refreshed = try await http.send(refresh)
        guard refreshed.isSuccess else {
            if (400..<500).contains(refreshed.statusCode) { throw AccountMigrationError.destinationSignInRequired }
            try XRPC.ensureSuccess(refreshed)
            return refreshed
        }
        let output = try refreshed.decodeJSON(AccountSessionOutput.self)
        current = try requireState()
        current.credentials = DestinationCredentials(accessJwt: output.accessJwt, refreshJwt: output.refreshJwt)
        try save(current)

        authorized.setValue("Bearer \(output.accessJwt)", forHTTPHeaderField: "Authorization")
        return try await http.send(authorized)
    }

    private static func isExpiredToken(_ response: HTTPResponse) -> Bool {
        guard response.statusCode == 400 || response.statusCode == 401 else { return false }
        return XRPC.errorBody(response)?.error == "ExpiredToken"
    }

    private func createSession(at url: URL, did: DID, password: String) async throws
        -> (credentials: DestinationCredentials, handle: String) {
        let output = try await XRPCClient(serviceURL: url, transport: http.transport).procedure(
            Self.createSessionNSID,
            input: CreateSessionInput(identifier: did.rawValue, password: password),
            as: AccountSessionOutput.self
        )
        guard output.did == did.rawValue else {
            throw ATProtoError.accountMismatch(expected: did.rawValue, received: output.did)
        }
        return (credentials: DestinationCredentials(accessJwt: output.accessJwt, refreshJwt: output.refreshJwt),
                handle: output.handle)
    }

    private func jsonObject(_ response: HTTPResponse) throws -> [String: Any] {
        try XRPC.ensureSuccess(response)
        guard let object = try? JSONSerialization.jsonObject(with: response.body) as? [String: Any] else {
            throw ATProtoError.invalidResponse("expected a JSON object")
        }
        return object
    }
}

// MARK: - Lexicon names and shapes

extension AccountMigrator {
    public static let describeServerNSID = "com.atproto.server.describeServer"
    public static let getServiceAuthNSID = "com.atproto.server.getServiceAuth"
    public static let createAccountNSID = "com.atproto.server.createAccount"
    public static let createSessionNSID = "com.atproto.server.createSession"
    public static let refreshSessionNSID = "com.atproto.server.refreshSession"
    public static let checkAccountStatusNSID = "com.atproto.server.checkAccountStatus"
    public static let activateAccountNSID = "com.atproto.server.activateAccount"
    public static let getRepoNSID = "com.atproto.sync.getRepo"
    public static let getBlobNSID = "com.atproto.sync.getBlob"
    public static let getLatestCommitNSID = "com.atproto.sync.getLatestCommit"
    public static let importRepoNSID = "com.atproto.repo.importRepo"
    public static let listMissingBlobsNSID = "com.atproto.repo.listMissingBlobs"
    public static let getRecommendedDidCredentialsNSID = "com.atproto.identity.getRecommendedDidCredentials"
    public static let requestPlcOperationSignatureNSID = "com.atproto.identity.requestPlcOperationSignature"
    public static let signPlcOperationNSID = "com.atproto.identity.signPlcOperation"
    public static let submitPlcOperationNSID = "com.atproto.identity.submitPlcOperation"
}

struct ServiceAuthOutput: Decodable {
    let token: String
}

struct CreateAccountInput: Encodable {
    let did: String
    let handle: String
    let email: String
    let password: String
    let inviteCode: String?
}

struct CreateSessionInput: Encodable {
    let identifier: String
    let password: String
}

/// `createAccount`, `createSession`, and `refreshSession` all answer with
/// this much in common.
struct AccountSessionOutput: Decodable {
    let accessJwt: String
    let refreshJwt: String
    let handle: String
    let did: String
}

struct LatestCommitOutput: Decodable {
    let cid: String
    let rev: String
}

struct AccountStatusOutput: Decodable {
    let activated: Bool
    let validDid: Bool
    let repoCommit: String
    let repoRev: String
    let indexedRecords: Int
    let expectedBlobs: Int
    let importedBlobs: Int
}

struct MissingBlobsOutput: Decodable {
    struct Blob: Decodable {
        let cid: String
        let recordUri: String
    }

    let cursor: String?
    let blobs: [Blob]
}
