import XCTest
@testable import OpenReelATProto

/// `FeedPlaybackController` preloads with `preloadAhead = 2`, `keepBehind = 1`.
final class PreloadWindowTests: XCTestCase {
    private func window(_ index: Int, of count: Int) -> [Int] {
        PreloadWindow.indices(around: index, count: count, ahead: 2, behind: 1)
    }

    func testFirstReelPreloadsItselfAndTheNextTwo() {
        XCTAssertEqual(window(0, of: 10), [0, 1, 2])
    }

    func testMiddleReelPreloadsAheadThenOneBehind() {
        // The sixth reel: itself, the seventh and eighth, then the fifth.
        XCTAssertEqual(window(5, of: 10), [5, 6, 7, 4])
    }

    func testLastReelPreloadsItselfAndTheOneBefore() {
        XCTAssertEqual(window(9, of: 10), [9, 8])
        XCTAssertEqual(window(8, of: 10), [8, 9, 7])
    }

    func testNoReelsOrAnInvalidSelectionPreloadsNothing() {
        XCTAssertEqual(window(0, of: 0), [])
        XCTAssertEqual(window(-1, of: 10), [])
        XCTAssertEqual(window(10, of: 10), [])
    }

    func testASingleReelPreloadsOnlyItself() {
        XCTAssertEqual(window(0, of: 1), [0])
    }

    func testFocusedReelAlwaysComesFirst() {
        for count in 1...6 {
            for index in 0..<count {
                let indices = window(index, of: count)
                XCTAssertEqual(indices.first, index)
                XCTAssertEqual(Set(indices).count, indices.count, "no index twice")
                XCTAssertTrue(indices.allSatisfy { (0..<count).contains($0) })
            }
        }
    }
}

final class WatchMeasurementTests: XCTestCase {
    private let reel = "at://did:plc:alice/social.openreel.video.post/3k1"

    func testOneFullLoopPlusTwoSecondsIsTwelveSecondsAndOneRewatch() {
        let watch = WatchMeasurement(id: reel, startSeconds: 0, startLoops: 0)
        let result = watch.finish(atSeconds: 2, loops: 1, durationSeconds: 10)
        XCTAssertEqual(result, .init(watchedMs: 12_000, videoDurationMs: 10_000, rewatchCount: 1))
    }

    func testAWatchStartedMidClipCountsFromWhereItStarted() {
        // Focused at 4 s (e.g. after a scrub), looped once, left at 2 s.
        let watch = WatchMeasurement(id: reel, startSeconds: 4, startLoops: 3)
        let result = watch.finish(atSeconds: 2, loops: 4, durationSeconds: 10)
        XCTAssertEqual(result, .init(watchedMs: 8_000, videoDurationMs: 10_000, rewatchCount: 1))
    }

    func testLoopsBeforeTheWatchStartedAreNotItsRewatches() {
        let watch = WatchMeasurement(id: reel, startSeconds: 1, startLoops: 5)
        XCTAssertEqual(watch.finish(atSeconds: 3, loops: 5, durationSeconds: 10)?.rewatchCount, 0)
    }

    func testSeekingForwardDoesNotCountTheSkippedTime() {
        // The controller finishes the watch when a scrub begins and starts a
        // new one at the scrub's target: watched 0-3 s, jumped to 7 s,
        // watched to 9 s. 5 s watched, not 9.
        let beforeSeek = WatchMeasurement(id: reel, startSeconds: 0, startLoops: 0)
            .finish(atSeconds: 3, loops: 0, durationSeconds: 10)
        let afterSeek = WatchMeasurement(id: reel, startSeconds: 7, startLoops: 0)
            .finish(atSeconds: 9, loops: 0, durationSeconds: 10)
        XCTAssertEqual(beforeSeek?.watchedMs, 3_000)
        XCTAssertEqual(afterSeek?.watchedMs, 2_000)
        XCTAssertEqual((beforeSeek?.watchedMs ?? 0) + (afterSeek?.watchedMs ?? 0), 5_000)
    }

    func testPausedTimeDoesNotCount() {
        // Only playback position is measured: however long the viewer stays
        // paused at 4 s, the position (and so the time watched) is unchanged.
        let watch = WatchMeasurement(id: reel, startSeconds: 1, startLoops: 0)
        XCTAssertEqual(watch.finish(atSeconds: 4, loops: 0, durationSeconds: 10)?.watchedMs, 3_000)
    }

    func testBackgroundTimeDoesNotCount() {
        // Suspending finishes the watch; resuming starts a new one from the
        // current position, so time in the background is in neither.
        let beforeBackground = WatchMeasurement(id: reel, startSeconds: 0, startLoops: 0)
            .finish(atSeconds: 2.5, loops: 0, durationSeconds: 10)
        let afterResume = WatchMeasurement(id: reel, startSeconds: 2.5, startLoops: 0)
            .finish(atSeconds: 2.5, loops: 0, durationSeconds: 10)
        XCTAssertEqual(beforeBackground?.watchedMs, 2_500)
        XCTAssertEqual(afterResume?.watchedMs, 0)
    }

    func testABackwardsPositionNeverReportsNegativeTime() {
        let watch = WatchMeasurement(id: reel, startSeconds: 6, startLoops: 0)
        XCTAssertEqual(watch.finish(atSeconds: 2, loops: 0, durationSeconds: 10)?.watchedMs, 0)
    }

    func testMissingOrZeroDurationProducesNoWatch() {
        let watch = WatchMeasurement(id: reel, startSeconds: 0, startLoops: 0)
        XCTAssertNil(watch.finish(atSeconds: 2, loops: 1, durationSeconds: nil))
        XCTAssertNil(watch.finish(atSeconds: 2, loops: 1, durationSeconds: 0))
        XCTAssertNil(watch.finish(atSeconds: 2, loops: 1, durationSeconds: -1))
    }

    func testDurationPrefersThePostsAndFallsBackToAFiniteItemDuration() {
        XCTAssertEqual(WatchMeasurement.durationSeconds(declaredMs: 10_000, itemSeconds: 12), 10)
        XCTAssertEqual(WatchMeasurement.durationSeconds(declaredMs: nil, itemSeconds: 12.5), 12.5)
        // An item still loading reports an indefinite (NaN) duration.
        XCTAssertNil(WatchMeasurement.durationSeconds(declaredMs: nil, itemSeconds: .nan))
        XCTAssertNil(WatchMeasurement.durationSeconds(declaredMs: nil, itemSeconds: .infinity))
        XCTAssertNil(WatchMeasurement.durationSeconds(declaredMs: nil, itemSeconds: nil))
        // A declared zero is not replaced by the item's, and yields no watch.
        let zero = WatchMeasurement.durationSeconds(declaredMs: 0, itemSeconds: 12)
        XCTAssertEqual(zero, 0)
        XCTAssertNil(WatchMeasurement(id: reel, startSeconds: 0, startLoops: 0).finish(atSeconds: 1, loops: 0, durationSeconds: zero))
    }

    func testMillisecondsAreRounded() {
        let watch = WatchMeasurement(id: reel, startSeconds: 0, startLoops: 0)
        XCTAssertEqual(watch.finish(atSeconds: 1.9996, loops: 0, durationSeconds: 5.0004),
                       .init(watchedMs: 2_000, videoDurationMs: 5_000, rewatchCount: 0))
    }
}

final class WatchSharingPolicyTests: XCTestCase {
    private let subject = StrongRef(uri: "at://did:plc:bob/social.openreel.video.post/3k1", cid: "bafyreipost")
    private let createdAt = Date(timeIntervalSince1970: 1_700_000_000)

    private func record(watchedMs: Int, sharing: Bool = true, signedIn: Bool = true) -> WatchEventRecord? {
        WatchSharingPolicy.record(
            subject: subject, watchedMs: watchedMs, videoDurationMs: 10_000, rewatchCount: 1,
            context: "feed", sharingEnabled: sharing, signedIn: signedIn, createdAt: createdAt
        )
    }

    func testSavesAWatchOfTwoSecondsButNotOneMillisecondLess() {
        XCTAssertEqual(WatchSharingPolicy.minimumWatchMs, 2_000)
        XCTAssertNotNil(record(watchedMs: 2_000))
        XCTAssertNil(record(watchedMs: 1_999))
        XCTAssertNil(record(watchedMs: 0))
    }

    func testSharingOffOrSignedOutSavesNothing() {
        for watchedMs in [1_999, 2_000, 60_000] {
            XCTAssertNil(record(watchedMs: watchedMs, sharing: false), "sharing off, \(watchedMs) ms")
            XCTAssertNil(record(watchedMs: watchedMs, signedIn: false), "signed out, \(watchedMs) ms")
            XCTAssertNil(record(watchedMs: watchedMs, sharing: false, signedIn: false))
        }
    }

    func testSavedWatchCarriesTheVideoDurationAndRewatches() throws {
        let saved = try XCTUnwrap(WatchSharingPolicy.record(
            subject: subject, watchedMs: 12_000, videoDurationMs: 10_000, rewatchCount: 1,
            context: "profile", sharingEnabled: true, signedIn: true, createdAt: createdAt
        ))
        XCTAssertEqual(saved, WatchEventRecord(
            subject: subject, watchDurationMs: 12_000, videoDurationMs: 10_000,
            soundEnabled: true, rewatchCount: 1, context: "profile", createdAt: createdAt
        ))

        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(saved)) as? [String: Any])
        XCTAssertEqual(json["$type"] as? String, WatchEventRecord.collection)
        let ref = try XCTUnwrap(json["subject"] as? [String: Any])
        XCTAssertEqual(ref["uri"] as? String, subject.uri)
        XCTAssertEqual(ref["cid"] as? String, subject.cid)
        XCTAssertEqual(json["watchDurationMs"] as? Int, 12_000)
        XCTAssertEqual(json["videoDurationMs"] as? Int, 10_000)
        XCTAssertEqual(json["rewatchCount"] as? Int, 1)
        XCTAssertEqual(json["soundEnabled"] as? Bool, true)
        XCTAssertEqual(json["context"] as? String, "profile")
        XCTAssertEqual(json["createdAt"] as? String, "2023-11-14T22:13:20.000Z")
    }
}
