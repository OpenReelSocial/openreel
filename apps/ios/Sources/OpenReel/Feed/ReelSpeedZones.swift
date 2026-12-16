import SwiftUI
import UIKit

/// Hold either edge of a reel to play at 2×; without lifting, swipe down to
/// lock 2× or up to drop back to 1×.
///
/// The hold is a UIKit long press rather than a SwiftUI long press sequenced
/// into a drag: SwiftUI treats that sequence as a drag from the first touch,
/// which stops the feed's scroll view from paging, while a long press simply
/// fails once the finger moves. Bridging UIKit recognizers needs iOS 18, so
/// on iOS 17 a plain SwiftUI long press, which also fails once the finger
/// moves, toggles the lock instead: hold an edge to lock 2×, hold again to
/// return to 1×. There is no temporary hold or swipe there.
struct ReelSpeedZones: View {
    let isLocked: Bool
    let onHold: (Bool) -> Void
    let onLock: (Bool) -> Void

    private static let widthFraction = 0.28

    var body: some View {
        GeometryReader { geometry in
            HStack(spacing: 0) {
                zone.frame(width: geometry.size.width * Self.widthFraction)
                Spacer(minLength: 0)
                zone.frame(width: geometry.size.width * Self.widthFraction)
            }
        }
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var zone: some View {
        if #available(iOS 18.0, *) {
            Color.clear
                .contentShape(Rectangle())
                .gesture(SpeedHoldGesture(onHold: onHold, onLock: onLock))
        } else {
            Color.clear
                .contentShape(Rectangle())
                .gesture(
                    LongPressGesture(minimumDuration: SpeedHold.duration, maximumDistance: SpeedHold.slop)
                        .onEnded { _ in onLock(!isLocked) }
                )
        }
    }
}

private enum SpeedHold {
    static let duration: TimeInterval = 0.3
    /// How far the finger may move before the iOS 17 press fails and the
    /// feed pages instead.
    static let slop: CGFloat = 10
}

@available(iOS 18.0, *)
private struct SpeedHoldGesture: UIGestureRecognizerRepresentable {
    let onHold: (Bool) -> Void
    let onLock: (Bool) -> Void

    private static let swipeDistance: CGFloat = 50

    final class Coordinator {
        var start: CGPoint = .zero
        /// So each swipe sends once.
        var lastLock: Bool?
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator()
    }

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let recognizer = UILongPressGestureRecognizer()
        recognizer.minimumPressDuration = SpeedHold.duration
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        let location = recognizer.location(in: recognizer.view)
        let coordinator = context.coordinator
        switch recognizer.state {
        case .began:
            coordinator.start = location
            coordinator.lastLock = nil
            onHold(true)
        case .changed:
            guard let lock = Self.lock(forVerticalTravel: location.y - coordinator.start.y),
                  lock != coordinator.lastLock
            else { return }
            coordinator.lastLock = lock
            onLock(lock)
        case .ended, .cancelled:
            onHold(false)
        default:
            break
        }
    }

    static func lock(forVerticalTravel travel: CGFloat) -> Bool? {
        if travel > swipeDistance { return true }
        if travel < -swipeDistance { return false }
        return nil
    }
}

struct ReelSpeedBadge: View {
    let isHeld: Bool
    let isLocked: Bool

    var body: some View {
        VStack(spacing: 2) {
            Label(isLocked ? "2× locked" : "2×", systemImage: isLocked ? "lock.fill" : "forward.fill")
                .font(.caption.weight(.semibold))
            if let hint {
                Text(hint)
                    .font(.caption2)
                    .foregroundStyle(MonoTheme.overlayText)
            }
        }
        .foregroundStyle(MonoTheme.primary)
        // No backing, so a shadow keeps it legible on bright video.
        .shadow(color: MonoTheme.scrim.opacity(0.6), radius: 3)
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
    }

    private var hint: String? {
        switch (isHeld, isLocked) {
        case (true, false): "Swipe down to lock"
        case (true, true): "Swipe up to release"
        case (false, _): nil
        }
    }
}
