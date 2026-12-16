import Foundation

/// Error body every `@atproto/*` server returns for 4xx responses.
public struct XRPCErrorBody: Decodable, Sendable, Equatable {
    public let error: String?
    public let message: String?
}

/// Request construction and response decoding for XRPC endpoints. Sending is
/// deliberately not here: unauthenticated calls go through `XRPCClient`, and
/// authenticated calls go through `ATProtoSessionManager`, which has to attach
/// DPoP material per request.
public enum XRPC {
    public static func queryRequest(service: URL, nsid: String, parameters: [String: String] = [:]) -> URLRequest {
        request(url: endpoint(service: service, nsid: nsid).appendingQueryItems(parameters), method: "GET")
    }

    /// A query whose parameters are given in order, so a name can repeat
    /// (array parameters are sent as `name=a&name=b`).
    public static func queryRequest(service: URL, nsid: String, queryItems: [URLQueryItem]) -> URLRequest {
        var url = endpoint(service: service, nsid: nsid)
        if !queryItems.isEmpty, var components = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            components.queryItems = (components.queryItems ?? []) + queryItems
            url = components.url ?? url
        }
        return request(url: url, method: "GET")
    }

    public static func procedureRequest<Input: Encodable>(service: URL, nsid: String, input: Input?) throws -> URLRequest {
        var request = procedureRequest(service: service, nsid: nsid)
        if let input {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(input)
        }
        return request
    }

    public static func procedureRequest(service: URL, nsid: String) -> URLRequest {
        request(url: endpoint(service: service, nsid: nsid), method: "POST")
    }

    private static func request(url: URL, method: String) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }

    public static func endpoint(service: URL, nsid: String) -> URL {
        service.appending(path: "xrpc/\(nsid)")
    }

    /// Decodes a successful response or throws the server's XRPC error.
    public static func decode<Output: Decodable>(_ response: HTTPResponse, as type: Output.Type) throws -> Output {
        try ensureSuccess(response)
        return try response.decodeJSON(type)
    }

    public static func ensureSuccess(_ response: HTTPResponse) throws {
        guard response.isSuccess else {
            let body = errorBody(response)
            throw ATProtoError.xrpc(status: response.statusCode, error: body?.error, message: body?.message)
        }
    }

    public static func errorBody(_ response: HTTPResponse) -> XRPCErrorBody? {
        try? JSONDecoder().decode(XRPCErrorBody.self, from: response.body)
    }
}

/// Unauthenticated XRPC calls against one service (handle resolution,
/// `describeServer`, health checks).
public struct XRPCClient: Sendable {
    public let serviceURL: URL
    private let http: HTTPClient

    public init(serviceURL: URL, transport: any HTTPTransport = URLSessionTransport()) {
        self.serviceURL = serviceURL
        self.http = HTTPClient(transport: transport)
    }

    public func query<Output: Decodable>(_ nsid: String, parameters: [String: String] = [:], headers: [String: String] = [:],
                                         as type: Output.Type) async throws -> Output {
        try await send(XRPC.queryRequest(service: serviceURL, nsid: nsid, parameters: parameters), headers: headers, as: type)
    }

    public func query<Output: Decodable>(_ nsid: String, queryItems: [URLQueryItem], headers: [String: String] = [:],
                                         as type: Output.Type) async throws -> Output {
        try await send(XRPC.queryRequest(service: serviceURL, nsid: nsid, queryItems: queryItems), headers: headers, as: type)
    }

    public func procedure<Input: Encodable, Output: Decodable>(_ nsid: String, input: Input?, as type: Output.Type) async throws -> Output {
        try await send(try XRPC.procedureRequest(service: serviceURL, nsid: nsid, input: input), as: type)
    }

    private func send<Output: Decodable>(_ request: URLRequest, headers: [String: String] = [:],
                                         as type: Output.Type) async throws -> Output {
        var request = request
        for (name, value) in headers {
            request.setValue(value, forHTTPHeaderField: name)
        }
        return try XRPC.decode(try await http.send(request), as: type)
    }
}

public struct ResolveHandleOutput: Decodable, Sendable {
    public let did: String
}

/// `com.atproto.server.describeServer` — the cheapest way to confirm a PDS is
/// reachable before starting an OAuth flow.
public struct DescribeServerOutput: Decodable, Sendable {
    public let did: String
    public let availableUserDomains: [String]
    public let inviteCodeRequired: Bool?
}
