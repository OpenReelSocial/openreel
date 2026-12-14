import Foundation

/// Where OpenReel shows a post: the record's `visibility`. This is not
/// privacy. Every repository record, and the video it points at, is publicly
/// readable either way; visibility only says whether feeds may show the post.
public enum PostVisibility: String, Sendable, CaseIterable, Identifiable {
    /// In feeds and on the author's profile. Written by leaving the field out,
    /// which readers treat as public.
    case `public`
    /// On the author's profile and by link, never in feeds.
    case unlisted

    public var id: Self { self }
}

/// A `social.openreel.video.post` record to write. Reading posts back goes
/// through the AppView's `VideoPostRecord` instead.
public struct NewVideoPostRecord: Encodable, Sendable, Equatable {
    public static let collection = "social.openreel.video.post"

    public let video: BlobRef
    public let durationMs: Int
    public let aspectRatio: VideoAspectRatio?
    public let caption: String?
    public let tags: [String]?
    /// Content warnings the author puts on the post, written as
    /// `com.atproto.label.defs#selfLabels`.
    public let selfLabels: [String]
    public let visibility: PostVisibility
    public let createdAt: Date

    public init(video: BlobRef, durationMs: Int, aspectRatio: VideoAspectRatio? = nil,
                caption: String? = nil, tags: [String]? = nil, selfLabels: [String] = [],
                visibility: PostVisibility = .public, createdAt: Date = Date()) {
        self.video = video
        self.durationMs = durationMs
        self.aspectRatio = aspectRatio
        self.caption = caption
        self.tags = tags
        self.selfLabels = selfLabels
        self.visibility = visibility
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case type = "$type"
        case video, durationMs, aspectRatio, caption, tags, labels, visibility, createdAt
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(Self.collection, forKey: .type)
        try container.encode(video, forKey: .video)
        try container.encode(durationMs, forKey: .durationMs)
        try container.encodeIfPresent(aspectRatio, forKey: .aspectRatio)
        try container.encodeIfPresent(caption, forKey: .caption)
        if let tags, !tags.isEmpty {
            try container.encode(tags, forKey: .tags)
        }
        if !selfLabels.isEmpty {
            try container.encode(SelfLabels(values: selfLabels), forKey: .labels)
        }
        // Absent means public, so a public post's record is the same as before
        // the field existed.
        if visibility != .public {
            try container.encode(visibility.rawValue, forKey: .visibility)
        }
        try container.encode(WatchEventRecord.datetime(createdAt), forKey: .createdAt)
    }
}

/// Why a video or its post details break the Lexicon's limits. Checked
/// before uploading, so nothing is sent that the PDS would reject.
public enum VideoPostError: Error, Equatable, Sendable {
    case empty
    case tooLarge(bytes: Int, limit: Int)
    case unsupportedType(String)
    case invalidDuration
    case captionTooLong(limit: Int)
    case tooManyTags(limit: Int)
    case tagTooLong(String, limit: Int)
    case tooManySelfLabels(limit: Int)
}

/// The `social.openreel.video.post` Lexicon's limits.
public enum VideoPostLimits {
    /// `video.maxSize`, in bytes.
    public static let maxVideoBytes = 100_000_000
    /// `caption.maxGraphemes` and `caption.maxLength` (UTF-8 bytes).
    public static let maxCaptionGraphemes = 300
    public static let maxCaptionBytes = 3000
    /// `tags.maxLength`, and each tag's `maxGraphemes` / `maxLength`.
    public static let maxTags = 8
    public static let maxTagGraphemes = 64
    public static let maxTagBytes = 640

    /// `video.accept` is `video/*`.
    public static func accepts(mimeType: String) -> Bool {
        let lowered = mimeType.lowercased()
        return lowered.hasPrefix("video/") && lowered.count > "video/".count
    }

    public static func validateVideo(size: Int, mimeType: String) throws {
        guard accepts(mimeType: mimeType) else { throw VideoPostError.unsupportedType(mimeType) }
        guard size > 0 else { throw VideoPostError.empty }
        guard size <= maxVideoBytes else { throw VideoPostError.tooLarge(bytes: size, limit: maxVideoBytes) }
    }

    public static func validateDetails(durationMs: Int, caption: String?, tags: [String], selfLabels: [String] = []) throws {
        guard durationMs >= 1 else { throw VideoPostError.invalidDuration }
        if let caption, caption.count > maxCaptionGraphemes || caption.utf8.count > maxCaptionBytes {
            throw VideoPostError.captionTooLong(limit: maxCaptionGraphemes)
        }
        guard tags.count <= maxTags else { throw VideoPostError.tooManyTags(limit: maxTags) }
        if let long = tags.first(where: { $0.count > maxTagGraphemes || $0.utf8.count > maxTagBytes }) {
            throw VideoPostError.tagTooLong(long, limit: maxTagGraphemes)
        }
        guard selfLabels.count <= SelfLabels.maxValues,
              selfLabels.allSatisfy({ !$0.isEmpty && $0.utf8.count <= SelfLabels.maxValueBytes })
        else { throw VideoPostError.tooManySelfLabels(limit: SelfLabels.maxValues) }
    }

    /// Hashtags typed as free text ("#cats dogs, #cats") as the record wants
    /// them: without `#`, split on whitespace and commas, duplicates dropped.
    public static func tags(from text: String) -> [String] {
        var seen: Set<String> = []
        return text
            .split(whereSeparator: { $0.isWhitespace || $0 == "," })
            .map { $0.drop(while: { $0 == "#" }) }
            .map(String.init)
            .filter { !$0.isEmpty && seen.insert($0.lowercased()).inserted }
    }
}

/// Video types OpenReel's media pipeline can transcode: what ffmpeg's
/// `mov,mp4` and `matroska,webm` demuxers read, the only inputs the worker
/// allows (`services/media/src/transcode.ts`, ADR-0006). Narrower than the
/// Lexicon's `video/*`: a post of any other type is valid but never plays.
public enum TranscodableVideo {
    /// MP4 (and its `.m4v` variant), QuickTime MOV, Matroska MKV, and WebM.
    public static let mimeTypes: Set<String> = [
        "video/mp4", "video/x-m4v", "video/quicktime",
        "video/x-matroska", "video/matroska", "video/webm",
    ]

    public static func accepts(mimeType: String) -> Bool {
        mimeTypes.contains(mimeType.lowercased())
    }

    /// Throws `unsupportedType` for a video the pipeline would refuse.
    public static func validate(mimeType: String) throws {
        guard accepts(mimeType: mimeType) else { throw VideoPostError.unsupportedType(mimeType) }
    }
}

extension ATProtoSessionManager {
    /// Uploads a video and publishes a `social.openreel.video.post` for it
    /// in the signed-in account's repository. Validates against the Lexicon
    /// first, so an oversized or non-video file is never sent.
    /// `uploadProgress` covers the upload, which is nearly all of the time.
    public func postVideo(
        _ data: Data,
        mimeType: String,
        durationMs: Int,
        aspectRatio: VideoAspectRatio?,
        caption: String? = nil,
        tags: [String] = [],
        selfLabels: [String] = [],
        visibility: PostVisibility = .public,
        createdAt: Date = Date(),
        uploadProgress: UploadProgressHandler? = nil
    ) async throws -> CreateRecordOutput {
        let caption = caption?.trimmingCharacters(in: .whitespacesAndNewlines)
        let captionOrNil = caption?.isEmpty == false ? caption : nil
        try VideoPostLimits.validateVideo(size: data.count, mimeType: mimeType)
        try VideoPostLimits.validateDetails(durationMs: durationMs, caption: captionOrNil, tags: tags, selfLabels: selfLabels)

        let blob = try await uploadBlob(data, mimeType: mimeType, uploadProgress: uploadProgress)
        let record = NewVideoPostRecord(
            video: blob, durationMs: durationMs, aspectRatio: aspectRatio,
            caption: captionOrNil, tags: tags, selfLabels: selfLabels, visibility: visibility,
            createdAt: createdAt
        )
        return try await createRecord(collection: NewVideoPostRecord.collection, record: record)
    }
}
