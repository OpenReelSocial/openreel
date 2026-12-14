import Foundation

/// The record collections the OpenReel app writes to a user's repository,
/// for deleting a user's OpenReel data from their own PDS.
///
/// Follows are left out on purpose: they are Bluesky's
/// `app.bsky.graph.follow` records, shared with every other Bluesky-compatible
/// app the account uses.
public enum OpenReelCollection: String, CaseIterable, Sendable, Identifiable {
    case videoPost = "social.openreel.video.post"
    case comment = "social.openreel.video.comment"
    case like = "social.openreel.engagement.like"
    case watchEvent = "social.openreel.engagement.watchEvent"

    public var id: Self { self }
}

/// A request, filed as a report on the requester's own account, asking the
/// operator of an OpenReel PDS to delete the account (ADR-0016).
///
/// The OAuth session the app holds cannot delete an account: the PDS refuses
/// OAuth tokens on `com.atproto.server.requestAccountDelete`, and
/// `com.atproto.server.deleteAccount` needs the account password and an
/// emailed code. So the app asks the operator, through the report channel
/// the operator already reads, and the operator deletes the account with the
/// PDS admin API (`make delete-account`, infra/README.md).
public enum AccountDeletionRequest {
    /// Starts the report's text so operators can find deletion requests
    /// among ordinary reports.
    public static let marker = "[account-deletion-request]"

    /// The report text: the marker, then who is asking, in words.
    public static func details(did: String, handle: String?) -> String {
        let who = handle.map { "@\($0) (\(did))" } ?? did
        return "\(marker) The account holder \(who) asks the operator of this server to delete the account and its data. Filed from the OpenReel app while signed in as this account."
    }
}

/// Why a deletion was refused before anything was sent.
public enum DataDeletionError: Error, Equatable, Sendable {
    /// The URI is not a record of `collection` in the signed-in account's
    /// repository.
    case notOwnRecord(uri: String)
    /// The PDS kept listing records after deleting them; stopped rather than
    /// loop.
    case recordsNotDeleted(collection: String)
}

/// Any record value; only the URI is needed to delete it.
private struct AnyRecordValue: Decodable, Sendable {}

private struct ApplyWritesDelete: Encodable {
    let collection: String
    let rkey: String

    private enum CodingKeys: String, CodingKey {
        case type = "$type"
        case collection, rkey
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode("com.atproto.repo.applyWrites#delete", forKey: .type)
        try container.encode(collection, forKey: .collection)
        try container.encode(rkey, forKey: .rkey)
    }
}

private struct ApplyWritesInput: Encodable {
    let repo: String
    let writes: [ApplyWritesDelete]
}

extension ATProtoSessionManager {
    public static let applyWritesNSID = "com.atproto.repo.applyWrites"
    /// Deletes per `applyWrites` call; the PDS accepts at most 200.
    public static let deletionBatchSize = 100

    /// Deletes one of the signed-in account's video posts by its AT-URI.
    /// The AppView drops the post when the deletion reaches it, and the media
    /// service then removes its renditions.
    public func deleteVideoPost(uri: String) async throws {
        let rkey = try ownRecordKey(uri: uri, collection: OpenReelCollection.videoPost.rawValue)
        try await deleteRecord(collection: OpenReelCollection.videoPost.rawValue, rkey: rkey)
    }

    /// Deletes every record in `collections` from the signed-in account's
    /// repository, in batches, and returns how many were deleted.
    /// `progress` gets the running total after each batch. Safe to repeat:
    /// a second run finds nothing left to delete.
    @discardableResult
    public func deleteAllRecords(
        in collections: [OpenReelCollection],
        progress: (@Sendable (Int) -> Void)? = nil
    ) async throws -> Int {
        guard let session else { throw ATProtoError.notSignedIn }
        var total = 0
        for collection in collections {
            var previousFirst: String?
            while true {
                // Always the first page: what was deleted is gone, so no cursor.
                let page = try await listRecords(
                    collection: collection.rawValue,
                    as: AnyRecordValue.self,
                    limit: Self.deletionBatchSize
                )
                guard let first = page.records.first else { break }
                if first.uri == previousFirst {
                    throw DataDeletionError.recordsNotDeleted(collection: collection.rawValue)
                }
                previousFirst = first.uri
                let writes = try page.records.map { record in
                    ApplyWritesDelete(
                        collection: collection.rawValue,
                        rkey: try ownRecordKey(uri: record.uri, collection: collection.rawValue)
                    )
                }
                let request = try XRPC.procedureRequest(
                    service: session.pdsURL,
                    nsid: Self.applyWritesNSID,
                    input: ApplyWritesInput(repo: session.did.rawValue, writes: writes)
                )
                try XRPC.ensureSuccess(try await authorizedSend(request))
                total += writes.count
                progress?(total)
            }
        }
        return total
    }

    /// Asks the operator of the signed-in account's PDS to delete the
    /// account, by reporting the account itself with a fixed explanation
    /// (`AccountDeletionRequest`). Routed like any report: to `labeler` if
    /// set, else to the PDS's own report service, which fails if it has none.
    public func requestAccountDeletion(labeler: String? = nil) async throws -> CreateReportOutput {
        guard let session else { throw ATProtoError.notSignedIn }
        return try await createReport(
            subject: .account(did: session.did.rawValue),
            reason: .other,
            details: AccountDeletionRequest.details(did: session.did.rawValue, handle: session.handle?.rawValue),
            labeler: labeler
        )
    }

    /// The record key of `uri` if it names a record of `collection` in the
    /// signed-in account's repository.
    private func ownRecordKey(uri: String, collection: String) throws -> String {
        guard let session else { throw ATProtoError.notSignedIn }
        let prefix = "at://\(session.did.rawValue)/\(collection)/"
        guard uri.hasPrefix(prefix) else { throw DataDeletionError.notOwnRecord(uri: uri) }
        let rkey = String(uri.dropFirst(prefix.count))
        guard !rkey.isEmpty, !rkey.contains("/") else { throw DataDeletionError.notOwnRecord(uri: uri) }
        return rkey
    }
}
