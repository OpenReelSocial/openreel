import XCTest
@testable import OpenReelATProto

/// Boundary cases for the `social.openreel.video.post` limits and the types
/// the media pipeline transcodes. Network-free, so they also run where
/// `VideoPostTests` cannot.
final class VideoPostLimitsTests: XCTestCase {
    // MARK: - Supported files

    func testAcceptsEachContainerThePipelineReads() {
        // MP4, M4V, MOV, MKV (both spellings), WebM.
        for type in ["video/mp4", "video/x-m4v", "video/quicktime", "video/x-matroska", "video/matroska", "video/webm"] {
            XCTAssertTrue(TranscodableVideo.accepts(mimeType: type), type)
            XCTAssertNoThrow(try VideoPostLimits.validateVideo(size: 1, mimeType: type), type)
        }
    }

    func testRejectsAVI3GPPAndMPEGAndAudioOnlyTypes() {
        for type in ["video/x-msvideo", "video/avi", "video/3gpp", "video/3gpp2", "video/mpeg"] {
            XCTAssertThrowsError(try TranscodableVideo.validate(mimeType: type), type) {
                XCTAssertEqual($0 as? VideoPostError, .unsupportedType(type))
            }
        }
        // Audio files fail the Lexicon's `video/*` before the pipeline check.
        for type in ["audio/mp4", "audio/mpeg", "audio/x-m4a", "audio/webm"] {
            XCTAssertThrowsError(try VideoPostLimits.validateVideo(size: 10, mimeType: type), type) {
                XCTAssertEqual($0 as? VideoPostError, .unsupportedType(type))
            }
            XCTAssertFalse(TranscodableVideo.accepts(mimeType: type), type)
        }
    }

    // MARK: - Size and duration

    func testSizeLimitBoundaries() {
        XCTAssertNoThrow(try VideoPostLimits.validateVideo(size: 99_999_999, mimeType: "video/mp4"))
        XCTAssertNoThrow(try VideoPostLimits.validateVideo(size: 100_000_000, mimeType: "video/mp4"))
        XCTAssertThrowsError(try VideoPostLimits.validateVideo(size: 100_000_001, mimeType: "video/mp4")) {
            XCTAssertEqual($0 as? VideoPostError, .tooLarge(bytes: 100_000_001, limit: 100_000_000))
        }
        XCTAssertThrowsError(try VideoPostLimits.validateVideo(size: 0, mimeType: "video/mp4")) {
            XCTAssertEqual($0 as? VideoPostError, .empty)
        }
    }

    func testDurationMustBePositive() {
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 1, caption: nil, tags: []))
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 180_000, caption: nil, tags: []))
        for duration in [0, -1] {
            XCTAssertThrowsError(try VideoPostLimits.validateDetails(durationMs: duration, caption: nil, tags: [])) {
                XCTAssertEqual($0 as? VideoPostError, .invalidDuration)
            }
        }
    }

    // MARK: - Caption and tags

    func testCaptionBoundaries() {
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 1, caption: nil, tags: []))
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 1, caption: String(repeating: "a", count: 299), tags: []))
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 1, caption: String(repeating: "a", count: 300), tags: []))
        XCTAssertThrowsError(try VideoPostLimits.validateDetails(durationMs: 1, caption: String(repeating: "a", count: 301), tags: [])) {
            XCTAssertEqual($0 as? VideoPostError, .captionTooLong(limit: 300))
        }
    }

    func testCaptionsAreCountedInGraphemesWithAByteCeiling() {
        // 300 family emoji are 300 graphemes but 5,400 UTF-8 bytes, over maxLength (3,000).
        let family = String(repeating: "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}", count: 300)
        XCTAssertEqual(family.count, 300)
        XCTAssertThrowsError(try VideoPostLimits.validateDetails(durationMs: 1, caption: family, tags: [])) {
            XCTAssertEqual($0 as? VideoPostError, .captionTooLong(limit: 300))
        }
    }

    func testTagBoundaries() {
        let eight = (0..<8).map { "tag\($0)" }
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 1, caption: nil, tags: eight))
        XCTAssertThrowsError(try VideoPostLimits.validateDetails(durationMs: 1, caption: nil, tags: eight + ["tag8"])) {
            XCTAssertEqual($0 as? VideoPostError, .tooManyTags(limit: 8))
        }

        let sixtyFour = String(repeating: "x", count: 64)
        XCTAssertNoThrow(try VideoPostLimits.validateDetails(durationMs: 1, caption: nil, tags: [sixtyFour]))
        let sixtyFive = String(repeating: "x", count: 65)
        XCTAssertThrowsError(try VideoPostLimits.validateDetails(durationMs: 1, caption: nil, tags: ["ok", sixtyFive])) {
            XCTAssertEqual($0 as? VideoPostError, .tagTooLong(sixtyFive, limit: 64))
        }
    }

    func testTypedHashtagsAreSplitStrippedAndDeduplicated() {
        XCTAssertEqual(VideoPostLimits.tags(from: "#cats #dogs"), ["cats", "dogs"])
        XCTAssertEqual(VideoPostLimits.tags(from: "cats,dogs,,#birds"), ["cats", "dogs", "birds"])
        // Case-insensitive duplicates keep the first spelling.
        XCTAssertEqual(VideoPostLimits.tags(from: "#Cats #cats CATS"), ["Cats"])
        XCTAssertEqual(VideoPostLimits.tags(from: "\t#sky\n\n#sea "), ["sky", "sea"])
        XCTAssertEqual(VideoPostLimits.tags(from: ""), [])
        XCTAssertEqual(VideoPostLimits.tags(from: "# ## ,"), [])
    }

    // MARK: - Nothing is sent for a rejected video

    func testEmptyOrOverlongPostIsRejectedBeforeAnyRequest() async throws {
        let transport = StubTransport()
        let manager = ATProtoSessionManager(
            client: Fixtures.client,
            identity: IdentityResolverConfiguration(plcDirectoryURL: Fixtures.plc, handleResolverURL: Fixtures.pds),
            store: InMemorySessionStore(session: Fixtures.session(expiresAt: Date().addingTimeInterval(600))),
            transport: transport,
            keyFactory: FakeDPoPKeyFactory()
        )
        try await manager.restore()

        do {
            _ = try await manager.postVideo(Data(), mimeType: "video/mp4", durationMs: 1_000, aspectRatio: nil)
            XCTFail("expected empty")
        } catch {
            XCTAssertEqual(error as? VideoPostError, .empty)
        }
        do {
            _ = try await manager.postVideo(Data([1]), mimeType: "video/mp4", durationMs: 0, aspectRatio: nil)
            XCTFail("expected invalidDuration")
        } catch {
            XCTAssertEqual(error as? VideoPostError, .invalidDuration)
        }
        do {
            _ = try await manager.postVideo(Data([1]), mimeType: "video/mp4", durationMs: 1_000, aspectRatio: nil,
                                            tags: (0..<9).map { "t\($0)" })
            XCTFail("expected tooManyTags")
        } catch {
            XCTAssertEqual(error as? VideoPostError, .tooManyTags(limit: 8))
        }
        XCTAssertTrue(transport.requests.isEmpty)
    }
}
