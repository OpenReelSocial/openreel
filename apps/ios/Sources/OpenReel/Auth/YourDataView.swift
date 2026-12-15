import OpenReelATProto
import SwiftUI

/// Account > Your data: what is public, deleting OpenReel records from the
/// account's repository, and asking for the account to be deleted (ADR-0016).
@MainActor
struct YourDataView: View {
    let auth: AuthController
    let session: OAuthSession
    let moderation: ModerationController

    @AppStorage(WatchEventRecorder.sharingKey) private var sharesWatchHistory = false
    @State private var confirming: Action?
    @State private var running: Action?
    @State private var deletedCount = 0
    @State private var result: String?
    @State private var errorMessage: String?

    enum Action: Identifiable {
        case deleteWatchHistory
        case deleteAllData
        case requestAccountDeletion

        var id: Self { self }

        var title: String {
            switch self {
            case .deleteWatchHistory: "Delete watch history"
            case .deleteAllData: "Delete all OpenReel data"
            case .requestAccountDeletion: "Request account deletion"
            }
        }

        var confirmation: String {
            switch self {
            case .deleteWatchHistory:
                "This deletes every watch event you've shared and turns off Share watch history. Other services may still have copies."
            case .deleteAllData:
                "This deletes your OpenReel videos, comments, likes, and watch events. It also turns off Share watch history. You keep your account and follows. You can't undo this."
            case .requestAccountDeletion:
                "Send a request from this account asking your server operator to delete it and all its OpenReel data? You can use the account until the operator deletes it."
            }
        }
    }

    /// Whether the account is on this build's OpenReel PDS (or another under
    /// the same domain, such as the second PDS), whose operator reads
    /// deletion requests.
    private var isOnOpenReelServer: Bool {
        guard let host = session.pdsURL.host()?.lowercased(),
              let ours = Backend.current.pdsURL.host()?.lowercased()
        else { return false }
        return host == ours || host.hasSuffix(".\(ours)")
    }

    private var serverName: String {
        session.pdsURL.host() ?? session.pdsURL.absoluteString
    }

    var body: some View {
        List {
            Section {
                Text(PublicDataNotice.signIn)
                    .font(.subheadline)
                    .foregroundStyle(MonoTheme.primary)
                    .padding(.vertical, 4)
            } header: {
                header("What's public")
            } footer: {
                Text("Share watch history is off by default. When it's on, each watch event is public.")
            }
            .monoRows()

            Section {
                deletionButton(.deleteWatchHistory)
                deletionButton(.deleteAllData)
            } header: {
                header("Delete data")
            } footer: {
                Text("This deletes records from your account on \(serverName). When your server notifies us, we remove deleted posts from feeds and erase their streaming copies. This usually takes less than a minute. To delete one video, press and hold it on your profile.")
            }
            .monoRows()

            Section {
                if isOnOpenReelServer {
                    deletionButton(.requestAccountDeletion)
                } else {
                    Text("Your account is on \(serverName). Use that server's settings to delete it. OpenReel then removes all the data it stored for that account.")
                        .font(.subheadline)
                }
            } header: {
                header("Delete your account")
            } footer: {
                if isOnOpenReelServer {
                    Text("OpenReel's servers can't send email yet, so an operator handles deletion. You can't undo it. Your DID's history stays in the PLC directory.")
                }
            }
            .monoRows()

            if running != nil || result != nil || errorMessage != nil {
                Section {
                    if let running {
                        HStack {
                            ProgressView().tint(MonoTheme.primary)
                            Text(running == .requestAccountDeletion ? "Sending request…" : "Deleted \(deletedCount)…")
                                .foregroundStyle(MonoTheme.secondary)
                        }
                    }
                    if let result {
                        Text(result)
                            .foregroundStyle(MonoTheme.primary)
                    }
                    if let errorMessage {
                        Label(errorMessage, systemImage: "exclamationmark.circle.fill")
                            .foregroundStyle(MonoTheme.destructive)
                    }
                }
                .monoRows()
            }

            Section {
                PolicyLinks()
            } header: {
                header("Policies")
            }
            .monoRows()
        }
        .monoList()
        .navigationTitle("Your data")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(
            confirming?.title ?? "",
            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
            titleVisibility: .visible,
            presenting: confirming
        ) { action in
            Button(action == .requestAccountDeletion ? "Send request" : "Delete", role: .destructive) {
                run(action)
            }
        } message: { action in
            Text(action.confirmation)
        }
    }

    private func deletionButton(_ action: Action) -> some View {
        Button { confirming = action } label: {
            Text(action.title)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(MonoTheme.destructive)
        }
        .disabled(running != nil)
    }

    private func header(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(MonoTheme.secondary)
            .textCase(nil)
    }

    private func run(_ action: Action) {
        guard running == nil else { return }
        running = action
        deletedCount = 0
        result = nil
        errorMessage = nil
        let manager = auth.manager
        let labeler = moderation.baselineLabelerDID
        Task {
            defer { running = nil }
            do {
                switch action {
                case .deleteWatchHistory, .deleteAllData:
                    // Stop new watch events first, so none arrive behind the deletion.
                    sharesWatchHistory = false
                    let collections: [OpenReelCollection] = action == .deleteWatchHistory ? [.watchEvent] : OpenReelCollection.allCases
                    let total = try await manager.deleteAllRecords(in: collections) { count in
                        Task { @MainActor in deletedCount = count }
                    }
                    result = total == 0 ? "Nothing to delete." : "Deleted \(total) record\(total == 1 ? "" : "s")."
                case .requestAccountDeletion:
                    let report = try await manager.requestAccountDeletion(labeler: labeler)
                    result = "Request sent (reference \(report.id)). You can use your account until the operator deletes it."
                }
            } catch {
                errorMessage = action == .requestAccountDeletion
                    ? ModerationController.message(forReportError: error)
                    : Self.message(forDeletionError: error)
            }
        }
    }

    private static func message(forDeletionError error: Error) -> String {
        switch error {
        case DataDeletionError.recordsNotDeleted:
            return "Your server couldn't delete some records. Try again later."
        case DataDeletionError.notOwnRecord:
            return "Deletion stopped because your server listed another account's records."
        default:
            return "Some records remain. \(UserFacingError.message(for: error)) Try again to delete the rest."
        }
    }
}
