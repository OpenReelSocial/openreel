import XCTest
@testable import OpenReelATProto

final class AccountMigrationTests: XCTestCase {
    private let destinationURL = URL(string: "https://pds2.example.com")!
    private let destinationDID = "did:web:pds2.example.com"

    /// Server-side state the stubs flip as the move goes on.
    final class Remote: @unchecked Sendable {
        private let lock = NSLock()
        private var _blobUploaded = false
        private var _plcNamesDestination = false
        private var _activated = false
        var blobUploaded: Bool { get { lock.withLock { _blobUploaded } } set { lock.withLock { _blobUploaded = newValue } } }
        var plcNamesDestination: Bool { get { lock.withLock { _plcNamesDestination } } set { lock.withLock { _plcNamesDestination = newValue } } }
        var activated: Bool { get { lock.withLock { _activated } } set { lock.withLock { _activated = newValue } } }
    }

    // MARK: - Helpers

    private func source(_ nsid: String) -> String {
        Fixtures.pds.appending(path: "xrpc/\(nsid)").absoluteString
    }

    private func destination(_ nsid: String) -> String {
        destinationURL.appending(path: "xrpc/\(nsid)").absoluteString
    }

    private var plcURL: String { Fixtures.plc.appending(path: Fixtures.did.rawValue).absoluteString }

    private func signedIn(_ transport: StubTransport, scope: String = OAuthClientConfiguration.accountMigrationScope) async throws -> ATProtoSessionManager {
        var session = Fixtures.session(expiresAt: Date().addingTimeInterval(600))
        session.scope = scope
        let manager = ATProtoSessionManager(
            client: Fixtures.client,
            identity: identity,
            store: InMemorySessionStore(session: session),
            transport: transport,
            keyFactory: FakeDPoPKeyFactory()
        )
        try await manager.restore()
        return manager
    }

    private var identity: IdentityResolverConfiguration {
        IdentityResolverConfiguration(plcDirectoryURL: Fixtures.plc, handleResolverURL: Fixtures.pds)
    }

    private var target: MigrationDestination {
        MigrationDestination(url: destinationURL, serviceDID: destinationDID,
                             availableUserDomains: [".pds2.example.com"], inviteCodeRequired: true)
    }

    private func savedState(phase: AccountMigrationPhase) -> AccountMigrationState {
        AccountMigrationState(
            did: Fixtures.did,
            sourcePDS: Fixtures.pds,
            destination: target,
            handle: "alice.pds2.example.com",
            phase: phase,
            verification: nil,
            credentials: DestinationCredentials(accessJwt: "dest-access", refreshJwt: "dest-refresh"),
            updatedAt: Date()
        )
    }

    private static func didDocument(pds: URL) -> [String: Any] {
        [
            "id": Fixtures.did.rawValue,
            "alsoKnownAs": ["at://\(Fixtures.handle.rawValue)"],
            "service": [["id": "#atproto_pds", "type": "AtprotoPersonalDataServer", "serviceEndpoint": pds.absoluteString]],
        ]
    }

    private static func json(_ object: Any, status: Int = 200, headers: [String: String] = [:]) -> HTTPResponse {
        HTTPResponse(statusCode: status, headers: headers,
                     body: try! JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]))
    }

    private static func accountStatus(_ remote: Remote, expectedBlobs: Int = 1) -> HTTPResponse {
        Self.json([
            "activated": remote.activated,
            "validDid": remote.plcNamesDestination,
            "repoCommit": "bafycommit",
            "repoRev": "3destrev",
            "repoBlocks": 12,
            "indexedRecords": 4,
            "privateStateValues": 0,
            "expectedBlobs": expectedBlobs,
            "importedBlobs": remote.blobUploaded ? 1 : 0,
        ])
    }

    /// Stubs both PDSs and the PLC directory for a move that succeeds.
    private func stubHappyPath(_ transport: StubTransport, _ remote: Remote) {
        let destinationURL = self.destinationURL
        transport.json("GET", destination("com.atproto.server.describeServer"),
                       ["did": destinationDID, "availableUserDomains": [".pds2.example.com"], "inviteCodeRequired": true])
        transport.json("POST", destination("com.atproto.server.createSession"), status: 401,
                       ["error": "AuthenticationRequired", "message": "Invalid identifier or password"])
        transport.json("GET", source("com.atproto.server.getServiceAuth"), ["token": "service-jwt"])
        transport.json("POST", destination("com.atproto.server.createAccount"),
                       ["accessJwt": "dest-access", "refreshJwt": "dest-refresh",
                        "handle": "alice.pds2.example.com", "did": Fixtures.did.rawValue])
        transport.on("GET", source("com.atproto.sync.getRepo")) { _ in
            HTTPResponse(statusCode: 200, headers: ["Content-Type": "application/vnd.ipld.car"], body: Data("CAR".utf8))
        }
        transport.json("POST", destination("com.atproto.repo.importRepo"), [:])
        transport.on("GET", destination("com.atproto.server.checkAccountStatus")) { _ in
            Self.accountStatus(remote)
        }
        transport.on("GET", destination("com.atproto.repo.listMissingBlobs")) { _ in
            remote.blobUploaded
                ? Self.json(["blobs": []])
                : Self.json(["blobs": [["cid": "bafyvideo", "recordUri": "at://\(Fixtures.did.rawValue)/social.openreel.video.post/1"]]])
        }
        transport.on("GET", source("com.atproto.sync.getBlob")) { _ in
            HTTPResponse(statusCode: 200, headers: ["Content-Type": "video/mp4"], body: Data("MP4".utf8))
        }
        transport.on("POST", destination("com.atproto.repo.uploadBlob")) { _ in
            remote.blobUploaded = true
            return Self.json(["blob": ["$type": "blob", "ref": ["$link": "bafyvideo"], "mimeType": "video/mp4", "size": 3]])
        }
        transport.json("GET", source("com.atproto.sync.getLatestCommit"), ["cid": "bafycommit", "rev": "3srcrev"])
        transport.json("POST", source("com.atproto.identity.requestPlcOperationSignature"), [:])
        transport.json("GET", destination("com.atproto.identity.getRecommendedDidCredentials"),
                       ["rotationKeys": ["did:key:zdest"], "alsoKnownAs": ["at://alice.pds2.example.com"],
                        "services": ["atproto_pds": ["type": "AtprotoPersonalDataServer", "endpoint": destinationURL.absoluteString]]])
        transport.json("POST", source("com.atproto.identity.signPlcOperation"),
                       ["operation": ["type": "plc_operation", "sig": "signed"]])
        transport.on("POST", destination("com.atproto.identity.submitPlcOperation")) { _ in
            remote.plcNamesDestination = true
            return Self.json([:])
        }
        transport.on("GET", plcURL) { _ in
            Self.json(Self.didDocument(pds: remote.plcNamesDestination ? destinationURL : Fixtures.pds))
        }
        transport.on("POST", destination("com.atproto.server.activateAccount")) { _ in
            remote.activated = true
            return Self.json([:])
        }
    }

    // MARK: - Whole move

    func testMovesTheAccountAndKeepsTheSourceUntouchedUntilTheIdentitySwitch() async throws {
        let transport = StubTransport()
        let remote = Remote()
        stubHappyPath(transport, remote)
        let store = InMemoryAccountMigrationStore()
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: store, transport: transport)

        let described = try await migrator.describeDestination("pds2.example.com")
        XCTAssertEqual(described, target)
        XCTAssertEqual(described.suggestedHandle(for: Fixtures.handle), "alice.pds2.example.com")

        let started = try await migrator.start(destination: described, handle: "Alice.pds2.example.com",
                                               email: "alice@example.com", password: "new-password", inviteCode: " invite-1 ")
        XCTAssertEqual(started.phase, .accountCreated)
        XCTAssertEqual(try store.load()?.phase, .accountCreated)

        let serviceAuth = try XCTUnwrap(transport.requests(matching: source("com.atproto.server.getServiceAuth")).last)
        XCTAssertEqual(serviceAuth.url?.queryParameters["aud"], destinationDID)
        XCTAssertEqual(serviceAuth.url?.queryParameters["lxm"], "com.atproto.server.createAccount")
        XCTAssertEqual(serviceAuth.value(forHTTPHeaderField: "Authorization"), "DPoP access-0")

        let create = try XCTUnwrap(transport.requests(matching: destination("com.atproto.server.createAccount")).last)
        XCTAssertEqual(create.value(forHTTPHeaderField: "Authorization"), "Bearer service-jwt")
        let createBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(create.httpBody)) as? [String: String])
        XCTAssertEqual(createBody, ["did": Fixtures.did.rawValue, "handle": "alice.pds2.example.com",
                                    "email": "alice@example.com", "password": "new-password", "inviteCode": "invite-1"])

        let stages = StageLog()
        let verification = try await migrator.copyData { stages.append($0) }
        XCTAssertTrue(verification.isComplete)
        XCTAssertEqual(verification.records, 4)
        XCTAssertEqual(stages.all.first, .repository)
        XCTAssertTrue(stages.all.contains(.blobs(copied: 1, total: 1)))
        XCTAssertEqual(stages.all.last, .verifying)

        let importRequest = try XCTUnwrap(transport.requests(matching: destination("com.atproto.repo.importRepo")).last)
        XCTAssertEqual(importRequest.httpBody, Data("CAR".utf8))
        XCTAssertEqual(importRequest.value(forHTTPHeaderField: "Content-Type"), "application/vnd.ipld.car")
        XCTAssertEqual(importRequest.value(forHTTPHeaderField: "Authorization"), "Bearer dest-access")
        let upload = try XCTUnwrap(transport.requests(matching: destination("com.atproto.repo.uploadBlob")).last)
        XCTAssertEqual(upload.value(forHTTPHeaderField: "Content-Type"), "video/mp4")
        XCTAssertEqual(upload.httpBody, Data("MP4".utf8))

        // Nothing has asked the source to change the identity yet.
        XCTAssertTrue(transport.requests(matching: source("com.atproto.identity.signPlcOperation")).isEmpty)

        try await migrator.requestConfirmation()
        XCTAssertEqual(try store.load()?.phase, .confirmationRequested)

        try await migrator.switchIdentity(confirmationCode: " ABCDE-12345 ")

        let sign = try XCTUnwrap(transport.requests(matching: source("com.atproto.identity.signPlcOperation")).last)
        XCTAssertEqual(sign.value(forHTTPHeaderField: "Authorization"), "DPoP access-0")
        let signBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(sign.httpBody)) as? [String: Any])
        XCTAssertEqual(signBody["token"] as? String, "ABCDE-12345")
        XCTAssertEqual(signBody["rotationKeys"] as? [String], ["did:key:zdest"])
        let submit = try XCTUnwrap(transport.requests(matching: destination("com.atproto.identity.submitPlcOperation")).last)
        XCTAssertEqual(submit.value(forHTTPHeaderField: "Authorization"), "Bearer dest-access")
        let submitBody = try XCTUnwrap(JSONSerialization.jsonObject(with: XCTUnwrap(submit.httpBody)) as? [String: Any])
        XCTAssertEqual((submitBody["operation"] as? [String: String])?["sig"], "signed")

        XCTAssertTrue(remote.activated)
        XCTAssertEqual(try store.load()?.phase, .activated)
        // The source account is never deactivated: no OAuth token may.
        XCTAssertTrue(transport.requests(matching: source("com.atproto.server.deactivateAccount")).isEmpty)

        try await migrator.finish()
        XCTAssertNil(try store.load())
    }

    func testStartResumesAnAccountAlreadyCreatedOnTheDestination() async throws {
        let transport = StubTransport()
        let remote = Remote()
        stubHappyPath(transport, remote)
        transport.json("POST", destination("com.atproto.server.createSession"),
                       ["accessJwt": "again-access", "refreshJwt": "again-refresh",
                        "handle": "alice.pds2.example.com", "did": Fixtures.did.rawValue, "active": false])
        let store = InMemoryAccountMigrationStore()
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: store, transport: transport)

        let state = try await migrator.start(destination: target, handle: "alice.pds2.example.com",
                                             email: "alice@example.com", password: "new-password", inviteCode: nil)

        XCTAssertEqual(state.credentials.accessJwt, "again-access")
        XCTAssertTrue(transport.requests(matching: destination("com.atproto.server.createAccount")).isEmpty)
        XCTAssertTrue(transport.requests(matching: source("com.atproto.server.getServiceAuth")).isEmpty)
    }

    // MARK: - Safety

    func testIdentityStepsNeedTheIdentityScope() async throws {
        let transport = StubTransport()
        stubHappyPath(transport, Remote())
        let store = InMemoryAccountMigrationStore(state: savedState(phase: .dataCopied))
        let migrator = AccountMigrator(manager: try await signedIn(transport, scope: OAuthClientConfiguration.defaultScope),
                                       identity: identity, store: store, transport: transport)
        try await migrator.load()

        do {
            try await migrator.requestConfirmation()
            XCTFail("expected missingScope")
        } catch {
            XCTAssertEqual(error as? AccountMigrationError, .missingScope("identity:*"))
        }
        XCTAssertTrue(transport.requests(matching: source("com.atproto.identity.requestPlcOperationSignature")).isEmpty)
        XCTAssertEqual(try store.load()?.phase, .dataCopied)
    }

    func testIncompleteCopyIsNotRecordedAsCopied() async throws {
        let transport = StubTransport()
        let remote = Remote()
        stubHappyPath(transport, remote)
        // The destination says two blobs are referenced, but lists none missing
        // and has only one.
        transport.json("GET", destination("com.atproto.repo.listMissingBlobs"), ["blobs": []])
        remote.blobUploaded = true
        transport.on("GET", destination("com.atproto.server.checkAccountStatus")) { _ in
            Self.accountStatus(remote, expectedBlobs: 2)
        }
        let store = InMemoryAccountMigrationStore(state: savedState(phase: .accountCreated))
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: store, transport: transport)
        try await migrator.load()

        do {
            try await migrator.copyData()
            XCTFail("expected incompleteCopy")
        } catch let AccountMigrationError.incompleteCopy(verification) {
            XCTAssertEqual(verification.expectedBlobs, 2)
            XCTAssertEqual(verification.importedBlobs, 1)
        }
        XCTAssertEqual(try store.load()?.phase, .accountCreated)
    }

    func testSwitchRefusesWhenTheSourceChangedSinceTheCopy() async throws {
        let transport = StubTransport()
        stubHappyPath(transport, Remote())
        transport.json("GET", source("com.atproto.sync.getLatestCommit"), ["cid": "bafynewer", "rev": "3later"])
        let store = InMemoryAccountMigrationStore(state: savedState(phase: .confirmationRequested))
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: store, transport: transport)
        try await migrator.load()

        do {
            try await migrator.switchIdentity(confirmationCode: "code")
            XCTFail("expected incompleteCopy")
        } catch {
            guard case AccountMigrationError.incompleteCopy = error else { return XCTFail("\(error)") }
        }
        XCTAssertTrue(transport.requests(matching: source("com.atproto.identity.signPlcOperation")).isEmpty)
        XCTAssertEqual(try store.load()?.phase, .confirmationRequested)
    }

    func testSwitchRecognisesAnIdentityChangeWhoseResponseWasLost() async throws {
        let transport = StubTransport()
        let remote = Remote()
        stubHappyPath(transport, remote)
        remote.plcNamesDestination = true
        let store = InMemoryAccountMigrationStore(state: savedState(phase: .confirmationRequested))
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: store, transport: transport)
        try await migrator.load()

        try await migrator.switchIdentity(confirmationCode: "")

        XCTAssertTrue(transport.requests(matching: source("com.atproto.identity.signPlcOperation")).isEmpty)
        XCTAssertEqual(try store.load()?.phase, .activated)
    }

    func testCancelOnlyBeforeTheIdentitySwitch() async throws {
        let transport = StubTransport()
        let manager = try await signedIn(transport)

        let early = InMemoryAccountMigrationStore(state: savedState(phase: .confirmationRequested))
        let cancellable = AccountMigrator(manager: manager, identity: identity, store: early, transport: transport)
        try await cancellable.load()
        try await cancellable.cancel()
        XCTAssertNil(try early.load())

        let late = InMemoryAccountMigrationStore(state: savedState(phase: .identityUpdated))
        let committed = AccountMigrator(manager: manager, identity: identity, store: late, transport: transport)
        try await committed.load()
        do {
            try await committed.cancel()
            XCTFail("expected cannotCancel")
        } catch {
            XCTAssertEqual(error as? AccountMigrationError, .cannotCancel)
        }
        XCTAssertNotNil(try late.load())
    }

    func testExpiredDestinationTokenIsRefreshedAndSaved() async throws {
        let transport = StubTransport()
        let remote = Remote()
        stubHappyPath(transport, remote)
        transport.on("GET", destination("com.atproto.server.checkAccountStatus")) { request in
            if request.value(forHTTPHeaderField: "Authorization") == "Bearer dest-access" {
                return Self.json(["error": "ExpiredToken", "message": "Token has expired"], status: 400)
            }
            return Self.accountStatus(remote)
        }
        transport.json("POST", destination("com.atproto.server.refreshSession"),
                       ["accessJwt": "fresh-access", "refreshJwt": "fresh-refresh",
                        "handle": "alice.pds2.example.com", "did": Fixtures.did.rawValue])
        let store = InMemoryAccountMigrationStore(state: savedState(phase: .accountCreated))
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: store, transport: transport)
        try await migrator.load()

        _ = try await migrator.verify()

        let refresh = try XCTUnwrap(transport.requests(matching: destination("com.atproto.server.refreshSession")).last)
        XCTAssertEqual(refresh.value(forHTTPHeaderField: "Authorization"), "Bearer dest-refresh")
        XCTAssertEqual(try store.load()?.credentials, DestinationCredentials(accessJwt: "fresh-access", refreshJwt: "fresh-refresh"))
    }

    func testDescribeDestinationRejectsTheCurrentServerAndPlainHTTP() async throws {
        let transport = StubTransport()
        let migrator = AccountMigrator(manager: try await signedIn(transport), identity: identity,
                                       store: InMemoryAccountMigrationStore(), transport: transport)

        for (address, expected) in [
            ("https://pds.example.com/", AccountMigrationError.sameServer),
            ("http://pds2.example.com", AccountMigrationError.unsupportedDestination("The server must use https.")),
        ] {
            do {
                _ = try await migrator.describeDestination(address)
                XCTFail("expected \(expected) for \(address)")
            } catch {
                XCTAssertEqual(error as? AccountMigrationError, expected)
            }
        }
        XCTAssertTrue(transport.requests.isEmpty)

        // A server must not name another service as the token's audience.
        transport.json("GET", "https://pds3.example.com/xrpc/com.atproto.server.describeServer",
                       ["did": destinationDID, "availableUserDomains": [".pds3.example.com"]])
        do {
            _ = try await migrator.describeDestination("pds3.example.com")
            XCTFail("expected a service DID mismatch")
        } catch {
            guard case AccountMigrationError.unsupportedDestination = error else { return XCTFail("\(error)") }
        }
    }

    func testStepUpRevokesTheGrantItReplaces() async throws {
        let transport = StubTransport()
        Fixtures.stubIdentityAndDiscovery(transport)
        let parURL = Fixtures.authServer.pushedAuthorizationRequestEndpoint.absoluteString
        let tokenURL = Fixtures.authServer.tokenEndpoint.absoluteString
        let revokeURL = Fixtures.authServer.revocationEndpoint!.absoluteString
        transport.json("POST", parURL, status: 201, ["request_uri": "urn:ietf:params:oauth:request_uri:req-1", "expires_in": 60])
        var token = Fixtures.tokenJSON(access: "access-up", refresh: "refresh-up")
        token["scope"] = OAuthClientConfiguration.accountMigrationScope
        transport.json("POST", tokenURL, token)
        transport.json("POST", revokeURL, [:])
        let manager = try await signedIn(transport, scope: OAuthClientConfiguration.defaultScope)

        let pending = try await manager.beginSignIn(identifier: Fixtures.did.rawValue,
                                                    scope: OAuthClientConfiguration.accountMigrationScope)
        let callback = URL(string: Fixtures.client.redirectURI)!.appendingQueryItems(
            ["state": pending.state, "code": "code-1", "iss": Fixtures.pds.absoluteString]
        )
        let upgraded = try await manager.completeSignIn(callbackURL: callback, pending: pending)

        XCTAssertTrue(upgraded.grants(OAuthClientConfiguration.identityScope))
        let revoked = try XCTUnwrap(transport.requests(matching: revokeURL).last).formBody
        XCTAssertEqual(revoked["token"], "refresh-0")
    }

    // MARK: - Session support

    func testMovedPDSReportsTheEndpointTheDIDDocumentNowNames() async throws {
        let transport = StubTransport()
        let manager = try await signedIn(transport)

        transport.json("GET", plcURL, Self.didDocument(pds: Fixtures.pds))
        let unchanged = try await manager.movedPDS()
        XCTAssertNil(unchanged)

        transport.json("GET", plcURL, Self.didDocument(pds: destinationURL))
        let moved = try await manager.movedPDS()
        XCTAssertEqual(moved, destinationURL)
    }

    func testStepUpSignInRequestsTheWiderScope() async throws {
        let transport = StubTransport()
        Fixtures.stubIdentityAndDiscovery(transport)
        let parURL = Fixtures.authServer.pushedAuthorizationRequestEndpoint.absoluteString
        transport.json("POST", parURL, status: 201, ["request_uri": "urn:ietf:params:oauth:request_uri:req-1", "expires_in": 60])
        let manager = ATProtoSessionManager(client: Fixtures.client, identity: identity,
                                            store: InMemorySessionStore(), transport: transport,
                                            keyFactory: FakeDPoPKeyFactory())

        let pending = try await manager.beginSignIn(identifier: Fixtures.did.rawValue,
                                                    scope: OAuthClientConfiguration.accountMigrationScope)

        XCTAssertEqual(pending.scope, "atproto transition:generic identity:*")
        let par = try XCTUnwrap(transport.requests(matching: parURL).last).formBody
        XCTAssertEqual(par["scope"], "atproto transition:generic identity:*")
    }

    func testLoopbackClientCanDeclareMoreThanItRequests() throws {
        let config = OAuthClientConfiguration.loopback(
            redirectURI: URL(string: "http://127.0.0.1:49152/oauth/callback")!,
            declaredScope: OAuthClientConfiguration.accountMigrationScope
        )
        XCTAssertEqual(config.scope, OAuthClientConfiguration.defaultScope)
        let items = Dictionary(uniqueKeysWithValues: (URLComponents(string: config.clientID)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        XCTAssertEqual(items["scope"], "atproto transition:generic identity:*")
    }
}

/// Collects progress callbacks, which arrive on the migrator's executor.
private final class StageLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stages: [MigrationCopyStage] = []
    func append(_ stage: MigrationCopyStage) { lock.withLock { stages.append(stage) } }
    var all: [MigrationCopyStage] { lock.withLock { stages } }
}
