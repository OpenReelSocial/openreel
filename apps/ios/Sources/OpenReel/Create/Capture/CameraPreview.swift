import AVFoundation
import SwiftUI
import UIKit

/// The live camera image, through `AVCaptureVideoPreviewLayer`. The front
/// camera is shown mirrored, as in the system Camera app; the recording is not.
final class CameraPreviewContainerView: UIView {
    override static var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }

    var previewLayer: AVCaptureVideoPreviewLayer {
        // swiftlint:disable:next force_cast
        layer as! AVCaptureVideoPreviewLayer
    }
}

struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    /// `CameraRecorder.configurationID`: a new camera input means a new
    /// preview connection, which needs its orientation set again.
    let configurationID: Int

    func makeUIView(context: Context) -> CameraPreviewContainerView {
        let view = CameraPreviewContainerView()
        view.backgroundColor = .black
        view.previewLayer.videoGravity = .resizeAspectFill
        view.previewLayer.session = session
        return view
    }

    func updateUIView(_ uiView: CameraPreviewContainerView, context: Context) {
        guard let connection = uiView.previewLayer.connection,
              connection.isVideoRotationAngleSupported(CaptureEngine.portraitRotationAngle) else { return }
        connection.videoRotationAngle = CaptureEngine.portraitRotationAngle
    }
}

/// The finished take, looping with sound, sized to fit. Plain playback
/// without transport controls; the clip is at most a minute long.
@MainActor
struct TakePlayer: View {
    let url: URL

    @State private var player = AVQueuePlayer()
    @State private var looper: AVPlayerLooper?

    var body: some View {
        HLSPlayerView(player: player, videoGravity: .resizeAspect)
            .onChange(of: url, initial: true) { _, newURL in
                looper?.disableLooping()
                player.removeAllItems()
                looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: newURL))
                player.play()
            }
            .onDisappear {
                player.pause()
                looper?.disableLooping()
                looper = nil
            }
    }
}
