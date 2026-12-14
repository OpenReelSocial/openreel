import Foundation

/// A policy document (`docs/policies/*.md`, bundled with the app) split into
/// the blocks the app renders: headings, paragraphs, and bullet items.
///
/// Only the Markdown the policies use is understood. Inline formatting
/// (bold, code, links) is left in each block's text for the app to render.
/// HTML comments, which hold notes for reviewers, are dropped.
public struct PolicyDocument: Equatable, Sendable {
    public enum Block: Equatable, Sendable {
        /// `#` is level 1, `##` level 2, and so on.
        case heading(level: Int, text: String)
        case paragraph(String)
        case bullet(String)
    }

    public let blocks: [Block]

    public init(markdown: String) {
        var blocks: [Block] = []
        var pending: [String] = []
        var pendingIsBullet = false
        var inComment = false

        func flush() {
            guard !pending.isEmpty else { return }
            let text = pending.joined(separator: " ")
            blocks.append(pendingIsBullet ? .bullet(text) : .paragraph(text))
            pending = []
            pendingIsBullet = false
        }

        for rawLine in markdown.components(separatedBy: .newlines) {
            var line = rawLine
            if inComment {
                guard let end = line.range(of: "-->") else { continue }
                inComment = false
                line = String(line[end.upperBound...])
            }
            // Drop comments that open on this line, closed or not.
            while let start = line.range(of: "<!--") {
                if let end = line.range(of: "-->", range: start.upperBound..<line.endIndex) {
                    line.removeSubrange(start.lowerBound..<end.upperBound)
                } else {
                    line = String(line[..<start.lowerBound])
                    inComment = true
                }
            }

            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                // A comment-only line does not end a paragraph.
                if rawLine.trimmingCharacters(in: .whitespaces).isEmpty { flush() }
                continue
            }
            if let heading = Self.heading(trimmed) {
                flush()
                blocks.append(heading)
            } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                flush()
                pending = [String(trimmed.dropFirst(2))]
                pendingIsBullet = true
            } else {
                // A paragraph line, or the continuation of a bullet.
                pending.append(trimmed)
            }
        }
        flush()
        self.blocks = blocks
    }

    private static func heading(_ line: String) -> Block? {
        let hashes = line.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return .heading(level: hashes, text: line.dropFirst(hashes + 1).trimmingCharacters(in: .whitespaces))
    }
}
