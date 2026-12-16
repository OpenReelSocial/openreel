import Foundation
import OpenReelATProto

struct Reel: Identifiable, Hashable {
    /// The post's AT-URI.
    let id: String
    let cid: String
    let authorDID: String
    let authorHandle: String
    let caption: String
    let tags: [String]
    /// HLS multivariant playlist.
    let videoURL: URL
    let posterURL: URL?
    /// Width over height.
    let aspectRatio: Double?
    /// As transcoded if known, else as the author claimed.
    let durationMs: Int?
    /// As the AppView last counted them; `LikeStore` adds the viewer's own
    /// change until the AppView catches up.
    let likeCount: Int
    let commentCount: Int
    let accessibilityLabel: String?
    let source: PostSource
    /// Labelers' labels and the author's own content warnings.
    let moderationCauses: [ModerationCause]
    /// Only on the signed-in account's own posts, from an AppView that screens.
    let moderationState: ModerationState?

    init(post: VideoPostView) {
        id = post.uri
        cid = post.cid
        authorDID = post.author.did
        authorHandle = post.author.handle.map { "@\($0)" } ?? post.author.did
        caption = post.record?.caption ?? ""
        tags = post.record?.tags ?? []
        videoURL = post.playlist
        posterURL = post.thumbnail
        aspectRatio = post.aspectRatio?.value
        durationMs = post.durationMs ?? post.record?.durationMs
        likeCount = post.likeCount ?? 0
        commentCount = post.commentCount ?? 0
        accessibilityLabel = post.record?.alt
        source = post.source
        moderationState = post.moderationState
        moderationCauses = ModerationPolicy.causes(
            labels: post.labels,
            selfLabels: post.record?.selfLabels ?? [],
            postURI: post.uri,
            authorDID: post.author.did
        )
    }

    var strongRef: StrongRef { StrongRef(uri: id, cid: cid) }

    /// Portrait clips fill the screen; landscape and square ones are
    /// letterboxed rather than cropped to a sliver.
    var fillsScreen: Bool {
        guard let aspectRatio else { return true }
        return aspectRatio < 0.8
    }
}
