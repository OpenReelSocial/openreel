import Foundation

/// One continuous watch of a reel in progress: where playback was when it
/// started and how many times the reel had looped by then.
///
/// The app's `FeedPlaybackController` starts one when a reel is focused or
/// playback resumes, and finishes it when the viewer swipes away, scrubs, or
/// playback is suspended (backgrounded, covered). The time watched is loops
/// times the clip length plus the change in playback position, never
/// wall-clock time, so buffering and taps to pause add nothing. A scrub
/// finishes the watch and starts a new one at the scrub's target, so the
/// skipped stretch is not counted either.
public struct WatchMeasurement: Sendable, Equatable {
    /// The reel being watched (its post URI).
    public let id: String
    public let startSeconds: Double
    public let startLoops: Int

    public init(id: String, startSeconds: Double, startLoops: Int) {
        self.id = id
        self.startSeconds = startSeconds
        self.startLoops = startLoops
    }

    /// A finished watch, ready to report.
    public struct Result: Sendable, Equatable {
        /// Playback during the watch, loops included.
        public let watchedMs: Int
        public let videoDurationMs: Int
        /// Times the reel looped during the watch.
        public let rewatchCount: Int

        public init(watchedMs: Int, videoDurationMs: Int, rewatchCount: Int) {
            self.watchedMs = watchedMs
            self.videoDurationMs = videoDurationMs
            self.rewatchCount = rewatchCount
        }
    }

    /// The clip's length in seconds: the post's declared duration when it
    /// has one, otherwise the player item's when that is finite. `nil` when
    /// neither is known.
    public static func durationSeconds(declaredMs: Int?, itemSeconds: Double?) -> Double? {
        declaredMs.map { Double($0) / 1000 } ?? itemSeconds.flatMap { $0.isFinite ? $0 : nil }
    }

    /// The watch, ending at `seconds` into the clip after `loops` loops in
    /// total. `nil` when the clip's length is unknown or not positive, since
    /// a watch event needs it.
    public func finish(atSeconds seconds: Double, loops: Int, durationSeconds: Double?) -> Result? {
        guard let durationSeconds, durationSeconds > 0 else { return nil }
        let looped = loops - startLoops
        let watched = Double(looped) * durationSeconds + seconds - startSeconds
        return Result(
            watchedMs: Int((max(0, watched) * 1000).rounded()),
            videoDurationMs: Int((durationSeconds * 1000).rounded()),
            rewatchCount: max(0, looped)
        )
    }
}
