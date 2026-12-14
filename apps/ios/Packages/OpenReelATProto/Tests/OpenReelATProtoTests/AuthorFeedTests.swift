import XCTest
@testable import OpenReelATProto

final class AuthorFeedTests: XCTestCase {
    private let appView = URL(string: "https://appview.example.com")!
    private var authorFeedURL: String { appView.appending(path: "xrpc/social.openreel.feed.getAuthorFeed").absoluteString }
    private var profileURL: String { appView.appending(path: "xrpc/social.openreel.actor.getProfile").absoluteString }

    private func postJSON(rkey: String) -> [String: Any] {
        [
            "uri": "at://did:plc:bob/social.openreel.video.post/\(rkey)",
            "cid": "bafyrei\(rkey)",
            "author": ["did": "did:plc:bob", "handle": "bob.example.com"],
            "record": ["$type": "social.openreel.video.post", "caption": "Clip \(rkey)", "createdAt": "2026-10-05T00:00:00.000Z"],
            "playlist": "https://media.example.com/bob/\(rkey)/playlist.m3u8",
            "thumbnail": "https://media.example.com/bob/\(rkey)/poster.jpg",
            "indexedAt": "2026-10-05T00:00:01.000Z",
        ]
    }

    private func parameters(_ request: URLRequest?) throws -> [String: String] {
        try XCTUnwrap(try XCTUnwrap(request).url).queryParameters
    }

    func testDecodesAPageOfTheAuthorsPosts() async throws {
        let transport = StubTransport()
        transport.json("GET", authorFeedURL, ["feed": [postJSON(rkey: "3k2"), postJSON(rkey: "3k1")], "cursor": "c1"])

        let page = try await AppViewClient(serviceURL: appView, transport: transport).getAuthorFeed(actor: "did:plc:bob")

        XCTAssertEqual(page.cursor, "c1")
        XCTAssertEqual(page.feed.map(\.uri), [
            "at://did:plc:bob/social.openreel.video.post/3k2",
            "at://did:plc:bob/social.openreel.video.post/3k1",
        ])
        XCTAssertEqual(page.feed[0].author, VideoAuthorView(did: "did:plc:bob", handle: "bob.example.com"))
        XCTAssertEqual(page.feed[0].record?.caption, "Clip 3k2")
        XCTAssertEqual(try parameters(transport.requests(matching: authorFeedURL).last), ["actor": "did:plc:bob"])
    }

    func testSendsLimitAndCursorAndClampsTheLimit() async throws {
        let transport = StubTransport()
        transport.json("GET", authorFeedURL, ["feed": [Any]()])
        let client = AppViewClient(serviceURL: appView, transport: transport)

        let page = try await client.getAuthorFeed(actor: "bob.example.com", limit: 24, cursor: "c1")
        _ = try await client.getAuthorFeed(actor: "did:plc:bob", limit: 500)
        _ = try await client.getAuthorFeed(actor: "did:plc:bob", limit: 0)

        XCTAssertTrue(page.feed.isEmpty)
        XCTAssertNil(page.cursor)
        let requests = transport.requests(matching: authorFeedURL)
        XCTAssertEqual(try parameters(requests[0]), ["actor": "bob.example.com", "limit": "24", "cursor": "c1"])
        XCTAssertEqual(try parameters(requests[1])["limit"], "100")
        XCTAssertEqual(try parameters(requests[2])["limit"], "1")
    }

    func testAnUnknownActorIsNotFound() async throws {
        let transport = StubTransport()
        transport.json("GET", authorFeedURL, status: 404, ["error": "NotFound", "message": "unknown handle nobody.example.com"])
        transport.json("GET", profileURL, status: 404, ["error": "NotFound", "message": "unknown actor did:plc:nobody"])
        let client = AppViewClient(serviceURL: appView, transport: transport)

        do {
            _ = try await client.getAuthorFeed(actor: "nobody.example.com")
            XCTFail("expected an error")
        } catch let error as ATProtoError {
            XCTAssertTrue(error.isNotFound)
        }
        do {
            _ = try await client.getProfile(actor: "did:plc:nobody")
            XCTFail("expected an error")
        } catch let error as ATProtoError {
            XCTAssertTrue(error.isNotFound)
        }
    }

    func testOtherErrorsAreNotNotFound() {
        XCTAssertFalse(ATProtoError.xrpc(status: 400, error: "InvalidRequest", message: nil).isNotFound)
        XCTAssertFalse(ATProtoError.xrpc(status: 404, error: nil, message: nil).isNotFound)
        XCTAssertFalse(ATProtoError.serverUnavailable(.offline).isNotFound)
    }
}
