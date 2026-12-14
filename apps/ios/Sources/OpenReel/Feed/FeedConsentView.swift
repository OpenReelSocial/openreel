import OpenReelATProto
import SwiftUI

/// The confirmation sheet shown before a personalized feed is first used
/// (project plan 5.6.1; ADR-0014). It says which of the viewer's records the
/// feed reads, that those records are already public, and that agreeing only
/// lets this feed know who is asking. The answer is remembered per feed and
/// can be withdrawn in My feeds.
struct FeedConsentView: View {
    let feed: FeedGeneratorView
    var onAllow: () -> Void
    var onDecline: () -> Void

    @AppStorage(WatchEventRecorder.sharingKey) private var sharesWatchHistory = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                header
                readsSection
                factsSection
            }
            .padding(.horizontal, 24)
            .padding(.top, 32)
            .padding(.bottom, 16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .safeAreaInset(edge: .bottom) { buttons }
        .background(MonoTheme.background)
        .foregroundStyle(MonoTheme.primary)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Use \(feed.displayName)?")
                .font(.title2.weight(.bold))
            Text(FeedDisclosure.criteriaName(feed.rankingCriteria))
                .font(.subheadline)
                .foregroundStyle(MonoTheme.secondary)
            if let description = feed.description {
                Text(description)
                    .font(.subheadline)
                    .foregroundStyle(MonoTheme.secondary)
                    .padding(.top, 4)
            }
        }
    }

    private var readsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("To rank videos for you, this feed reads")
                .font(.headline)
            ForEach(records, id: \.self) { nsid in
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Image(systemName: FeedDisclosure.recordSymbol(nsid))
                        .frame(width: 20)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(FeedDisclosure.recordName(nsid))
                            .font(.body.weight(.semibold))
                        if let note = note(for: nsid) {
                            Text(note)
                                .font(.footnote)
                                .foregroundStyle(MonoTheme.secondary)
                        }
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private var factsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            fact("These records are already public in your account. Agreeing doesn't publish anything new.")
            fact("When you open this feed, OpenReel tells \(host) who you are, so it can rank your records. The generator keeps nothing about you between requests.")
            fact("Anyone can read public records without asking. This only decides whether this feed uses them for you.")
            fact("You can stop at any time in My feeds.")
        }
        .font(.subheadline)
        .foregroundStyle(MonoTheme.secondary)
    }

    private func fact(_ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("·")
            Text(text)
        }
    }

    private var buttons: some View {
        VStack(spacing: 8) {
            Button(action: onAllow) {
                Text("Use this feed")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(MonoTheme.onAccent)
                    .frame(maxWidth: .infinity, minHeight: 50)
                    .background(MonoTheme.accent, in: .rect(cornerRadius: 12))
            }
            Button(action: onDecline) {
                Text("Not now")
                    .font(.body)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 8)
        .background(MonoTheme.background)
    }

    /// What the feed declared, or the usual engagement records for a
    /// personalized feed whose generator did not say.
    private var records: [String] {
        let declared = feed.consentRecords
        return declared.isEmpty ? [ViewerRecordCollection.like, ViewerRecordCollection.watchEvent] : declared
    }

    private func note(for nsid: String) -> String? {
        switch nsid {
        case ViewerRecordCollection.like:
            return "Every video you've liked."
        case ViewerRecordCollection.watchEvent:
            return sharesWatchHistory
                ? "Watches you've shared. Share Watch History is on."
                : "Share Watch History is off, so you have none and this feed uses your likes alone. Turn it on in Profile > Engagement."
        default:
            return nil
        }
    }

    /// The generator's host, from the feed URI.
    private var host: String {
        guard let authority = feed.authority else { return "its feed generator" }
        return authority.hasPrefix("did:web:") ? String(authority.dropFirst("did:web:".count)) : authority
    }
}

#Preview {
    FeedConsentView(
        feed: FeedGeneratorView(
            uri: "at://openreel.social/social.openreel.feed.generator/for-you",
            displayName: "For you",
            description: "Half tag and creator matches, half what similar viewers liked.",
            rankingCriteria: "hybrid",
            did: "did:web:openreel.social",
            viewerRecords: [ViewerRecordCollection.like, ViewerRecordCollection.watchEvent]
        ),
        onAllow: {},
        onDecline: {}
    )
    .preferredColorScheme(.dark)
}
