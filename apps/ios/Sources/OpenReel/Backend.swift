import Foundation
import OpenReelATProto

/// The OpenReel deployment this build talks to. The PDS and PLC are only used
/// for sign-in in Debug builds; see `AppAuthConfiguration`.
enum Backend {
    /// Media URLs come from the AppView's `getFeed`, so they need no setting here.
    case aws
    /// Superseded by `aws` (ADR-0007); kept until it is shut down.
    case devServer
    /// Simulator only: a device cannot reach the Mac's localhost.
    case localStack

    /// `OPENREEL_BACKEND` only applies to Debug launches from Xcode.
    static let current: Backend = {
        #if DEBUG
        switch ProcessInfo.processInfo.environment["OPENREEL_BACKEND"] {
        case "local": return .localStack
        case "dev-server": return .devServer
        default: break
        }
        #endif
        return .aws
    }()

    var pdsURL: URL {
        switch self {
        case .aws: return URL(string: "https://dev.openreel.social")!
        case .devServer: return URL(string: "https://openreel.zackmurry.com")!
        case .localStack: return URL(string: "http://localhost:3000")!
        }
    }

    var plcURL: URL {
        switch self {
        case .aws: return URL(string: "https://dev.openreel.social/plc")!
        case .devServer: return URL(string: "https://openreel.zackmurry.com/plc")!
        case .localStack: return URL(string: "http://localhost:2582")!
        }
    }

    var appViewURL: URL {
        switch self {
        case .aws: return URL(string: "https://dev.openreel.social/appview")!
        case .devServer: return URL(string: "https://openreel.zackmurry.com/appview")!
        case .localStack: return URL(string: "http://localhost:3001")!
        }
    }

    /// `nil` until the labeler service exists; Debug launches from Xcode can
    /// try one with `OPENREEL_LABELER_DID`.
    var baselineLabelerDID: String? {
        #if DEBUG
        if let did = ProcessInfo.processInfo.environment["OPENREEL_LABELER_DID"], !did.isEmpty {
            return did
        }
        #endif
        switch self {
        case .aws, .devServer, .localStack: return nil
        }
    }

    /// The baseline labeler is redacting: posts it hides are dropped rather
    /// than sent labeled.
    func appViewClient() -> AppViewClient {
        AppViewClient(
            serviceURL: appViewURL,
            labelers: baselineLabelerDID.map { [LabelerSubscription(did: $0, redact: true)] } ?? []
        )
    }

    var isLocal: Bool { self == .localStack }
}
