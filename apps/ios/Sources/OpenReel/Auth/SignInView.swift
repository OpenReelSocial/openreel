import SwiftUI

/// Onboarding (project plan §5.6.2): create an account on OpenReel's server
/// in one tap or on another server, or sign in to an existing account. Every
/// path hands off to the server's own pages in the browser, so the app never
/// handles a password.
@MainActor
struct SignInView: View {
    let auth: AuthController

    @State private var identifier = ""

    private var isWorking: Bool {
        if case .signingIn = auth.phase { return true }
        return false
    }

    private var message: String? {
        if case let .signedOut(message) = auth.phase { return message }
        return nil
    }

    var body: some View {
        NavigationStack {
            Form {
                if isWorking {
                    Section {
                        HStack {
                            ProgressView()
                            Text("Waiting for your server…")
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button("Cancel") { auth.cancelSignIn() }
                        }
                    }
                } else if let message {
                    Section {
                        Label(message, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(.red)
                    }
                }

                Section {
                    Button {
                        auth.createAccount(server: AppAuthConfiguration.defaultServer.absoluteString)
                    } label: {
                        Text("Create Account").fontWeight(.semibold)
                    }
                    NavigationLink("Use Another Server") {
                        CreateAccountServerView(auth: auth)
                    }
                } header: {
                    Text("New to OpenReel")
                } footer: {
                    Text("Your account is hosted on \(AppAuthConfiguration.defaultServerName) and your handle looks like \(AppAuthConfiguration.newHandleExample). You choose the handle and password on the server's page, which may ask for an invite code.")
                }
                .disabled(isWorking)

                Section {
                    TextField(AppAuthConfiguration.signInPlaceholder, text: $identifier)
                        .textContentType(.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .submitLabel(.go)
                        .onSubmit(signIn)
                    Button("Sign In", action: signIn)
                        .disabled(identifier.trimmingCharacters(in: .whitespaces).isEmpty)
                } header: {
                    Text("Have an Account")
                } footer: {
                    Text("Sign in with any AT Protocol account. You will be sent to your server to approve OpenReel.")
                }
                .disabled(isWorking)

                Section {
                    PolicyLinks()
                } header: {
                    Text("Before You Start")
                } footer: {
                    Text(PublicDataNotice.signIn)
                }
            }
            .navigationTitle("OpenReel")
        }
    }

    private func signIn() {
        guard !isWorking else { return }
        auth.signIn(identifier: identifier)
    }
}

/// "Use Another Server": the address of any PDS that allows sign-up.
@MainActor
struct CreateAccountServerView: View {
    let auth: AuthController

    @State private var server = ""
    /// Errors are shown here only for an attempt made from this screen.
    @State private var submitted = false
    @FocusState private var fieldFocused: Bool

    private var isWorking: Bool {
        if case .signingIn = auth.phase { return true }
        return false
    }

    private var message: String? {
        guard submitted, case let .signedOut(message) = auth.phase else { return nil }
        return message
    }

    var body: some View {
        Form {
            Section {
                TextField("pds.example.com", text: $server)
                    .textContentType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.go)
                    .focused($fieldFocused)
                    .onSubmit(submit)
                    .disabled(isWorking)
            } header: {
                Text("Server")
            } footer: {
                Text("Any AT Protocol server that allows sign-up. You create the account on its page, where your handle usually ends in the server's domain, then approve OpenReel. You can move the account to another server later.")
            }

            if let message {
                Section {
                    Label(message, systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.red)
                }
            }

            Section {
                if isWorking {
                    HStack {
                        ProgressView()
                        Text("Waiting for your server…")
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button("Cancel") { auth.cancelSignIn() }
                    }
                } else {
                    Button("Continue", action: submit)
                        .disabled(server.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .navigationTitle("Another Server")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { fieldFocused = true }
    }

    private func submit() {
        guard !isWorking else { return }
        submitted = true
        auth.createAccount(server: server)
    }
}
