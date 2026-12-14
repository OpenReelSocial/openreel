import XCTest
@testable import OpenReelATProto

private func feed(_ id: String, criteria: String, records: [String] = []) -> FeedGeneratorView {
    FeedGeneratorView(
        uri: "at://openreel.social/social.openreel.feed.generator/\(id)",
        displayName: id.capitalized,
        rankingCriteria: criteria,
        did: "did:web:openreel.social",
        viewerRecords: records
    )
}

private let engagement = [ViewerRecordCollection.like, ViewerRecordCollection.watchEvent]

final class FeedConsentsTests: XCTestCase {
    private let latest = feed("recent", criteria: "chronological")
    private let following = feed("following", criteria: "social", records: [ViewerRecordCollection.follow])
    private let forYou = feed("for-you", criteria: "hybrid", records: engagement)

    func testFeedsThatReadNothingOrOnlyFollowsNeedNoConsent() {
        XCTAssertFalse(latest.needsConsent)
        XCTAssertFalse(following.needsConsent)
        XCTAssertEqual(following.consentRecords, [])
        XCTAssertTrue(FeedConsents().allows(latest))
        XCTAssertTrue(FeedConsents().allows(following))
    }

    func testAFeedThatReadsEngagementNeedsConsent() {
        let social = feed("liked-by-follows", criteria: "social", records: [ViewerRecordCollection.like])
        XCTAssertTrue(forYou.needsConsent)
        XCTAssertTrue(social.needsConsent)
        XCTAssertEqual(forYou.consentRecords, engagement)
    }

    func testAPersonalizedFamilyNeedsConsentEvenWithoutDeclaredRecords() {
        let undeclared = feed("mystery", criteria: "collaborative")
        XCTAssertTrue(undeclared.needsConsent)

        var consents = FeedConsents()
        XCTAssertFalse(consents.allows(undeclared))
        consents.grant(undeclared)
        XCTAssertTrue(consents.allows(undeclared))
    }

    func testGrantingAllowsUntilRevoked() {
        var consents = FeedConsents()
        XCTAssertFalse(consents.allows(forYou))
        XCTAssertFalse(consents.hasAgreed(to: forYou.uri))

        consents.grant(forYou)
        XCTAssertTrue(consents.allows(forYou))
        XCTAssertTrue(consents.hasAgreed(to: forYou.uri))

        consents.revoke(forYou.uri)
        XCTAssertFalse(consents.allows(forYou))
        XCTAssertFalse(consents.hasAgreed(to: forYou.uri))
    }

    func testConsentIsPerFeed() {
        var consents = FeedConsents()
        consents.grant(forYou)
        XCTAssertFalse(consents.allows(feed("similar", criteria: "collaborative", records: engagement)))
    }

    func testAFeedThatStartsReadingMoreAsksAgain() {
        var consents = FeedConsents()
        let likesOnly = feed("for-you", criteria: "hybrid", records: [ViewerRecordCollection.like])
        consents.grant(likesOnly)

        XCTAssertFalse(consents.allows(forYou))
        XCTAssertTrue(consents.hasAgreed(to: forYou.uri))
        // Reading less than agreed to is fine.
        consents.grant(forYou)
        XCTAssertTrue(consents.allows(likesOnly))
    }

    func testRoundTripsThroughJSON() throws {
        var consents = FeedConsents()
        consents.grant(forYou)
        let decoded = try JSONDecoder().decode(FeedConsents.self, from: JSONEncoder().encode(consents))
        XCTAssertEqual(decoded, consents)
        XCTAssertTrue(decoded.allows(forYou))
    }
}

final class FeedGeneratorViewerRecordsTests: XCTestCase {
    private func decode(_ json: String) throws -> FeedGeneratorView {
        try JSONDecoder().decode(FeedGeneratorView.self, from: Data(json.utf8))
    }

    func testDecodesAndReencodesViewerRecords() throws {
        let view = try decode("""
        {"uri": "at://openreel.social/social.openreel.feed.generator/for-you", "displayName": "For you",
         "rankingCriteria": "hybrid", "did": "did:web:openreel.social",
         "viewerRecords": ["social.openreel.engagement.like", "social.openreel.engagement.watchEvent"]}
        """)
        XCTAssertEqual(view.viewerRecords, engagement)

        let again = try JSONDecoder().decode(FeedGeneratorView.self, from: JSONEncoder().encode(view))
        XCTAssertEqual(again, view)
    }

    func testMissingOrMalformedViewerRecordsReadAsNone() throws {
        let missing = try decode("""
        {"uri": "at://openreel.social/social.openreel.feed.generator/recent", "displayName": "Latest",
         "rankingCriteria": "chronological"}
        """)
        XCTAssertEqual(missing.viewerRecords, [])

        let malformed = try decode("""
        {"uri": "at://openreel.social/social.openreel.feed.generator/mix", "displayName": "Mix",
         "rankingCriteria": "hybrid", "viewerRecords": "everything"}
        """)
        XCTAssertEqual(malformed.viewerRecords, [])
        // Its family still makes the app ask first.
        XCTAssertTrue(malformed.needsConsent)
    }
}
