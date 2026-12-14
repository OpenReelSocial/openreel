import AVFoundation

/// Rewrites a video without the metadata a phone or editing app embeds, such
/// as where and when it was recorded and on which device.
///
/// The uploaded file is the post's blob: it is stored on the author's PDS
/// under its content hash and anyone can download it, so this runs before the
/// file is read for posting. The export is a passthrough (no re-encode): the
/// audio and video samples are copied as they are, so it takes about as long
/// as copying the file.
enum VideoMetadataStripper {
    enum StripError: Error {
        /// AVFoundation cannot rewrite this file (for example Matroska or
        /// WebM, which it does not read).
        case unsupported
        /// The rewrite started but did not finish.
        case failed(Error?)
    }

    /// A new file in the uploads directory with the same audio and video but
    /// none of `source`'s personal metadata. `source` is left in place; the
    /// caller deletes it. Throws rather than return a file that might still
    /// carry the metadata.
    static func strippedCopy(of source: URL) async throws -> URL {
        let asset = AVURLAsset(url: source)
        guard let session = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetPassthrough) else {
            throw StripError.unsupported
        }
        let (fileType, fileExtension) = outputType(for: source, supported: session.supportedFileTypes)
        guard let fileType else { throw StripError.unsupported }

        let output = try PickedVideo.uploadsDirectory().appending(path: "\(UUID().uuidString).\(fileExtension)")
        session.outputURL = output
        session.outputFileType = fileType
        // No metadata written by us, and none carried over from the source
        // that identifies the person or place (location, device, user data).
        session.metadata = []
        session.metadataItemFilter = .forSharing()
        session.shouldOptimizeForNetworkUse = true

        await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                session.exportAsynchronously { continuation.resume() }
            }
        } onCancel: {
            session.cancelExport()
        }

        guard session.status == .completed else {
            try? FileManager.default.removeItem(at: output)
            throw StripError.failed(session.error)
        }
        return output
    }

    /// Keeps the source's container where AVFoundation can write it, so the
    /// file's type and extension still match what the PDS and the media
    /// pipeline expect; anything else becomes QuickTime.
    private static func outputType(for source: URL, supported: [AVFileType]) -> (AVFileType?, String) {
        let preferred: (AVFileType, String) = switch source.pathExtension.lowercased() {
        case "mp4": (.mp4, "mp4")
        case "m4v": (.m4v, "m4v")
        default: (.mov, "mov")
        }
        if supported.contains(preferred.0) { return preferred }
        if supported.contains(.mov) { return (.mov, "mov") }
        return (nil, "mov")
    }
}
