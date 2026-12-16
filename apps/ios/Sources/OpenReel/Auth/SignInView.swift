import SwiftUI

/// Every path hands off to the server's own pages in the browser, so the app
/// never handles a password.
@MainActor
struct SignInView: View {
    let auth: AuthController

    enum Route: Hashable {
        case signIn
        case anotherServer
        case policy(Policy)
    }

    @State private var path: [Route] = []
    /// Kept here so typed text survives the browser handoff and its failure.
    @State private var identifier = ""
    @State private var server = ""

    var body: some View {
        NavigationStack(path: $path) {
            landing
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: Route.self) { route in
                    switch route {
                    case .signIn:
                        SignInFormView(auth: auth, identifier: $identifier)
                    case .anotherServer:
                        CreateAccountServerView(auth: auth, server: $server)
                    case let .policy(policy):
                        PolicyView(policy: policy)
                    }
                }
        }
        .tint(MonoTheme.primary)
    }

    private var landing: some View {
        VStack(spacing: 0) {
            Spacer()
            VStack(spacing: 18) {
                OpenReelMark(size: 96)
                Text("OpenReel")
                    .font(.system(size: 42, weight: .heavy))
                    .tracking(-0.5)
                    .foregroundStyle(MonoTheme.primary)
                    .accessibilityAddTraits(.isHeader)
                Text("Short videos on an open network.\nYou choose your feed.")
                    .font(.system(size: 17, weight: .medium))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(MonoTheme.secondary)
            }
            Spacer()

            OnboardingStatus(isWorking: auth.isSigningIn, message: auth.signedOutMessage) { auth.cancelSignIn() }
                .padding(.bottom, 16)

            VStack(spacing: 12) {
                Button("Create account") {
                    auth.createAccount(server: AppAuthConfiguration.defaultServer.absoluteString)
                }
                .buttonStyle(.pill)
                .accessibilityHint("Creates your account on \(AppAuthConfiguration.defaultServerName).")

                NavigationLink("Sign in", value: Route.signIn)
                    .buttonStyle(.secondaryPill)

                NavigationLink(value: Route.anotherServer) {
                    Text("Sign up on another server")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(MonoTheme.primary)
                        .padding(.vertical, 6)
                }
            }
            .disabled(auth.isSigningIn)

            finePrint
                .padding(.top, 20)
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MonoTheme.background.ignoresSafeArea())
    }

    private var finePrint: some View {
        VStack(spacing: 8) {
            Text(PublicDataNotice.signIn)
                .multilineTextAlignment(.center)
                .foregroundStyle(MonoTheme.secondary)
            HStack(spacing: 6) {
                NavigationLink(Policy.privacy.title, value: Route.policy(.privacy))
                Text("·").foregroundStyle(MonoTheme.secondary)
                NavigationLink(Policy.moderation.title, value: Route.policy(.moderation))
            }
            .fontWeight(.semibold)
            .foregroundStyle(MonoTheme.primary)
        }
        .font(.caption)
    }
}

@MainActor
struct SignInFormView: View {
    let auth: AuthController
    @Binding var identifier: String

    /// Errors are shown here only for an attempt made from this screen.
    @State private var submitted = false

    private var message: String? {
        submitted ? auth.signedOutMessage : nil
    }

    var body: some View {
        OnboardingFormScreen(
            title: "Sign in",
            subtitle: "Enter your handle or server address. Any AT Protocol account works, including Bluesky. Sign in and approve OpenReel on your server's page. We never see your password.",
            placeholder: AppAuthConfiguration.signInPlaceholder,
            text: $identifier,
            isWorking: auth.isSigningIn,
            message: message,
            onCancel: { auth.cancelSignIn() },
            onSubmit: {
                submitted = true
                auth.signIn(identifier: identifier)
            }
        ) {
            EmptyView()
        }
    }
}

@MainActor
struct CreateAccountServerView: View {
    let auth: AuthController
    @Binding var server: String

    /// Errors are shown here only for an attempt made from this screen.
    @State private var submitted = false

    private var message: String? {
        submitted ? auth.signedOutMessage : nil
    }

    var body: some View {
        OnboardingFormScreen(
            title: "Pick a server",
            subtitle: "Enter the address of any AT Protocol server open for sign-ups. Create your account on its page, then approve OpenReel. You can move your account to another server later.",
            placeholder: "pds.example.com",
            text: $server,
            isWorking: auth.isSigningIn,
            message: message,
            onCancel: { auth.cancelSignIn() },
            onSubmit: {
                submitted = true
                auth.createAccount(server: server)
            }
        ) {
            EmptyView()
        }
    }
}
