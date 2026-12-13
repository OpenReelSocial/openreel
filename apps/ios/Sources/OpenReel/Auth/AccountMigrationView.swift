import OpenReelATProto
import SwiftUI

/// Moves the signed-in account to another PDS, one confirmed step at a time.
/// Opened from Account. The checklist at the top shows where the move is;
/// the section under it asks for whatever the next step needs.
struct AccountMigrationView: View {
    let auth: AuthController
    let session: OAuthSession

    @State private var controller: AccountMigrationController
    @State private var address = ""
    @State private var handle = ""
    @State private var email = ""
    @State private var password = ""
    @State private var inviteCode = ""
    @State private var code = ""
    @State private var destinationPassword = ""
    @State private var confirmingCancel = false

    init(auth: AuthController, session: OAuthSession) {
        self.auth = auth
        self.session = session
        _controller = State(initialValue: AccountMigrationController(auth: auth))
    }

    var body: some View {
        Form {
            Section {
                Text("Your account moves to a server you choose. Your DID stays the same, so followers, likes, comments, and links to your videos keep working. Nothing changes for your current server until your new one holds a checked copy of everything.")
                    .font(.callout)
                    .foregroundStyle(MonoTheme.secondary)
            }

            if controller.isLoading {
                Section { ProgressView() }
            } else {
                checklist
                nextStep
            }

            if let message = controller.errorMessage {
                Section {
                    Label(message, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.red)
                }
            }

            if controller.needsDestinationPassword, let state = controller.state {
                Section {
                    SecureField("Password for \(state.destination.host)", text: $destinationPassword)
                        .textContentType(.password)
                    Button("Sign In to \(state.destination.host)") {
                        controller.reauthenticateDestination(password: destinationPassword)
                        destinationPassword = ""
                    }
                    .disabled(destinationPassword.isEmpty || controller.isWorking)
                } footer: {
                    Text("The password you chose when the move started. Sent only to \(state.destination.host).")
                }
            }

            if controller.canCancel {
                Section {
                    Button("Stop Moving", role: .destructive) { confirmingCancel = true }
                        .disabled(controller.isWorking)
                } footer: {
                    Text("Your account stays where it is. If an account was already created on the new server, it stays there, deactivated.")
                }
            }
        }
        .navigationTitle("Move Account")
        .navigationBarTitleDisplayMode(.inline)
        .task { await controller.load() }
        .confirmationDialog("Stop moving your account?", isPresented: $confirmingCancel, titleVisibility: .visible) {
            Button("Stop Moving", role: .destructive) { controller.cancel() }
        }
    }

    // MARK: - Checklist

    private var phase: AccountMigrationPhase? { controller.state?.phase }

    private var checklist: some View {
        Section {
            row("Create account on \(destinationHost)", done: phase != nil,
                active: controller.isWorking && phase == nil && controller.destination != nil)
            row(copyTitle, done: phase.map { $0 >= .dataCopied } ?? false,
                active: controller.copyStage != nil)
            row("Confirm by email", done: phase.map { $0 >= .identityUpdated } ?? false,
                active: false)
            row("Point your identity at \(destinationHost)", done: phase.map { $0 >= .identityUpdated } ?? false,
                active: controller.isWorking && phase == .confirmationRequested)
            row("Activate on \(destinationHost)", done: phase == .activated,
                active: controller.isWorking && phase == .identityUpdated)
        } header: {
            Text("Steps")
        }
    }

    private var destinationHost: String {
        controller.state?.destination.host ?? controller.destination?.host ?? "new server"
    }

    private var copyTitle: String {
        switch controller.copyStage {
        case .repository: return "Copying posts, follows, and likes"
        case let .blobs(copied, total): return "Copying videos and images (\(copied) of \(total))"
        case .verifying: return "Checking the copy"
        case nil:
            if let verification = controller.state?.verification {
                return "Copied \(verification.records) records and \(verification.importedBlobs) files"
            }
            return "Copy posts, videos, follows, and likes"
        }
    }

    private func row(_ title: String, done: Bool, active: Bool) -> some View {
        HStack(spacing: 12) {
            if active {
                ProgressView()
            } else {
                Image(systemName: done ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(done ? MonoTheme.primary : MonoTheme.secondary)
            }
            Text(title)
                .foregroundStyle(done || active ? MonoTheme.primary : MonoTheme.secondary)
        }
    }

    // MARK: - Next step

    @ViewBuilder
    private var nextStep: some View {
        if let state = controller.state {
            switch state.phase {
            case .accountCreated:
                Section {
                    Button("Copy Again") { controller.copy() }
                        .disabled(controller.isWorking)
                } footer: {
                    Text("The copy did not finish. Copying again picks up where it stopped.")
                }
            case .dataCopied, .confirmationRequested:
                confirmationStep(state)
            case .identityUpdated:
                Section {
                    Button("Activate on \(state.destination.host)") { controller.activate() }
                        .disabled(controller.isWorking)
                } footer: {
                    Text("Your identity already points to \(state.destination.host). Activating the account there finishes the move.")
                }
            case .activated:
                finishedStep(state)
            }
        } else if !controller.hasIdentityPermission {
            Section {
                Button("Allow Identity Changes") { controller.grantPermission() }
                    .disabled(controller.isWorking)
            } header: {
                Text("Permission")
            } footer: {
                Text("Moving changes your identity record, which OpenReel cannot do with the access you gave it at sign-in. \(session.pdsURL.host() ?? "Your server") will ask you to approve it. You can stop before anything changes.")
            }
        } else if let destination = controller.destination {
            accountStep(destination)
        } else {
            Section {
                TextField("pds.example.com", text: $address)
                    .textContentType(.URL)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit(chooseServer)
                Button("Continue", action: chooseServer)
                    .disabled(address.trimmingCharacters(in: .whitespaces).isEmpty || controller.isWorking)
            } header: {
                Text("New server")
            } footer: {
                Text("The address of a PDS that accepts accounts moving in. OpenReel shows your account again once that server is on the network it reads from.")
            }
        }
    }

    private func chooseServer() {
        controller.chooseServer(address)
    }

    private func accountStep(_ destination: MigrationDestination) -> some View {
        Section {
            LabeledContent("Server", value: destination.host)
            TextField("Handle", text: $handle)
                .textContentType(.username)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            TextField("Email", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            SecureField("New password", text: $password)
                .textContentType(.newPassword)
            if destination.inviteCodeRequired {
                TextField("Invite code", text: $inviteCode)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
            }
            Button("Create Account and Copy") {
                controller.createAccount(handle: handle, email: email, password: password, inviteCode: inviteCode)
                password = ""
            }
            .disabled(!canCreate(destination) || controller.isWorking)
            Button("Choose a Different Server") {
                controller.clearServer()
            }
            .disabled(controller.isWorking)
        } header: {
            Text("Your account on \(destination.host)")
        } footer: {
            Text("The password is for your account on \(destination.host); you will sign in there with it after the move. OpenReel sends it only to that server and does not store it. Your handle changes; your DID does not.")
        }
        .onAppear {
            if handle.isEmpty { handle = destination.suggestedHandle(for: session.handle) }
        }
    }

    private func canCreate(_ destination: MigrationDestination) -> Bool {
        !handle.isEmpty && email.contains("@") && password.count >= 8
            && (!destination.inviteCodeRequired || !inviteCode.trimmingCharacters(in: .whitespaces).isEmpty)
    }

    @ViewBuilder
    private func confirmationStep(_ state: AccountMigrationState) -> some View {
        let source = state.sourcePDS.host() ?? state.sourcePDS.absoluteString
        if !controller.hasIdentityPermission {
            Section {
                Button("Allow Identity Changes") { controller.grantPermission() }
                    .disabled(controller.isWorking)
            } footer: {
                Text("\(source) needs to approve OpenReel changing your identity before it can send the code.")
            }
        } else if state.phase == .dataCopied {
            Section {
                Button("Email Me a Code") { controller.requestCode() }
                    .disabled(controller.isWorking)
            } footer: {
                Text("\(source) emails a one-time code to the address on your account. The code approves pointing your identity at \(state.destination.host).")
            }
        } else {
            Section {
                TextField("Code", text: $code)
                    .textContentType(.oneTimeCode)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                Button("Switch to \(state.destination.host)") {
                    controller.switchServers(code: code)
                }
                .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty || controller.isWorking)
                Button("Send a New Code") { controller.requestCode() }
                    .disabled(controller.isWorking)
            } header: {
                Text("Code from \(source)")
            } footer: {
                Text("Codes expire after about an hour. If no email arrives, your server may not send mail; its operator can read the code for you. The copy is checked again before switching, so anything you posted since is not left behind.")
            }
        }
    }

    private func finishedStep(_ state: AccountMigrationState) -> some View {
        Section {
            Button("Sign In to \(state.destination.host)") { controller.signInToNewServer() }
                .disabled(controller.isWorking)
        } header: {
            Text("Moved")
        } footer: {
            Text("Your account now lives on \(state.destination.host) as @\(state.handle). Sign in there with the password you chose. Your account on \(state.sourcePDS.host() ?? "your old server") is still active but no longer used for your identity; deactivate or delete it from that server's own settings.")
        }
    }
}
