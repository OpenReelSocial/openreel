import XCTest
@testable import OpenReelATProto

final class FollowTests: XCTestCase {
    private let appView = URL(string: "https://appview.example.com")!
    private let createURL = Fixtures.pds.appending(path: "xrpc/com.atproto.repo.createRecord").absoluteString
    private let deleteURL = Fixtures.pds.appending(path: "xrpc/com.atproto.repo.deleteRecord").absoluteString
    private let serviceAuthURL = Fixtures.pds.appending(path: "xrpc/com.atproto.server.getServiceAuth").absoluteString
    private var profileURL: String { appView.appending(path: "xrpc/social.openreel.actor.getProfile").absoluteString }
    private var relationshipsURL: String {
        appView.appending(path: "xrpc/social.openreel.graph.getRelationships").absoluteString
    }

    private func signedIn(_ transport: StubTransport) async throws -> ATProtoSessionManager {
        let manager = ATProtoSessionManager(
            client: Fixtures.client,
            identity: IdentityResolverConfiguration(plcDirectoryURL: Fixtures.plc, handleResolverURL: Fixtures.pds),
            store: InMemorySessionStore(session: Fixtures.session(expiresAt: Date().addingTimeInterval(600))),
            transport: transport,
            keyFactory: FakeDPoPKeyFactory()
        )
        try await manager.restore()
        return manager
    }

    private func body(_ request: URLRequest?) throws -> [String: Any] {
        let data = try XCTUnwrap(try XCTUnwrap(request).httpBody)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func query(_ request: URLRequest?) throws -> [URLQueryItem] {
        let url = try XCTUnwrap(try XCTUnwrap(request).url)
        return URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    }

    // MARK: - Writing

    func testFollowWritesABlueskyFollowRecord() async throws {
        let transport = StubTransport()
        let manager = try await signedIn(transport)
        let uri = "at://\(Fixtures.did.rawValue)/app.bsky.graph.follow/3kf"
        transport.json("POST", createURL, ["uri": uri, "cid": "bafyreif"])

        let output = try await manager.follow("did:plc:bob", createdAt: Date(timeIntervalSince1970: 1_700_000_000))

        XCTAssertEqual(output.uri, uri)
        let sent = try body(transport.requests(matching: createURL).last)
        XCTAssertEqual(sent["repo"] as? String, Fixtures.did.rawValue)
        XCTAssertEqual(sent["collection"] as? String, "app.bsky.graph.follow")
        let written = try XCTUnwrap(sent["record"] as? [String: Any])
        XCTAssertEqual(written["$type"] as? String, "app.bsky.graph.follow")
        XCTAssertEqual(written["subject"] as? String, "did:plc:bob")
        XCTAssertEqual(written["createdAt"] as? String, "2023-11-14T22:13:20.000Z")
        XCTAssertEqual(written.count, 3)
    }

    func testUnfollowDeletesTheFollowRecordByItsKey() async throws {
        let transport = StubTransport()
        let manager = try await signedIn(transport)
        transport.json("POST", deleteURL, [String: Any]())

        try await manager.unfollow(recordURI: "at://\(Fixtures.did.rawValue)/app.bsky.graph.follow/3kf")

        let sent = try body(transport.requests(matching: deleteURL).last)
        XCTAssertEqual(sent["repo"] as? String, Fixtures.did.rawValue)
        XCTAssertEqual(sent["collection"] as? String, "app.bsky.graph.follow")
        XCTAssertEqual(sent["rkey"] as? String, "3kf")
    }

    func testUnfollowRefusesAURIThatIsNotAFollow() async throws {
        let transport = StubTransport()
        let manager = try await signedIn(transport)

        do {
            try await manager.unfollow(recordURI: "at://\(Fixtures.did.rawValue)/social.openreel.engagement.like/3k")
            XCTFail("expected an error")
        } catch ATProtoError.invalidResponse {
            XCTAssertTrue(transport.requests(matching: deleteURL).isEmpty)
        }
    }

    // MARK: - Reading

    func testGetProfileDecodesCounts() async throws {
        let transport = StubTransport()
        transport.json("GET", profileURL, [
            "did": "did:plc:bob", "handle": "bob.example.com", "followersCount": 12, "followsCount": 3,
        ])

        let profile = try await AppViewClient(serviceURL: appView, transport: transport).getProfile(actor: "did:plc:bob")

        XCTAssertEqual(profile, ActorProfileView(did: "did:plc:bob", handle: "bob.example.com", followersCount: 12, followsCount: 3))
        XCTAssertEqual(try query(transport.requests(matching: profileURL).last), [URLQueryItem(name: "actor", value: "did:plc:bob")])
    }

    func testGetProfileTreatsMissingCountsAsZero() async throws {
        let transport = StubTransport()
        transport.json("GET", profileURL, ["did": "did:plc:bob"])

        let profile = try await AppViewClient(serviceURL: appView, transport: transport).getProfile(actor: "did:plc:bob")

        XCTAssertEqual(profile, ActorProfileView(did: "did:plc:bob"))
    }

    func testGetProfileDecodesNameAndHTTPSAvatarOnly() async throws {
        let avatar = "https://cdn.bsky.app/img/avatar/plain/did:plc:bob/bafkrei@jpeg"
        let transport = StubTransport()
        transport.json("GET", profileURL, ["did": "did:plc:bob", "displayName": " Bluesky ", "avatar": avatar])
        let client = AppViewClient(serviceURL: appView, transport: transport)

        let profile = try await client.getProfile(actor: "did:plc:bob")
        XCTAssertEqual(profile.displayName, "Bluesky")
        XCTAssertEqual(profile.avatar, URL(string: avatar))

        transport.json("GET", profileURL, ["did": "did:plc:bob", "displayName": "  ", "avatar": "http://cdn.test/a.jpg"])
        let plain = try await client.getProfile(actor: "did:plc:bob")
        XCTAssertNil(plain.displayName)
        XCTAssertNil(plain.avatar)
    }

    func testGetRelationshipsRepeatsOthersAndKeepsOnlyRelationships() async throws {
        let transport = StubTransport()
        transport.json("GET", relationshipsURL, [
            "actor": "did:plc:me",
            "relationships": [
                [
                    "$type": "social.openreel.graph.defs#relationship",
                    "did": "did:plc:bob",
                    "following": "at://did:plc:me/app.bsky.graph.follow/3kf",
                    "followedBy": "at://did:plc:bob/app.bsky.graph.follow/3kb",
                ],
                ["$type": "social.openreel.graph.defs#relationship", "did": "did:plc:carol"],
                ["$type": "social.openreel.graph.defs#notFoundActor", "actor": "nobody.example.com", "notFound": true],
                ["$type": "social.openreel.graph.defs#somethingNew", "did": "did:plc:dave"],
                ["$type": "social.openreel.graph.defs#relationship"],
            ],
        ])

        let output = try await AppViewClient(serviceURL: appView, transport: transport)
            .getRelationships(actor: "did:plc:me", others: ["did:plc:bob", "did:plc:carol", "nobody.example.com"])

        XCTAssertEqual(output.actor, "did:plc:me")
        XCTAssertEqual(output.relationships, [
            ActorRelationship(
                did: "did:plc:bob",
                following: "at://did:plc:me/app.bsky.graph.follow/3kf",
                followedBy: "at://did:plc:bob/app.bsky.graph.follow/3kb"
            ),
            ActorRelationship(did: "did:plc:carol"),
        ])
        XCTAssertEqual(try query(transport.requests(matching: relationshipsURL).last), [
            URLQueryItem(name: "actor", value: "did:plc:me"),
            URLQueryItem(name: "others", value: "did:plc:bob"),
            URLQueryItem(name: "others", value: "did:plc:carol"),
            URLQueryItem(name: "others", value: "nobody.example.com"),
        ])
    }

    func testGetRelationshipsSendsAtMostThirtyOthers() async throws {
        let transport = StubTransport()
        transport.json("GET", relationshipsURL, ["relationships": [Any]()])
        let others = (0..<40).map { "did:plc:user\($0)" }

        _ = try await AppViewClient(serviceURL: appView, transport: transport).getRelationships(actor: "did:plc:me", others: others)

        let sent = try query(transport.requests(matching: relationshipsURL).last).filter { $0.name == "others" }
        XCTAssertEqual(sent.count, 30)
    }

    // MARK: - Service auth

    func testGetServiceAuthAsksThePDSForAScopedToken() async throws {
        let transport = StubTransport()
        let manager = try await signedIn(transport)
        transport.json("GET", serviceAuthURL, ["token": "jwt-1"])

        let token = try await manager.getServiceAuth(
            audience: "did:web:openreel.social",
            lxm: "social.openreel.feed.getFeedSkeleton",
            expiresAt: Date(timeIntervalSince1970: 1_700_000_000)
        )

        XCTAssertEqual(token, "jwt-1")
        let request = try XCTUnwrap(transport.requests(matching: serviceAuthURL).last)
        XCTAssertEqual(request.url?.queryParameters, [
            "aud": "did:web:openreel.social",
            "lxm": "social.openreel.feed.getFeedSkeleton",
            "exp": "1700000000",
        ])
        // An authenticated PDS call: DPoP-bound, like every other.
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "DPoP access-0")
    }

    func testGetFeedSendsTheServiceAuthTokenAsBearer() async throws {
        let transport = StubTransport()
        let getFeedURL = appView.appending(path: "xrpc/social.openreel.feed.getFeed").absoluteString
        transport.json("GET", getFeedURL, ["feed": [Any]()])
        let client = AppViewClient(serviceURL: appView, transport: transport)

        _ = try await client.getFeed(feed: "at://openreel.social/social.openreel.feed.generator/following", serviceAuth: "jwt-1")
        _ = try await client.getFeed()

        let requests = transport.requests(matching: getFeedURL)
        XCTAssertEqual(requests[0].value(forHTTPHeaderField: "Authorization"), "Bearer jwt-1")
        XCTAssertNil(requests[1].value(forHTTPHeaderField: "Authorization"))
    }

    func testServiceAuthTokensAreReusedUntilTheirLastMinute() async throws {
        let clock = TestClock(Date(timeIntervalSince1970: 1_700_000_000))
        let fetches = Counter()
        let tokens = ServiceAuthTokens(lifetime: 600, now: { clock.now }) { audience, lxm, expiresAt in
            let n = fetches.increment()
            return "\(audience) \(lxm) \(Int(expiresAt.timeIntervalSince1970)) #\(n)"
        }

        let first = try await tokens.token(account: "did:plc:me", audience: "did:web:feeds", lxm: "m")
        XCTAssertEqual(first, "did:web:feeds m 1700000600 #1")
        clock.now = clock.now.addingTimeInterval(500)
        let reused = try await tokens.token(account: "did:plc:me", audience: "did:web:feeds", lxm: "m")
        XCTAssertEqual(reused, first)

        clock.now = clock.now.addingTimeInterval(50)
        let renewed = try await tokens.token(account: "did:plc:me", audience: "did:web:feeds", lxm: "m")
        XCTAssertEqual(renewed, "did:web:feeds m 1700001150 #2")

        let otherAccount = try await tokens.token(account: "did:plc:you", audience: "did:web:feeds", lxm: "m")
        XCTAssertTrue(otherAccount.hasSuffix("#3"))

        await tokens.removeAll()
        let afterReset = try await tokens.token(account: "did:plc:me", audience: "did:web:feeds", lxm: "m")
        XCTAssertTrue(afterReset.hasSuffix("#4"))
    }

    func testGeneratorViewCarriesTheServiceDID() throws {
        let json = Data("""
        {"uri":"at://openreel.social/social.openreel.feed.generator/following","did":"did:web:openreel.social",
         "displayName":"Following","rankingCriteria":"social"}
        """.utf8)

        let view = try JSONDecoder().decode(FeedGeneratorView.self, from: json)

        XCTAssertEqual(view.did, "did:web:openreel.social")
        let roundTripped = try JSONDecoder().decode(FeedGeneratorView.self, from: JSONEncoder().encode(view))
        XCTAssertEqual(roundTripped, view)
    }
}

/// A settable time source for `ServiceAuthTokens`.
private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ start: Date) { current = start }

    var now: Date {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func increment() -> Int {
        lock.withLock {
            value += 1
            return value
        }
    }
}
