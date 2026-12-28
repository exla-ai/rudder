import Foundation

// The Mac app's pure logic: no AppKit, no WebKit, no I/O. Compiled into both
// the app and the RudderCoreTests bundle, so everything here is unit tested
// without launching the app.

/// URLs on the control plane, and which of them belong inside the app window.
enum RudderLinks {
    static let defaultServer = URL(string: "https://app.rudder.exla.ai")!

    /// The control plane: an http(s) override (RUDDER_CLOUD_URL or the
    /// RudderServerURL default), reduced to its origin, else the default.
    static func server(override: String?) -> URL {
        guard let raw = override?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty,
              var components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(), scheme == "https" || scheme == "http",
              let host = components.host, !host.isEmpty else {
            return defaultServer
        }
        components.scheme = scheme
        components.path = ""
        components.query = nil
        components.fragment = nil
        components.user = nil
        components.password = nil
        return components.url ?? defaultServer
    }

    static func appURL(_ server: URL) -> URL {
        server.appendingPathComponent("app")
    }

    /// Sign-in is the device login `rudder login` uses: start one here, open
    /// `browserLoginURL` in the default browser, poll until the token arrives.
    static func loginStartURL(_ server: URL) -> URL {
        server.appendingPathComponent("api/cli/login")
    }

    static func loginPollURL(_ server: URL) -> URL {
        server.appendingPathComponent("api/cli/login/poll")
    }

    /// The provider's sign-in page for one device login.
    static func browserLoginURL(_ server: URL, provider: SignInProvider, deviceCode: String) -> URL {
        var components = URLComponents(url: server.appendingPathComponent("cli/oauth/\(provider.rawValue)/start"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "device_code", value: deviceCode)]
        return components.url!
    }

    /// The state the menu bar polls. `passive=1` asks the control plane not to
    /// count a background poll as someone using the machine (see README).
    static func stateURL(_ server: URL) -> URL {
        var components = URLComponents(url: server.appendingPathComponent("api/app/state"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "passive", value: "1")]
        return components.url!
    }

    static func pairURL(_ server: URL) -> URL {
        server.appendingPathComponent("api/app/pair/finish")
    }

    /// Product events from before sign-in (cloud/src/product-analytics.ts).
    static func anonEventURL(_ server: URL) -> URL {
        server.appendingPathComponent("api/app/anon-event")
    }

    /// A page of the app from a path like `/app/p/<ws>/a/<run>`. Anything that
    /// is not under /app (a full url, `//host`, `/api`) is refused.
    static func pageURL(_ server: URL, path: String) -> URL? {
        guard path == "/app" || path.hasPrefix("/app/") || path.hasPrefix("/app?") || path.hasPrefix("/app#"),
              !path.contains("\\"), !path.contains("..") else { return nil }
        guard let url = URL(string: path, relativeTo: server)?.absoluteURL, sameOrigin(url, server) else { return nil }
        return url
    }

    static func sameOrigin(_ a: URL, _ b: URL) -> Bool {
        a.scheme?.lowercased() == b.scheme?.lowercased()
            && a.host?.lowercased() == b.host?.lowercased()
            && effectivePort(a) == effectivePort(b)
    }

    private static func effectivePort(_ url: URL) -> Int? {
        if let port = url.port { return port }
        switch url.scheme?.lowercased() {
        case "https": return 443
        case "http": return 80
        default: return nil
        }
    }

    /// Navigations that stay in the window: same origin, and the app or its API.
    static func isInApp(_ url: URL, server: URL) -> Bool {
        guard sameOrigin(url, server) else { return false }
        let path = url.path
        return path == "/app" || path.hasPrefix("/app/") || path.hasPrefix("/api/")
    }

    /// The last page, if it is still one to reopen on launch.
    static func restorable(_ string: String?, server: URL) -> URL? {
        guard let string, let url = URL(string: string), isInApp(url, server: server) else { return nil }
        let path = url.path
        guard path == "/app" || path.hasPrefix("/app/"), path != "/app/login" else {
            return nil
        }
        return url
    }

    /// `encodeURIComponent`, so paths match the web app's own links.
    static func encodeComponent(_ value: String) -> String {
        // ASCII only: CharacterSet.alphanumerics would let non-ASCII letters through.
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.!~*'()")
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    static func agentPath(workspaceId: String, runId: String) -> String {
        "/app/p/\(encodeComponent(workspaceId))/a/\(encodeComponent(runId))"
    }
}

enum SignInProvider: String {
    case google, github
}

/// The device login's replies: `POST /api/cli/login` starts one, and
/// `POST /api/cli/login/poll` says whether the browser has finished it.
enum DeviceSignIn {
    struct Start: Decodable, Equatable {
        var deviceCode: String
        /// Seconds between polls.
        var interval: Int
        /// Seconds until the login expires.
        var expiresIn: Int
    }

    enum Poll: Equatable {
        case waiting
        case signedIn(token: String)
        case denied
        /// Gone: expired, or its token was already picked up.
        case expired
    }

    struct Failure: LocalizedError, Equatable {
        let message: String
        var errorDescription: String? { message }
    }

    static func start(status: Int, body: Data) throws -> Start {
        guard status == 200 else { throw Failure(message: "Could not start signing in (HTTP \(status)).") }
        return try JSONDecoder().decode(Start.self, from: body)
    }

    static func poll(status: Int, body: Data) throws -> Poll {
        if status == 404 { return .expired }
        guard status == 200, let reply = try JSONSerialization.jsonObject(with: body) as? [String: Any] else {
            throw Failure(message: "Signing in failed (HTTP \(status)).")
        }
        if reply["pending"] as? Bool == true { return .waiting }
        if reply["denied"] as? Bool == true { return .denied }
        guard let token = reply["token"] as? String,
              token.range(of: "^rdr_[A-Za-z0-9._~+/=-]{8,512}$", options: .regularExpression) != nil else {
            throw Failure(message: "Signing in returned no token.")
        }
        return .signedIn(token: token)
    }
}

/// rudder:// links: laptop pairing codes. Sign-in tokens never arrive by link.
enum AuthCallback {
    /// rudder://pair?code=ABCD-EFGH -> the code.
    static func pairCode(from url: URL) -> String? {
        guard url.scheme?.lowercased() == "rudder", url.host?.lowercased() == "pair",
              let code = query(url, "code")?.trimmingCharacters(in: .whitespacesAndNewlines),
              (4...32).contains(code.count),
              code.range(of: "^[A-Za-z0-9-]+$", options: .regularExpression) != nil else { return nil }
        return code
    }

    private static func query(_ url: URL, _ name: String) -> String? {
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == name })?.value
    }
}

/// One agent the menu bar lists.
struct NeedsYouItem: Equatable {
    var workspaceId: String
    var runId: String
    var title: String
    var project: String
    var reason: String
    var detail: String = ""
    var updatedAt: Double

    var path: String { RudderLinks.agentPath(workspaceId: workspaceId, runId: runId) }
    var notificationId: String { "rudder.agent.\(workspaceId).\(runId)" }
    var threadId: String { "rudder.project.\(workspaceId)" }
}

/// One agent whose status is live or completed, for background finish notifications.
struct AgentStatusItem: Equatable {
    var workspaceId: String
    var runId: String
    var title: String
    var project: String
    var status: String
    var phase: String?
    var prState: String?
    var needsYou: Bool
    var reason: String?
    var summary: String

    var key: String { "\(workspaceId)|\(runId)" }
    var isLive: Bool {
        status == "working" || status == "starting" ||
            (status == "done" && ["checking-changes", "auto-merging", "integrating"].contains(phase))
    }
    var isFinished: Bool {
        !needsYou && !isLive && phase != "idle" && ["done", "merged", "review"].contains(status)
    }
    var resultLabel: String {
        if reason == "review" { return "Review changes" }
        if reason == "merge" { return "Ready to merge" }
        if status == "merged" && prState == "merged" { return "PR merged" }
        if status == "review" || status == "done" {
            if prState == "open" { return "PR open" }
            if prState == "draft" { return "Draft PR" }
        }
        switch phase {
        case "deployed": return "Deployed"
        case "merged-locally": return "Merged locally"
        case "pushed": return "Pushed"
        case "pr-merged": return "PR merged"
        default: return status == "merged" ? "Merged" : "Finished"
        }
    }
    var path: String { RudderLinks.agentPath(workspaceId: workspaceId, runId: runId) }
    var notificationId: String { "rudder.agent.\(workspaceId).\(runId)" }
    var threadId: String { "rudder.project.\(workspaceId)" }
}

/// The control plane stamps needsYou and reason. A review row with an open
/// PR, for instance, does not call for an action from the user.
enum NeedsYou {
    static let reasons: [String: String] = [
        "permission": "Needs approval",
        "question": "Needs your reply",
        "plan": "Review plan",
        "input": "Needs your reply",
        "interrupted": "Interrupted",
        "error": "Failed",
        "conflict": "Resolve conflict",
        "not-in-trunk": "Changes missing from main",
        "delivery": "Verify delivery",
        "delivery-blocked": "Delivery blocked",
        "failed": "Failed",
    ]

    /// Newest first. nil when the body is not the state JSON.
    static func items(fromStateJSON data: Data) -> [NeedsYouItem]? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let projects = root["projects"] as? [[String: Any]] ?? []
        var out: [NeedsYouItem] = []
        for project in projects {
            guard let workspaceId = project["workspaceId"] as? String else { continue }
            let projectName = (project["name"] as? String) ?? (project["repo"] as? String) ?? "Project"
            for agent in project["agents"] as? [[String: Any]] ?? [] {
                guard let runId = agent["id"] as? String, agent["pending"] as? Bool != true, agent["needsYou"] as? Bool == true else { continue }
                let title = nonEmpty(agent["title"]) ?? nonEmpty(agent["task"]) ?? "Untitled agent"
                out.append(NeedsYouItem(
                    workspaceId: workspaceId,
                    runId: runId,
                    title: title,
                    project: projectName,
                    reason: reasons[agent["reason"] as? String ?? ""] ?? "Needs you",
                    detail: detail(agent),
                    updatedAt: timestamp(agent["updatedAt"])
                ))
            }
        }
        return out.sorted { $0.updatedAt > $1.updatedAt }
    }

    /// All non-pending agents across projects, used to detect live -> done transitions while the window is closed.
    static func statuses(fromStateJSON data: Data) -> [AgentStatusItem]? {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let projects = root["projects"] as? [[String: Any]] ?? []
        var out: [AgentStatusItem] = []
        for project in projects {
            guard let workspaceId = project["workspaceId"] as? String else { continue }
            let projectName = (project["name"] as? String) ?? (project["repo"] as? String) ?? "Project"
            for agent in project["agents"] as? [[String: Any]] ?? [] {
                guard let runId = agent["id"] as? String, agent["pending"] as? Bool != true else { continue }
                let title = nonEmpty(agent["title"]) ?? nonEmpty(agent["task"]) ?? "Untitled agent"
                let summary = clipLine(nonEmpty(agent["lastMessage"]) ?? nonEmpty(agent["summary"]) ?? "", max: 180)
                out.append(AgentStatusItem(
                    workspaceId: workspaceId,
                    runId: runId,
                    title: title,
                    project: projectName,
                    status: (agent["status"] as? String) ?? "",
                    phase: agent["phase"] as? String,
                    prState: (agent["pr"] as? [String: Any])?["state"] as? String,
                    needsYou: agent["needsYou"] as? Bool == true,
                    reason: agent["reason"] as? String,
                    summary: summary
                ))
            }
        }
        return out
    }

    static func count(fromStateJSON data: Data) -> Int? {
        items(fromStateJSON: data)?.count
    }

    static func detail(_ agent: [String: Any]) -> String {
        if let asks = agent["asks"] as? [[String: Any]], let ask = asks.first,
           let input = ask["input"] as? [String: Any] {
            if let questions = input["questions"] as? [[String: Any]] {
                let joined = questions.compactMap { nonEmpty($0["question"]) }.joined(separator: " ")
                if !joined.isEmpty { return clipLine(joined, max: 180) }
            }
            if ask["kind"] as? String == "plan", let plan = nonEmpty(input["plan"]) {
                return clipLine(plan, max: 180)
            }
            for key in ["command", "file_path", "path", "url"] {
                if let target = nonEmpty(input[key]) {
                    let tool = nonEmpty(ask["tool"]) ?? "Tool"
                    return clipLine("\(tool): \(target)", max: 180)
                }
            }
        }
        if let attention = nonEmpty(agent["attentionDetail"]) {
            return clipLine(attention, max: 180)
        }
        if let said = nonEmpty(agent["lastMessage"]) ?? nonEmpty(agent["summary"]) {
            return clipLine(said, max: 180)
        }
        return ""
    }

    private static func clipLine(_ raw: String, max: Int) -> String {
        let single = raw.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        guard single.count > max else { return single }
        return String(single.prefix(max - 1)) + "…"
    }

    /// Milliseconds since 1970 from a number or an ISO 8601 string.
    static func timestamp(_ value: Any?) -> Double {
        if let number = value as? Double { return number }
        if let number = value as? Int { return Double(number) }
        if let string = value as? String {
            let formatter = ISO8601DateFormatter()
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = formatter.date(from: string) { return date.timeIntervalSince1970 * 1000 }
            formatter.formatOptions = [.withInternetDateTime]
            if let date = formatter.date(from: string) { return date.timeIntervalSince1970 * 1000 }
        }
        return 0
    }

    private static func nonEmpty(_ value: Any?) -> String? {
        guard let string = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !string.isEmpty else { return nil }
        return string
    }
}

/// What `rudder cloud pull <runId> --json` printed.
struct PullResult: Equatable {
    var path: String
    var runId: String?
    var title: String?
}

enum CLIOutput {
    /// The last stdout line that is a JSON object with a `path`. Progress
    /// lines before it (or ANSI color) are ignored.
    static func pullResult(stdout: String) -> PullResult? {
        for object in jsonObjects(stripANSI(stdout)).reversed() {
            if let path = object["path"] as? String, path.hasPrefix("/") {
                return PullResult(path: path, runId: object["runId"] as? String, title: object["title"] as? String)
            }
        }
        return nil
    }

    /// Why a CLI run failed, in one line: a JSON `error`, else the last
    /// stderr line, else the exit status.
    static func errorMessage(stdout: String, stderr: String, status: Int32) -> String {
        for object in jsonObjects(stripANSI(stdout)).reversed() {
            if let error = object["error"] as? String, !error.isEmpty { return error }
        }
        let lines = stripANSI(stderr).split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        if var last = lines.last {
            if last.hasPrefix("rudder: ") { last.removeFirst("rudder: ".count) }
            return String(last.prefix(300))
        }
        return "rudder exited with status \(status)"
    }

    static func stripANSI(_ text: String) -> String {
        text.replacingOccurrences(of: "\u{1B}\\[[0-9;?]*[ -/]*[@-~]", with: "", options: .regularExpression)
    }

    /// Every line (or the whole text) that parses as a JSON object, in order.
    static func jsonObjects(_ text: String) -> [[String: Any]] {
        var out: [[String: Any]] = []
        let whole = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if whole.hasPrefix("{"), let object = parse(whole) {
            return [object]
        }
        for line in text.split(whereSeparator: \.isNewline) {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("{"), let object = parse(trimmed) { out.append(object) }
        }
        return out
    }

    private static func parse(_ text: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }
}

/// Inputs from the page are checked before they reach a process or a path.
enum Validate {
    static func runId(_ value: String) -> Bool {
        value.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil
    }

    /// owner/name, as GitHub allows them.
    static func repo(_ value: String) -> Bool {
        value.range(of: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$", options: .regularExpression) != nil
            && !value.hasSuffix("/.") && !value.hasSuffix("/..")
    }

    /// owner/name from a git remote (https, ssh, scp-style), lowercased.
    static func repoSlug(fromRemote remote: String) -> String? {
        var text = remote.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if text.hasSuffix("/") { text.removeLast() }
        if text.hasSuffix(".git") { text.removeLast(4) }
        var path: String
        if text.contains("://") {
            guard let url = URL(string: text) else { return nil }
            path = url.path
        } else if let colon = text.firstIndex(of: ":"), !text[..<colon].contains("/") {
            path = String(text[text.index(after: colon)...])   // git@github.com:owner/name
        } else {
            return nil
        }
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count >= 2 else { return nil }
        return "\(parts[parts.count - 2])/\(parts[parts.count - 1])".lowercased()
    }

    static func remote(_ remote: String, matches repo: String) -> Bool {
        repoSlug(fromRemote: remote) == repo.lowercased()
    }
}

/// What the page sees as `window.RUDDER_NATIVE`, and how the app answers it.
enum Bridge {
    static func nativePayload(token: String, version: String, local: Bool) -> [String: Any] {
        [
            "platform": "mac",
            "token": token,
            "version": version,
            // The page may call `notify` and the app posts a macOS notification.
            "notifications": true,
            // The `rudder` CLI is installed here, so agents can come to this Mac.
            "local": local,
            // This build answers `openLocal`, `localStatus` and `openPath`.
            "openLocal": true,
            // <input type=file> opens the macOS open panel.
            "attachments": true,
            // This build answers `windowFullScreen`: Your Wrapped fills the screen.
            "windowFullScreen": true,
            // This build answers `copyImage`, `saveImage` and `showDownload`.
            "images": true,
        ]
    }

    static func bootstrapScript(token: String, version: String, local: Bool) -> String {
        let payload = nativePayload(token: token, version: version, local: local)
        return "window.RUDDER_NATIVE = Object.freeze(\(json(payload)));"
    }

    /// `window.rudderX && window.rudderX({...})`, or nil for a name that is
    /// not one of ours (the name is spliced into script text).
    static func callbackScript(_ function: String, _ payload: [String: Any]) -> String? {
        guard function.range(of: "^rudder[A-Z][A-Za-z]{0,40}$", options: .regularExpression) != nil,
              JSONSerialization.isValidJSONObject(payload) else { return nil }
        return "window.\(function) && window.\(function)(\(json(payload)))"
    }

    static func json(_ object: [String: Any]) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        // U+2028/2029 end a line inside a JS string literal in old engines.
        return text.replacingOccurrences(of: "\u{2028}", with: "\\u2028").replacingOccurrences(of: "\u{2029}", with: "\\u2029")
    }
}

/// Small pieces of running the user's own tools.
enum LocalTools {
    static let pathStart = "__RUDDER_PATH_START__"
    static let pathEnd = "__RUDDER_PATH_END__"

    /// The PATH a login shell printed between the markers, ignoring whatever
    /// the user's shell startup files print around it.
    static func shellPATH(fromOutput output: String) -> String? {
        guard let start = output.range(of: pathStart, options: .backwards),
              let end = output.range(of: pathEnd, range: start.upperBound..<output.endIndex) else { return nil }
        let path = output[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        return path.isEmpty ? nil : path
    }

    /// Where GUI apps rarely look but CLIs usually live, appended after the
    /// login shell's PATH (or used alone when the shell gave none).
    static func searchPATH(shellPATH: String?, home: String) -> String {
        var dirs = (shellPATH ?? "").split(separator: ":").map(String.init).filter { !$0.isEmpty }
        let extra = [
            "/opt/homebrew/bin", "/usr/local/bin", "\(home)/.local/bin", "\(home)/.npm-global/bin",
            "\(home)/.bun/bin", "\(home)/.volta/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
        ]
        for dir in extra where !dirs.contains(dir) { dirs.append(dir) }
        return dirs.joined(separator: ":")
    }

    static func findExecutable(_ tool: String, in path: String) -> String? {
        let files = FileManager.default
        for dir in path.split(separator: ":") {
            let candidate = (String(dir) as NSString).appendingPathComponent(tool)
            var isDirectory: ObjCBool = false
            if files.fileExists(atPath: candidate, isDirectory: &isDirectory), !isDirectory.boolValue,
               files.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    /// Single-quoted for sh/zsh: safe for any path.
    static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// The `.command` file Terminal runs to open the dashboard in a checkout.
    /// A login shell, so `node` (which `rudder` runs on) is on PATH.
    static func dashboardScript(checkout: String, rudder: String) -> String {
        "#!/bin/zsh -l\ncd \(shellQuote(checkout)) || exit 1\nexec \(shellQuote(rudder))\n"
    }

    /// The Xcode document to open in a folder listing: a workspace first,
    /// else a project. nil when there is neither.
    static func xcodeDocument(in names: [String]) -> String? {
        let visible = names.filter { !$0.hasPrefix(".") }.sorted()
        return visible.first(where: { $0.hasSuffix(".xcworkspace") }) ?? visible.first(where: { $0.hasSuffix(".xcodeproj") })
    }
}
