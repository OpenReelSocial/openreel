import AVFoundation

/// Starting, stopping, and reconfiguring a capture session block, so every
/// call runs on a private serial queue.
///
/// It also owns the app's `AVAudioSession` while the camera is open:
/// recording needs `.playAndRecord`, while the feed plays under `.playback`,
/// so the feed's category is saved and restored.
final class CaptureEngine: @unchecked Sendable {
    enum SetupError: Error {
        case noCamera
        case cannotAddInput
        case cannotAddOutput
    }

    struct Configuration {
        let position: AVCaptureDevice.Position
        let hasMicrophone: Bool
        let canSwitchCamera: Bool
    }

    let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "social.openreel.capture")
    private let movieOutput = AVCaptureMovieFileOutput()
    private var videoInput: AVCaptureDeviceInput?
    private var audioInput: AVCaptureDeviceInput?
    /// Held for the length of a recording; the output does not keep it.
    private var recordingDelegate: RecordingDelegate?
    private var savedAudioSession: SavedAudioSession?

    private struct SavedAudioSession {
        let category: AVAudioSession.Category
        let mode: AVAudioSession.Mode
        let options: AVAudioSession.CategoryOptions
    }

    /// Portrait, the only orientation the app runs in. Written to the movie as
    /// its track transform, which `PickedVideo` reads back as 9:16.
    static let portraitRotationAngle: CGFloat = 90

    // MARK: - Setup

    /// A session that is already configured is left as it is.
    func configure(
        position: AVCaptureDevice.Position,
        withMicrophone: Bool,
        maxDuration: CMTime,
        maxBytes: Int64
    ) async throws -> Configuration {
        try await perform { [self] in
            if let videoInput {
                return Configuration(
                    position: videoInput.device.position,
                    hasMicrophone: audioInput != nil,
                    canSwitchCamera: Self.canSwitchCamera
                )
            }
            session.beginConfiguration()
            defer { session.commitConfiguration() }

            // The audio session is set up by `takeAudioSession()`; left on,
            // the capture session would change its category and not restore it.
            session.automaticallyConfiguresApplicationAudioSession = false
            if session.canSetSessionPreset(.high) {
                session.sessionPreset = .high
            }

            guard let camera = Self.camera(at: position) ?? Self.camera(at: position == .front ? .back : .front) else {
                throw SetupError.noCamera
            }
            let input = try AVCaptureDeviceInput(device: camera)
            guard session.canAddInput(input) else { throw SetupError.cannotAddInput }
            session.addInput(input)
            videoInput = input

            if withMicrophone, let microphone = AVCaptureDevice.default(for: .audio),
               let microphoneInput = try? AVCaptureDeviceInput(device: microphone),
               session.canAddInput(microphoneInput) {
                session.addInput(microphoneInput)
                audioInput = microphoneInput
            }

            guard session.canAddOutput(movieOutput) else { throw SetupError.cannotAddOutput }
            session.addOutput(movieOutput)
            movieOutput.maxRecordedDuration = maxDuration
            movieOutput.maxRecordedFileSize = maxBytes
            configureMovieConnection()

            return Configuration(
                position: camera.position,
                hasMicrophone: audioInput != nil,
                canSwitchCamera: Self.canSwitchCamera
            )
        }
    }

    /// Not while recording: replacing the input would end the movie.
    func switchCamera() async throws -> AVCaptureDevice.Position {
        try await perform { [self] in
            guard let current = videoInput, !movieOutput.isRecording else {
                return videoInput?.device.position ?? .unspecified
            }
            let target: AVCaptureDevice.Position = current.device.position == .front ? .back : .front
            guard let camera = Self.camera(at: target) else { return current.device.position }
            let input = try AVCaptureDeviceInput(device: camera)

            session.beginConfiguration()
            defer { session.commitConfiguration() }
            session.removeInput(current)
            guard session.canAddInput(input) else {
                session.addInput(current)
                return current.device.position
            }
            session.addInput(input)
            videoInput = input
            // The new input comes with a new connection to the output.
            configureMovieConnection()
            return target
        }
    }

    private func configureMovieConnection() {
        guard let connection = movieOutput.connection(with: .video) else { return }
        if connection.isVideoRotationAngleSupported(Self.portraitRotationAngle) {
            connection.videoRotationAngle = Self.portraitRotationAngle
        }
        if connection.isVideoStabilizationSupported {
            connection.preferredVideoStabilizationMode = .auto
        }
        // HEVC keeps a full-length take well under the upload limit.
        if movieOutput.availableVideoCodecTypes.contains(.hevc) {
            movieOutput.setOutputSettings([AVVideoCodecKey: AVVideoCodecType.hevc], for: connection)
        }
    }

    private static func camera(at position: AVCaptureDevice.Position) -> AVCaptureDevice? {
        AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: position)
    }

    private static var canSwitchCamera: Bool {
        camera(at: .front) != nil && camera(at: .back) != nil
    }

    // MARK: - Running

    func startRunning() {
        queue.async { [self] in
            if !session.isRunning { session.startRunning() }
        }
    }

    func stopRunning() {
        queue.async { [self] in
            if session.isRunning { session.stopRunning() }
        }
    }

    // MARK: - Recording

    /// A movie cut short by a limit or an interruption is still a usable take,
    /// so `finished` reports it as a success.
    func startRecording(
        to url: URL,
        started: @escaping @MainActor () -> Void,
        finished: @escaping @MainActor (Result<URL, Error>) -> Void
    ) {
        queue.async { [self] in
            guard session.isRunning, !movieOutput.isRecording else { return }
            let delegate = RecordingDelegate(started: started) { [weak self] result in
                self?.queue.async { self?.recordingDelegate = nil }
                finished(result)
            }
            recordingDelegate = delegate
            movieOutput.startRecording(to: url, recordingDelegate: delegate)
        }
    }

    func stopRecording() {
        queue.async { [self] in
            if movieOutput.isRecording { movieOutput.stopRecording() }
        }
    }

    // MARK: - Audio session

    /// `.defaultToSpeaker` keeps the take's review playback on the
    /// loudspeaker rather than the earpiece.
    func takeAudioSession() {
        queue.async { [self] in
            let audio = AVAudioSession.sharedInstance()
            if savedAudioSession == nil {
                savedAudioSession = SavedAudioSession(category: audio.category, mode: audio.mode, options: audio.categoryOptions)
            }
            do {
                try audio.setCategory(.playAndRecord, mode: .videoRecording, options: [.defaultToSpeaker, .allowBluetoothA2DP])
                try audio.setActive(true)
            } catch {
                print("[capture] could not set up the audio session: \(error)")
            }
        }
    }

    /// Also stops the camera. The feed reactivates the session when it next plays.
    func releaseAudioSession() {
        queue.async { [self] in
            if movieOutput.isRecording { movieOutput.stopRecording() }
            if session.isRunning { session.stopRunning() }
            guard let saved = savedAudioSession else { return }
            savedAudioSession = nil
            let audio = AVAudioSession.sharedInstance()
            do {
                try audio.setCategory(saved.category, mode: saved.mode, options: saved.options)
                try audio.setActive(false, options: .notifyOthersOnDeactivation)
            } catch {
                print("[capture] could not restore the audio session: \(error)")
            }
        }
    }

    private func perform<T>(_ work: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result { try work() })
            }
        }
    }
}

/// One recording's delegate, so callbacks for an old take can't be confused
/// with a new one.
private final class RecordingDelegate: NSObject, AVCaptureFileOutputRecordingDelegate {
    private let started: @MainActor () -> Void
    private let finished: @MainActor (Result<URL, Error>) -> Void

    init(started: @escaping @MainActor () -> Void, finished: @escaping @MainActor (Result<URL, Error>) -> Void) {
        self.started = started
        self.finished = finished
    }

    func fileOutput(_ output: AVCaptureFileOutput, didStartRecordingTo fileURL: URL, from connections: [AVCaptureConnection]) {
        let started = started
        Task { @MainActor in started() }
    }

    func fileOutput(
        _ output: AVCaptureFileOutput,
        didFinishRecordingTo outputFileURL: URL,
        from connections: [AVCaptureConnection],
        error: Error?
    ) {
        var result: Result<URL, Error> = .success(outputFileURL)
        // Reaching the duration or size limit, or being interrupted, ends
        // the recording with an error but a complete file.
        if let error {
            let completed = (error as NSError).userInfo[AVErrorRecordingSuccessfullyFinishedKey] as? Bool ?? false
            if !completed { result = .failure(error) }
        }
        let finished = finished
        Task { @MainActor in finished(result) }
    }
}
