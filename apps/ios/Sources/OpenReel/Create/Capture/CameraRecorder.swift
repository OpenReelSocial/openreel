import AVFoundation
import Observation
import OpenReelATProto

/// The record screen's state; the AVFoundation work is in `CaptureEngine`.
/// Lives as long as the record screen.
@MainActor
@Observable
final class CameraRecorder {
    enum Access: Equatable {
        case checking
        case ready
        /// Can be turned on in Settings.
        case denied
        /// Blocked by Screen Time or device management; Settings can't change it.
        case restricted
        case unavailable
        case failed
    }

    enum Phase: Equatable {
        case live
        /// `since` is set once the first frame is written.
        case recording(since: Date?)
        case finishing
        case review(URL)
    }

    /// The Lexicon has no duration limit; this keeps a take well inside
    /// `VideoPostLimits.maxVideoBytes` at 1080p HEVC.
    nonisolated static let maxDuration: Duration = .seconds(60)

    private(set) var access: Access = .checking
    private(set) var phase: Phase = .live
    private(set) var position: AVCaptureDevice.Position = .back
    private(set) var canSwitchCamera = false
    private(set) var isMicrophoneOff = false
    private(set) var isInterrupted = false
    private(set) var errorMessage: String?
    /// Changes whenever the camera input does, so the preview can re-apply
    /// its orientation.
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

    /// A take that wasn't handed over with `useTake()` is deleted.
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

    func retake() {
        guard case let .review(url) = phase else { return }
        try? FileManager.default.removeItem(at: url)
        phase = .live
        engine.startRunning()
    }

    /// The caller now owns (and deletes) the file.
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

    private static func requestAccess(for media: AVMediaType) async -> AVAuthorizationStatus {
        let status = AVCaptureDevice.authorizationStatus(for: media)
        guard status == .notDetermined else { return status }
        return await AVCaptureDevice.requestAccess(for: media) ? .authorized : .denied
    }

    // MARK: - Interruptions

    /// The session resumes by itself when an interruption ends; after a media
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
