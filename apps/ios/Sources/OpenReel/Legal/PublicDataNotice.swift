import SwiftUI

enum PublicDataNotice {
    static let signIn = "Your videos, captions, comments, likes, follows, and handle are public records on your server. Any AT Protocol app can read and copy them. Your identity belongs to you. OpenReel can't revoke it."

    static let firstPostTitle = "Your video will be public"
    static let firstPost = "Your original video file, caption, and tags will be public. Any AT Protocol app or service can display them and keep downloaded copies. Unlisted only hides your video from OpenReel's discovery feeds. Deleting the post removes it from OpenReel. Others may still have copies."

    static let firstPostAcknowledgedKey = "legal.publicDataNotice.firstPostAcknowledged"
}

/// For a `List` or `Form` inside a `NavigationStack`.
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
