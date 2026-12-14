import SwiftUI
import UIKit

@main
struct RudderApp: App {
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var appDelegate
    @State private var session: Session
    @Environment(\.scenePhase) private var scenePhase

    init() {
        let session = Session()
        _session = State(initialValue: session)
        // Before launch finishes, so a tap that launched the app is delivered.
        DigestReminder.shared.session = session
        DigestReminder.shared.install()
    }

    var body: some Scene {
        WindowGroup {
            RootView(session: session)
                .onOpenURL { url in session.handle(url: url) }
                .task(id: session.token) {
                    appDelegate.session = session
                    WatchLink.shared.update(token: session.token, server: session.server)
                    await session.registerForPush(requestPermission: true)
                }
                .onChange(of: scenePhase) { _, phase in
                    if phase == .active {
                        session.didBecomeActive()
                    }
                }
        }
    }
}

@MainActor
final class PushAppDelegate: NSObject, UIApplicationDelegate {
    weak var session: Session?

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        session?.receivedPushToken(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        session?.pushRegistrationFailed()
    }
}

/// Signed out: the native sign-in screen. Signed in: the Rudder app in a web view.
struct RootView: View {
    @Bindable var session: Session

    var body: some View {
        Group {
            if let token = session.token {
                AppWebView(session: session, token: token)
                    .ignoresSafeArea()
                    .background(Theme.background.ignoresSafeArea())
            } else {
                SignInView(session: session)
            }
        }
        .animation(.easeInOut(duration: 0.25), value: session.token == nil)
    }
}
