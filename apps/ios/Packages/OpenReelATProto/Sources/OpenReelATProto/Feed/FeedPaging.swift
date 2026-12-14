import Foundation

/// The paging decisions behind the app's `FeedStore`: when to ask for the
/// next page, how many near-empty pages to follow, and dropping posts that
/// reappear across pages. The store keeps the state and makes the requests.
public enum FeedPaging {
    /// Whether to request the page after `cursor` now that the viewer is at
    /// `index` of `count` reels: only once the first page has loaded, while
    /// no other page is loading, while there is a next page, and once the
    /// viewer is within `threshold` reels of the end.
    public static func shouldLoadMore(isLoaded: Bool, isLoadingMore: Bool, cursor: String?,
                                      index: Int, count: Int, threshold: Int) -> Bool {
        isLoaded && !isLoadingMore && cursor != nil && index >= count - threshold
    }

    /// `items` without any whose ID is in `seen` or repeats an earlier one,
    /// in their original order. A post can reappear across pages if the feed
    /// changed between requests, and the feed's views need unique IDs.
    public static func unique<Item>(_ items: [Item], excluding seen: Set<String>, id: (Item) -> String) -> [Item] {
        var seen = seen
        return items.filter { seen.insert(id($0)).inserted }
    }
}

/// Collects one fetch of a feed: a page, and more after it while none of
/// what came back can be shown. The AppView drops posts it cannot play yet,
/// so a page can come back empty with a cursor, and the viewer's preferences
/// can hide every post on a page. A few such pages are followed before the
/// feed shows nothing; a page without a cursor is the end.
public struct FeedPageFollower: Sendable {
    /// Pages one fetch may request.
    public static let maxPages = 3

    public private(set) var posts: [VideoPostView] = []
    /// The cursor to request next: where the fetch started, then the last
    /// page's cursor.
    public private(set) var cursor: String?
    public private(set) var pagesLoaded = 0

    public init(after cursor: String?) {
        self.cursor = cursor
    }

    /// Adds a page and says whether to request another: when nothing
    /// collected so far is visible, there is a next page, and fewer than
    /// `maxPages` pages have been requested.
    public mutating func add(_ page: VideoFeedPage, isVisible: (VideoPostView) -> Bool) -> Bool {
        posts += page.feed
        cursor = page.cursor
        pagesLoaded += 1
        let showsSomething = posts.contains(where: isVisible)
        return !showsSomething && cursor != nil && pagesLoaded < Self.maxPages
    }
}
