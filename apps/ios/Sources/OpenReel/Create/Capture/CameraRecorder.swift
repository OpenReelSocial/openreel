import AVFoundation
import Observation
import OpenReelATProto

/// In-app recording for the Create tab (project plan §3.2.1, §5.6.3): asks
/// for the camera and microphone, shows the camera, records one take at a
/// time up to `maxDuration`, and holds the take for review until the user
/// retakes it or uses it. Lives as long as the record screen; `shutdown()`
/// stops the camera, deletes an unused take, and restores the audio session
/// for the feed.
///
/// The AVFoundation work is in `CaptureEngine`; this keeps the state the
/// record screen reads.
@MainActor
@Observable
final class CameraRecorder {
    /// Whether the camera can be shown, and if not, why.
    enum Access: Equatable {
        /// Asking for permission or starting the camera.
        case checking
        case ready
        /// The user turned camera access off; it can be turned on in Settings.
        case denied
        /// Camera access is blocked on this device, e.g. by Screen Time or a
        /// device-management profile; Settings can't change it.
        case restricted
        /// No camera, e.g. in the Simulator.
        case unavailable
        /// The camera couldn't be started.
        case failed
    }

    enum Phase: Equatable {
        /// The camera is live and nothing is being recorded.
        case live
        /// Recording; `since` is set once the first frame is written.
        case recording(since: Date?)
        /// Stop was tapped; waiting for the movie file to be finished.
        case finishing
        /// A finished take, waiting for Retake or Use video.
        case review(URL)
    }

    /// Short-form length. The Lexicon has no duration limit; this keeps a
    /// take well inside `VideoPostLimits.maxVideoBytes` at 1080p HEVC.
    nonisolated static let maxDuration: Duration = .seconds(60)

    private(set) var access: Access = .checking
    private(set) var phase: Phase = .live
    private(set) var position: AVCaptureDevice.Position = .back
    private(set) var canSwitchCamera = false
    /// Microphone access is off, so takes are recorded without sound.
    private(set) var isMicrophoneOff = false
    /// Another app or a call has the camera for now.
    private(set) var isInterrupted = false
    /// The last take failed; shown over the camera until the next one.
    private(set) var errorMessage: String?
    /// Changes whenever the camera input does, so the preview can re-apply
    /// its orientation to the new connection.
    private(set) var configurationID = 0

    var session: AVCaptureSession { engine.session }

    var isRecording: Bool {
        if case .recording = phase { return true }
        return false
    }

    @ObservationIgnored private let engine = CaptureEngine()
    @ObservationIgnored private var observers: [NSObjectProtocol] = []
    @ObservationIgnored private var hasStarted = false
    @ObservationIgnored private var isShutDown = false

    // MARK: - Lifecycle

    /// Asks for access where it hasn't been decided, then starts the camera.
    func start() async {
        guard !hasStarted else { return }
        hasStarted = true

        guard AVCaptureDevice.default(for: .video) != nil else {
            access = .unavailable
            return
        }
        switch await Self.requestAccess(for: .video) {
        case .authorized:
            break
        case .restricted:
            access = .restricted
            return
        default:
            access = .denied
            return
        }
        let microphoneAllowed = await Self.requestAccess(for: .audio) == .authorized
        guard !isShutDown else { return }

        engine.takeAudioSession()
        do {
            let configuration = try await engine.configure(
                position: .back,
                withMicrophone: microphoneAllowed,
                maxDuration: CMTime(seconds: Double(Self.maxDuration.components.seconds), preferredTimescale: 600),
                maxBytes: Int64(VideoPostLimits.maxVideoBytes)
            )
            guard !isShutDown else { return }
            position = configuration.position
            canSwitchCamera = configuration.canSwitchCamera
            isMicrophoneOff = !configuration.hasMicrophone
            configurationID += 1
            observeSession()
            engine.startRunning()
            phase = .live
            access = .ready
        } catch CaptureEngine.SetupError.noCamera {
            access = .unavailable
        } catch {
            print("[capture] could not start the camera: \(error)")
            access = .failed
        }
    }

    /// Stops the camera and restores the audio session. A take that wasn't
    /// handed over with `useTake()` is deleted.
    func shutdown() {
        guard !isShutDown else { return }
        isShutDown = true
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
        observers = []
        if case let .review(url) = phase {
            try? FileManager.default.removeItem(at: url)
        }
        // Also ends a recording in progress; `recordingFinished` deletes it.
        engine.releaseAudioSession()
    }

    // MARK: - Controls

    func switchCamera() {
        guard access == .ready, phase == .live, canSwitchCamera else { return }
        Task {
            do {
                position = try await engine.switchCamera()
                configurationID += 1
            } catch {
                print("[capture] could not switch camera: \(error)")
            }
        }
    }

    /// The record button: starts a take, or stops the one in progress.
    func toggleRecording() {
        switch phase {
        case .live:
            startRecording()
        case .recording:
            phase = .finishing
            engine.stopRecording()
        case .finishing, .review:
            break
        }
    }

    /// Discards the take and goes back to the camera.
    func retake() {
        guard case let .review(url) = phase else { return }
        try? FileManager.default.removeItem(at: url)
        phase = .live
        engine.startRunning()
    }

    /// Hands the take over; the caller now owns (and deletes) the file.
    func useTake() -> URL? {
        guard case let .review(url) = phase else { return nil }
        phase = .live
        return url
    }

    private func startRecording() {
        guard access == .ready, !isInterrupted else { return }
        let url: URL
        do {
            url = try PickedVideo.uploadsDirectory().appending(path: "\(UUID().uuidString).mov")
        } catch {
            errorMessage = "Couldn't make room for the recording."
            return
        }
        errorMessage = nil
        phase = .recording(since: nil)
        engine.startRecording(
            to: url,
            started: { [weak self] in
                guard let self, case .recording = phase else { return }
                phase = .recording(since: Date())
            },
            finished: { [weak self] result in
                guard let self else {
                    try? FileManager.default.removeItem(at: url)
                    return
                }
                recordingFinished(result, at: url)
            }
        )
    }

    private func recordingFinished(_ result: Result<URL, Error>, at url: URL) {
        guard !isShutDown else {
            try? FileManager.default.removeItem(at: url)
            return
        }
        switch result {
        case let .success(file):
            // The camera isn't needed while the take plays back.
            engine.stopRunning()
            phase = .review(file)
        case let .failure(error):
            print("[capture] recording failed: \(error)")
            try? FileManager.default.removeItem(at: url)
            errorMessage = "Recording stopped unexpectedly. Try again."
            phase = .live
        }
    }

    // MARK: - Permissions

    /// The current status, after asking if it hasn't been decided.
    private static func requestAccess(for media: AVMediaType) async -> AVAuthorizationStatus {
        let status = AVCaptureDevice.authorizationStatus(for: media)
        guard status == .notDetermined else { return status }
        return await AVCaptureDevice.requestAccess(for: media) ? .authorized : .denied
    }

    // MARK: - Interruptions

    /// A phone call, Siri, or another app taking the camera interrupts the
    /// session (and ends a recording, which still arrives as a take). The
    /// session resumes by itself when the interruption ends; after a media
    /// services reset it has to be restarted.
    private func observeSession() {
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVCaptureSession.wasInterruptedNotification, object: session, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.isInterrupted = true }
            },
            center.addObserver(forName: AVCaptureSession.interruptionEndedNotification, object: session, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.isInterrupted = false }
            },
            center.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: .main) { [weak self] note in
                let error = note.userInfo?[AVCaptureSessionErrorKey] as? AVError
                Task { @MainActor in
                    guard let self, !self.isShutDown else { return }
                    print("[capture] session error: \(String(describing: error))")
                    if error?.code == .mediaServicesWereReset, self.phase == .live {
                        self.engine.startRunning()
                    }
                }
            },
        ]
    }
}
