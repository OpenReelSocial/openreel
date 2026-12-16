import AVFoundation
import Observation
import OpenReelATProto

/// A drag along the focused reel's progress bar, as `ReelScrubber` reports it.
enum ScrubEvent: Equatable {
    case began
    case moved(to: TimeInterval)
    /// VoiceOver's adjustable action also sends this on its own, as a single seek.
    case ended(at: TimeInterval)
}

/// Owns every `AVPlayer` in the feed. The focused reel, the next
/// `preloadAhead` and the previous `keepBehind` reels keep an item attached so
/// swipes start instantly; other players return to a small pool.
///
/// Only the focused player plays, and every other player is paused before it
/// starts, which is what prevents audio bleed between clips.
///
/// Watches are measured from playback position and loop count rather than
/// wall-clock time, so buffering and taps to pause do not count.
@MainActor
@Observable
final class FeedPlaybackController {
    static let preloadAhead = 2
    static let keepBehind = 1
    /// Enough for an instant start without downloading whole clips nobody watches.
    static let preloadBufferDuration: TimeInterval = 4

    /// Why playback is held. The feed plays only when this is empty.
    enum Suspension: Hashable {
        case background
        case covered
        case hidden
        /// The focused reel is blurred by a content warning.
        case moderated
        /// Another account's profile is open over the feed.
        case profile
    }

    private(set) var players: [String: AVPlayer] = [:]
    private(set) var focusedID: String?
    /// Cleared on swipe.
    private(set) var isPausedByUser = false
    private(set) var failedIDs: Set<String> = []
    private(set) var isScrubbing = false
    private(set) var isSpeedHeld = false
    /// 2× stays on after the hold ends. Cleared on swipe.
    private(set) var isSpeedLocked = false
    /// The viewer swiped up to release 2× during the current hold, so it
    /// stays at 1× until they lift their finger.
    private(set) var isHoldReleased = false

    var isFastForwarding: Bool {
        isSpeedLocked || (isSpeedHeld && !isHoldReleased)
    }

    static let fastRate: Float = 2

    /// Called with each finished watch, however short.
    @ObservationIgnored var onWatchFinished: (@MainActor (WatchSession) -> Void)?

    @ObservationIgnored private var suspensions: Set<Suspension> = []
    @ObservationIgnored private var pendingScrubTime: CMTime?
    @ObservationIgnored private var isSeeking = false
    @ObservationIgnored private var observers: [String: ItemObservers] = [:]
    @ObservationIgnored private var spares: [AVPlayer] = []
    @ObservationIgnored private var audioSessionActive = false
    @ObservationIgnored private var focusedReel: Reel?
    @ObservationIgnored private var watch: WatchMeasurement?
    @ObservationIgnored private var loopCounts: [String: Int] = [:]

    private struct ItemObservers {
        let loop: NSObjectProtocol
        let status: NSKeyValueObservation
        var notifications: [NSObjectProtocol] = []
        var observations: [NSKeyValueObservation] = []
    }

    func focus(on index: Int, in reels: [Reel]) {
        guard reels.indices.contains(index) else { return }
        let focused = reels[index]

        let isNewFocus = focused.id != focusedID
        if isNewFocus {
            isPausedByUser = false
            isScrubbing = false
            pendingScrubTime = nil
            isSpeedHeld = false
            isSpeedLocked = false
            isHoldReleased = false
            // Before the outgoing player can be released and lose its position.
            finishWatch()
        }
        // Pause the outgoing clip before anything else can start.
        for (id, player) in players where id != focused.id {
            player.pause()
        }

        let window = Self.window(around: index, count: reels.count).map { reels[$0] }
        let wanted = Set(window.map(\.id))
        for id in Array(players.keys) where !wanted.contains(id) {
            release(id)
        }
        // `window` lists the focused reel first, so it is loaded first.
        for reel in window where players[reel.id] == nil {
            load(reel)
        }
        for (id, player) in players {
            // 0 lets AVFoundation pick the buffer for the clip being watched.
            player.currentItem?.preferredForwardBufferDuration = id == focused.id ? 0 : Self.preloadBufferDuration
        }

        focusedID = focused.id
        focusedReel = focused
        if isNewFocus {
            startWatch()
        }
        updatePlayback()
    }

    static func window(around index: Int, count: Int) -> [Int] {
        PreloadWindow.indices(around: index, count: count, ahead: preloadAhead, behind: keepBehind)
    }

    func togglePause() {
        isPausedByUser.toggle()
        updatePlayback()
    }

    /// Plays the focused reel at 2× while the viewer holds the side of it,
    /// even if they had paused it.
    func holdForSpeed(_ isHolding: Bool) {
        isSpeedHeld = isHolding
        isHoldReleased = false
        updatePlayback()
    }

    /// Keeps 2× on after the hold ends (swipe down), or returns to 1× (swipe
    /// up, or tapping the badge). Releasing mid-hold also drops the hold's 2×.
    func lockSpeed(_ locked: Bool) {
        isSpeedLocked = locked
        isHoldReleased = !locked && isSpeedHeld
        if locked {
            // Locking means "keep playing like this"; a paused reel would
            // otherwise stop again when the hold ends.
            isPausedByUser = false
        }
        updatePlayback()
    }

    /// While the finger moves, only one seek runs at a time and each new
    /// position replaces any still waiting, so the frame keeps up with the
    /// finger instead of working through stale seeks (Apple's "chase time",
    /// QA1820). Seeks are exact: keyframes are 2 s apart, so a tolerant seek
    /// would jump in steps. Letting go seeks to where the finger lifted and
    /// resumes playback unless the viewer had paused.
    ///
    /// A scrub ends the watch in progress and the next one starts where the
    /// finger lifted, so jumping through the clip is not counted as watching.
    func scrub(_ event: ScrubEvent) {
        guard let focusedID, let player = players[focusedID] else { return }
        switch event {
        case .began:
            finishWatch()
            isScrubbing = true
            updatePlayback()
        case let .moved(seconds):
            guard isScrubbing else { return }
            pendingScrubTime = CMTime(seconds: seconds, preferredTimescale: 600)
            seekToPendingScrubTime(on: player)
        case let .ended(seconds):
            // Already finished by `.began`, except for VoiceOver's single seek.
            finishWatch()
            isScrubbing = false
            pendingScrubTime = nil
            // Supersedes any seek still running.
            player.seek(
                to: CMTime(seconds: seconds, preferredTimescale: 600),
                toleranceBefore: .zero,
                toleranceAfter: .zero
            )
            // The seek completes later, so start from its target rather than
            // the player's current time.
            startWatch(from: seconds)
            updatePlayback()
        }
    }

    private func seekToPendingScrubTime(on player: AVPlayer) {
        guard !isSeeking, let time = pendingScrubTime else { return }
        pendingScrubTime = nil
        isSeeking = true
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak player] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isSeeking = false
                if self.isScrubbing, let player {
                    self.seekToPendingScrubTime(on: player)
                }
            }
        }
    }

    func suspend(_ reason: Suspension) {
        if suspensions.isEmpty {
            // Backgrounding may be the last chance to report this watch.
            finishWatch()
        }
        suspensions.insert(reason)
        updatePlayback()
    }

    func resume(_ reason: Suspension) {
        suspensions.remove(reason)
        if suspensions.isEmpty, watch == nil {
            startWatch()
        }
        updatePlayback()
    }

    func setSuspended(_ reason: Suspension, _ isSuspended: Bool) {
        if isSuspended {
            suspend(reason)
        } else {
            resume(reason)
        }
    }

    func releaseAll() {
        finishWatch()
        focusedReel = nil
        for id in Array(players.keys) {
            release(id)
        }
        focusedID = nil
        updatePlayback()
    }

    // MARK: - Players

    private func load(_ reel: Reel) {
        let player = spares.popLast() ?? Self.makePlayer()
        let item = AVPlayerItem(url: reel.videoURL)
        item.preferredForwardBufferDuration = Self.preloadBufferDuration
        player.replaceCurrentItem(with: item)

        let id = reel.id
        failedIDs.remove(id)
        let loop = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self, weak player] _ in
            // Only the focused player plays, so only it reaches the end.
            player?.seek(to: .zero)
            player?.play()
            Task { @MainActor in self?.loopCounts[id, default: 0] += 1 }
        }
        let status = item.observe(\.status, options: [.new]) { [weak self] item, _ in
            guard item.status == .failed else { return }
            let message = item.error?.localizedDescription ?? "unknown error"
            Task { @MainActor in
                print("[playback] \(id) failed: \(message)")
                self?.failedIDs.insert(id)
            }
        }
        var itemObservers = ItemObservers(loop: loop, status: status)
        #if DEBUG
        (itemObservers.notifications, itemObservers.observations) = Self.diagnostics(for: item, player: player, id: id)
        #endif
        observers[id] = itemObservers
        players[id] = player
    }

    #if DEBUG
    /// Logs AVFoundation's view of each item so a clip that will not play
    /// explains itself in the Xcode console.
    private static func diagnostics(for item: AVPlayerItem, player: AVPlayer, id: String) -> ([NSObjectProtocol], [NSKeyValueObservation]) {
        let name = id.split(separator: "/").last.map(String.init) ?? id
        func log(_ message: String) { print("[playback] \(name): \(message)") }

        let center = NotificationCenter.default
        let notifications = [
            center.addObserver(forName: .AVPlayerItemNewErrorLogEntry, object: item, queue: .main) { _ in
                guard let event = item.errorLog()?.events.last else { return }
                log("HLS error \(event.errorStatusCode) \(event.errorDomain): \(event.errorComment ?? "") \(event.uri ?? "")")
            },
            center.addObserver(forName: .AVPlayerItemNewAccessLogEntry, object: item, queue: .main) { _ in
                guard let event = item.accessLog()?.events.last else { return }
                log("variant \(event.indicatedBitrate) bps, \(event.numberOfStalls) stalls, \(event.numberOfDroppedVideoFrames) dropped, \(event.uri ?? "")")
            },
            center.addObserver(forName: .AVPlayerItemPlaybackStalled, object: item, queue: .main) { _ in
                log("stalled")
            },
            center.addObserver(forName: .AVPlayerItemFailedToPlayToEndTime, object: item, queue: .main) { note in
                log("failed to play to end: \(String(describing: note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey]))")
            },
        ]
        let observations = [
            item.observe(\.status, options: [.new]) { item, _ in
                log("item status \(item.status.rawValue)\(item.error.map { " error: \($0)" } ?? "")")
            },
            player.observe(\.timeControlStatus, options: [.new]) { [weak item] player, _ in
                // The player is pooled; ignore it once it has moved on.
                guard let item, player.currentItem === item else { return }
                let reason = player.reasonForWaitingToPlay?.rawValue ?? "-"
                log("timeControlStatus \(player.timeControlStatus.rawValue) (0 paused, 1 waiting, 2 playing), waiting: \(reason)")
            },
        ]
        return (notifications, observations)
    }
    #endif

    private func release(_ id: String) {
        loopCounts[id] = nil
        guard let player = players.removeValue(forKey: id) else { return }
        player.pause()
        player.replaceCurrentItem(with: nil)
        if let observers = observers.removeValue(forKey: id) {
            NotificationCenter.default.removeObserver(observers.loop)
            observers.status.invalidate()
            observers.notifications.forEach { NotificationCenter.default.removeObserver($0) }
            observers.observations.forEach { $0.invalidate() }
        }
        if spares.count < Self.preloadAhead {
            spares.append(player)
        }
    }

    // MARK: - Watch measurement

    private func startWatch(from seconds: Double? = nil) {
        guard let id = focusedID, suspensions.isEmpty else { return }
        watch = WatchMeasurement(id: id, startSeconds: seconds ?? position(of: id), startLoops: loopCounts[id, default: 0])
    }

    /// Must run while the reel's player still holds its item.
    private func finishWatch() {
        guard let watch else { return }
        self.watch = nil
        guard let reel = focusedReel, reel.id == watch.id, let player = players[watch.id] else { return }

        let durationSeconds = WatchMeasurement.durationSeconds(
            declaredMs: reel.durationMs, itemSeconds: player.currentItem?.duration.seconds
        )
        guard let result = watch.finish(
            atSeconds: position(of: watch.id), loops: loopCounts[watch.id, default: 0], durationSeconds: durationSeconds
        ) else { return }
        onWatchFinished?(WatchSession(
            reel: reel,
            watchedMs: result.watchedMs,
            videoDurationMs: result.videoDurationMs,
            rewatchCount: result.rewatchCount
        ))
    }

    private func position(of id: String) -> Double {
        let seconds = players[id]?.currentTime().seconds ?? 0
        return seconds.isFinite ? seconds : 0
    }

    private static func makePlayer() -> AVPlayer {
        let player = AVPlayer()
        player.actionAtItemEnd = .none
        return player
    }

    private func updatePlayback() {
        guard let focusedID, let player = players[focusedID] else {
            deactivateAudioSession()
            return
        }
        #if DEBUG
        print("[playback] focus \(focusedID.split(separator: "/").last ?? ""): suspensions \(suspensions), pausedByUser \(isPausedByUser), scrubbing \(isScrubbing), fast \(isFastForwarding), \(players.count) loaded")
        #endif
        let isHeldFast = isSpeedHeld && !isHoldReleased
        if suspensions.isEmpty, !isScrubbing, !isPausedByUser || isHeldFast {
            activateAudioSession()
            // play() starts at defaultRate, and changes the rate of a player
            // that is already playing. Set on every play because players are
            // pooled across reels.
            player.defaultRate = isFastForwarding ? Self.fastRate : 1
            player.play()
        } else {
            player.pause()
            // Deactivating blocks the main thread for a moment, which showed
            // as a hitch halfway through swiping to another section. Pausing
            // is enough there; give the audio back only when leaving the app.
            if suspensions.contains(.background) {
                deactivateAudioSession()
            }
        }
    }

    // MARK: - Audio session

    /// `.playback` so clips are audible with the silent switch on. Activated
    /// once rather than per swipe: deactivating while audio is running fails
    /// and delays every swipe, and pausing the outgoing player is what
    /// actually stops bleed.
    private func activateAudioSession() {
        guard !audioSessionActive else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .moviePlayback)
            try session.setActive(true)
            audioSessionActive = true
        } catch {
            print("[playback] could not activate audio session: \(error)")
        }
    }

    private func deactivateAudioSession() {
        guard audioSessionActive else { return }
        for player in players.values {
            player.pause()
        }
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            print("[playback] could not deactivate audio session: \(error)")
        }
        audioSessionActive = false
    }
}

struct WatchSession {
    let reel: Reel
    /// Loops included.
    let watchedMs: Int
    let videoDurationMs: Int
    let rewatchCount: Int
}
