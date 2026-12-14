import XCTest
@testable import OpenReelATProto

/// The decisions `FeedStore` makes when the viewer scrolls (it asks for the
/// next page with `FeedConfiguration.loadMoreThreshold = 5`).
final class FeedPagingTests: XCTestCase {
    private func post(_ rkey: String) -> VideoPostView {
        VideoPostView(
            uri: "at://did:plc:alice/social.openreel.video.post/\(rkey)",
            cid: "bafyrei\(rkey)",
            author: VideoAuthorView(did: "did:plc:alice"),
            record: nil,
            playlist: URL(string: "https://media.example.com/\(rkey)/playlist.m3u8")!,
            indexedAt: "2026-10-05T00:00:01.000Z"
        )
    }

    private func shouldLoad(index: Int, count: Int = 20, isLoaded: Bool = true, isLoadingMore: Bool = false,
                            cursor: String? = "c1") -> Bool {
        FeedPaging.shouldLoadMore(isLoaded: isLoaded, isLoadingMore: isLoadingMore, cursor: cursor,
                                  index: index, count: count, threshold: 5)
    }

    // MARK: - When to ask for the next page

    func testRequestsTheNextPageWithinTheLastFiveReels() {
        // 20 reels: the last five are indices 15 to 19.
        XCTAssertFalse(shouldLoad(index: 0))
        XCTAssertFalse(shouldLoad(index: 14))
        for index in 15...19 {
            XCTAssertTrue(shouldLoad(index: index), "index \(index)")
        }
    }

    func testAShortFeedIsAlreadyNearTheEnd() {
        XCTAssertTrue(shouldLoad(index: 0, count: 3))
        XCTAssertTrue(shouldLoad(index: 0, count: 0))
    }

    func testNoRequestWhileAPageIsLoading() {
        XCTAssertFalse(shouldLoad(index: 19, isLoadingMore: true))
    }

    func testNoRequestWithoutANextPageToken() {
        XCTAssertFalse(shouldLoad(index: 19, cursor: nil))
    }

    func testNoRequestBeforeTheFirstPageHasLoaded() {
        XCTAssertFalse(shouldLoad(index: 19, isLoaded: false))
    }

    // MARK: - Duplicates

    func testDropsPostsAlreadyLoadedAndRepeatsWithinAPage() {
        let loaded: Set<String> = [post("a").id, post("b").id]
        let page = [post("b"), post("c"), post("d"), post("c"), post("a"), post("e")]
        let added = FeedPaging.unique(page, excluding: loaded) { $0.id }
        XCTAssertEqual(added.map(\.cid), ["bafyreic", "bafyreid", "bafyreie"])
    }

    func testFirstPageKeepsItsOrderWithoutDuplicates() {
        let added = FeedPaging.unique([post("a"), post("b"), post("a")], excluding: []) { $0.id }
        XCTAssertEqual(added.map(\.cid), ["bafyreia", "bafyreib"])
    }

    // MARK: - Following empty pages

    /// Runs the loop `FeedStore.fetch(after:)` runs, answering each request
    /// with the next of `pages`, and records the cursors requested.
    private func fetch(after cursor: String?, pages: [VideoFeedPage],
                       isVisible: (VideoPostView) -> Bool = { _ in true }) -> (follower: FeedPageFollower, requested: [String?]) {
        var follower = FeedPageFollower(after: cursor)
        var requested: [String?] = []
        var remaining = pages[...]
        var wantsMore = true
        while wantsMore, let page = remaining.popFirst() {
            requested.append(follower.cursor)
            wantsMore = follower.add(page, isVisible: isVisible)
        }
        XCTAssertFalse(wantsMore, "the follower asked for more pages than the test supplied")
        return (follower, requested)
    }

    func testAPageWithPostsIsEnough() {
        let (follower, requested) = fetch(after: "c0", pages: [VideoFeedPage(feed: [post("a")], cursor: "c1")])
        XCTAssertEqual(requested, ["c0"])
        XCTAssertEqual(follower.posts.map(\.cid), ["bafyreia"])
        XCTAssertEqual(follower.cursor, "c1")
    }

    func testEmptyPagesWithATokenAreFollowedUpToThreePages() {
        let pages = [
            VideoFeedPage(feed: [], cursor: "c1"),
            VideoFeedPage(feed: [], cursor: "c2"),
            VideoFeedPage(feed: [], cursor: "c3"),
            VideoFeedPage(feed: [post("never")], cursor: "c4"),
        ]
        var follower = FeedPageFollower(after: nil)
        let afterFirst = follower.add(pages[0]) { _ in true }
        let afterSecond = follower.add(pages[1]) { _ in true }
        let afterThird = follower.add(pages[2]) { _ in true }
        XCTAssertTrue(afterFirst)
        XCTAssertTrue(afterSecond)
        XCTAssertFalse(afterThird, "a fourth page is not requested")
        XCTAssertEqual(FeedPageFollower.maxPages, 3)
        XCTAssertEqual(follower.pagesLoaded, 3)
        XCTAssertEqual(follower.posts, [])
        // The next scroll resumes from the last token.
        XCTAssertEqual(follower.cursor, "c3")

        let (fetched, requested) = fetch(after: nil, pages: Array(pages.prefix(3)))
        XCTAssertEqual(requested, [nil, "c1", "c2"])
        XCTAssertEqual(fetched.cursor, "c3")
    }

    func testStopsAtTheFirstVisiblePost() {
        let (follower, requested) = fetch(after: nil, pages: [
            VideoFeedPage(feed: [], cursor: "c1"),
            VideoFeedPage(feed: [post("a")], cursor: "c2"),
        ])
        XCTAssertEqual(requested, [nil, "c1"])
        XCTAssertEqual(follower.posts.map(\.cid), ["bafyreia"])
        XCTAssertEqual(follower.cursor, "c2")
    }

    func testAnEmptyPageWithoutATokenStops() {
        let (follower, requested) = fetch(after: "c0", pages: [VideoFeedPage(feed: [], cursor: nil)])
        XCTAssertEqual(requested, ["c0"])
        XCTAssertNil(follower.cursor)
        XCTAssertEqual(follower.posts, [])
    }

    func testPagesWhosePostsAreAllHiddenAreFollowedButKept() {
        // The viewer's preferences hide "h1" and "h2"; the store filters
        // them from what it shows, but loads them all.
        let hidden: Set<String> = [post("h1").id, post("h2").id]
        let (follower, requested) = fetch(after: nil, pages: [
            VideoFeedPage(feed: [post("h1")], cursor: "c1"),
            VideoFeedPage(feed: [post("h2"), post("v")], cursor: "c2"),
        ], isVisible: { !hidden.contains($0.id) })
        XCTAssertEqual(requested, [nil, "c1"])
        XCTAssertEqual(follower.posts.map(\.cid), ["bafyreih1", "bafyreih2", "bafyreiv"])
    }
}
