#if canImport(Security)
import Foundation
import Security

/// Persists the session as one generic-password item. Readable only after the
/// device has been unlocked once since boot and never migrated to another
/// device via backup, which is the right posture for a DPoP private key.
public struct KeychainSessionStore: SessionStore {
    public enum KeychainError: Error, Equatable {
        case unexpectedStatus(OSStatus)
        case corruptItem
    }

    private let item: KeychainItem

    public init(service: String = "social.openreel.ios.atproto-session", account: String = "current") {
        item = KeychainItem(service: service, account: account)
    }

    public func load() throws -> OAuthSession? {
        guard let data = try item.read() else { return nil }
        do {
            return try JSONDecoder().decode(OAuthSession.self, from: data)
        } catch {
            // A session written by an older build is useless; drop it
            // rather than failing every launch.
            try? clear()
            return nil
        }
    }

    public func save(_ session: OAuthSession) throws {
        try item.write(try JSONEncoder().encode(session))
    }

    public func clear() throws {
        try item.delete()
    }
}

struct KeychainItem: Sendable {
    let service: String
    let account: String

    func read() throws -> Data? {
        var query = baseQuery
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        switch status {
        case errSecSuccess:
            guard let data = item as? Data else { throw KeychainSessionStore.KeychainError.corruptItem }
            return data
        case errSecItemNotFound:
            return nil
        default:
            throw KeychainSessionStore.KeychainError.unexpectedStatus(status)
        }
    }

    func write(_ data: Data) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
        switch updateStatus {
        case errSecSuccess:
            return
        case errSecItemNotFound:
            let insert = baseQuery.merging(attributes) { _, new in new }
            let addStatus = SecItemAdd(insert as CFDictionary, nil)
            guard addStatus == errSecSuccess else { throw KeychainSessionStore.KeychainError.unexpectedStatus(addStatus) }
        default:
            throw KeychainSessionStore.KeychainError.unexpectedStatus(updateStatus)
        }
    }

    func delete() throws {
        let status = SecItemDelete(baseQuery as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainSessionStore.KeychainError.unexpectedStatus(status)
        }
    }

    private var baseQuery: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}
#endif
