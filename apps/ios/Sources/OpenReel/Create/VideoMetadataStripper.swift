import AVFoundation

/// Rewrites a video without embedded personal metadata (location, device,
/// date) before it becomes a public blob. The export is a passthrough, so it
/// takes about as long as copying the file.
enum VideoMetadataStripper {
    enum StripError: Error {
        case unsupported
        case failed(Error?)
    }

    /// `source` is left in place; the caller deletes it.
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

    /// Keeps the source's container where AVFoundation can write it; anything
    /// else becomes QuickTime.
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
