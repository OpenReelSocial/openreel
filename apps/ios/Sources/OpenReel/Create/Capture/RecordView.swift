import AVFoundation
import SwiftUI
import UIKit

/// The full-screen camera opened from the Create tab: record a take, watch
/// it back, then Retake or Use video. A used take goes to the same caption,
/// tags, and post flow as a video from Photos.
///
/// Camera: a 9:16 preview (what is recorded), close at the top left, the
/// camera switch at the top right, and the record button at the bottom.
/// While recording, the elapsed time and a progress line toward
/// `CameraRecorder.maxDuration` replace the switch.
///
/// Review: the take loops with sound in the same frame, with Retake and
/// Use video under it.
@MainActor
struct RecordView: View {
    /// Called with a take the user chose to post; the caller owns the file.
    let onUse: (URL) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var recorder = CameraRecorder()

    var body: some View {
        content
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(MonoTheme.background.ignoresSafeArea())
            .foregroundStyle(MonoTheme.primary)
            .statusBarHidden()
            .task { await recorder.start() }
            .onDisappear { recorder.shutdown() }
    }

    @ViewBuilder
    private var content: some View {
        switch recorder.access {
        case .checking:
            ProgressView()
                .tint(MonoTheme.primary)
        case .ready:
            if case let .review(url) = recorder.phase {
                review(url)
            } else {
                camera
            }
        case .denied:
            unavailable(
                systemImage: "video.slash",
                title: "Camera access is off",
                message: "Allow OpenReel to use the camera in Settings to record videos. You can still choose a video from your library.",
                offersSettings: true
            )
        case .restricted:
            unavailable(
                systemImage: "video.slash",
                title: "Camera access is restricted",
                message: "This device doesn't allow apps to use the camera. You can still choose a video from your library.",
                offersSettings: false
            )
        case .unavailable:
            unavailable(
                systemImage: "video.slash",
                title: "No camera",
                message: "This device has no camera OpenReel can use. Choose a video from your library instead.",
                offersSettings: false
            )
        case .failed:
            unavailable(
                systemImage: "exclamationmark.triangle",
                title: "Couldn't start the camera",
                message: "Close this screen and try again, or choose a video from your library.",
                offersSettings: false
            )
        }
    }

    // MARK: - Camera

    private var camera: some View {
        CameraPreview(session: recorder.session, configurationID: recorder.configurationID)
            .overlay {
                if recorder.isInterrupted {
                    notice("The camera is in use elsewhere.")
                } else if let message = recorder.errorMessage {
                    notice(message)
                }
            }
            .overlay(alignment: .top) { cameraTopBar }
            .overlay(alignment: .bottom) { cameraBottomBar }
            .portraitFrame()
    }

    private var cameraTopBar: some View {
        HStack(alignment: .top) {
            closeButton
            Spacer()
            if recorder.isRecording {
                RecordingClock(phase: recorder.phase)
            } else if recorder.canSwitchCamera {
                Button {
                    recorder.switchCamera()
                } label: {
                    Image(systemName: "arrow.triangle.2.circlepath.camera")
                        .font(.subheadline.weight(.bold))
                        .frame(width: 32, height: 32)
                        .background(.black.opacity(0.5), in: Circle())
                }
                .disabled(recorder.phase != .live)
                .accessibilityLabel(recorder.position == .front ? "Use back camera" : "Use front camera")
            }
        }
        .foregroundStyle(.white)
        .padding(12)
        .overlay(alignment: .top) {
            if recorder.isRecording {
                RecordingProgress(phase: recorder.phase)
            }
        }
    }

    private var cameraBottomBar: some View {
        VStack(spacing: 14) {
            if recorder.isMicrophoneOff, !recorder.isRecording {
                Button {
                    openSettings()
                } label: {
                    Label("Microphone off: recording without sound", systemImage: "mic.slash")
                        .font(.caption)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(.black.opacity(0.5), in: Capsule())
                }
                .accessibilityHint("Opens Settings to allow the microphone")
            }
            RecordButton(isRecording: recorder.isRecording) {
                recorder.toggleRecording()
            }
            .disabled(recorder.phase == .finishing || recorder.isInterrupted)
        }
        .foregroundStyle(.white)
        .padding(.bottom, 24)
    }

    // MARK: - Review

    private func review(_ url: URL) -> some View {
        VStack(spacing: 0) {
            TakePlayer(url: url)
                .background(Color.black)
                .overlay(alignment: .topLeading) {
                    closeButton
                        .foregroundStyle(.white)
                        .padding(12)
                }
                .portraitFrame()

            HStack(spacing: 10) {
                Button {
                    recorder.retake()
                } label: {
                    Text("Retake")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(MonoTheme.chipFill, in: RoundedRectangle(cornerRadius: 12))
                }
                .buttonStyle(.plain)

                Button {
                    guard let take = recorder.useTake() else { return }
                    onUse(take)
                    dismiss()
                } label: {
                    Text("Use video")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 48)
                }
                .buttonStyle(.borderedProminent)
                .tint(MonoTheme.accent)
                .foregroundStyle(MonoTheme.onAccent)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    // MARK: - Pieces

    private var closeButton: some View {
        Button {
            dismiss()
        } label: {
            Image(systemName: "xmark")
                .font(.subheadline.weight(.bold))
                .frame(width: 32, height: 32)
                .background(.black.opacity(0.5), in: Circle())
        }
        .accessibilityLabel(recorder.isRecording ? "Stop and discard" : "Close camera")
    }

    private func notice(_ message: String) -> some View {
        Text(message)
            .font(.subheadline)
            .multilineTextAlignment(.center)
            .foregroundStyle(.white)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(.black.opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
            .padding(24)
    }

    private func unavailable(systemImage: String, title: String, message: String, offersSettings: Bool) -> some View {
        VStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 40, weight: .light))
                .foregroundStyle(MonoTheme.secondary)
            Text(title)
                .font(.title3.weight(.semibold))
            Text(message)
                .font(.subheadline)
                .foregroundStyle(MonoTheme.secondary)
                .multilineTextAlignment(.center)
            VStack(spacing: 10) {
                if offersSettings {
                    Button {
                        openSettings()
                    } label: {
                        Text("Open Settings")
                            .font(.headline)
                            .frame(maxWidth: .infinity, minHeight: 48)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(MonoTheme.accent)
                    .foregroundStyle(MonoTheme.onAccent)
                }
                Button {
                    dismiss()
                } label: {
                    Text("Close")
                        .font(.headline)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(MonoTheme.chipFill, in: RoundedRectangle(cornerRadius: 12))
                }
                .buttonStyle(.plain)
            }
            .padding(.top, 12)
        }
        .padding(32)
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) {
            openURL(url)
        }
    }
}

private extension View {
    /// Fits the view to a 9:16 frame, the shape of a recording, at the top
    /// of the space it is given.
    func portraitFrame() -> some View {
        aspectRatio(9.0 / 16.0, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    }
}

/// The white ring with a red dot that every camera app uses; the dot becomes
/// a square while recording.
private struct RecordButton: View {
    let isRecording: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .strokeBorder(.white, lineWidth: 4)
                    .frame(width: 76, height: 76)
                RoundedRectangle(cornerRadius: isRecording ? 6 : 30)
                    .fill(.red)
                    .frame(width: isRecording ? 30 : 60, height: isRecording ? 30 : 60)
            }
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .animation(.easeOut(duration: 0.15), value: isRecording)
        .accessibilityLabel(isRecording ? "Stop recording" : "Record")
    }
}

/// "0:12 / 1:00" while recording.
private struct RecordingClock: View {
    let phase: CameraRecorder.Phase

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { context in
            let elapsed = Self.elapsed(phase, at: context.date)
            HStack(spacing: 6) {
                Circle()
                    .fill(.red)
                    .frame(width: 8, height: 8)
                Text("\(Self.format(elapsed)) / \(Self.format(CameraRecorder.maxDuration))")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
            }
            .padding(.horizontal, 10)
            .frame(height: 32)
            .background(.black.opacity(0.5), in: Capsule())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Recording, \(Self.format(elapsed))")
        }
    }

    static func elapsed(_ phase: CameraRecorder.Phase, at date: Date) -> Duration {
        guard case let .recording(since?) = phase else { return .zero }
        let seconds = min(max(0, date.timeIntervalSince(since)), Double(CameraRecorder.maxDuration.components.seconds))
        return .seconds(seconds)
    }

    static func format(_ duration: Duration) -> String {
        duration.formatted(.time(pattern: .minuteSecond))
    }
}

/// A thin line across the top of the preview, filling toward the limit.
private struct RecordingProgress: View {
    let phase: CameraRecorder.Phase

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.1)) { context in
            let elapsed = RecordingClock.elapsed(phase, at: context.date)
            let fraction = elapsed / CameraRecorder.maxDuration
            GeometryReader { geometry in
                Rectangle()
                    .fill(.white)
                    .frame(width: geometry.size.width * fraction)
            }
            .frame(height: 3)
            .background(MonoTheme.progressTrack)
            .accessibilityHidden(true)
        }
    }
}
