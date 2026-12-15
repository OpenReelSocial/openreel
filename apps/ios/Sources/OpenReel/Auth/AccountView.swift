import OpenReelATProto
import SwiftUI

/// Shows who is signed in and where their data lives, with sign-out.
struct AccountView: View {
    let auth: AuthController
    let session: OAuthSession
    /// Set when the server could not be reached on launch.
    let unavailability: ServerUnavailability?
    let moderation: ModerationController
    /// Presented modally (with a Done button) rather than as a tab.
    var isSheet = true

    @Environment(\.dismiss) private var dismiss
    @State private var isSigningOut = false
    @AppStorage(WatchEventRecorder.sharingKey) private var sharesWatchHistory = false

    private var handle: String {
        session.handle.map { "@\($0.rawValue)" } ?? "Unverified handle"
    }

    private var host: String {
        session.pdsURL.host() ?? session.pdsURL.absoluteString
    }

    var body: some View {
        NavigationStack {
            List {
                if let unavailability {
                    Section {
                        Label(UserFacingError.message(for: unavailability), systemImage: "wifi.exclamationmark")
                            .foregroundStyle(.orange)
                        Button("Try again") {
                            Task { await auth.restore() }
                        }
                        .fontWeight(.semibold)
                    }
                    .monoRows()
                }

                Section {
                    identityHeader
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                }

                Section {
                    NavigationLink {
                        ModerationSettingsView(moderation: moderation)
                    } label: {
                        MonoRowLabel(title: "Moderation", systemImage: "hand.raised",
                                     subtitle: "Choose who moderates and what to blur or hide")
                    }
                    Toggle(isOn: $sharesWatchHistory) {
                        MonoRowLabel(title: "Share watch history", systemImage: "eye",
                                     subtitle: "Your views become public. Feeds ranked by views count them.")
                    }
                    // The app tints controls white, which would hide the knob on an "on" toggle.
                    .tint(.green)
                    .accessibilityHint("Shares each view publicly after you watch for at least \(WatchEventRecorder.minimumWatchMs / 1000) seconds.")
                } header: {
                    sectionHeader("Viewing preferences")
                }
                .monoRows()

                Section {
                    NavigationLink {
                        YourDataView(auth: auth, session: session, moderation: moderation)
                    } label: {
                        MonoRowLabel(title: "Your data", systemImage: "externaldrive",
                                     subtitle: "See what's public and what you can delete")
                    }
                    PolicyLinks()
                } header: {
                    sectionHeader("Privacy")
                }
                .monoRows()

                Section {
                    NavigationLink {
                        AccountMigrationView(auth: auth, session: session)
                    } label: {
                        MonoRowLabel(title: "Move to another server", systemImage: "arrow.right.arrow.left",
                                     subtitle: "Keep your account and followers")
                    }
                    DisclosureGroup {
                        detail("DID", session.did.rawValue)
                        detail("PDS", session.pdsURL.absoluteString)
                        detail("Sign-in server", session.authorizationServer.issuer.absoluteString)
                        if let expiresAt = session.expiresAt {
                            LabeledContent("Token renews", value: expiresAt, format: .relative(presentation: .named))
                                .font(.footnote)
                        }
                    } label: {
                        MonoRowLabel(title: "Technical details", systemImage: "server.rack")
                    }
                } header: {
                    sectionHeader("Account server")
                }
                .monoRows()

                Section {
                    Button {
                        isSigningOut = true
                        Task {
                            await auth.signOut()
                            dismiss()
                        }
                    } label: {
                        Text("Sign out")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(MonoTheme.destructive)
                            .frame(maxWidth: .infinity)
                    }
                    .disabled(isSigningOut)
                }
                .monoRows()
            }
            .monoList()
            .navigationTitle("Account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if isSheet {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { dismiss() }
                            .fontWeight(.semibold)
                    }
                }
            }
        }
    }

    /// Who is signed in, and where the account lives.
    private var identityHeader: some View {
        VStack(spacing: 10) {
            Text(String((session.handle?.rawValue ?? "?").prefix(1)).uppercased())
                .font(.system(size: 30, weight: .heavy))
                .foregroundStyle(MonoTheme.primary)
                .frame(width: 72, height: 72)
                .background(MonoTheme.rowFill, in: Circle())
                .accessibilityHidden(true)
            Text(handle)
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(MonoTheme.primary)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .textSelection(.enabled)
            Text("Your server is \(host)")
                .font(.subheadline)
                .foregroundStyle(MonoTheme.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(MonoTheme.secondary)
            .textCase(nil)
    }

    private func detail(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.caption)
                .foregroundStyle(MonoTheme.secondary)
            Text(value)
                .font(.footnote.monospaced())
                .foregroundStyle(MonoTheme.primary)
                .textSelection(.enabled)
        }
        .padding(.vertical, 2)
    }
}
