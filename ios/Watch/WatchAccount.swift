import Foundation
import Observation
import Security
import WatchConnectivity

/// Who the watch is signed in as: the iPhone app's account. The phone sends
/// its bearer token over WatchConnectivity (ios/App/WatchLink.swift); the
/// watch keeps it in its own Keychain, so it works away from the phone (on
/// Wi-Fi or cellular). A context without a token means the phone signed out.
@MainActor
@Observable
final class WatchAccount: NSObject, WCSessionDelegate {
    static let shared = WatchAccount()
    static let defaultServer = URL(string: "https://app.rudder.exla.ai")!

    private(set) var token: String?
    private(set) var server: URL

    override init() {
        token = WatchKeychain.read()
        server = UserDefaults.standard.string(forKey: Self.serverKey).flatMap(URL.init(string:)) ?? Self.defaultServer
        super.init()
        #if DEBUG
        // Simulator runs are scripted (ios/scripts/qa.sh watch): `-pairCode
        // ABCD-EFGH` signs in the way `rudder cloud app`'s code does on the phone.
        if let code = UserDefaults.standard.string(forKey: "pairCode"), !code.isEmpty {
            Task { await self.pair(code: code) }
        }
        #endif
    }

    #if DEBUG
    private func pair(code: String) async {
        var request = URLRequest(url: server.appendingPathComponent("api/app/pair/finish"), timeoutInterval: 30)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("watchos", forHTTPHeaderField: "X-Rudder-Platform")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["code": code])
        guard let result = try? await URLSession.shared.data(for: request),
              let body = (try? JSONSerialization.jsonObject(with: result.0)) as? [String: Any],
              let next = body["token"] as? String, next.hasPrefix("rdr_") else {
            print("watch: the pair code was refused")
            return
        }
        token = next
        WatchKeychain.write(next)
    }
    #endif

    private static let serverKey = "rudder.server"

    var client: RudderClient? {
        token.map { RudderClient(server: server, token: $0, platform: "watchos") }
    }

    func activate() {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        session.delegate = self
        session.activate()
    }

    /// The server refused the token (the phone signed out, or the token was
    /// revoked): forget it until the phone sends a new one.
    func signedOut() {
        token = nil
        WatchKeychain.delete()
    }

    private func apply(_ context: [String: Any]) {
        if let raw = context["server"] as? String, let url = URL(string: raw) {
            server = url
            UserDefaults.standard.set(raw, forKey: Self.serverKey)
        }
        if let next = context["token"] as? String, next.hasPrefix("rdr_") {
            if next != token {
                token = next
                WatchKeychain.write(next)
            }
        } else {
            signedOut()
        }
    }

    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?) {
        // The last context the phone sent, if it changed while the app was not running.
        let context = session.receivedApplicationContext.compactMapValues { $0 as? String }
        guard !context.isEmpty else { return }
        Task { @MainActor in self.apply(context) }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        let context = applicationContext.compactMapValues { $0 as? String }
        Task { @MainActor in self.apply(context) }
    }
}

/// The token in the watch's Keychain, readable after the first unlock so a
/// notification action can use it.
enum WatchKeychain {
    private static let service = "ai.exla.rudder.watch"
    private static let account = "rudder-token"

    static func read() -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func write(_ token: String) {
        delete()
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: Data(token.utf8),
        ]
        SecItemAdd(item as CFDictionary, nil)
    }

    static func delete() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
