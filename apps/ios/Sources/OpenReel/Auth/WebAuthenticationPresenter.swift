import AuthenticationServices
import UIKit

/// `async` wrapper around `ASWebAuthenticationSession`. One session at a time;
/// cancelling the surrounding task dismisses the browser.
@MainActor
final class WebAuthenticationPresenter: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    /// Resumed exactly once, by `finish`: `ASWebAuthenticationSession.cancel()`
    /// does not call the completion handler, so a cancelled session would
    /// otherwise leave its caller suspended forever.
    private var continuation: CheckedContinuation<URL, Error>?

    /// `callbackURLScheme` is `nil` for loopback redirects, which the browser
    /// cannot hand back; the caller catches those itself and cancels this task.
    func authenticate(url: URL, callbackURLScheme: String?) async throws -> URL {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                cancel()
                guard !Task.isCancelled else {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                self.continuation = continuation
                let session = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackURLScheme) { [weak self] callbackURL, error in
                    let result: Result<URL, Error> = if let callbackURL {
                        .success(callbackURL)
                    } else {
                        .failure(error ?? ASWebAuthenticationSessionError(.canceledLogin))
                    }
                    Task { @MainActor in self?.finish(result) }
                }
                session.presentationContextProvider = self
                // Sign-in state should not leak between accounts via shared cookies.
                session.prefersEphemeralWebBrowserSession = true
                self.session = session
                if !session.start() {
                    finish(.failure(ASWebAuthenticationSessionError(.presentationContextInvalid)))
                }
            }
        } onCancel: {
            Task { @MainActor in self.cancel() }
        }
    }

    func cancel() {
        session?.cancel()
        finish(.failure(CancellationError()))
    }

    private func finish(_ result: Result<URL, Error>) {
        session = nil
        guard let continuation else { return }
        self.continuation = nil
        continuation.resume(with: result)
    }

    nonisolated func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        MainActor.assumeIsolated {
            UIApplication.shared.connectedScenes
                .compactMap { $0 as? UIWindowScene }
                .flatMap(\.windows)
                .first { $0.isKeyWindow } ?? ASPresentationAnchor()
        }
    }
}
