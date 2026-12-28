import XCTest

// RudderCore.swift is compiled into this bundle directly, so these run with
// no app host: `xcodebuild test -scheme RudderCoreTests`.
final class RudderCoreTests: XCTestCase {
    let server = URL(string: "https://rudder.example.com")!

    // MARK: URLs

    func testServerOverride() {
        XCTAssertEqual(RudderLinks.server(override: nil), RudderLinks.defaultServer)
        XCTAssertEqual(RudderLinks.server(override: "  "), RudderLinks.defaultServer)
        XCTAssertEqual(RudderLinks.server(override: "ftp://x.com"), RudderLinks.defaultServer)
        XCTAssertEqual(RudderLinks.server(override: "not a url"), RudderLinks.defaultServer)
        XCTAssertEqual(RudderLinks.server(override: "https://a.example.com/app?x=1").absoluteString, "https://a.example.com")
        XCTAssertEqual(RudderLinks.server(override: "HTTP://localhost:8787/").absoluteString, "http://localhost:8787")
    }

    func testAppAndLoginURLs() {
        XCTAssertEqual(RudderLinks.appURL(server).absoluteString, "https://rudder.example.com/app")
        XCTAssertEqual(RudderLinks.loginStartURL(server).absoluteString, "https://rudder.example.com/api/cli/login")
        XCTAssertEqual(RudderLinks.loginPollURL(server).absoluteString, "https://rudder.example.com/api/cli/login/poll")
        XCTAssertEqual(RudderLinks.browserLoginURL(server, provider: .google, deviceCode: "6f1c2a9e-0b7d-4e3a-9c55-1d2e3f4a5b6c").absoluteString,
                       "https://rudder.example.com/cli/oauth/google/start?device_code=6f1c2a9e-0b7d-4e3a-9c55-1d2e3f4a5b6c")
        XCTAssertEqual(RudderLinks.browserLoginURL(server, provider: .github, deviceCode: "d1").absoluteString,
                       "https://rudder.example.com/cli/oauth/github/start?device_code=d1")
        XCTAssertEqual(RudderLinks.stateURL(server).absoluteString, "https://rudder.example.com/api/app/state?passive=1")
    }

    func testPageURL() {
        XCTAssertEqual(RudderLinks.pageURL(server, path: "/app/settings")?.absoluteString, "https://rudder.example.com/app/settings")
        XCTAssertEqual(RudderLinks.pageURL(server, path: "/app")?.absoluteString, "https://rudder.example.com/app")
        XCTAssertNil(RudderLinks.pageURL(server, path: "//evil.com/app"))
        XCTAssertNil(RudderLinks.pageURL(server, path: "https://evil.com/app"))
        XCTAssertNil(RudderLinks.pageURL(server, path: "/api/app/state"))
        XCTAssertNil(RudderLinks.pageURL(server, path: "/application"))
        XCTAssertNil(RudderLinks.pageURL(server, path: "/app/../admin"))
    }

    func testInAppAndRestorable() {
        XCTAssertTrue(RudderLinks.isInApp(URL(string: "https://rudder.example.com/app/p/1")!, server: server))
        XCTAssertTrue(RudderLinks.isInApp(URL(string: "https://rudder.example.com:443/api/app/state")!, server: server))
        XCTAssertFalse(RudderLinks.isInApp(URL(string: "https://rudder.example.com/")!, server: server))
        XCTAssertFalse(RudderLinks.isInApp(URL(string: "http://rudder.example.com/app")!, server: server))
        XCTAssertFalse(RudderLinks.isInApp(URL(string: "https://github.com/app")!, server: server))
        XCTAssertEqual(RudderLinks.restorable("https://rudder.example.com/app/digest", server: server)?.path, "/app/digest")
        XCTAssertNil(RudderLinks.restorable("https://rudder.example.com/app/login", server: server))
        XCTAssertNil(RudderLinks.restorable("https://rudder.example.com/api/app/state", server: server))
        XCTAssertNil(RudderLinks.restorable("https://other.com/app", server: server))
        XCTAssertNil(RudderLinks.restorable(nil, server: server))
    }

    func testAgentPathEncodesLikeEncodeURIComponent() {
        XCTAssertEqual(RudderLinks.agentPath(workspaceId: "ws 1", runId: "a/b"), "/app/p/ws%201/a/a%2Fb")
        XCTAssertEqual(RudderLinks.encodeComponent("é!*"), "%C3%A9!*")
    }

    // MARK: rudder:// links

    // MARK: Device sign-in

    func testDeviceSignInStart() throws {
        let body = Data(#"{"deviceCode":"d1","loginUrl":"x","pollUrl":"/api/cli/login/poll","interval":2,"expiresIn":600}"#.utf8)
        XCTAssertEqual(try DeviceSignIn.start(status: 200, body: body), .init(deviceCode: "d1", interval: 2, expiresIn: 600))
        XCTAssertThrowsError(try DeviceSignIn.start(status: 500, body: body))
        XCTAssertThrowsError(try DeviceSignIn.start(status: 200, body: Data(#"{"deviceCode":"d1"}"#.utf8)))
    }

    func testDeviceSignInPoll() throws {
        func poll(_ status: Int, _ json: String) throws -> DeviceSignIn.Poll {
            try DeviceSignIn.poll(status: status, body: Data(json.utf8))
        }
        XCTAssertEqual(try poll(200, #"{"pending":true}"#), .waiting)
        XCTAssertEqual(try poll(200, #"{"pending":false,"token":"rdr_abcDEF123-_x","email":"a@b.c"}"#), .signedIn(token: "rdr_abcDEF123-_x"))
        XCTAssertEqual(try poll(200, #"{"pending":false,"denied":true,"error":"no"}"#), .denied)
        XCTAssertEqual(try poll(404, #"{"error":"login expired"}"#), .expired)
        XCTAssertThrowsError(try poll(200, #"{"pending":false,"token":"abc12345678"}"#))
        XCTAssertThrowsError(try poll(200, #"{"pending":false,"token":"rdr_short"}"#))
        XCTAssertThrowsError(try poll(200, #"{"pending":false}"#))
        XCTAssertThrowsError(try poll(502, "<html>"))
    }

    func testPairCode() {
        XCTAssertEqual(AuthCallback.pairCode(from: URL(string: "rudder://pair?code=ABCD-EFGH")!), "ABCD-EFGH")
        XCTAssertNil(AuthCallback.pairCode(from: URL(string: "rudder://pair?code=%3Cscript%3E")!))
        XCTAssertNil(AuthCallback.pairCode(from: URL(string: "rudder://auth?code=ABCD-EFGH")!))
    }

    // MARK: Needs you

    func testNeedsYouCountsLikeTheWebApp() throws {
        let state = """
        {"projects":[
          {"workspaceId":"w1","name":"site","repo":"me/site","agents":[
            {"id":"r1","title":"Fix nav","status":"working","needsYou":true,"reason":"permission","asks":[{"id":"q","kind":"permission"}],"updatedAt":3000},
            {"id":"r2","title":"Docs","status":"waiting","needsYou":true,"reason":"input","updatedAt":"1970-01-01T00:00:05Z"},
            {"id":"r3","status":"review","needsYou":false,"reason":"review","task":"Ship it","updatedAt":1000},
            {"id":"r4","status":"failed","needsYou":true,"reason":"failed","updatedAt":500},
            {"id":"r5","status":"working","needsYou":false,"asks":[]},
            {"id":"r6","status":"done","needsYou":false}
          ]},
          {"workspaceId":"w2","repo":"me/api","agents":[{"id":"r7","status":"working","needsYou":true,"reason":"question","updatedAt":100,"asks":[{"id":"z","kind":"question"}]}]},
          {"name":"no id","agents":[{"id":"r8","status":"failed"}]}
        ]}
        """
        let items = try XCTUnwrap(NeedsYou.items(fromStateJSON: Data(state.utf8)))
        XCTAssertEqual(items.map(\.runId), ["r2", "r1", "r4", "r7"])
        XCTAssertEqual(NeedsYou.count(fromStateJSON: Data(state.utf8)), 4)
        let first = try XCTUnwrap(items.first(where: { $0.runId == "r1" }))
        XCTAssertEqual(first.reason, "Needs approval")
        XCTAssertEqual(first.project, "site")
        XCTAssertEqual(first.path, "/app/p/w1/a/r1")
        XCTAssertFalse(items.contains { $0.runId == "r3" })
        XCTAssertEqual(items.first(where: { $0.runId == "r4" })?.title, "Untitled agent")
        XCTAssertEqual(items.first(where: { $0.runId == "r7" })?.project, "me/api")
        XCTAssertEqual(items.first(where: { $0.runId == "r7" })?.reason, "Needs your reply")
    }

    func testNeedsYouReadsTheStampedField() throws {
        let state = """
        {"projects":[{"workspaceId":"w1","name":"site","agents":[
          {"id":"r1","status":"review","needsYou":false,"reason":null,"pr":{"state":"open"},"updatedAt":3},
          {"id":"r2","status":"waiting","needsYou":true,"reason":"interrupted","attentionDetail":"Claude Pro 5h limit reached","updatedAt":2},
          {"id":"r3","status":"paused","stale":true,"needsYou":false,"updatedAt":1},
          {"id":"r4","title":"Ship blog","status":"done","needsYou":false,"lastMessage":"Published 7 articles","updatedAt":4}
        ]}]}
        """
        let items = try XCTUnwrap(NeedsYou.items(fromStateJSON: Data(state.utf8)))
        XCTAssertEqual(items.map(\.runId), ["r2"])
        XCTAssertEqual(items.first?.reason, "Interrupted")
        XCTAssertEqual(items.first?.detail, "Claude Pro 5h limit reached")
        XCTAssertEqual(items.first?.notificationId, "rudder.agent.w1.r2")
        let statuses = try XCTUnwrap(NeedsYou.statuses(fromStateJSON: Data(state.utf8)))
        let done = try XCTUnwrap(statuses.first(where: { $0.runId == "r4" }))
        XCTAssertTrue(done.isFinished)
        XCTAssertEqual(done.summary, "Published 7 articles")
    }

    func testCompletionNotificationsWaitForTheActualResult() throws {
        let state = """
        {"projects":[{"workspaceId":"w1","agents":[
          {"id":"idle","status":"done","phase":"idle","needsYou":false},
          {"id":"scan","status":"done","phase":"checking-changes","needsYou":false},
          {"id":"auto","status":"done","phase":"auto-merging","needsYou":false},
          {"id":"reviewed","status":"review","needsYou":false,"reason":"merge","updatedAt":2},
          {"id":"ask","status":"done","needsYou":true,"reason":"question","updatedAt":1},
          {"id":"local","status":"merged","phase":"merged-locally","needsYou":false},
          {"id":"live","status":"done","phase":"deployed","needsYou":false}
        ]}]}
        """
        let data = Data(state.utf8)
        let items = try XCTUnwrap(NeedsYou.items(fromStateJSON: data))
        XCTAssertEqual(items.map(\.reason), ["Needs your reply"])
        let statuses = try XCTUnwrap(NeedsYou.statuses(fromStateJSON: data))
        XCTAssertEqual(statuses.filter(\.isLive).map(\.runId), ["scan", "auto"])
        XCTAssertEqual(statuses.filter(\.isFinished).map(\.resultLabel), ["Ready to merge", "Merged locally", "Deployed"])
    }

    func testNeedsYouBadBodies() {
        XCTAssertNil(NeedsYou.items(fromStateJSON: Data("not json".utf8)))
        XCTAssertNil(NeedsYou.items(fromStateJSON: Data("[1,2]".utf8)))
        XCTAssertEqual(NeedsYou.count(fromStateJSON: Data("{}".utf8)), 0)
    }

    // MARK: CLI output

    func testPullResultFromJSONLine() {
        let out = "\u{1B}[2mFetching bundle...\u{1B}[0m\n{\"path\":\"/Users/me/.rudder-workspaces/x/fix-nav\",\"runId\":\"r1\",\"title\":\"Fix nav\"}\n"
        XCTAssertEqual(CLIOutput.pullResult(stdout: out),
                       PullResult(path: "/Users/me/.rudder-workspaces/x/fix-nav", runId: "r1", title: "Fix nav"))
    }

    func testPullResultFromPrettyJSON() {
        let out = "{\n  \"path\": \"/tmp/w\",\n  \"runId\": \"r2\"\n}\n"
        XCTAssertEqual(CLIOutput.pullResult(stdout: out), PullResult(path: "/tmp/w", runId: "r2", title: nil))
    }

    func testPullResultRejectsRelativeOrMissing() {
        XCTAssertNil(CLIOutput.pullResult(stdout: "{\"path\":\"relative/dir\"}"))
        XCTAssertNil(CLIOutput.pullResult(stdout: "done"))
        XCTAssertNil(CLIOutput.pullResult(stdout: ""))
    }

    func testErrorMessage() {
        XCTAssertEqual(CLIOutput.errorMessage(stdout: "{\"error\":\"no such run\"}", stderr: "x", status: 1), "no such run")
        XCTAssertEqual(CLIOutput.errorMessage(stdout: "", stderr: "warn\nrudder: Not logged in to Rudder Cloud.\n\n", status: 1),
                       "Not logged in to Rudder Cloud.")
        XCTAssertEqual(CLIOutput.errorMessage(stdout: "", stderr: "", status: 3), "rudder exited with status 3")
    }

    // MARK: Validation

    func testRunIdAndRepo() {
        XCTAssertTrue(Validate.runId("20261020-abc.def_1"))
        XCTAssertFalse(Validate.runId("-rf"))
        XCTAssertFalse(Validate.runId("a b"))
        XCTAssertFalse(Validate.runId("../x"))
        XCTAssertFalse(Validate.runId(""))
        XCTAssertTrue(Validate.repo("exla-ai/rudder"))
        XCTAssertFalse(Validate.repo("exla-ai/rudder/x"))
        XCTAssertFalse(Validate.repo("exla-ai/.."))
        XCTAssertFalse(Validate.repo("rudder"))
    }

    func testRemoteMatching() {
        XCTAssertTrue(Validate.remote("git@github.com:Exla-AI/rudder.git", matches: "exla-ai/rudder"))
        XCTAssertTrue(Validate.remote("https://github.com/exla-ai/rudder", matches: "exla-ai/rudder"))
        XCTAssertTrue(Validate.remote("https://github.com/exla-ai/rudder.git/", matches: "exla-ai/rudder"))
        XCTAssertTrue(Validate.remote("ssh://git@github.com/exla-ai/rudder.git", matches: "exla-ai/rudder"))
        XCTAssertFalse(Validate.remote("git@github.com:viraatdas/rudder.git", matches: "exla-ai/rudder"))
        XCTAssertFalse(Validate.remote("", matches: "exla-ai/rudder"))
        XCTAssertNil(Validate.repoSlug(fromRemote: "/local/path/repo"))
    }

    // MARK: Bridge

    func testBootstrapScript() throws {
        let script = Bridge.bootstrapScript(token: "rdr_x\"y", version: "1.0.0", local: false)
        XCTAssertTrue(script.hasPrefix("window.RUDDER_NATIVE = Object.freeze({"))
        XCTAssertTrue(script.hasSuffix("});"))
        let json = String(script.dropFirst("window.RUDDER_NATIVE = Object.freeze(".count).dropLast(2))
        let object = try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
        XCTAssertEqual(object["platform"] as? String, "mac")
        XCTAssertEqual(object["token"] as? String, "rdr_x\"y")
        XCTAssertEqual(object["notifications"] as? Bool, true)
        XCTAssertEqual(object["local"] as? Bool, false)
        XCTAssertEqual(object["openLocal"] as? Bool, true)
        XCTAssertEqual(object["images"] as? Bool, true)
    }

    func testCallbackScript() {
        XCTAssertEqual(Bridge.callbackScript("rudderLocal", ["id": "1", "ok": true]),
                       "window.rudderLocal && window.rudderLocal({\"id\":\"1\",\"ok\":true})")
        XCTAssertNil(Bridge.callbackScript("alert", ["a": 1]))
        XCTAssertNil(Bridge.callbackScript("rudderX;alert(1)", ["a": 1]))
        XCTAssertEqual(Bridge.json(["t": "a\u{2028}b"]), "{\"t\":\"a\\u2028b\"}")
    }

    // MARK: Local tools

    func testShellPATH() {
        let noisy = "Last login\n__RUDDER_PATH_START__/opt/homebrew/bin:/usr/bin__RUDDER_PATH_END__\nbye"
        XCTAssertEqual(LocalTools.shellPATH(fromOutput: noisy), "/opt/homebrew/bin:/usr/bin")
        XCTAssertNil(LocalTools.shellPATH(fromOutput: "nothing"))
        XCTAssertNil(LocalTools.shellPATH(fromOutput: "__RUDDER_PATH_START____RUDDER_PATH_END__"))
        let search = LocalTools.searchPATH(shellPATH: "/a:/usr/bin", home: "/Users/me")
        XCTAssertTrue(search.hasPrefix("/a:/usr/bin:/opt/homebrew/bin"))
        XCTAssertEqual(search.components(separatedBy: ":").filter { $0 == "/usr/bin" }.count, 1)
        XCTAssertTrue(LocalTools.searchPATH(shellPATH: nil, home: "/h").contains("/h/.local/bin"))
    }

    func testFindExecutableSkipsDirectoriesAndAcceptsSymlinks() throws {
        let files = FileManager.default
        let root = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let shadow = root.appendingPathComponent("shadow")
        let bin = root.appendingPathComponent("bin")
        defer { try? files.removeItem(at: root) }
        try files.createDirectory(at: shadow.appendingPathComponent("rudder"), withIntermediateDirectories: true)
        try files.createDirectory(at: bin, withIntermediateDirectories: true)
        let installed = root.appendingPathComponent("installed")
        try Data("#!/bin/sh\n".utf8).write(to: installed)
        let linked = bin.appendingPathComponent("rudder")
        try files.createSymbolicLink(at: linked, withDestinationURL: installed)
        let path = "\(shadow.path):\(bin.path)"

        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: installed.path)
        XCTAssertNil(LocalTools.findExecutable("rudder", in: path))
        try files.setAttributes([.posixPermissions: 0o700], ofItemAtPath: installed.path)
        XCTAssertEqual(LocalTools.findExecutable("rudder", in: path), linked.path)
    }

    func testDashboardScript() {
        XCTAssertEqual(LocalTools.shellQuote("/Users/me/it's here"), "'/Users/me/it'\\''s here'")
        XCTAssertEqual(LocalTools.dashboardScript(checkout: "/Users/me/code/site", rudder: "/opt/homebrew/bin/rudder"),
                       "#!/bin/zsh -l\ncd '/Users/me/code/site' || exit 1\nexec '/opt/homebrew/bin/rudder'\n")
        XCTAssertEqual(LocalTools.dashboardScript(checkout: "/a/$(x)", rudder: "/r"), "#!/bin/zsh -l\ncd '/a/$(x)' || exit 1\nexec '/r'\n")
    }

    func testXcodeDocument() {
        XCTAssertEqual(LocalTools.xcodeDocument(in: ["App.xcodeproj", "App.xcworkspace", "README.md"]), "App.xcworkspace")
        XCTAssertEqual(LocalTools.xcodeDocument(in: ["B.xcodeproj", "A.xcodeproj"]), "A.xcodeproj")
        XCTAssertNil(LocalTools.xcodeDocument(in: ["package.json", ".hidden.xcodeproj"]))
    }
}
