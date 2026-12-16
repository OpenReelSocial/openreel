import OpenReelATProto
import SwiftUI

/// Shown before a personalized feed is first used (ADR-0014).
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
            ForEach(FeedDisclosure.consentRecords(feed), id: \.self) { nsid in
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

    private func note(for nsid: String) -> String? {
        switch nsid {
        case ViewerRecordCollection.like:
            return "Every video you've liked."
        case ViewerRecordCollection.watchEvent:
            return sharesWatchHistory
                ? "Watches you've shared. Share watch history is on."
                : "Share watch history is off, so you have none and this feed uses your likes alone. Turn it on in Profile > Account."
        default:
            return nil
        }
    }

    private var host: String {
        FeedDisclosure.host(feed) ?? "its feed generator"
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
