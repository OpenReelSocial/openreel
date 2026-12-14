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
        case .privacy: "Privacy Notice"
        case .moderation: "Moderation Policy"
        }
    }

    var systemImage: String {
        switch self {
        case .privacy: "hand.raised.fill"
        case .moderation: "shield"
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
            VStack(alignment: .leading, spacing: 12) {
                if let document {
                    ForEach(Array(document.blocks.enumerated()), id: \.offset) { _, block in
                        view(for: block)
                    }
                } else if isMissing {
                    Text("This build doesn't include the \(policy.title.lowercased()). Ask the operator of this server for a copy.")
                        .foregroundStyle(MonoTheme.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(20)
        }
        .background(MonoTheme.background)
        .navigationTitle(policy.title)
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
                .font(level == 1 ? .title2.bold() : level == 2 ? .headline : .subheadline.bold())
                .foregroundStyle(MonoTheme.primary)
                .padding(.top, level == 1 ? 0 : 8)
                .accessibilityAddTraits(.isHeader)
        case let .paragraph(text):
            Text(Self.inline(text))
                .font(.subheadline)
                .foregroundStyle(MonoTheme.primary)
        case let .bullet(text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("•")
                    .accessibilityHidden(true)
                Text(Self.inline(text))
            }
            .font(.subheadline)
            .foregroundStyle(MonoTheme.primary)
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
