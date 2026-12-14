import XCTest
@testable import OpenReelATProto

final class DataDeletionTests: XCTestCase {
    private let did = Fixtures.did.rawValue
    private let deleteURL = Fixtures.pds.appending(path: "xrpc/com.atproto.repo.deleteRecord").absoluteString
    private let listURL = Fixtures.pds.appending(path: "xrpc/com.atproto.repo.listRecords").absoluteString
    private let applyURL = Fixtures.pds.appending(path: "xrpc/com.atproto.repo.applyWrites").absoluteString
    private let reportURL = Fixtures.pds.appending(path: "xrpc/com.atproto.moderation.createReport").absoluteString

    private func signedIn(_ transport: StubTransport) async throws -> ATProtoSessionManager {
        let manager = ATProtoSessionManager(
            client: Fixtures.client,
            identity: IdentityResolverConfiguration(plcDirectoryURL: Fixtures.plc, handleResolverURL: Fixtures.pds),
            store: InMemorySessionStore(session: Fixtures.session(expiresAt: Date().addingTimeInterval(600))),
            transport: transport,
            keyFactory: FakeDPoPKeyFactory()
        )
        try await manager.restore()
        return manager
    }

    private func body(_ request: URLRequest?) throws -> [String: Any] {
        let data = try XCTUnwrap(try XCTUnwrap(request).httpBody)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func query(_ request: URLRequest) -> [String: String] {
        let items = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        return Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
    }

    // MARK: - One post

    func testDeleteVideoPostDeletesTheRecordByKey() async throws {
        let transport = StubTransport()
        transport.json("POST", deleteURL, [:])
        let manager = try await signedIn(transport)

        try await manager.deleteVideoPost(uri: "at://\(did)/social.openreel.video.post/3kpost")

        let sent = try body(transport.requests(matching: deleteURL).first)
        XCTAssertEqual(sent["repo"] as? String, did)
        XCTAssertEqual(sent["collection"] as? String, "social.openreel.video.post")
        XCTAssertEqual(sent["rkey"] as? String, "3kpost")
    }

    func testDeleteVideoPostRefusesSomeoneElsesOrAnotherCollection() async throws {
        let transport = StubTransport()
        transport.json("POST", deleteURL, [:])
        let manager = try await signedIn(transport)

        for uri in [
            "at://did:plc:someoneelse/social.openreel.video.post/3kpost",
            "at://\(did)/social.openreel.video.comment/3kc",
            "at://\(did)/social.openreel.video.post/",
            "at://\(did)/social.openreel.video.post/a/b",
        ] {
            do {
                try await manager.deleteVideoPost(uri: uri)
                XCTFail("expected a refusal for \(uri)")
            } catch let error as DataDeletionError {
                XCTAssertEqual(error, .notOwnRecord(uri: uri))
            }
        }
        XCTAssertTrue(transport.requests(matching: deleteURL).isEmpty)
    }

    // MARK: - Everything

    /// A repository whose `listRecords` reflects what `applyWrites` deleted.
    private final class FakeRepo: @unchecked Sendable {
        private let lock = NSLock()
        private var records: [String: [String]]

        init(_ records: [String: [String]]) { self.records = records }

        func list(_ collection: String, limit: Int) -> [String] {
            lock.withLock { Array((records[collection] ?? []).prefix(limit)) }
        }

        func delete(_ collection: String, _ rkeys: [String]) {
            lock.withLock { records[collection]?.removeAll { rkeys.contains($0) } }
        }
    }

    private func stubRepo(_ transport: StubTransport, _ repo: FakeRepo, did: String) {
        transport.on("GET", listURL) { request in
            let items = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let params = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
            let collection = params["collection"] ?? ""
            let rkeys = repo.list(collection, limit: Int(params["limit"] ?? "50") ?? 50)
            let records = rkeys.map { ["uri": "at://\(did)/\(collection)/\($0)", "cid": "bafy\($0)", "value": ["$type": collection]] }
            let body = try JSONSerialization.data(withJSONObject: ["records": records])
            return HTTPResponse(statusCode: 200, headers: [:], body: body)
        }
        transport.on("POST", applyURL) { request in
            let input = try JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]
            let writes = input?["writes"] as? [[String: Any]] ?? []
            for write in writes {
                repo.delete(write["collection"] as? String ?? "", [write["rkey"] as? String ?? ""])
            }
            return HTTPResponse(statusCode: 200, headers: [:], body: Data("{}".utf8))
        }
    }

    func testDeleteAllRecordsEmptiesEachCollectionInBatches() async throws {
        let transport = StubTransport()
        let watches = (0..<150).map { "w\($0)" }
        let repo = FakeRepo([
            "social.openreel.engagement.watchEvent": watches,
            "social.openreel.engagement.like": ["l1", "l2"],
            "app.bsky.graph.follow": ["f1"],
        ])
        stubRepo(transport, repo, did: did)
        let manager = try await signedIn(transport)
        let totals = Totals()

        let deleted = try await manager.deleteAllRecords(in: [.watchEvent, .like, .comment]) { totals.append($0) }

        XCTAssertEqual(deleted, 152)
        XCTAssertEqual(totals.values, [100, 150, 152])
        XCTAssertTrue(repo.list("social.openreel.engagement.watchEvent", limit: 1000).isEmpty)
        XCTAssertTrue(repo.list("social.openreel.engagement.like", limit: 1000).isEmpty)
        // Follows are shared with Bluesky and never touched.
        XCTAssertEqual(repo.list("app.bsky.graph.follow", limit: 10), ["f1"])

        let batches = transport.requests(matching: applyURL)
        XCTAssertEqual(batches.count, 3)
        let first = try body(batches.first)
        XCTAssertEqual(first["repo"] as? String, did)
        let writes = try XCTUnwrap(first["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, ATProtoSessionManager.deletionBatchSize)
        XCTAssertEqual(writes.first?["$type"] as? String, "com.atproto.repo.applyWrites#delete")
        XCTAssertEqual(writes.first?["collection"] as? String, "social.openreel.engagement.watchEvent")
        XCTAssertEqual(writes.first?["rkey"] as? String, "w0")

        for list in transport.requests(matching: listURL) {
            XCTAssertEqual(query(list)["repo"], did)
            XCTAssertNil(query(list)["cursor"])
        }
    }

    func testDeleteAllRecordsWithNothingToDeleteSendsNoWrites() async throws {
        let transport = StubTransport()
        stubRepo(transport, FakeRepo([:]), did: did)
        let manager = try await signedIn(transport)

        let deleted = try await manager.deleteAllRecords(in: OpenReelCollection.allCases)

        XCTAssertEqual(deleted, 0)
        XCTAssertTrue(transport.requests(matching: applyURL).isEmpty)
        XCTAssertEqual(transport.requests(matching: listURL).count, OpenReelCollection.allCases.count)
    }

    func testDeleteAllRecordsStopsWhenThePDSKeepsListingTheSameRecords() async throws {
        let transport = StubTransport()
        let collection = "social.openreel.engagement.like"
        transport.json("GET", listURL, ["records": [["uri": "at://\(did)/\(collection)/l1", "cid": "bafy", "value": [:]]]])
        transport.json("POST", applyURL, [:])
        let manager = try await signedIn(transport)

        do {
            try await manager.deleteAllRecords(in: [.like])
            XCTFail("expected it to stop")
        } catch let error as DataDeletionError {
            XCTAssertEqual(error, .recordsNotDeleted(collection: collection))
        }
        XCTAssertEqual(transport.requests(matching: applyURL).count, 1)
    }

    func testDeleteAllRecordsRefusesRecordsFromAnotherRepository() async throws {
        let transport = StubTransport()
        let uri = "at://did:plc:someoneelse/social.openreel.engagement.like/l1"
        transport.json("GET", listURL, ["records": [["uri": uri, "cid": "bafy", "value": [:]]]])
        transport.json("POST", applyURL, [:])
        let manager = try await signedIn(transport)

        do {
            try await manager.deleteAllRecords(in: [.like])
            XCTFail("expected a refusal")
        } catch let error as DataDeletionError {
            XCTAssertEqual(error, .notOwnRecord(uri: uri))
        }
        XCTAssertTrue(transport.requests(matching: applyURL).isEmpty)
    }

    func testDeleteAllRecordsSurfacesAWriteFailure() async throws {
        let transport = StubTransport()
        let collection = "social.openreel.video.comment"
        transport.json("GET", listURL, ["records": [["uri": "at://\(did)/\(collection)/c1", "cid": "bafy", "value": [:]]]])
        transport.json("POST", applyURL, status: 400, ["error": "InvalidRequest", "message": "nope"])
        let manager = try await signedIn(transport)

        do {
            try await manager.deleteAllRecords(in: [.comment])
            XCTFail("expected the error")
        } catch let ATProtoError.xrpc(status, error, _) {
            XCTAssertEqual(status, 400)
            XCTAssertEqual(error, "InvalidRequest")
        }
    }

    // MARK: - Account deletion request

    func testRequestAccountDeletionReportsTheOwnAccountWithTheMarker() async throws {
        let transport = StubTransport()
        transport.json("POST", reportURL, ["id": 7, "reasonType": "x", "subject": [:], "reportedBy": did, "createdAt": "2026-12-13T00:00:00Z"])
        let manager = try await signedIn(transport)

        let report = try await manager.requestAccountDeletion(labeler: "did:plc:labeler")

        XCTAssertEqual(report.id, 7)
        let request = try XCTUnwrap(transport.requests(matching: reportURL).first)
        XCTAssertEqual(request.value(forHTTPHeaderField: "atproto-proxy"), "did:plc:labeler#atproto_labeler")
        let sent = try body(request)
        XCTAssertEqual(sent["reasonType"] as? String, "com.atproto.moderation.defs#reasonOther")
        let subject = try XCTUnwrap(sent["subject"] as? [String: Any])
        XCTAssertEqual(subject["$type"] as? String, "com.atproto.admin.defs#repoRef")
        XCTAssertEqual(subject["did"] as? String, did)
        let reason = try XCTUnwrap(sent["reason"] as? String)
        XCTAssertTrue(reason.hasPrefix(AccountDeletionRequest.marker))
        XCTAssertTrue(reason.contains("@\(Fixtures.handle.rawValue) (\(did))"))
    }

    func testRequestAccountDeletionWithoutALabelerGoesToThePDS() async throws {
        let transport = StubTransport()
        transport.json("POST", reportURL, ["id": 1])
        let manager = try await signedIn(transport)

        _ = try await manager.requestAccountDeletion()

        let request = try XCTUnwrap(transport.requests(matching: reportURL).first)
        XCTAssertNil(request.value(forHTTPHeaderField: "atproto-proxy"))
    }

    func testDeletionRequestTextWithoutAHandleNamesTheDID() {
        let text = AccountDeletionRequest.details(did: "did:plc:x", handle: nil)
        XCTAssertTrue(text.hasPrefix("[account-deletion-request] The account holder did:plc:x asks"))
        XCTAssertLessThanOrEqual(text.count, ATProtoSessionManager.maxReportDetailsGraphemes)
    }

    func testCollectionsAreTheRecordsTheAppWrites() {
        XCTAssertEqual(OpenReelCollection.allCases.map(\.rawValue), [
            NewVideoPostRecord.collection,
            NewCommentRecord.collection,
            LikeRecord.collection,
            WatchEventRecord.collection,
        ])
    }
}

/// Collects progress callbacks across threads.
private final class Totals: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [Int] = []
    func append(_ value: Int) { lock.withLock { storage.append(value) } }
    var values: [Int] { lock.withLock { storage } }
}
