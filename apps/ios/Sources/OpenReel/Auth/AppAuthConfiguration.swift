import Foundation
import OpenReelATProto

/// Where this build signs in. Debug builds sign in against `Backend.current`:
/// on a deployed backend (AWS by default, or the Hetzner dev server) as a
/// native client whose metadata that server hosts, on the local Compose stack
/// (`OPENREEL_BACKEND=local`) as the spec's loopback client. Release builds are the published native client whose metadata
/// lives at `clientID`.
enum AppAuthConfiguration {
    #if DEBUG
    /// Deployed backends' nginx serves the metadata document
    /// (`infra/aws/nginx/openreel.conf`,
    /// `infra/dev-server/nginx/openreel.zackmurry.com`), and each redirect
    /// scheme is that host reversed. The loopback client is not used there: in the
    /// Simulator, sign-in hung after the server's redirect to
    /// `http://127.0.0.1`, while a custom-scheme redirect is handed back by
    /// `ASWebAuthenticationSession` itself.
    static let client: OAuthClientConfiguration = {
        switch Backend.current {
        case .localStack:
            // Declares the account-migration scope so a step-up can ask for it.
            return .loopback(
                redirectURI: URL(string: "http://127.0.0.1/oauth/callback")!,
                declaredScope: OAuthClientConfiguration.accountMigrationScope
            )
        case .devServer:
            return OAuthClientConfiguration(
                clientID: "https://openreel.zackmurry.com/oauth/ios-client-metadata.json",
                redirectURI: "com.zackmurry.openreel:/oauth/callback"
            )
        case .aws:
            return OAuthClientConfiguration(
                clientID: "https://dev.openreel.social/oauth/ios-client-metadata.json",
                redirectURI: "social.openreel.dev:/oauth/callback"
            )
        }
    }()

    /// Every deployment runs a private PLC directory, so DIDs resolve there
    /// rather than at plc.directory; handles resolve through the PDS.
    static let identity = IdentityResolverConfiguration(
        plcDirectoryURL: Backend.current.plcURL,
        handleResolverURL: Backend.current.pdsURL,
        allowInsecureLocalhost: Backend.current.isLocal
    )

    static let signInPlaceholder: String = {
        switch Backend.current {
        case .localStack: return "alice.pds.example.com or localhost:3000"
        case .devServer: return "you.openreel.zackmurry.com"
        case .aws: return "you.dev.openreel.social"
        }
    }()
    #else
    /// The `client_id` is the URL of `apps/ios/OAuth/ios-client-metadata.json`
    /// as hosted on the project domain (ADR-0001); the redirect scheme is
    /// that host reversed, as the atproto OAuth profile requires.
    static let client = OAuthClientConfiguration(
        clientID: "https://openreel.social/oauth/ios-client-metadata.json",
        redirectURI: "social.openreel:/oauth/callback"
    )

    /// iOS has no DNS TXT lookup, so handles that do not publish
    /// `/.well-known/atproto-did` fall back to the public Bluesky resolver
    /// until OpenReel runs its own AppView.
    static let identity = IdentityResolverConfiguration(
        plcDirectoryURL: URL(string: "https://plc.directory")!,
        handleResolverURL: URL(string: "https://public.api.bsky.app")!
    )

    static let signInPlaceholder = "handle, DID, or server"
    #endif

    /// The server "Create Account" registers on in one tap (project plan
    /// §5.6.2): this deployment's PDS. "Use Another Server" takes any other.
    static var defaultServer: URL { Backend.current.pdsURL }

    /// `defaultServer` as the user sees it: host, plus the port if it has one.
    static var defaultServerName: String {
        let host = defaultServer.host(percentEncoded: false) ?? defaultServer.absoluteString
        return defaultServer.port.map { "\(host):\($0)" } ?? host
    }

    /// What a new handle on `defaultServer` looks like. Must follow that
    /// PDS's `PDS_SERVICE_HANDLE_DOMAINS` (`infra/pds/compose.yaml`,
    /// `infra/dev-server/compose.yaml` with the deployment's `.env`).
    static var newHandleExample: String {
        switch Backend.current {
        case .aws: return "you.dev.openreel.social"
        case .devServer: return "you.openreel.zackmurry.com"
        case .localStack: return "you.pds.example.com"
        }
    }

    static let callbackPath = "/oauth/callback"

    /// Custom scheme `ASWebAuthenticationSession` should intercept, or `nil`
    /// for the loopback client whose redirect is caught by our own listener.
    static var callbackURLScheme: String? {
        client.isLoopbackClient ? nil : URL(string: client.redirectURI)?.scheme
    }
}
