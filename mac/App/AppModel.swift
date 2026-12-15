import AppKit
import Foundation
import Observation
import UserNotifications
import WebKit

/// App-wide state: the session, the main window's web view, and the agents
/// that need you (for the menu bar and the Dock badge).
@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    let session = Session()
    private(set) var needs: [NeedsYouItem] = []
    private(set) var lastPollFailed = false
    /// The web view's first load: a native loading screen covers it until the
    /// page has drawn, and a failed load shows a retry screen instead of a blank window.
    var webState: WebLoadState = .loading
    /// The main window is in macOS full screen: the titlebar strip goes, so the
    /// page (Your Wrapped above all) reaches the top edge.
    var windowFullScreen = false

    @ObservationIgnored var failedURL: URL?

    /// Edit > Find for the page (Find.swift).
    let find = PageFind()

    @ObservationIgnored weak var webView: WKWebView? {
        didSet { find.webView = webView }
    }
    /// A page to open once the web view exists (a notification clicked while
    /// the window was closed).
    @ObservationIgnored var pendingURL: URL?
    /// Set by the main window and the menu bar from SwiftUI's `openWindow`.
    @ObservationIgnored var openMainWindow: (() -> Void)?

    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var seen: Set<String>?
    @ObservationIgnored private var seenActiveIds: Set<String> = []
    @ObservationIgnored private var seenLiveKeys: Set<String>?

    static let pollInterval: Duration = .seconds(30)
    static let lastURLKey = "lastURL"
    static let deviceKey = "analyticsDevice"
    static let notifyNeedsKey = "notifyNeeds"
    static let notifyDoneKey = "notifyDone"

    var notifyNeedsEnabled: Bool {
        UserDefaults.standard.object(forKey: Self.notifyNeedsKey) as? Bool ?? true
    }

    var notifyDoneEnabled: Bool {
        UserDefaults.standard.object(forKey: Self.notifyDoneKey) as? Bool ?? true
    }

    func setNotificationPrefs(needs: Bool?, done: Bool?) {
        if let needs { UserDefaults.standard.set(needs, forKey: Self.notifyNeedsKey) }
        if let done { UserDefaults.standard.set(done, forKey: Self.notifyDoneKey) }
    }

    // MARK: First open

    /// Counts this Mac's first launch, which comes before sign-in (native
    /// here, so the web app never sees it): a random id kept in UserDefaults,
    /// which the control plane hashes, and nothing else about the Mac. A Mac
    /// that is already signed in (an update) only gets its id.
    func noteFirstOpen() {
        guard UserDefaults.standard.string(forKey: Self.deviceKey) == nil else { return }
        let device = UUID().uuidString.lowercased()
        UserDefaults.standard.set(device, forKey: Self.deviceKey)
        guard session.token == nil else { return }
        var request = URLRequest(url: RudderLinks.anonEventURL(session.server))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: Any] = ["name": "app_first_opened", "device": device, "props": ["platform": "mac"]]
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        let ping = request
        Task { _ = try? await URLSession.shared.data(for: ping) }
    }

    // MARK: Window and navigation

    func showMainWindow() {
        NSApp.activate()
        if let window = NSApp.windows.first(where: { $0.identifier?.rawValue.hasPrefix(RudderMacApp.mainWindowID) == true }) {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
        } else {
            openMainWindow?()
        }
    }

    /// Opens a page of the app (`/app/...`) in the main window.
    func open(path: String?) {
        let url = RudderLinks.pageURL(session.server, path: path ?? "/app") ?? session.appURL
        if let webView {
            // On a loaded app page, the page moves itself (`rudderOpenPath`):
            // a page load would redraw the whole app.
            if case .ready = webState, let current = webView.url, RudderLinks.isInApp(current, server: session.server),
               let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let script = Bridge.callbackScript("rudderOpenPath", ["path": parts.percentEncodedPath + (parts.percentEncodedQuery.map { "?\($0)" } ?? "")]) {
                webView.evaluateJavaScript(script, completionHandler: nil)
            } else {
                webView.load(URLRequest(url: url))
            }
        } else {
            pendingURL = url
        }
        showMainWindow()
    }

    /// Where the web view starts: a pending page, else the last page, else /app.
    func startURL() -> URL {
        if let url = pendingURL {
            pendingURL = nil
            return url
        }
        return RudderLinks.restorable(UserDefaults.standard.string(forKey: Self.lastURLKey), server: session.server)
            ?? session.appURL
    }

    func reload() {
        if case .failed = webState { return retryLoad() }
        guard let webView else { return }
        if webView.url == nil { webView.load(URLRequest(url: session.appURL)) } else { webView.reload() }
    }

    /// Tries the page that failed again (or the start page), behind the loading screen.
    func retryLoad() {
        guard let webView else { return }
        let url = failedURL ?? webView.url ?? startURL()
        failedURL = nil
        webState = .loading
        webView.load(URLRequest(url: url))
    }

    // MARK: Find

    /// Edit > Find… (Cmd+F). A chat on the page has a find of its own
    /// (cloud/app/chat-find.js), which reaches the chat's earlier pages, so a
    /// chat gets that one; any other page gets the page's find bar
    /// (Find.swift). While the page has the keyboard it takes Cmd+F itself;
    /// this is the menu, or Cmd+F from the find bar's field.
    func showFind() {
        showMainWindow()
        guard let webView, case .ready = webState else { return find.show() }
        Task {
            do {
                let chat = try await webView.callAsyncJavaScript("return window.rudderFindInChat?.(false) === true", contentWorld: .page)
                guard chat as? Bool == true else {
                    find.show()
                    return
                }
                find.close()
                _ = await find.closing?.value
                webView.window?.makeFirstResponder(webView)
                _ = try await webView.callAsyncJavaScript("window.rudderFindInChat(true)", contentWorld: .page)
            } catch {
                NSSound.beep()
            }
        }
    }

    /// The page opened a chat's find with its own Cmd+F (its `findInChat`
    /// message): one find at a time, so the find bar closes, and the chat's
    /// find has the keyboard again once the bar's cleanup is done.
    func pageOpenedChatFind() {
        guard find.isVisible, let webView else { return }
        find.close()
        Task {
            _ = await find.closing?.value
            do {
                _ = try await webView.callAsyncJavaScript("window.rudderFindInChat?.(true)", contentWorld: .page)
            } catch {
                NSSound.beep()
            }
        }
    }

    /// Edit > Search Everything (Shift+Cmd+F): agents, projects and what was
    /// said in every chat (cloud/app/global-search.js). While the page has
    /// the keyboard it takes the keys itself.
    func searchEverything() {
        showMainWindow()
        guard let webView, case .ready = webState else { return NSSound.beep() }
        Task {
            find.close()
            _ = await find.closing?.value
            webView.window?.makeFirstResponder(webView)
            do {
                let opened = try await webView.callAsyncJavaScript("return window.rudderSearchEverything?.() === true", contentWorld: .page)
                if opened as? Bool != true { NSSound.beep() }
            } catch {
                NSSound.beep()
            }
        }
    }

    func openSettings() { open(path: "/app/settings") }

    // MARK: Zoom

    /// View > Zoom In, Zoom Out and Actual Size, in Safari's steps. The page
    /// zoom is kept across launches.
    static let zoomKey = "pageZoom"
    static let zoomSteps: [CGFloat] = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]

    /// The zoom a new web view starts at: 1 until one is chosen.
    var savedZoom: CGFloat {
        let saved = UserDefaults.standard.double(forKey: Self.zoomKey)
        return saved > 0 ? saved : 1
    }

    func zoomIn() {
        guard let webView, let next = Self.zoomSteps.first(where: { $0 > webView.pageZoom + 0.001 }) else { return }
        setZoom(next)
    }

    func zoomOut() {
        guard let webView, let next = Self.zoomSteps.last(where: { $0 < webView.pageZoom - 0.001 }) else { return }
        setZoom(next)
    }

    func actualSize() { setZoom(1) }

    private func setZoom(_ zoom: CGFloat) {
        guard let webView else { return }
        webView.pageZoom = zoom
        UserDefaults.standard.set(Double(zoom), forKey: Self.zoomKey)
    }

    func setBadge(_ count: Int) {
        NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
    }

    func signOut() {
        find.close()
        webState = .loading
        failedURL = nil
        session.signOut()
        needs = []
        seen = nil
        seenActiveIds = []
        seenLiveKeys = nil
        Notifier.shared.clearAll()
        UserDefaults.standard.removeObject(forKey: Self.lastURLKey)
    }

    // MARK: Needs-you polling (menu bar)

    func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.pollOnce()
                try? await Task.sleep(for: AppModel.pollInterval)
            }
        }
    }

    func pollNow() {
        Task { await pollOnce() }
    }

    private func pollOnce() async {
        guard let token = session.token else {
            needs = []
            seen = nil
            return
        }
        var request = URLRequest(url: RudderLinks.stateURL(session.server))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        // Read by the control plane to leave the machine asleep (see README).
        request.setValue("1", forHTTPHeaderField: "X-Rudder-Passive")
        request.setValue(TimeZone.current.identifier, forHTTPHeaderField: "X-Rudder-Timezone")
        request.timeoutInterval = 20
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200, let items = NeedsYou.items(fromStateJSON: data) else {
                lastPollFailed = true
                if status == 401 {
                    needs = []
                    seen = nil
                    seenActiveIds = []
                    seenLiveKeys = nil
                    setBadge(0)
                }
                return
            }
            lastPollFailed = false
            apply(items, statuses: NeedsYou.statuses(fromStateJSON: data) ?? [])
        } catch {
            lastPollFailed = true
        }
    }

    private func apply(_ items: [NeedsYouItem], statuses: [AgentStatusItem]) {
        needs = items
        setBadge(items.count)
        let activeIds = Set(items.map(\.notificationId))
        let resolvedIds = seenActiveIds.subtracting(activeIds)
        if !resolvedIds.isEmpty {
            Notifier.shared.clear(ids: Array(resolvedIds))
        }
        seenActiveIds = activeIds

        let keys = Set(items.map { "\($0.workspaceId)|\($0.runId)|\($0.reason)" })
        let liveKeys = Set(statuses.filter(\.isLive).map(\.key))
        let previous = seen
        let previousLive = seenLiveKeys
        seen = keys
        seenLiveKeys = liveKeys

        // The first poll is a baseline: nothing is news yet.
        guard let previous else { return }
        // While the live web view is loaded, `cloud/app/notifications.js` drives
        // notifications so it can suppress chats currently open on screen and
        // include rich markdown-stripped previews without firing duplicates.
        if webView != nil, case .ready = webState { return }

        if notifyNeedsEnabled {
            let fresh = items.filter { !previous.contains("\($0.workspaceId)|\($0.runId)|\($0.reason)") }
            if fresh.count == 1, let newest = fresh.first {
                Notifier.shared.post(
                    id: newest.notificationId,
                    title: "\(newest.reason) · \(newest.title)",
                    subtitle: newest.project,
                    body: newest.detail.isEmpty ? newest.project : newest.detail,
                    path: newest.path,
                    threadId: newest.threadId,
                    urgent: true
                )
            } else if fresh.count > 1, let newest = fresh.first {
                Notifier.shared.post(
                    id: "rudder.needs.summary",
                    title: "\(fresh.count) agents need you",
                    subtitle: newest.project,
                    body: fresh.map(\.title).prefix(3).joined(separator: ", "),
                    path: "/app",
                    threadId: "rudder.needs",
                    urgent: true
                )
            }
        }

        if notifyDoneEnabled, let previousLive {
            let finished = statuses.filter { previousLive.contains($0.key) && $0.isFinished }
            for done in finished.prefix(2) {
                Notifier.shared.post(
                    id: "\(done.notificationId).done",
                    title: "\(done.resultLabel) · \(done.title)",
                    subtitle: done.project,
                    body: done.summary.isEmpty ? "Completed in \(done.project)" : done.summary,
                    path: done.path,
                    threadId: done.threadId,
                    urgent: false
                )
            }
        }
    }
}

enum WebLoadState: Equatable {
    case loading
    case ready
    case failed(String)
}

/// Local notifications: the page's `notify` and the menu bar's background poller.
/// Deterministic IDs coalesce updates per agent and clear stale banners once answered.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifier()
    static let categoryNeeds = "rudder.agent.needs"
    static let actionOpen = "rudder.action.open"

    func install() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let openAction = UNNotificationAction(identifier: Self.actionOpen, title: "Open Chat", options: [.foreground])
        let category = UNNotificationCategory(identifier: Self.categoryNeeds, actions: [openAction], intentIdentifiers: [], options: [])
        center.setNotificationCategories([category])
    }

    func status(requestPrompt: Bool = false) async -> [String: Any] {
        let center = UNUserNotificationCenter.current()
        var settings = await center.notificationSettings()
        if requestPrompt, settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            settings = await center.notificationSettings()
        }
        let authorized = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
        let denied = settings.authorizationStatus == .denied
        return [
            "authorized": authorized,
            "denied": denied,
            "notDetermined": settings.authorizationStatus == .notDetermined,
        ]
    }

    func clear(ids: [String]) {
        guard !ids.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: ids)
        center.removePendingNotificationRequests(withIdentifiers: ids)
    }

    func clearAll() {
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
    }

    func post(
        id: String? = nil,
        title: String,
        subtitle: String? = nil,
        body: String,
        path: String?,
        threadId: String? = nil,
        urgent: Bool = false
    ) {
        Task {
            let center = UNUserNotificationCenter.current()
            var settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
                settings = await center.notificationSettings()
            }
            guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else { return }
            let content = UNMutableNotificationContent()
            content.title = String(title.prefix(200))
            if let subtitle, !subtitle.isEmpty {
                content.subtitle = String(subtitle.prefix(120))
            }
            content.body = String(body.prefix(500))
            content.sound = .default
            content.categoryIdentifier = Self.categoryNeeds
            if let threadId, !threadId.isEmpty {
                content.threadIdentifier = threadId
            }
            content.interruptionLevel = urgent ? .timeSensitive : .active
            if let path { content.userInfo = ["path": path] }
            let identifier = (id?.isEmpty == false) ? id! : UUID().uuidString
            let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
            try? await center.add(request)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let path = response.notification.request.content.userInfo["path"] as? String
        await MainActor.run { AppModel.shared.open(path: path) }
    }
}
