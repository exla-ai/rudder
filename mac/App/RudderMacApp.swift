import AppKit
import SwiftUI

/// Rudder for macOS: the Rudder app (`/app`) in a window, a menu bar item
/// listing the agents that need you, notifications, and pulling a cloud agent
/// onto this Mac with the local `rudder` CLI.
@main
struct RudderMacApp: App {
    static let mainWindowID = "main"

    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel.shared
    @State private var updates = Updates.shared

    var body: some Scene {
        Window("Rudder", id: Self.mainWindowID) {
            RootView(model: model)
                .frame(minWidth: 720, minHeight: 520)
                .onOpenURL { url in model.session.handle(url: url) }
        }
        .windowStyle(.hiddenTitleBar)
        .windowResizability(.contentMinSize)
        .defaultSize(width: 1180, height: 820)
        .defaultPosition(.center)
        .commands {
            CommandGroup(replacing: .appInfo) {
                Button("About Rudder") { AboutWindow.show() }
                Button("Check for Updates…") { updates.check() }
                    .disabled(!updates.canCheck)
            }
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") { model.openSettings() }
                    .keyboardShortcut(",", modifiers: .command)
                    .disabled(model.session.token == nil)
                Button("Sign Out") { model.signOut() }
                    .disabled(model.session.token == nil)
            }
            // One window: no File > New Window.
            CommandGroup(replacing: .newItem) {}
            // Edit > Find, as in Safari: the page's find bar (Find.swift), or a
            // chat's own find when the page shows one (AppModel.showFind). The
            // items stay enabled because the web view is not observed, so a
            // disabled state would never follow it; without a page they beep.
            // Search Everything is the app's Cmd+Shift+F (AppModel.searchEverything).
            CommandGroup(replacing: .textEditing) {
                Menu("Find") {
                    Button("Find…") { model.showFind() }
                        .keyboardShortcut("f", modifiers: .command)
                    Button("Find Next") { model.find.next() }
                        .keyboardShortcut("g", modifiers: .command)
                    Button("Find Previous") { model.find.previous() }
                        .keyboardShortcut("g", modifiers: [.command, .shift])
                    Button("Use Selection for Find") { model.find.useSelection() }
                        .keyboardShortcut("e", modifiers: .command)
                }
                Button("Search Everything") { model.searchEverything() }
                    .keyboardShortcut("f", modifiers: [.command, .shift])
            }
            CommandGroup(before: .toolbar) {
                Button("Reload") { model.reload() }
                    .keyboardShortcut("r", modifiers: .command)
                Divider()
                // The web view takes these keys first (RudderWebView); the
                // items also work while the find bar has focus.
                Button("Actual Size") { model.actualSize() }
                    .keyboardShortcut("0", modifiers: .command)
                Button("Zoom In") { model.zoomIn() }
                    .keyboardShortcut("=", modifiers: .command)
                Button("Zoom Out") { model.zoomOut() }
                    .keyboardShortcut("-", modifiers: .command)
                Divider()
            }
        }

        MenuBarExtra {
            MenuBarContent(model: model)
        } label: {
            MenuBarLabel(model: model)
        }
    }
}

/// Settings > Appearance in the web app. The page sends its choice on every
/// load; it is kept here too so the sign-in and loading screens match.
enum Appearance: String {
    case system, light, dark

    private static let key = "appearance"

    static var saved: Appearance {
        UserDefaults.standard.string(forKey: key).flatMap(Appearance.init(rawValue:)) ?? .system
    }

    @MainActor
    func apply() {
        UserDefaults.standard.set(rawValue, forKey: Self.key)
        switch self {
        case .system: NSApp.appearance = nil
        case .light: NSApp.appearance = NSAppearance(named: .aqua)
        case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        // The last Settings > Appearance choice, before any window draws.
        Appearance.saved.apply()
        // Before launch finishes, so a click on a notification that launched the app is delivered.
        Notifier.shared.install()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        AppModel.shared.noteFirstOpen()
        AppModel.shared.startPolling()
        Updates.shared.start()
    }

    /// Closing the window keeps the menu bar item and its notifications.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { AppModel.shared.showMainWindow() }
        return true
    }
}

/// Signed out: the native sign-in screen. Signed in: the Rudder app, behind a
/// native loading screen until its first page has drawn.
struct RootView: View {
    @Bindable var model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        ZStack {
            Theme.canvas.ignoresSafeArea()
            if let token = model.session.token {
                SignedInView(model: model, token: token)
                    .transition(.opacity)
            } else {
                signedOut
                    .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.35), value: model.session.token == nil)
        .background(WindowConfigurator())
        .onAppear {
            model.openMainWindow = { openWindow(id: RudderMacApp.mainWindowID) }
        }
        .onChange(of: model.session.token) { _, token in
            if token != nil { model.pollNow() }
        }
    }

    @ViewBuilder private var signedOut: some View {
        #if DEBUG
        // Screenshots of the loading and retry screens without signing in:
        // RUDDER_PREVIEW_STATE=loading|failed (Debug builds only).
        switch ProcessInfo.processInfo.environment["RUDDER_PREVIEW_STATE"] {
        case "loading": LoadingView()
        case "failed": FailedView(message: "The Internet connection appears to be offline.", retry: {})
        case "web": SignedInView(model: model, token: "rdr_preview")
        default: SignInView(session: model.session)
        }
        #else
        SignInView(session: model.session)
        #endif
    }
}

/// The web app under a titlebar strip of its own background, the find bar
/// floating over it, and the loading and retry screens crossfaded over both.
struct SignedInView: View {
    @Bindable var model: AppModel
    let token: String

    var body: some View {
        ZStack {
            VStack(spacing: 0) {
                // The traffic lights sit here, over the app's own color, and the
                // strip drags the window; the page starts below it. Full screen
                // has neither, so the page takes the whole screen.
                Theme.canvas.frame(height: model.windowFullScreen ? 0 : Theme.titlebarHeight)
                // A new token is a new page: RUDDER_NATIVE is fixed per document.
                AppWebView(model: model, token: token)
                    .id(token)
                    .opacity(model.webState == .ready ? 1 : 0)
                    .overlay(alignment: .topTrailing) {
                        FindOverlay(find: model.find)
                    }
            }
            .ignoresSafeArea()

            switch model.webState {
            case .loading:
                LoadingView().transition(.opacity)
            case .failed(let message):
                FailedView(message: message) { model.retryLoad() }
                    .transition(.opacity)
            case .ready:
                EmptyView()
            }
        }
        .animation(.easeInOut(duration: 0.4), value: model.webState)
    }
}

/// The menu bar item: the mark, and how many agents need you.
struct MenuBarLabel: View {
    let model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        let count = model.needs.count
        Group {
            if count > 0 {
                Image(nsImage: MenuBarBadge.image(count: count))
            } else {
                Image("MenuBarIcon")
            }
        }
        .accessibilityLabel(count == 1 ? "Rudder, 1 agent needs you" : "Rudder, \(count) agents need you")
        .onAppear {
            if model.openMainWindow == nil {
                model.openMainWindow = { openWindow(id: RudderMacApp.mainWindowID) }
            }
        }
    }
}

/// The mark and the count as one template image. The menu bar shows a label
/// as a single image or a single text: a Text with the mark inside showed the
/// count alone there, with no mark.
enum MenuBarBadge {
    static func image(count: Int) -> NSImage {
        guard let mark = NSImage(named: "MenuBarIcon") else {
            fatalError("MenuBarIcon is missing from the asset catalog")
        }
        let text = NSAttributedString(string: "\(count)", attributes: [
            .font: NSFont.menuBarFont(ofSize: 0),
            .foregroundColor: NSColor.black,
        ])
        let gap: CGFloat = 4
        let textSize = text.size()
        let height = ceil(max(mark.size.height, textSize.height))
        let size = NSSize(width: ceil(mark.size.width + gap + textSize.width), height: height)
        let image = NSImage(size: size, flipped: false) { _ in
            mark.draw(in: NSRect(x: 0, y: (height - mark.size.height) / 2, width: mark.size.width, height: mark.size.height))
            text.draw(at: NSPoint(x: mark.size.width + gap, y: (height - textSize.height) / 2))
            return true
        }
        // Drawn by its alpha in the menu bar's own color, light or dark.
        image.isTemplate = true
        return image
    }
}

struct MenuBarContent: View {
    let model: AppModel
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        if model.session.token == nil {
            Button("Sign In…") { show() }
        } else if model.needs.isEmpty {
            Text(model.lastPollFailed ? "Can't reach Rudder" : "Nothing needs you")
        } else {
            Text(model.needs.count == 1 ? "1 agent needs you" : "\(model.needs.count) agents need you")
            ForEach(Array(model.needs.prefix(12).enumerated()), id: \.offset) { _, item in
                Button("\(item.title) · \(item.reason) · \(item.project)") {
                    model.open(path: item.path)
                }
            }
        }
        Divider()
        Button("Open Rudder") { show() }
            .keyboardShortcut("o")
        Button("Quit Rudder") { NSApp.terminate(nil) }
            .keyboardShortcut("q")
    }

    private func show() {
        model.openMainWindow = { openWindow(id: RudderMacApp.mainWindowID) }
        model.showMainWindow()
    }
}
