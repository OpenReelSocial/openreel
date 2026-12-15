import SwiftUI

/// The plain-language notice that what you do on OpenReel is public (project
/// plan §3.3.5), shown where it matters: before signing in, before the first
/// post, and in Account > Your data.
enum PublicDataNotice {
    /// Before signing in or creating an account.
    static let signIn = "Your videos, captions, comments, likes, follows, and handle are public records on your server. Any AT Protocol app can read and copy them. Your identity belongs to you. OpenReel can't revoke it."

    static let firstPostTitle = "Your video will be public"
    /// Once, before the first post.
    static let firstPost = "Your original video file, caption, and tags will be public. Any AT Protocol app or service can display them and keep downloaded copies. Unlisted only hides your video from OpenReel's discovery feeds. Deleting the post removes it from OpenReel. Others may still have copies."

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
                MonoRowLabel(title: policy.title, systemImage: policy.systemImage)
            }
        }
    }
}
