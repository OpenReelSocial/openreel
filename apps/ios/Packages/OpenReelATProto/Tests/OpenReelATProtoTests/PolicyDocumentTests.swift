import XCTest
@testable import OpenReelATProto

final class PolicyDocumentTests: XCTestCase {
    func testSplitsHeadingsParagraphsAndBullets() {
        let document = PolicyDocument(markdown: """
        # Title

        **Draft.** First paragraph
        wraps onto a second line.

        ## Section

        - one item
          that continues
        - two [link](../x.md)

        ### Sub
        Last.
        """)

        XCTAssertEqual(document.blocks, [
            .heading(level: 1, text: "Title"),
            .paragraph("**Draft.** First paragraph wraps onto a second line."),
            .heading(level: 2, text: "Section"),
            .bullet("one item that continues"),
            .bullet("two [link](../x.md)"),
            .heading(level: 3, text: "Sub"),
            .paragraph("Last."),
        ])
    }

    func testDropsReviewerComments() {
        let document = PolicyDocument(markdown: """
        Before <!-- inline note --> after.

        <!--
        Reviewer notes
        - not a bullet
        -->

        Kept <!-- opens
        and closes --> here.
        """)

        XCTAssertEqual(document.blocks, [
            .paragraph("Before  after."),
            .paragraph("Kept here."),
        ])
    }

    func testHashWithoutSpaceIsText() {
        XCTAssertEqual(PolicyDocument(markdown: "#hashtag").blocks, [.paragraph("#hashtag")])
    }

    /// The real policies, when the package is tested inside the repository.
    func testBundledPoliciesParseWithoutLeftoverMarkup() throws {
        let docs = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .appending(path: "../../../../../../docs/policies")
            .standardized
        for name in ["privacy.md", "moderation-policy.md"] {
            let url = docs.appending(path: name)
            guard let markdown = try? String(contentsOf: url, encoding: .utf8) else {
                throw XCTSkip("docs/policies is not next to this package")
            }
            let blocks = PolicyDocument(markdown: markdown).blocks
            guard case .heading(1, _) = blocks.first else { return XCTFail("\(name) starts without a title") }
            // The moderation policy is still a draft for review and says so.
            if name == "moderation-policy.md" {
                XCTAssertTrue(blocks.contains { if case .paragraph(let text) = $0 { text.contains("DRAFT") } else { false } })
            }
            // Nothing the app shows is left as a [fill-in-the-blank]; links are fine.
            if name == "privacy.md" {
                for block in blocks {
                    let text: String
                    switch block {
                    case let .heading(_, t), let .paragraph(t), let .bullet(t): text = t
                    }
                    let withoutLinks = text.replacingOccurrences(
                        of: #"\[[^\]]*\]\([^)]*\)"#, with: "", options: .regularExpression)
                    XCTAssertFalse(withoutLinks.contains("["), text)
                }
            }
            for block in blocks {
                switch block {
                case let .heading(_, text), let .paragraph(text), let .bullet(text):
                    XCTAssertFalse(text.contains("<!--") || text.contains("-->"), "\(name): \(text)")
                    XCTAssertFalse(text.hasPrefix("|"), "\(name) has a table, which the app can't show: \(text)")
                    XCTAssertFalse(text.contains("Reviewer notes"), name)
                }
            }
        }
    }
}
