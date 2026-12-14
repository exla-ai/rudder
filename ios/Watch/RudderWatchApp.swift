import SwiftUI

/// Rudder on the Apple Watch: what needs you, a tap to allow, approve, answer
/// or reply, and Talk to Rudder, the voice assistant, one turn at a time.
/// Signed in by the iPhone app (WatchAccount); agent notifications come from
/// the iPhone with this app's buttons (WatchNotifications).
@main
struct RudderWatchApp: App {
    init() {
        WatchNotifications.shared.install()
        WatchAccount.shared.activate()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
        }
    }
}
