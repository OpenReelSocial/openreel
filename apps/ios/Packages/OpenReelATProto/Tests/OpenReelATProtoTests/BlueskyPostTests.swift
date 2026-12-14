import XCTest
@testable import OpenReelATProto

/// Bluesky video posts in OpenReel feeds (ADR-0015): the AppView sends the
/// `app.bsky.feed.post` as the view's record, and the client reads its
/// caption, tags, and alt text from Bluesky's fields.
final class BlueskyPostTests: XCTestCase {
    private let appView = URL(string: "https://appview.example.com")!
    private let did = "did:plc:z72i7hdynmk6r22z27h6tvur"
    private let blob = "bafkreifkpjoytt5meqkkfyn2e2k2pi3egq5nxnqljhybz6adkzkh37uuaq"

    private func blueskyPost(record: [String: Any]) -> [String: Any] {
        [
            "uri": "at://\(did)/app.bsky.feed.post/3lbz",
            "cid": "bafyreibsky",
            "author": ["did": did, "handle": "bsky.app"],
            "record": record,
            "playlist": "https://video.bsky.app/watch/did%3Aplc%3Az72i7hdynmk6r22z27h6tvur/\(blob)/playlist.m3u8",
            "thumbnail": "https://video.bsky.app/watch/did%3Aplc%3Az72i7hdynmk6r22z27h6tvur/\(blob)/thumbnail.jpg",
            "aspectRatio": ["width": 1080, "height": 1620],
            "likeCount": 2,
            "indexedAt": "2026-12-01T00:00:01.000Z",
        ]
    }

    private func videoEmbed(alt: String? = "A cat") -> [String: Any] {
        var embed: [String: Any] = [
            "$type": "app.bsky.embed.video",
            "video": ["$type": "blob", "ref": ["$link": blob], "mimeType": "video/mp4", "size": 1000],
            "aspectRatio": ["width": 1080, "height": 1620],
        ]
        if let alt { embed["alt"] = alt }
        return embed
    }

    private func page(_ posts: [[String: Any]]) async throws -> VideoFeedPage {
        let transport = StubTransport()
        transport.json("GET", appView.appending(path: "xrpc/social.openreel.feed.getFeed").absoluteString, ["feed": posts])
        return try await AppViewClient(serviceURL: appView, transport: transport).getFeed()
    }

    private func first(_ post: [String: Any]) async throws -> VideoPostView {
        let feed = try await page([post]).feed
        return try XCTUnwrap(feed.first)
    }

    func testReadsCaptionTagsAndAltFromABlueskyPost() async throws {
        let record: [String: Any] = [
            "$type": "app.bsky.feed.post",
            "text": "Kiki says hi #cats #Caturday",
            "createdAt": "2026-12-01T00:00:00.000Z",
            "tags": ["kiki"],
            "facets": [
                ["index": ["byteStart": 12, "byteEnd": 17], "features": [["$type": "app.bsky.richtext.facet#tag", "tag": "cats"]]],
                ["index": ["byteStart": 18, "byteEnd": 27], "features": [["$type": "app.bsky.richtext.facet#tag", "tag": "Caturday"]]],
                ["index": ["byteStart": 0, "byteEnd": 4], "features": [["$type": "app.bsky.richtext.facet#mention", "did": did]]],
                // A repeat of an explicit tag, differently cased, shows once.
                ["index": ["byteStart": 0, "byteEnd": 4], "features": [["$type": "app.bsky.richtext.facet#tag", "tag": "KIKI"]]],
            ],
            "labels": ["$type": "com.atproto.label.defs#selfLabels", "values": [["val": "nudity"]]],
            "embed": videoEmbed(),
        ]

        let post = try await first(blueskyPost(record: record))

        XCTAssertEqual(post.source, .bluesky)
        XCTAssertEqual(post.record, VideoPostRecord(
            caption: "Kiki says hi #cats #Caturday",
            tags: ["kiki", "cats", "Caturday"],
            alt: "A cat",
            createdAt: "2026-12-01T00:00:00.000Z",
            selfLabels: ["nudity"],
            source: .bluesky
        ))
        XCTAssertEqual(post.playlist.host, "video.bsky.app")
        XCTAssertEqual(post.thumbnail?.lastPathComponent, "thumbnail.jpg")
        XCTAssertNil(post.durationMs)
        XCTAssertEqual(post.likeCount, 2)
    }

    func testReadsTheVideoOfAQuotePost() async throws {
        let record: [String: Any] = [
            "$type": "app.bsky.feed.post",
            "text": "",
            "createdAt": "2026-12-01T00:00:00.000Z",
            "embed": [
                "$type": "app.bsky.embed.recordWithMedia",
                "record": ["$type": "app.bsky.embed.record", "record": ["uri": "at://x/y/z", "cid": "c"]],
                "media": videoEmbed(alt: "Quoted clip"),
            ],
        ]

        let post = try await first(blueskyPost(record: record))

        XCTAssertEqual(post.record?.caption, nil, "empty text is no caption")
        XCTAssertNil(post.record?.tags)
        XCTAssertEqual(post.record?.alt, "Quoted clip")
        XCTAssertEqual(post.source, .bluesky)
    }

    func testUnknownRecordTypesAreUnsupported() async throws {
        let record: [String: Any] = ["$type": "com.example.clip", "caption": "from somewhere else"]
        let post = try await first(blueskyPost(record: record))

        XCTAssertEqual(post.source, .unsupported("com.example.clip"))
        XCTAssertFalse(post.source.isSupported)
        XCTAssertEqual(post.source.unavailableMessage, "This post isn't supported in this version of OpenReel.")
    }

    func testSourcesFromRecordTypes() {
        XCTAssertEqual(PostSource(recordType: nil), .openReel)
        XCTAssertEqual(PostSource(recordType: "social.openreel.video.post"), .openReel)
        XCTAssertEqual(PostSource(recordType: "app.bsky.feed.post"), .bluesky)
        XCTAssertTrue(PostSource.bluesky.isSupported)
        XCTAssertEqual(PostSource.bluesky.attribution, "From Bluesky")
        XCTAssertNil(PostSource.openReel.attribution)
        XCTAssertTrue(PostSource.bluesky.unavailableMessage.contains("deleted"))
        XCTAssertEqual(PostSource.labelerName(for: PostSource.blueskyModerationDID), "Bluesky Moderation")
        XCTAssertNil(PostSource.labelerName(for: "did:web:mod.dev.openreel.social"))
    }

    func testAnUnreadableRecordStillPlaysAsBefore() async throws {
        var post = blueskyPost(record: [:])
        post["record"] = ["caption": 42]
        let view = try await first(post)
        XCTAssertNil(view.record)
        XCTAssertEqual(view.source, .openReel)
    }
}
