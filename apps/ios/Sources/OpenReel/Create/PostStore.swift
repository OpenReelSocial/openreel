import Foundation
import Observation
import OpenReelATProto
import PhotosUI
import SwiftUI
import UIKit

/// Posting a video from the Create tab: loading the picked or recorded video,
/// uploading it with a `social.openreel.video.post` record, then waiting
/// until the AppView serves it (the media pipeline transcodes it to HLS
/// first), and following its screening (`screening`) where the AppView
/// screens. Lives as long as the tab view, so an upload continues while the
/// user watches the feed.
@MainActor
@Observable
final class PostStore {
    enum Phase: Equatable {
        case idle
        /// Copying the video out of Photos (or taking the recorded file) and
        /// reading its metadata.
        case loading
        /// A video is picked or recorded; the user is writing the caption.
        case ready
        /// Fraction of the video sent.
        case uploading(Double)
        /// The record is written; waiting for the post to show up in the feed.
        case processing(uri: String)
        /// The post plays in the feed.
        case posted(uri: String)
        /// Not in the feed after `processingTimeout`; it may still appear.
        case slowProcessing(uri: String)
        /// It will not play: moderation took it down, or it could not be
        /// processed. `screening` says which.
        case held(uri: String)
    }

    private(set) var phase: Phase = .idle
    private(set) var video: PickedVideo?
    /// Shown under the form; the picked video and caption are kept to retry.
    private(set) var errorMessage: String?
    /// The session expired; posting needs a new sign-in.
    private(set) var needsSignIn = false
    var caption = ""
    var tagsText = ""
    /// Content warnings the author puts on the post, written as self-labels.
    var contentWarnings: Set<ContentCategory> = []
    /// Whether feeds may show the post. Unlisted posts are still public.
    var visibility: PostVisibility = .public
    /// The visibility of the post being processed or just posted, for the
    /// confirmation (the form's own value resets once the record is written).
    private(set) var postedVisibility: PostVisibility = .public
    /// Where the post being processed or just posted stands in screening;
    /// `nil` until known, and always from an AppView that does not screen.
    private(set) var screening: ModerationState?

    @ObservationIgnored private var loadTask: Task<Void, Never>?
    @ObservationIgnored private var postTask: Task<Void, Never>?

    private let auth: AuthController
    private let appView: AppViewClient
    private let authorTokens: AuthorTokens

    /// Transcoding a short clip takes seconds; give up waiting after this.
    private static let processingTimeout: TimeInterval = 180
    private static let pollInterval: Duration = .seconds(2)
    /// Once it plays, how long to keep asking whether screening finished.
    private static let screeningTimeout: TimeInterval = 300
    private static let screeningPollInterval: Duration = .seconds(5)

    init(auth: AuthController, appView: AppViewClient) {
        self.auth = auth
        self.appView = appView
        authorTokens = AuthorTokens(manager: auth.manager, appView: appView)
    }

    var tags: [String] { VideoPostLimits.tags(from: tagsText) }

    var selfLabels: [String] { contentWarnings.map(\.labelValue).sorted() }

    var isBusy: Bool {
        switch phase {
        case .loading, .uploading: true
        default: false
        }
    }

    var canPost: Bool { video != nil && !isBusy }

    // MARK: - Picking

    func load(_ item: PhotosPickerItem) {
        beginLoading {
            guard let file = try await item.loadTransferable(type: PickedMovieFile.self) else {
                throw PickedVideo.LoadError.notAVideo
            }
            return file.url
        }
    }

    /// A take from the in-app camera. The store owns the file from here on,
    /// as it does a copy from Photos, and deletes it when it is posted or
    /// discarded.
    func load(recordingAt url: URL) {
        beginLoading { url }
    }

    /// Validates and reads the file `source` provides, the same way whether
    /// it came from Photos or the camera.
    private func beginLoading(_ source: @escaping () async throws -> URL) {
        loadTask?.cancel()
        postTask?.cancel()
        video?.discard()
        video = nil
        errorMessage = nil
        needsSignIn = false
        phase = .loading
        loadTask = Task {
            do {
                let original = try await source()
                // Posted videos are public files, so what the camera or Photos
                // embedded (where, when, which device) is removed first. The
                // cheap checks run before the rewrite, which is a full copy.
                let fileURL: URL
                do {
                    try PickedVideo.validateFile(at: original)
                    fileURL = try await VideoMetadataStripper.strippedCopy(of: original)
                    try? FileManager.default.removeItem(at: original)
                } catch {
                    try? FileManager.default.removeItem(at: original)
                    throw error
                }
                do {
                    let picked = try await PickedVideo.load(from: fileURL)
                    guard !Task.isCancelled else { return picked.discard() }
                    video = picked
                    phase = .ready
                } catch {
                    try? FileManager.default.removeItem(at: fileURL)
                    throw error
                }
            } catch {
                guard !Task.isCancelled else { return }
                phase = .idle
                errorMessage = Self.message(for: error)
            }
        }
    }

    /// Back to an empty form, e.g. to post another video.
    func reset() {
        loadTask?.cancel()
        postTask?.cancel()
        video?.discard()
        video = nil
        caption = ""
        tagsText = ""
        contentWarnings = []
        visibility = .public
        errorMessage = nil
        needsSignIn = false
        screening = nil
        phase = .idle
    }

    // MARK: - Posting

    func post() {
        guard let video, canPost else { return }
        let caption = caption
        let tags = tags
        let selfLabels = selfLabels
        let visibility = visibility
        do {
            try VideoPostLimits.validateDetails(durationMs: video.durationMs, caption: caption, tags: tags, selfLabels: selfLabels)
        } catch {
            errorMessage = Self.message(for: error)
            return
        }
        guard let account = auth.session?.did else {
            needsSignIn = true
            errorMessage = Self.message(for: ATProtoError.notSignedIn)
            return
        }
        errorMessage = nil
        needsSignIn = false
        phase = .uploading(0)
        let manager = auth.manager
        let started = Date()
        let mimeType = video.mimeType
        let durationMs = video.durationMs
        let aspectRatio = video.aspectRatio
        let progress: UploadProgressHandler = { [weak self] fraction in
            Task { @MainActor in self?.uploadProgressed(fraction) }
        }

        postTask = Task {
            // Lets the upload finish if the user leaves the app mid-way.
            let background = UIApplication.shared.beginBackgroundTask(withName: "Upload video")
            defer { UIApplication.shared.endBackgroundTask(background) }

            let output: CreateRecordOutput
            do {
                let data = try Data(contentsOf: video.fileURL, options: .alwaysMapped)
                // The upload and the record are sent only while the account
                // that wrote the draft is signed in (ContentView also resets
                // the draft when the account changes).
                output = try await ATProtoSessionManager.withAccount(account) {
                    try await manager.postVideo(
                        data,
                        mimeType: mimeType,
                        durationMs: durationMs,
                        aspectRatio: aspectRatio,
                        caption: caption,
                        tags: tags,
                        selfLabels: selfLabels,
                        visibility: visibility,
                        uploadProgress: progress
                    )
                }
            } catch {
                guard !Task.isCancelled else { return }
                phase = .ready
                if case ATProtoError.sessionExpired = error { needsSignIn = true }
                if case ATProtoError.notSignedIn = error { needsSignIn = true }
                errorMessage = Self.message(for: error)
                print("[post] could not post: \(error)")
                return
            }
            // Reset (another account signed in) while the record was written.
            guard !Task.isCancelled else { return }

            print("[post] created \(output.uri) after \(Int(Date().timeIntervalSince(started)))s")
            video.discard()
            self.video = nil
            self.caption = ""
            self.tagsText = ""
            self.contentWarnings = []
            self.visibility = .public
            postedVisibility = visibility
            screening = nil
            phase = .processing(uri: output.uri)
            await waitUntilPlayable(output.uri, since: started)
        }
    }

    private func uploadProgressed(_ fraction: Double) {
        guard case .uploading = phase else { return }
        phase = .uploading(fraction)
    }

    /// Polls the author's own feed until the AppView hydrates the post,
    /// which it does only once its HLS renditions exist, public or unlisted.
    /// Read with service auth, the post carries its screening state. Until it
    /// plays, also asks for the state directly, since moderation can stop a
    /// post that never plays (a known-bad match, a failed transcode).
    private func waitUntilPlayable(_ uri: String, since started: Date) async {
        // at://<did>/<collection>/<rkey>
        let author = uri.dropFirst("at://".count).split(separator: "/").first.map(String.init) ?? ""
        var asksForStates = true
        while Date().timeIntervalSince(started) < Self.processingTimeout {
            try? await Task.sleep(for: Self.pollInterval)
            guard !Task.isCancelled, phase == .processing(uri: uri) else { return }
            // A failed poll (offline for a moment) just waits for the next.
            let page = try? await authorTokens.authorFeed(appView, actor: author, limit: 30)
            if let post = page?.feed.first(where: { $0.uri == uri }) {
                guard phase == .processing(uri: uri) else { return }
                let seconds = Int(Date().timeIntervalSince(started).rounded())
                print("[post] \(uri) playable \(seconds)s after posting")
                screening = post.moderationState
                phase = .posted(uri: uri)
                await followScreening(uri)
                return
            }
            guard asksForStates else { continue }
            guard let states = await authorTokens.states(appView, uris: [uri]) else {
                // No screening here, or no token: just wait for playback.
                asksForStates = false
                continue
            }
            guard phase == .processing(uri: uri) else { return }
            if let state = states[uri], state == .blocked || state == .failed {
                screening = state
                phase = .held(uri: uri)
                return
            }
        }
        if phase == .processing(uri: uri) { phase = .slowProcessing(uri: uri) }
    }

    /// After the post plays, keeps asking while screening is pending, so the
    /// confirmation can say how it came out.
    private func followScreening(_ uri: String) async {
        let started = Date()
        while screening == .pending, Date().timeIntervalSince(started) < Self.screeningTimeout {
            try? await Task.sleep(for: Self.screeningPollInterval)
            guard !Task.isCancelled, phase == .posted(uri: uri) else { return }
            if let state = await authorTokens.states(appView, uris: [uri])?[uri] {
                guard phase == .posted(uri: uri) else { return }
                screening = state
            }
        }
    }

    // MARK: - Errors

    static func message(for error: Error) -> String {
        switch error {
        case let error as VideoPostError:
            return message(for: error)
        case PickedVideo.LoadError.notAVideo, VideoMetadataStripper.StripError.unsupported:
            return "That file isn't a video OpenReel can read."
        case VideoMetadataStripper.StripError.failed:
            return "Couldn't prepare that video for posting. Try again, or choose another video."
        case ATProtoError.sessionExpired, ATProtoError.notSignedIn:
            return "Your session has expired. Sign in again to post."
        case let ATProtoError.xrpc(status, code, detail):
            // nginx answers an oversized body with 413 before the PDS sees it.
            if status == 413 || code == "BlobTooLarge" || code == "PayloadTooLarge" {
                return message(for: VideoPostError.tooLarge(bytes: 0, limit: VideoPostLimits.maxVideoBytes))
            }
            return "The server rejected the post: \(detail ?? code ?? "HTTP \(status)")."
        default:
            return UserFacingError.message(for: error)
        }
    }

    private static func message(for error: VideoPostError) -> String {
        let megabytes = VideoPostLimits.maxVideoBytes / 1_000_000
        switch error {
        case .empty:
            return "That video is empty."
        case .tooLarge:
            return "That video is too large. Videos can be up to \(megabytes) MB."
        case .unsupportedType:
            return "That file isn't a video OpenReel can post. Use an MP4, MOV, MKV, or WebM video."
        case .invalidDuration:
            return "Could not read how long that video is."
        case let .captionTooLong(limit):
            return "Captions can be up to \(limit) characters."
        case let .tooManyTags(limit):
            return "Use up to \(limit) tags."
        case let .tagTooLong(tag, limit):
            return "#\(tag.prefix(20))… is too long; tags can be up to \(limit) characters."
        case let .tooManySelfLabels(limit):
            return "Use up to \(limit) content warnings."
        }
    }
}
