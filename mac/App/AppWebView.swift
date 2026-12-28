import AppKit
import Carbon.HIToolbox
import SwiftUI
import WebKit

/// The Rudder app (`/app`) in a WKWebView: the macOS twin of ios/App/AppWebView.swift.
///
/// `window.RUDDER_NATIVE` is injected before any page script runs (platform
/// "mac", the bearer token, `notifications`, `local`, `openLocal`). The page
/// talks back through `window.webkit.messageHandlers.rudder.postMessage`:
///
/// - `signIn` / `signOut`: the token was rejected, or the user signed out.
/// - `openExternal {url}`: the system URL handler.
/// - `badge {count}`: the Dock badge.
/// - `notify {title, body, path}`: a macOS notification; a click opens `path`.
/// - `localStatus {id?, refreshPATH?}`: answered with `window.rudderLocalStatus({id, rudder,
///   claude, codex})`.
/// - `openLocal {id, runId, repo}`: `rudder cloud pull <runId> --json` in this
///   Mac's checkout of `repo`, answered with `window.rudderLocal({id, ok, path?,
///   title?, checkout?, error?, cancelled?})`, then Terminal / Finder / Xcode.
/// - `openPath {path, app}`: for a workspace this app pulled, "dashboard"
///   (Terminal running `rudder` in its checkout), "terminal", "finder" or
///   "xcode"; answered with `window.rudderOpenedPath({path, app, ok})`.
/// - `appearance {value}`: Settings > Appearance ("system", "light", "dark"),
///   sent on every page load; the whole app follows it.
/// - `findInChat`: a chat's own find opened (cloud/app/chat-find.js); the
///   page's find bar closes (AppModel.pageOpenedChatFind).
/// - `windowFullScreen {on, restore?}`: Your Wrapped puts the whole window in
///   macOS full screen and takes it out again; `restore` leaves only a full
///   screen the page made. Every change is answered with
///   `window.rudderWindowFullScreen({on})`.
/// - `copyImage {data, name}` / `saveImage {data, name}`: an image's bytes in
///   base64, to the pasteboard or the Downloads folder (Core/PageImages.swift).
///   The right-click menu's Copy Image and Download Image do the same. Copies
///   are answered with `window.rudderImageCopied({ok, error?})`; every
///   download with `window.rudderDownloaded({ok, name?, path?, error?})`.
/// - `showDownload {path}`: a file this window downloaded, in Finder.
struct AppWebView: NSViewRepresentable {
    let model: AppModel
    let token: String

    func makeCoordinator() -> Coordinator {
        Coordinator(model: model)
    }

    func makeNSView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        controller.addUserScript(WKUserScript(
            source: Bridge.bootstrapScript(token: token, version: Bundle.main.shortVersion, local: LocalAgents.lastKnownInstalled),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        controller.add(context.coordinator, name: "rudder")
        controller.addUserScript(PointedImage.script)
        controller.add(context.coordinator, contentWorld: PointedImage.world, name: PointedImage.handler)

        let configuration = WKWebViewConfiguration()
        configuration.userContentController = controller
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.applicationNameForUserAgent = "RudderMac/\(Bundle.main.shortVersion)"

        let webView = RudderWebView(frame: .zero, configuration: configuration)
        webView.imageAction = { [weak coordinator = context.coordinator] in coordinator?.pointedImage($0) }
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsMagnification = true
        webView.pageZoom = model.savedZoom
        // The app's own background behind and under the page, never white:
        // the view stays hidden behind the loading screen until it has drawn.
        webView.setValue(false, forKey: "drawsBackground")
        if let background = NSColor(named: "Canvas") {
            webView.underPageBackgroundColor = background
        }
        #if DEBUG
        webView.isInspectable = true
        #endif

        context.coordinator.attach(webView)
        webView.load(URLRequest(url: model.startURL()))
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {}

    static func dismantleNSView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "rudder")
        webView.configuration.userContentController.removeScriptMessageHandler(forName: PointedImage.handler, contentWorld: PointedImage.world)
        coordinator.detach()
    }

    @MainActor
    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
        let model: AppModel
        weak var webView: WKWebView?
        private var urlObservation: NSKeyValueObservation?
        private var tabKeyMonitor: Any?
        private var revealTask: Task<Void, Never>?
        private var activeDownloads: [ObjectIdentifier: URL] = [:]
        private var finishedDownloads: Set<String> = []
        private var pointed: PointedImage?
        /// The window went full screen because the page asked (`windowFullScreen`).
        private var pageMadeFullScreen = false

        init(model: AppModel) {
            self.model = model
        }

        func attach(_ webView: WKWebView) {
            self.webView = webView
            model.webView = webView
            // Handle Control+Tab before AppKit or a focused web editor moves
            // focus. The site's Tabs object owns which tab comes next.
            tabKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self, weak webView] event in
                guard event.keyCode == UInt16(kVK_Tab),
                      let self, let webView, let window = webView.window,
                      (event.window ?? NSApp.keyWindow) === window,
                      self.model.webState == .ready else { return event }
                let modifiers = event.modifierFlags.intersection([.control, .shift, .command, .option])
                guard modifiers == .control || modifiers == [.control, .shift] else { return event }
                if event.type == .keyDown {
                    let direction = modifiers.contains(.shift) ? -1 : 1
                    webView.evaluateJavaScript(
                        "document.dispatchEvent(new CustomEvent('rudder:cycle-tab', {detail: \(direction)}))",
                        completionHandler: nil
                    )
                }
                return nil
            }
            let server = model.session.server
            let key = AppModel.lastURLKey
            // pushState navigations change `url` without a page load, so the
            // last page is remembered from the property, not from didFinish.
            urlObservation = webView.observe(\.url, options: [.new]) { _, change in
                guard let string = change.newValue??.absoluteString,
                      RudderLinks.restorable(string, server: server) != nil else { return }
                UserDefaults.standard.set(string, forKey: key)
            }
            for name in [NSWindow.didEnterFullScreenNotification, NSWindow.didExitFullScreenNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(windowFullScreenChanged(_:)), name: name, object: nil)
            }
        }

        @objc private func windowFullScreenChanged(_ note: Notification) {
            guard let window = note.object as? NSWindow, window === webView?.window else { return }
            let on = window.styleMask.contains(.fullScreen)
            if !on { pageMadeFullScreen = false }
            model.windowFullScreen = on
            reply("rudderWindowFullScreen", ["on": on])
        }

        func detach() {
            revealTask?.cancel()
            NotificationCenter.default.removeObserver(self)
            urlObservation = nil
            if let tabKeyMonitor {
                NSEvent.removeMonitor(tabKeyMonitor)
                self.tabKeyMonitor = nil
            }
            if model.webView === webView { model.webView = nil }
        }

        // MARK: Messages from the page

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            if message.name == PointedImage.handler {
                pointed = PointedImage(message)
                return
            }
            guard let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
            // Only the app's own pages may drive the bridge.
            if let url = message.frameInfo.request.url, !RudderLinks.isInApp(url, server: model.session.server) { return }
            switch type {
            case "signIn", "signOut":
                model.signOut()
            case "openExternal":
                if let string = body["url"] as? String, let url = URL(string: string) {
                    openExternally(url)
                }
            case "badge":
                if let count = (body["count"] as? NSNumber)?.intValue {
                    model.setBadge(count)
                }
            case "notify":
                let id = body["id"] as? String
                let title = body["title"] as? String ?? "Rudder"
                let subtitle = body["subtitle"] as? String
                let text = body["body"] as? String ?? ""
                let threadId = body["threadId"] as? String
                let urgent = body["urgent"] as? Bool ?? false
                let path = (body["path"] as? String).flatMap { RudderLinks.pageURL(model.session.server, path: $0) != nil ? $0 : nil }
                Notifier.shared.post(id: id, title: title, subtitle: subtitle, body: text, path: path, threadId: threadId, urgent: urgent)
            case "clearNotifications":
                if let ids = body["ids"] as? [String] {
                    Notifier.shared.clear(ids: ids)
                }
            case "notificationPrefs":
                model.setNotificationPrefs(needs: body["needs"] as? Bool, done: body["done"] as? Bool)
            case "notificationStatus":
                let requestPrompt = body["request"] as? Bool ?? false
                Task { [weak self] in
                    let status = await Notifier.shared.status(requestPrompt: requestPrompt)
                    self?.reply("rudderNotificationStatus", status)
                }
            case "openNotificationSettings":
                if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
                    NSWorkspace.shared.open(url)
                }
            case "localStatus":
                let id = body["id"] as? String
                let refreshPATH = body["refreshPATH"] as? Bool == true
                Task { [weak self] in
                    var status = await LocalAgents.shared.status(refreshPATH: refreshPATH)
                    if let id { status["id"] = id }
                    self?.reply("rudderLocalStatus", status)
                }
            case "openLocal":
                let id = body["id"] as? String ?? ""
                let runId = body["runId"] as? String ?? ""
                let repo = body["repo"] as? String ?? ""
                Task { [weak self] in
                    guard let self else { return }
                    var result = await LocalAgents.shared.pull(runId: runId, repo: repo, session: self.model.session)
                    result["id"] = id
                    result["runId"] = runId
                    self.reply("rudderLocal", result)
                    if result["ok"] as? Bool == true, let path = result["path"] as? String {
                        LocalAgents.shared.offerOpen(path: path, title: result["title"] as? String, checkout: result["checkout"] as? String)
                    } else if result["cancelled"] as? Bool != true, let error = result["error"] as? String {
                        Notifier.shared.post(title: "Could not copy the agent to this Mac", body: error, path: nil)
                    }
                }
            case "appearance":
                if let value = body["value"] as? String, let appearance = Appearance(rawValue: value) {
                    appearance.apply()
                }
            case "findInChat":
                model.pageOpenedChatFind()
            case "windowFullScreen":
                guard let on = body["on"] as? Bool, let window = webView?.window else { return }
                let isFull = window.styleMask.contains(.fullScreen)
                if on && !isFull {
                    pageMadeFullScreen = true
                    window.toggleFullScreen(nil)
                } else if !on && isFull && (pageMadeFullScreen || body["restore"] as? Bool != true) {
                    window.toggleFullScreen(nil)
                } else {
                    reply("rudderWindowFullScreen", ["on": isFull])
                }
            case "copyImage", "saveImage":
                let action: ImageAction = type == "copyImage" ? .copy : .save
                perform(action) {
                    guard let text = body["data"] as? String, let data = Data(base64Encoded: text) else {
                        throw PageImage.Failure.notAnImage
                    }
                    return try PageImage(data: data, mimeType: body["mime"] as? String, name: body["name"] as? String)
                }
            case "showDownload":
                guard let path = body["path"] as? String, finishedDownloads.contains(path) else { return }
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
            case "haptic":
                let kind = body["kind"] as? String
                let pattern: NSHapticFeedbackManager.FeedbackPattern = kind == "success" ? .levelChange : .alignment
                NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .now)
            case "openPath":
                guard let path = body["path"] as? String, let app = body["app"] as? String else { return }
                if app == "dashboard" {
                    Task { [weak self] in
                        let ok = await LocalAgents.shared.openDashboard(forPulled: path)
                        self?.reply("rudderOpenedPath", ["path": path, "app": app, "ok": ok])
                    }
                } else {
                    let ok = LocalAgents.shared.open(path: path, in: app)
                    reply("rudderOpenedPath", ["path": path, "app": app, "ok": ok])
                }
            default:
                break
            }
        }

        private func reply(_ function: String, _ payload: [String: Any]) {
            guard let script = Bridge.callbackScript(function, payload) else { return }
            webView?.evaluateJavaScript(script, completionHandler: nil)
        }

        // MARK: Images and downloads

        /// Copy Image or Download Image, picked from the right-click menu.
        func pointedImage(_ action: ImageAction) {
            guard let pointed, let webView else { return }
            perform(action) { try await pointed.load(from: webView) }
        }

        private func perform(_ action: ImageAction, on image: @escaping @MainActor () async throws -> PageImage) {
            Task { [weak self] in
                do {
                    let image = try await image()
                    switch action {
                    case .copy:
                        try image.copy(to: .general, gifFolder: URL.cachesDirectory.appending(path: "ai.exla.rudder.mac/Copied image"))
                        self?.reply("rudderImageCopied", ["ok": true])
                    case .save:
                        self?.downloaded(try image.save(in: Downloads.folder))
                    }
                } catch {
                    let failed: [String: Any] = ["ok": false, "error": error.localizedDescription]
                    self?.reply(action == .copy ? "rudderImageCopied" : "rudderDownloaded", failed)
                }
            }
        }

        private func downloaded(_ file: URL) {
            finishedDownloads.insert(file.path)
            reply("rudderDownloaded", ["ok": true, "name": file.lastPathComponent, "path": file.path])
        }

        // MARK: Navigation

        // Pages of the app stay in the window. External links use the system URL handler.
        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            guard let url = navigationAction.request.url else {
                decisionHandler(.cancel)
                return
            }
            if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" {
                decisionHandler(navigationAction.shouldPerformDownload ? .download : .allow)
                return
            }
            // Same-origin file/artifact downloads stay inside WKWebView instead of opening the browser.
            let isSameServer = url.host?.lowercased() == model.session.server.host?.lowercased()
            if navigationAction.shouldPerformDownload
                || (isSameServer && (url.path.hasPrefix("/api/app/file-download/") || url.path.hasPrefix("/api/app/artifacts/")))
            {
                decisionHandler(.download)
                return
            }
            // The Canvas panel frames vibeprint's relay page (canvas-panel.js).
            if let frame = navigationAction.targetFrame, !frame.isMainFrame,
               url.scheme == "https", url.host?.hasSuffix(".live.vibeprint.viraat.dev") == true {
                decisionHandler(.allow)
                return
            }
            if RudderLinks.isInApp(url, server: model.session.server) && navigationAction.targetFrame != nil {
                if url.path == "/app/login" {
                    // Sign in natively: Google refuses OAuth inside web views.
                    decisionHandler(.cancel)
                    model.signOut()
                    return
                }
                decisionHandler(.allow)
                return
            }
            decisionHandler(.cancel)
            openExternally(url)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationResponse: WKNavigationResponse,
            decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void
        ) {
            if let http = navigationResponse.response as? HTTPURLResponse,
               let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased(),
               disposition.contains("attachment")
            {
                decisionHandler(.download)
                return
            }
            decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }

        func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
            download.delegate = self
        }

        func download(
            _ download: WKDownload,
            decideDestinationUsing response: URLResponse,
            suggestedFilename: String,
            completionHandler: @escaping @MainActor (URL?) -> Void
        ) {
            let sanitized = suggestedFilename
                .replacingOccurrences(of: "/", with: "-")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let baseName = sanitized.isEmpty ? "download" : sanitized
            let dest = Downloads.newFile(in: Downloads.folder, named: baseName)
            activeDownloads[ObjectIdentifier(download)] = dest
            completionHandler(dest)
        }

        func downloadDidFinish(_ download: WKDownload) {
            if let file = activeDownloads.removeValue(forKey: ObjectIdentifier(download)) { downloaded(file) }
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            activeDownloads.removeValue(forKey: ObjectIdentifier(download))
            reply("rudderDownloaded", ["ok": false, "error": error.localizedDescription])
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url {
                openExternally(url)
            }
            return nil
        }

        // <input type=file>: the macOS open panel.
        func webView(
            _ webView: WKWebView,
            runOpenPanelWith parameters: WKOpenPanelParameters,
            initiatedByFrame frame: WKFrameInfo,
            completionHandler: @escaping @MainActor ([URL]?) -> Void
        ) {
            let panel = NSOpenPanel()
            panel.canChooseFiles = true
            panel.canChooseDirectories = parameters.allowsDirectories
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            if let window = webView.window {
                panel.beginSheetModal(for: window) { response in
                    completionHandler(response == .OK ? panel.urls : nil)
                }
            } else {
                completionHandler(panel.runModal() == .OK ? panel.urls : nil)
            }
        }

        func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
            // A page whose last subresource never settles still shows up.
            guard model.webState == .loading else { return }
            revealTask?.cancel()
            revealTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(4))
                guard !Task.isCancelled, let self, self.model.webState == .loading else { return }
                self.model.webState = .ready
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            revealTask?.cancel()
            guard model.webState != .ready else { return }
            // One beat for the first paint, so the crossfade never reveals an empty frame.
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(120))
                guard let self, self.model.webState == .loading else { return }
                self.model.webState = .ready
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            showOffline(webView, error: error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            showOffline(webView, error: error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            model.webState = .loading
            webView.reload()
        }

        private func showOffline(_ webView: WKWebView, error: Error) {
            let nsError = error as NSError
            // Cancelled loads, and the policy cancel of an external link.
            if nsError.code == NSURLErrorCancelled || nsError.domain == "WebKitErrorDomain" && nsError.code == 102 {
                return
            }
            revealTask?.cancel()
            model.failedURL = (nsError.userInfo[NSURLErrorFailingURLErrorKey] as? URL) ?? webView.url
            model.webState = .failed(nsError.localizedDescription)
        }

        private func openExternally(_ url: URL) {
            guard let scheme = url.scheme?.lowercased(), ["http", "https", "mailto", "vnc"].contains(scheme) else { return }
            if scheme == "vnc", url.host?.isEmpty != false || url.password != nil { return }
            NSWorkspace.shared.open(url)
        }
    }
}

/// Cmd+, is the app menu's Settings wherever focus is in the page. WebKit
/// hands key equivalents to the page first and only gives back the ones it
/// leaves alone, so a focused iframe, editor or key handler that keeps the key
/// would stop Settings from opening. Passing on it here sends it straight to
/// the menu.
final class RudderWebView: WKWebView {
    var imageAction: ((ImageAction) -> Void)? {
        get { imageMenu.run }
        set { imageMenu.run = newValue }
    }

    private let imageMenu = ImageMenuTarget()

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags == .command, event.charactersIgnoringModifiers == "," {
            return false
        }
        // Zoom, as in Safari. Taken here, before the page and the menu, so
        // Cmd++ (Shift+= on most keyboards) zooms in as well as Cmd+=.
        if flags.subtracting(.shift) == .command {
            switch event.charactersIgnoringModifiers ?? "" {
            case "=", "+":
                AppModel.shared.zoomIn()
                return true
            case "-":
                AppModel.shared.zoomOut()
                return true
            case "0":
                AppModel.shared.actualSize()
                return true
            default:
                break
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    /// A right-click offers what makes sense on a page of the app (Copy, Look
    /// Up, Paste in a text box), never a browser's Back, Forward and Reload, or
    /// the downloads and image windows WebKit never tells an app about.
    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        let browser: Set<String> = ["WKMenuItemIdentifierGoBack", "WKMenuItemIdentifierGoForward", "WKMenuItemIdentifierReload",
                                    "WKMenuItemIdentifierOpenImageInNewWindow", "WKMenuItemIdentifierDownloadLinkedFile", "WKMenuItemIdentifierDownloadMedia"]
        for item in menu.items where browser.contains(item.identifier?.rawValue ?? "") {
            menu.removeItem(item)
        }
        for item in menu.items {
            switch item.identifier?.rawValue {
            case "WKMenuItemIdentifierCopyImage": item.action = #selector(ImageMenuTarget.copyImage)
            case "WKMenuItemIdentifierDownloadImage": item.action = #selector(ImageMenuTarget.saveImage)
            default: continue
            }
            item.target = imageMenu
        }
        while menu.items.first?.isSeparatorItem == true { menu.removeItem(at: 0) }
        while menu.items.last?.isSeparatorItem == true { menu.removeItem(at: menu.items.count - 1) }
        super.willOpenMenu(menu, with: event)
    }
}

/// Its own object: a WKWebView disables menu items whose actions it does not know.
final class ImageMenuTarget: NSObject {
    var run: ((ImageAction) -> Void)?

    @objc func copyImage() { run?(.copy) }
    @objc func saveImage() { run?(.save) }
}

enum ImageAction {
    case copy, save
}

extension Bundle {
    var shortVersion: String {
        (infoDictionary?["CFBundleShortVersionString"] as? String) ?? "1.0"
    }
}
