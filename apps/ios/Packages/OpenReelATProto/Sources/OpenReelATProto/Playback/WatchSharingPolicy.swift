import Foundation

/// When a finished watch is published as a `social.openreel.engagement.watchEvent`
/// record, and what that record says. Repositories are public, so a record
/// is only written for a signed-in viewer who turned on sharing, and only for
/// a watch long enough to be a view. The app's `WatchEventRecorder` reads the
/// opt-in and the session and writes the record.
public enum WatchSharingPolicy {
    /// A shorter watch is a scroll past, not a view.
    public static let minimumWatchMs = 2_000

    /// The record to publish for a watch, or `nil` when nothing should be
    /// written. The feed has no mute control, so clips always play with sound.
    public static func record(
        subject: StrongRef,
        watchedMs: Int,
        videoDurationMs: Int,
        rewatchCount: Int,
        context: String,
        sharingEnabled: Bool,
        signedIn: Bool,
        createdAt: Date = Date()
    ) -> WatchEventRecord? {
        guard sharingEnabled, signedIn, watchedMs >= minimumWatchMs else { return nil }
        return WatchEventRecord(
            subject: subject,
            watchDurationMs: watchedMs,
            videoDurationMs: videoDurationMs,
            soundEnabled: true,
            rewatchCount: rewatchCount,
            context: context,
            createdAt: createdAt
        )
    }
}
