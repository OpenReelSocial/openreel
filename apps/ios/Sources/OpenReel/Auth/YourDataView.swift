import OpenReelATProto
import SwiftUI

/// Account > Your Data: what is public, deleting OpenReel records from the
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
            case .deleteWatchHistory: "Delete Watch History"
            case .deleteAllData: "Delete All OpenReel Data"
            case .requestAccountDeletion: "Request Account Deletion"
            }
        }

        var confirmation: String {
            switch self {
            case .deleteWatchHistory:
                "Deletes every watch event you published and turns off Share Watch History. Copies other services already made aren't affected."
            case .deleteAllData:
                "Deletes your videos, comments, likes, and watch events from your account, and turns off Share Watch History. Your follows and your account stay. This can't be undone."
            case .requestAccountDeletion:
                "Sends the operator of your server a request, from this account, to delete it with everything OpenReel stored from it. An operator does this by hand; until then the account keeps working."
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
            } header: {
                Text("What's public")
            } footer: {
                Text("Watch events are public too while Share Watch History is on.")
            }

            Section {
                deletionButton(.deleteWatchHistory)
                deletionButton(.deleteAllData)
            } header: {
                Text("Your OpenReel data")
            } footer: {
                Text("Deletes records from your account on \(serverName). OpenReel removes them from feeds and deletes the videos' streaming copies once your server announces the deletion, usually within a minute. To delete one video, hold it on your profile.")
            }

            Section {
                if isOnOpenReelServer {
                    deletionButton(.requestAccountDeletion)
                } else {
                    Text("Your account is hosted on \(serverName), not by OpenReel. Delete it in that server's own settings; when it's deleted, OpenReel removes everything it stored from it.")
                        .font(.subheadline)
                }
            } header: {
                Text("Account")
            } footer: {
                if isOnOpenReelServer {
                    Text("Servers normally confirm deletion with an emailed code, but OpenReel's servers don't send email yet, so an operator deletes the account for you. Deletion can't be undone. Your DID's history stays in the PLC directory.")
                }
            }

            if running != nil || result != nil || errorMessage != nil {
                Section {
                    if let running {
                        HStack {
                            ProgressView()
                            Text(running == .requestAccountDeletion ? "Sending…" : "Deleted \(deletedCount)…")
                                .foregroundStyle(MonoTheme.secondary)
                        }
                    }
                    if let result {
                        Text(result)
                    }
                    if let errorMessage {
                        Label(errorMessage, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                }
            }

            Section("Policies") {
                PolicyLinks()
            }
        }
        .navigationTitle("Your Data")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog(
            confirming?.title ?? "",
            isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
            titleVisibility: .visible,
            presenting: confirming
        ) { action in
            Button(action == .requestAccountDeletion ? "Send Request" : "Delete", role: .destructive) {
                run(action)
            }
        } message: { action in
            Text(action.confirmation)
        }
    }

    private func deletionButton(_ action: Action) -> some View {
        Button(action.title, role: .destructive) { confirming = action }
            .disabled(running != nil)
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
                    result = total == 0 ? "There was nothing to delete." : "Deleted \(total) record\(total == 1 ? "" : "s")."
                case .requestAccountDeletion:
                    let report = try await manager.requestAccountDeletion(labeler: labeler)
                    result = "Request sent (reference \(report.id)). The operator will delete your account; you can keep using it until then."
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
            return "Your server didn't delete some records. Try again later."
        case DataDeletionError.notOwnRecord:
            return "Your server listed records from another account, so nothing more was deleted."
        default:
            return "Not everything was deleted. \(UserFacingError.message(for: error)) Try again to delete the rest."
        }
    }
}
