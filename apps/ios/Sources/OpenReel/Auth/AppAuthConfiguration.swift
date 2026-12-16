import Foundation
import OpenReelATProto

/// Debug builds sign in against `Backend.current`; Release builds are the
/// published native client.
enum AppAuthConfiguration {
    #if DEBUG
    /// Deployed backends host their own metadata document. The loopback client
    /// is only used locally: in the Simulator, sign-in hung after the server's
    /// redirect to `http://127.0.0.1`, while a custom-scheme redirect is handed
    /// back by `ASWebAuthenticationSession` itself.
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
        case .localStack: return "alice.pds.example.com"
        case .devServer: return "you.openreel.zackmurry.com"
        case .aws: return "you.dev.openreel.social"
        }
    }()
    #else
    /// The redirect scheme is the `client_id` host reversed, as the atproto
    /// OAuth profile requires.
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

    static var defaultServer: URL { Backend.current.pdsURL }

    static var defaultServerName: String {
        let host = defaultServer.host(percentEncoded: false) ?? defaultServer.absoluteString
        return defaultServer.port.map { "\(host):\($0)" } ?? host
    }

    static let callbackPath = "/oauth/callback"

    /// `nil` for the loopback client, whose redirect our own listener catches.
    static var callbackURLScheme: String? {
        client.isLoopbackClient ? nil : URL(string: client.redirectURI)?.scheme
    }
}
