import XCTest
@testable import OpenReelATProto

final class ModerationStateTests: XCTestCase {
    private let appView = URL(string: "https://dev.openreel.social/appview")!
    private var authorFeedURL: String { appView.appending(path: "xrpc/social.openreel.feed.getAuthorFeed").absoluteString }
    private var statesURL: String {
        appView.appending(path: "xrpc/social.openreel.video.getModerationStates").absoluteString
    }

    private func postJSON(rkey: String, state: Any? = nil) -> [String: Any] {
        var post: [String: Any] = [
            "uri": "at://did:plc:alice/social.openreel.video.post/\(rkey)",
            "cid": "bafyrei\(rkey)",
            "author": ["did": "did:plc:alice"],
            "record": ["$type": "social.openreel.video.post", "createdAt": "2026-12-01T00:00:00.000Z"],
            "playlist": "https://media.example.com/alice/\(rkey)/playlist.m3u8",
            "indexedAt": "2026-12-01T00:00:01.000Z",
        ]
        if let state { post["moderationState"] = state }
        return post
    }

    func testDecodesTheAuthorsStatesReadingUnknownOnesAsPending() async throws {
        let transport = StubTransport()
        transport.json("GET", authorFeedURL, ["feed": [
            postJSON(rkey: "1", state: "review"),
            postJSON(rkey: "2", state: "some-future-state"),
            postJSON(rkey: "3"),
            postJSON(rkey: "4", state: 7),
        ]])
        let client = AppViewClient(serviceURL: appView, transport: transport)

        let page = try await client.getAuthorFeed(actor: "did:plc:alice", serviceAuth: "jwt")

        XCTAssertEqual(page.feed.map(\.moderationState), [.review, .pending, nil, nil])
        let request = try XCTUnwrap(transport.requests(matching: authorFeedURL).last)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer jwt")
    }

    func testSendsNoTokenUnlessGivenOne() async throws {
        let transport = StubTransport()
        transport.json("GET", authorFeedURL, ["feed": [Any]()])
        _ = try await AppViewClient(serviceURL: appView, transport: transport).getAuthorFeed(actor: "did:plc:alice")
        let request = try XCTUnwrap(transport.requests(matching: authorFeedURL).last)
        XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
    }

    func testGetsStatesForUpTo25URIsWithTheToken() async throws {
        let transport = StubTransport()
        transport.json("GET", statesURL, ["states": [
            ["uri": "at://did:plc:alice/social.openreel.video.post/1", "state": "blocked"],
            ["uri": "at://did:plc:alice/social.openreel.video.post/2", "state": "failed"],
            ["state": "approved"],
        ]])
        let client = AppViewClient(serviceURL: appView, transport: transport)
        let uris = (1...30).map { "at://did:plc:alice/social.openreel.video.post/\($0)" }

        let states = try await client.getModerationStates(uris: uris, serviceAuth: "jwt")

        XCTAssertEqual(states, [
            "at://did:plc:alice/social.openreel.video.post/1": .blocked,
            "at://did:plc:alice/social.openreel.video.post/2": .failed,
        ])
        let request = try XCTUnwrap(transport.requests(matching: statesURL).last)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer jwt")
        let items = URLComponents(url: try XCTUnwrap(request.url), resolvingAgainstBaseURL: false)?.queryItems ?? []
        XCTAssertEqual(items.count, 25)
        XCTAssertTrue(items.allSatisfy { $0.name == "uris" })
    }

    func testRecognizesRefusedTokensAndAppViewsThatDoNotScreen() async throws {
        let transport = StubTransport()
        transport.json("GET", statesURL, status: 501, ["error": "MethodNotImplemented", "message": "no"])
        let client = AppViewClient(serviceURL: appView, transport: transport)
        do {
            _ = try await client.getModerationStates(uris: ["at://x"], serviceAuth: "jwt")
            XCTFail("expected 501")
        } catch let error as ATProtoError {
            // A 5xx, not a refused token: the app stops asking rather than retrying anonymously.
            XCTAssertFalse(error.isUnauthorized)
        }
        XCTAssertTrue(ATProtoError.xrpc(status: 401, error: "BadJwtSignature", message: nil).isUnauthorized)
    }

    func testTheAppViewsDIDIsTheDIDWebOfItsHost() {
        XCTAssertEqual(AppViewClient(serviceURL: appView).serviceDID, "did:web:dev.openreel.social")
        XCTAssertEqual(AppViewClient.didWeb(for: URL(string: "http://localhost:3001")!), "did:web:localhost%3A3001")
        XCTAssertEqual(AppViewClient(serviceURL: appView, serviceDID: "did:web:api.example").serviceDID, "did:web:api.example")
    }

    func testWordingForTheAuthor() {
        XCTAssertEqual(ModerationState.pending.authorLabel, "Screening…")
        XCTAssertEqual(ModerationState.review.authorLabel, "In review")
        XCTAssertEqual(ModerationState.blocked.authorLabel, "Not shown in feeds")
        XCTAssertEqual(ModerationState.failed.authorLabel, "Couldn't be checked")
        XCTAssertNil(ModerationState.approved.authorLabel)
        XCTAssertFalse(ModerationState.pending.isSettled)
        XCTAssertTrue(ModerationState.allCases.filter { $0 != .pending }.allSatisfy(\.isSettled))
        for state in ModerationState.allCases {
            XCTAssertFalse(state.authorExplanation.isEmpty)
        }
    }
}
