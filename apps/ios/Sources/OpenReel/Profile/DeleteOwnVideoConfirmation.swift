import OpenReelATProto
import SwiftUI

/// Confirms deleting one of the viewer's own videos (held on their profile's
/// grid), deletes it, and says so if it fails.
@MainActor
struct DeleteOwnVideoConfirmation: ViewModifier {
    @Binding var reel: Reel?
    let store: ProfileStore
    /// The signed-in account's session; `nil` on someone else's profile.
    let manager: ATProtoSessionManager?

    @State private var errorMessage: String?

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "Delete Video?",
                isPresented: Binding(get: { reel != nil }, set: { if !$0 { reel = nil } }),
                titleVisibility: .visible,
                presenting: reel
            ) { target in
                Button("Delete Video", role: .destructive) { delete(target) }
            } message: { _ in
                Text("Deletes the video from your account and from OpenReel. Copies other apps or people already made aren't affected.")
            }
            .alert(
                "Couldn't Delete Video",
                isPresented: Binding(get: { errorMessage != nil }, set: { if !$0 { errorMessage = nil } })
            ) {
                Button("OK", role: .cancel) {}
            } message: {
                Text(errorMessage ?? "")
            }
    }

    private func delete(_ target: Reel) {
        guard let manager else { return }
        Task {
            do {
                try await store.deleteOwnPost(target, using: manager)
            } catch {
                errorMessage = UserFacingError.message(for: error)
            }
        }
    }
}
