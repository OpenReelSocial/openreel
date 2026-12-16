import AVFoundation
import CoreTransferable
import OpenReelATProto
import UniformTypeIdentifiers

/// A picked or recorded video in the app's temporary directory.
struct PickedVideo: Equatable {
    enum LoadError: Error {
        case notAVideo
    }

    let fileURL: URL
    let mimeType: String
    let byteCount: Int
    let durationMs: Int
    let aspectRatio: VideoAspectRatio?
    /// First frame, upright.
    let preview: CGImage?

    /// Validates before decoding, so an oversized or unplayable file is
    /// rejected cheaply.
    static func load(from fileURL: URL) async throws -> PickedVideo {
        let (mimeType, byteCount) = try validateFile(at: fileURL)

        let asset = AVURLAsset(url: fileURL)
        let duration = try await asset.load(.duration)
        guard let track = try await asset.loadTracks(withMediaType: .video).first else {
            throw LoadError.notAVideo
        }
        let (size, transform) = try await track.load(.naturalSize, .preferredTransform)
        // A portrait phone video is stored landscape with a 90° transform.
        let display = size.applying(transform)

        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 720, height: 720)
        let preview = try? await generator.image(at: .zero).image

        return PickedVideo(
            fileURL: fileURL,
            mimeType: mimeType,
            byteCount: byteCount,
            durationMs: max(1, Int((duration.seconds * 1000).rounded())),
            aspectRatio: VideoAspectRatio(displayWidth: display.width, displayHeight: display.height),
            preview: preview
        )
    }

    /// The checks that need no decoding: the Lexicon's size limit and the
    /// types the media pipeline transcodes.
    @discardableResult
    static func validateFile(at fileURL: URL) throws -> (mimeType: String, byteCount: Int) {
        let mimeType = UTType(filenameExtension: fileURL.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        let attributes = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let byteCount = (attributes[.size] as? NSNumber)?.intValue ?? 0
        try VideoPostLimits.validateVideo(size: byteCount, mimeType: mimeType)
        try TranscodableVideo.validate(mimeType: mimeType)
        return (mimeType, byteCount)
    }

    func discard() {
        try? FileManager.default.removeItem(at: fileURL)
    }

    static func uploadsDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appending(path: "uploads", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }
}

/// Photos deletes the file it hands over after the import closure returns,
/// so it is copied out.
struct PickedMovieFile: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { movie in
            SentTransferredFile(movie.url)
        } importing: { received in
            let copy = try PickedVideo.uploadsDirectory().appending(path: "\(UUID().uuidString).\(received.file.pathExtension)")
            try FileManager.default.copyItem(at: received.file, to: copy)
            return PickedMovieFile(url: copy)
        }
    }
}
