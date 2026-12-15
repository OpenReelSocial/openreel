import OpenReelATProto
import SwiftUI

/// The policies bundled with the app from `docs/policies/` (see
/// `project.yml`), so they read offline and match the repository's copy.
enum Policy: String, CaseIterable, Identifiable {
    case privacy
    case moderation

    var id: Self { self }

    var title: String {
        switch self {
        case .privacy: "Privacy notice"
        case .moderation: "Moderation policy"
        }
    }

    var systemImage: String {
        switch self {
        case .privacy: "lock"
        case .moderation: "checkmark.shield"
        }
    }

    private var resourceName: String {
        switch self {
        case .privacy: "privacy"
        case .moderation: "moderation-policy"
        }
    }

    /// The parsed document, or `nil` if this build doesn't bundle it.
    func load(bundle: Bundle = .main) -> PolicyDocument? {
        guard let url = bundle.url(forResource: resourceName, withExtension: "md"),
              let markdown = try? String(contentsOf: url, encoding: .utf8)
        else { return nil }
        return PolicyDocument(markdown: markdown)
    }
}

/// Shows one bundled policy as plain text: headings, paragraphs, and bullets.
struct PolicyView: View {
    let policy: Policy

    @State private var document: PolicyDocument?
    @State private var isMissing = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let document {
                    ForEach(Array(document.blocks.enumerated()), id: \.offset) { _, block in
                        view(for: block)
                    }
                } else if isMissing {
                    Text("This version of OpenReel doesn't include the \(policy.title.lowercased()). Ask your server operator for a copy.")
                        .foregroundStyle(MonoTheme.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 24)
            .padding(.vertical, 12)
        }
        .background(MonoTheme.background)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            document = policy.load()
            isMissing = document == nil
        }
    }

    @ViewBuilder
    private func view(for block: PolicyDocument.Block) -> some View {
        switch block {
        case let .heading(level, text):
            Text(Self.inline(text))
                .font(level == 1 ? .system(size: 32, weight: .heavy) : level == 2 ? .system(size: 20, weight: .bold) : .system(size: 17, weight: .semibold))
                .foregroundStyle(MonoTheme.primary)
                .padding(.top, level == 1 ? 0 : 18)
                .accessibilityAddTraits(.isHeader)
        case let .paragraph(text):
            Text(Self.inline(text))
                .font(.system(size: 16))
                .lineSpacing(3)
                .foregroundStyle(Color.white.opacity(0.82))
        case let .bullet(text):
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Circle()
                    .fill(MonoTheme.secondary)
                    .frame(width: 5, height: 5)
                    .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 5 }
                    .accessibilityHidden(true)
                Text(Self.inline(text))
                    .lineSpacing(3)
            }
            .font(.system(size: 16))
            .foregroundStyle(Color.white.opacity(0.82))
        }
    }

    /// Bold, italics, and code from the Markdown. Links to other repository
    /// files mean nothing in the app, so only web links stay tappable.
    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var attributed = try? AttributedString(markdown: text, options: options) else {
            return AttributedString(text)
        }
        for run in attributed.runs {
            if let link = run.link, link.scheme != "https" {
                attributed[run.range].link = nil
            }
        }
        return attributed
    }
}

#Preview {
    NavigationStack {
        PolicyView(policy: .privacy)
    }
    .preferredColorScheme(.dark)
}
