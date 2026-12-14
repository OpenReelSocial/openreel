import Foundation

/// Which reels around the focused one keep a loaded player (project plan
/// §5.7.5). The app's `FeedPlaybackController` owns the players; this only
/// decides the indices, so the choice can be tested without AVFoundation.
public enum PreloadWindow {
    /// Indices to keep loaded around `index` in a list of `count` reels, in
    /// load-priority order: the focused reel, then up to `ahead` reels after
    /// it, then up to `behind` reels before it, nearest first. Empty when
    /// `index` is not a valid position.
    public static func indices(around index: Int, count: Int, ahead: Int, behind: Int) -> [Int] {
        guard count > 0, (0..<count).contains(index) else { return [] }
        let after = (index + 1)..<min(count, index + 1 + max(0, ahead))
        let before = max(0, index - max(0, behind))..<index
        return [index] + Array(after) + before.reversed()
    }
}
