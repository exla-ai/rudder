import Foundation
import WatchConnectivity

/// Signs the Apple Watch app in as this phone's account. The bearer token
/// (and the server, for a `RudderServerURL` override) go to the watch as the
/// WatchConnectivity application context, which watchOS hands the watch app
/// the next time it runs, even when the phone is out of reach by then.
/// Signing out here sends a context without a token, which signs the watch
/// out too.
@MainActor
final class WatchLink: NSObject, WCSessionDelegate {
    static let shared = WatchLink()

    private var context: [String: String]?

    /// Called whenever the phone's sign-in changes (and at launch).
    func update(token: String?, server: URL) {
        guard WCSession.isSupported() else { return }
        var next = ["server": server.absoluteString]
        if let token {
            next["token"] = token
        }
        context = next
        let session = WCSession.default
        if session.delegate == nil {
            session.delegate = self
            session.activate()
        } else {
            push()
        }
    }

    /// Sends the context when there is a watch with the app to take it; the
    /// activation and the watch's install call this again.
    private func push() {
        guard let context else { return }
        let session = WCSession.default
        guard session.activationState == .activated, session.isPaired, session.isWatchAppInstalled else { return }
        do {
            try session.updateApplicationContext(context)
        } catch {
            print("watch link: could not update the watch: \(error.localizedDescription)")
        }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?) {
        Task { @MainActor in self.push() }
    }

    /// The watch app was installed or removed, or the user paired another watch.
    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in self.push() }
    }

    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

    /// Switching to another watch: activate again so the new one gets the context.
    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }
}
