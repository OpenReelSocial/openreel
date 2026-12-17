import Foundation

/// `app.bsky.graph.follow`: the signed-in account follows another account.
/// OpenReel uses Bluesky's record rather than its own, because a follow names
/// a person, not a video: follows made here show in Bluesky and the other way
/// round (see `packages/lexicons/AGENTS.md`). Written to the follower's own
/// repository; deleting the record unfollows. Repositories are public, so a
/// follow is visible to anyone.
public struct FollowRecord: Encodable, Sendable, Equatable {
    public static let collection = "app.bsky.graph.follow"

    /// DID of the followed account.
    public let subject: String
    public let createdAt: Date

    public init(subject: String, createdAt: Date = Date()) {
        self.subject = subject
        self.createdAt = createdAt
    }

    private enum CodingKeys: String, CodingKey {
        case type = "$type"
        case subject, createdAt
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(Self.collection, forKey: .type)
        try container.encode(subject, forKey: .subject)
        try container.encode(WatchEventRecord.datetime(createdAt), forKey: .createdAt)
    }
}

/// `social.openreel.actor.defs#profileViewDetailed`: an account with its
/// follow counts as the AppView has indexed them.
public struct ActorProfileView: Decodable, Sendable, Equatable {
    public let did: String
    public let handle: String?
    /// The account's chosen name, when the AppView has one (a Bluesky author's, say).
    public let displayName: String?
    /// Avatar image URL, when the AppView has one.
    public let avatar: URL?
    /// Accounts that follow this one.
    public let followersCount: Int
    /// Accounts this one follows.
    public let followsCount: Int

    public init(
        did: String,
        handle: String? = nil,
        displayName: String? = nil,
        avatar: URL? = nil,
        followersCount: Int = 0,
        followsCount: Int = 0
    ) {
        self.did = did
        self.handle = handle
        self.displayName = displayName
        self.avatar = avatar
        self.followersCount = followersCount
        self.followsCount = followsCount
    }

    private enum CodingKeys: String, CodingKey {
        case did, handle, displayName, avatar, followersCount, followsCount
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        did = try container.decode(String.self, forKey: .did)
        handle = try? container.decodeIfPresent(String.self, forKey: .handle)
        let name = (try? container.decodeIfPresent(String.self, forKey: .displayName))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        displayName = name?.isEmpty == false ? name : nil
        // Only https images are loaded; anything else falls back to the initial.
        let avatarURL = (try? container.decodeIfPresent(String.self, forKey: .avatar)).flatMap(URL.init(string:))
        avatar = avatarURL?.scheme == "https" ? avatarURL : nil
        // Optional in the Lexicon; an AppView that does not count shows zero.
        followersCount = (try? container.decodeIfPresent(Int.self, forKey: .followersCount)) ?? 0
        followsCount = (try? container.decodeIfPresent(Int.self, forKey: .followsCount)) ?? 0
    }
}

/// `social.openreel.graph.defs#relationship`: the follows between the actor
/// asked about and one other account.
public struct ActorRelationship: Decodable, Sendable, Equatable {
    public let did: String
    /// AT-URI of the actor's follow record of `did`, if it follows them.
    public let following: String?
    /// AT-URI of `did`'s follow record of the actor, if they follow it.
    public let followedBy: String?

    public init(did: String, following: String? = nil, followedBy: String? = nil) {
        self.did = did
        self.following = following
        self.followedBy = followedBy
    }
}

/// Output of `social.openreel.graph.getRelationships`. `notFoundActor`
/// entries, and union members this client does not know, are dropped.
public struct RelationshipsOutput: Decodable, Sendable, Equatable {
    public let actor: String?
    public let relationships: [ActorRelationship]

    private enum CodingKeys: String, CodingKey {
        case actor, relationships
    }

    private enum MemberKeys: String, CodingKey {
        case type = "$type"
    }

    static let relationshipType = "social.openreel.graph.defs#relationship"

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        actor = try? container.decodeIfPresent(String.self, forKey: .actor)
        var items = try container.nestedUnkeyedContainer(forKey: .relationships)
        var found: [ActorRelationship] = []
        while !items.isAtEnd {
            let member = try items.decode(Member.self)
            if let relationship = member.relationship { found.append(relationship) }
        }
        relationships = found
    }

    /// One union member: a relationship if it is one and decodes, else nothing.
    private struct Member: Decodable {
        let relationship: ActorRelationship?

        init(from decoder: Decoder) throws {
            let type = try? decoder.container(keyedBy: MemberKeys.self).decodeIfPresent(String.self, forKey: .type)
            relationship = type == RelationshipsOutput.relationshipType ? try? ActorRelationship(from: decoder) : nil
        }
    }
}

extension AppViewClient {
    public static let getProfileNSID = "social.openreel.actor.getProfile"
    public static let getRelationshipsNSID = "social.openreel.graph.getRelationships"
    /// `others` per `getRelationships` request, as the Lexicon allows.
    public static let maxRelationshipsPerRequest = 30

    /// An account's handle and follow counts. `actor` is a DID or handle.
    public func getProfile(actor: String) async throws -> ActorProfileView {
        try await query(Self.getProfileNSID, parameters: ["actor": actor], as: ActorProfileView.self)
    }

    /// Whether `actor` follows each of `others` (and they it), with the
    /// follow records' URIs. Follows are public, so this needs no session; a
    /// client passes its own DID as `actor`. At most
    /// ``maxRelationshipsPerRequest`` others per call.
    public func getRelationships(actor: String, others: [String]) async throws -> RelationshipsOutput {
        let items = [URLQueryItem(name: "actor", value: actor)]
            + others.prefix(Self.maxRelationshipsPerRequest).map { URLQueryItem(name: "others", value: $0) }
        return try await query(Self.getRelationshipsNSID, queryItems: items, as: RelationshipsOutput.self)
    }
}

extension ATProtoSessionManager {
    /// Follows `did` from the signed-in account: writes an
    /// `app.bsky.graph.follow` record and returns it.
    public func follow(_ did: String, createdAt: Date = Date()) async throws -> CreateRecordOutput {
        try await createRecord(collection: FollowRecord.collection, record: FollowRecord(subject: did, createdAt: createdAt))
    }

    /// Unfollows by deleting one of the signed-in account's follow records,
    /// given its AT-URI.
    public func unfollow(recordURI uri: String) async throws {
        guard let rkey = uri.split(separator: "/").last, uri.contains("/\(FollowRecord.collection)/") else {
            throw ATProtoError.invalidResponse("not a follow URI: \(uri)")
        }
        try await deleteRecord(collection: FollowRecord.collection, rkey: String(rkey))
    }
}
