import SwiftUI

/// The plain-language notice that what you do on OpenReel is public (project
/// plan §3.3.5), shown where it matters: before signing in, before the first
/// post, and in Account > Your Data.
enum PublicDataNotice {
    /// Before signing in or creating an account.
    static let signIn = "Your videos, comments, likes, and follows are public records on the AT Protocol network. Any app, relay, or service can read and copy them, not just OpenReel. Your account's identity (its DID) belongs to you, and OpenReel can't revoke it."

    static let firstPostTitle = "Posts Are Public"
    /// Once, before the first post.
    static let firstPost = "This video, its caption and tags, and the original file you upload will be public. Any AT Protocol app or service can show, download, and keep them, and \"Unlisted\" only keeps a post out of OpenReel's discovery feeds. Deleting a post later removes it from OpenReel, but not from copies others already made."

    /// `UserDefaults` key: the first-post notice was acknowledged on this device.
    static let firstPostAcknowledgedKey = "legal.publicDataNotice.firstPostAcknowledged"
}

/// Links to the bundled privacy notice and moderation policy, for a `List`
/// or `Form` inside a `NavigationStack`.
struct PolicyLinks: View {
    var body: some View {
        ForEach(Policy.allCases) { policy in
            NavigationLink {
                PolicyView(policy: policy)
            } label: {
                Label(policy.title, systemImage: policy.systemImage)
            }
        }
    }
}
