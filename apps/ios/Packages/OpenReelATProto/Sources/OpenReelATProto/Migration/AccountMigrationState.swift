import Foundation

/// How far a move to another PDS has got. A phase is recorded only after its
/// step succeeded, and every step is safe to repeat, so resuming after a
/// crash or a failure repeats at most the step that was interrupted.
///
/// Before `identityUpdated` the source account is untouched and the move can
/// be abandoned. From `identityUpdated` on, the DID document names the
/// destination and the move can only go forward.
public enum AccountMigrationPhase: String, Codable, Sendable, CaseIterable, Comparable {
    /// The destination holds a deactivated account with the same DID.
    case accountCreated
    /// Repository and blobs copied, and the copy checked against the source.
    case dataCopied
    /// The source PDS sent the confirmation code for the identity change.
    case confirmationRequested
    /// The DID document names the destination PDS.
    case identityUpdated
    /// The destination account is active. All that is left is signing in there.
    case activated

    public static func < (lhs: Self, rhs: Self) -> Bool {
        (allCases.firstIndex(of: lhs) ?? 0) < (allCases.firstIndex(of: rhs) ?? 0)
    }
}

/// A PDS the account could move to, as its `describeServer` reports it.
public struct MigrationDestination: Codable, Sendable, Equatable {
    /// Origin of the PDS.
    public let url: URL
    /// The PDS's service DID (usually `did:web:<host>`): the audience of the
    /// service-auth token that lets it create an account for an existing DID.
    public let serviceDID: String
    /// Handle suffixes the PDS hands out, each starting with a dot.
    public let availableUserDomains: [String]
    public let inviteCodeRequired: Bool

    public init(url: URL, serviceDID: String, availableUserDomains: [String], inviteCodeRequired: Bool) {
        self.url = url
        self.serviceDID = serviceDID
        self.availableUserDomains = availableUserDomains
        self.inviteCodeRequired = inviteCodeRequired
    }

    public var host: String { url.hostName ?? url.absoluteString }

    /// The current handle's first label under the destination's first
    /// domain: `alice.dev.openreel.social` → `alice.pds2.dev.openreel.social`.
    /// A handle under a domain the user controls can be kept instead, if it
    /// is re-pointed at the DID; the user edits the suggestion for that.
    public func suggestedHandle(for current: Handle?) -> String {
        guard let domain = availableUserDomains.first else { return current?.rawValue ?? "" }
        let label = current.map { String($0.rawValue.split(separator: ".").first ?? "") } ?? ""
        let suffix = domain.hasPrefix(".") ? domain : ".\(domain)"
        return label.isEmpty ? "" : "\(label)\(suffix)"
    }
}

/// Session tokens for the destination account, from `createAccount` or
/// `createSession`. The destination account does not exist until the move
/// starts, so there is no OAuth grant for it yet; these are what the PDS
/// returns to whoever created the account. Secret: Keychain only.
public struct DestinationCredentials: Codable, Sendable, Equatable {
    var accessJwt: String
    var refreshJwt: String
}

/// Everything needed to resume a move after relaunch. Contains destination
/// credentials, so it belongs in the Keychain. Never contains a password.
public struct AccountMigrationState: Codable, Sendable, Equatable {
    public let did: DID
    /// The PDS the account is moving from.
    public let sourcePDS: URL
    public let destination: MigrationDestination
    /// The account's handle on the destination.
    public let handle: String
    public internal(set) var phase: AccountMigrationPhase
    /// Last check of the copy, for showing what moved.
    public internal(set) var verification: MigrationVerification?
    var credentials: DestinationCredentials
    public internal(set) var updatedAt: Date

    /// Whether the user can still abandon the move without leaving the
    /// account half-switched.
    public var isCancellable: Bool { phase < .identityUpdated }
}

/// The destination compared with the source, before the DID document is
/// changed to name it.
public struct MigrationVerification: Codable, Sendable, Equatable {
    /// Head commit of the source repository.
    public let sourceCommit: String
    /// Head commit the destination imported; equal to `sourceCommit` when
    /// the copy is current.
    public let destinationCommit: String
    /// Records the destination indexed from the import.
    public let records: Int
    /// Blobs the imported records reference, and how many the destination has.
    public let expectedBlobs: Int
    public let importedBlobs: Int

    public init(sourceCommit: String, destinationCommit: String, records: Int, expectedBlobs: Int, importedBlobs: Int) {
        self.sourceCommit = sourceCommit
        self.destinationCommit = destinationCommit
        self.records = records
        self.expectedBlobs = expectedBlobs
        self.importedBlobs = importedBlobs
    }

    /// Repository up to date with the source and every referenced blob present.
    public var isComplete: Bool {
        sourceCommit == destinationCommit && importedBlobs >= expectedBlobs
    }
}

/// Where an in-progress move is kept between launches.
public protocol AccountMigrationStore: Sendable {
    func load() throws -> AccountMigrationState?
    func save(_ state: AccountMigrationState) throws
    func clear() throws
}

/// For previews and tests.
public final class InMemoryAccountMigrationStore: AccountMigrationStore, @unchecked Sendable {
    private let lock = NSLock()
    private var state: AccountMigrationState?

    public init(state: AccountMigrationState? = nil) {
        self.state = state
    }

    public func load() throws -> AccountMigrationState? {
        lock.withLock { state }
    }

    public func save(_ state: AccountMigrationState) throws {
        lock.withLock { self.state = state }
    }

    public func clear() throws {
        lock.withLock { state = nil }
    }
}

#if canImport(Security)
/// One generic-password item, with the same accessibility as the session
/// (`AfterFirstUnlockThisDeviceOnly`): the destination's tokens never leave
/// the device through a backup.
public struct KeychainAccountMigrationStore: AccountMigrationStore {
    private let item: KeychainItem

    public init(service: String = "social.openreel.ios.account-migration", account: String = "current") {
        item = KeychainItem(service: service, account: account)
    }

    public func load() throws -> AccountMigrationState? {
        guard let data = try item.read() else { return nil }
        // An item an older build wrote and this one cannot read is kept,
        // not dropped: it may hold the only credentials for a
        // half-finished move.
        return try JSONDecoder().decode(AccountMigrationState.self, from: data)
    }

    public func save(_ state: AccountMigrationState) throws {
        try item.write(try JSONEncoder().encode(state))
    }

    public func clear() throws {
        try item.delete()
    }
}
#endif
