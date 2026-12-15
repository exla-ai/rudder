import Foundation

/// The control plane's app API, for the native code that talks to it
/// without the web app: the Apple Watch app, and the notification Reply
/// button on the iPhone and the watch. The same endpoints the web app uses,
/// with the same bearer token.
struct RudderClient: Sendable {
    let server: URL
    let token: String
    /// `X-Rudder-Platform`, which the control plane counts requests under.
    let platform: String

    struct Failure: LocalizedError {
        let status: Int
        let message: String
        var errorDescription: String? { message }
        var signedOut: Bool { status == 401 }
    }

    /// `GET /api/app/state`: every project and agent, as the app sees them.
    func state() async throws -> AppState {
        let data = try await call("GET", "api/app/state", timeout: 20)
        return try JSONDecoder().decode(AppState.self, from: data)
    }

    /// `POST /api/app/send`: a message to an agent, as typed in its chat.
    func send(_ text: String, to agent: AgentRef) async throws {
        let data = try await call("POST", "api/app/send", body: ["workspace": agent.workspace, "run": agent.run, "text": text], timeout: 60)
        let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if reply?["status"] as? String == "refused" {
            throw Failure(status: 409, message: reply?["error"] as? String ?? "The agent did not take the message.")
        }
    }

    /// `POST /api/app/answer`: the answer to a prompt an agent is blocked on
    /// (`answer` is cloud/worker/asks.mjs's decision: `{"behavior": "allow"}`,
    /// `{"approve": true}` or `{"answers": {question: option}}`).
    func answer(_ ask: String, of agent: AgentRef, with answer: [String: any Sendable]) async throws {
        _ = try await call("POST", "api/app/answer", body: ["workspace": agent.workspace, "run": agent.run, "ask": ask, "answer": answer], timeout: 60)
    }

    /// One request; a non-200 answer throws with the server's `error`.
    @discardableResult
    func call(_ method: String, _ path: String, query: [URLQueryItem] = [], body: [String: Any]? = nil, raw: Data? = nil, contentType: String = "application/json", timeout: TimeInterval) async throws -> Data {
        var components = URLComponents(url: server.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty {
            components.queryItems = query
        }
        var request = URLRequest(url: components.url!, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(platform, forHTTPHeaderField: "X-Rudder-Platform")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        } else if let raw {
            request.setValue(contentType, forHTTPHeaderField: "Content-Type")
            request.httpBody = raw
        }
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let message = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["error"] as? String
            throw Failure(status: status, message: message ?? (status == 401 ? "Sign in to Rudder on your iPhone again." : "Rudder answered HTTP \(status)."))
        }
        return data
    }
}

/// An agent's place on the server: its project (workspace) and run.
struct AgentRef: Hashable, Sendable, Codable {
    let workspace: String
    let run: String

    init(workspace: String, run: String) {
        self.workspace = workspace
        self.run = run
    }

    /// From a notification's path, `/app/p/<workspace>/a/<run>`.
    init?(path: String?) {
        guard let path else { return nil }
        let parts = path.split(separator: "/").map { String($0).removingPercentEncoding ?? String($0) }
        guard parts.count >= 5, parts[0] == "app", parts[1] == "p", parts[3] == "a",
              !parts[2].isEmpty, !parts[4].isEmpty else { return nil }
        workspace = parts[2]
        run = parts[4]
    }
}

// MARK: - /api/app/state

struct AppState: Decodable, Sendable {
    let projects: [AppProject]
    let home: AppHome?

    private enum CodingKeys: String, CodingKey { case projects, home }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        projects = try container.decodeIfPresent([AppProject].self, forKey: .projects) ?? []
        home = try container.decodeIfPresent(AppHome.self, forKey: .home)
    }
}

struct AppHome: Decodable, Sendable {
    let connected: Bool?
}

struct AppProject: Decodable, Sendable, Identifiable {
    let workspaceId: String
    let name: String
    let agents: [AppAgent]

    var id: String { workspaceId }

    private enum CodingKeys: String, CodingKey { case workspaceId, name, agents }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        workspaceId = try container.decode(String.self, forKey: .workspaceId)
        name = try container.decodeIfPresent(String.self, forKey: .name) ?? "Project"
        agents = try container.decodeIfPresent([AppAgent].self, forKey: .agents) ?? []
    }
}

struct AppAgent: Decodable, Sendable, Identifiable {
    let id: String
    let title: String?
    let task: String?
    let status: String?
    let needsYou: Bool
    private let phase: String?
    private let reason: String?
    private let pr: PullRequest?

    private struct PullRequest: Decodable, Sendable {
        let state: String?
    }

    let backend: String?
    let model: String?
    let lastMessage: String?
    let updatedAt: Double?
    let asks: [AppAsk]

    private enum CodingKeys: String, CodingKey { case id, title, task, status, needsYou, phase, reason, pr, backend, model, lastMessage, updatedAt, asks }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decodeIfPresent(String.self, forKey: .title)
        task = try container.decodeIfPresent(String.self, forKey: .task)
        status = try container.decodeIfPresent(String.self, forKey: .status)
        // The control plane knows which prompts are still open and which changes
        // need review. A review row with an open PR can have needsYou == false.
        needsYou = try container.decode(Bool.self, forKey: .needsYou)
        phase = try container.decodeIfPresent(String.self, forKey: .phase)
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
        pr = try container.decodeIfPresent(PullRequest.self, forKey: .pr)
        backend = try container.decodeIfPresent(String.self, forKey: .backend)
        model = try container.decodeIfPresent(String.self, forKey: .model)
        lastMessage = try? container.decodeIfPresent(String.self, forKey: .lastMessage)
        updatedAt = try? container.decodeIfPresent(Double.self, forKey: .updatedAt)
        asks = (try? container.decodeIfPresent([AppAsk].self, forKey: .asks)) ?? []
    }

    var name: String {
        for text in [title, task] {
            if let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                return text
            }
        }
        return "Untitled agent"
    }

    private var progressLabel: String? {
        guard status == "done" else { return nil }
        switch phase {
        case "auto-merging", "integrating": return "Merging"
        case "checking-changes": return "Checking changes"
        default: return nil
        }
    }

    var isActive: Bool {
        status == "working" || status == "starting" || progressLabel != nil
    }

    var label: String {
        if needsYou {
            switch reason {
            case "permission": return "Needs approval"
            case "question", "input": return "Needs your reply"
            case "plan": return "Review plan"
            case "interrupted": return "Interrupted"
            case "error", "failed": return "Failed"
            case "conflict": return "Resolve conflict"
            case "not-in-trunk": return "Changes missing from main"
            case "delivery": return "Verify delivery"
            case "delivery-blocked": return "Delivery blocked"
            case "review": return "Review changes"
            case "merge": return "Ready to merge"
            default: return "Needs you"
            }
        }
        if let progressLabel { return progressLabel }
        if status == "done" && phase == "idle" { return "Ready" }
        if status == "done" && phase == "deployed" { return "Deployed" }
        if status == "review" || status == "done" {
            if pr?.state == "draft" { return "Draft PR" }
            if pr?.state == "open" { return "PR open" }
        }
        switch status {
        case "working" where phase == "resolving": return "Resolving conflict"
        case "working": return "Working"
        case "starting": return "Starting"
        case "done": return "Finished"
        case "merged" where phase == "merged-locally": return "Merged locally"
        case "merged" where phase == "pushed": return "Pushed"
        case "merged" where phase == "pr-merged" || pr?.state == "merged": return "PR merged"
        case "merged": return "Merged"
        case "paused": return "Paused"
        case "stopped": return "Stopped"
        case "orphaned": return "Connection lost"
        default: return "Status unavailable"
        }
    }
}

/// A prompt an agent is blocked on: a tool permission, Claude's questions,
/// or a plan to approve.
struct AppAsk: Decodable, Sendable, Identifiable {
    let id: String
    let tool: String?
    let kind: String
    let questions: [Question]
    /// What the permission is for (a command, a file, a URL), or the plan.
    let detail: String

    struct Question: Sendable, Hashable {
        let question: String
        let options: [String]
        let multiSelect: Bool
    }

    private enum CodingKeys: String, CodingKey { case id, tool, kind, input }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        let tool = try container.decodeIfPresent(String.self, forKey: .tool)
        let input = (try? container.decodeIfPresent(JSONValue.self, forKey: .input)) ?? .null
        // cloud/src/voice.ts askKind: the same rule when the home sends no kind.
        let kind = try container.decodeIfPresent(String.self, forKey: .kind)
            ?? (tool == "AskUserQuestion" ? "question" : tool == "ExitPlanMode" ? "plan" : "permission")
        let fields = kind == "plan" ? ["plan"] : ["command", "description", "file_path", "url", "pattern"]
        self.tool = tool
        self.kind = kind
        questions = (input["questions"].array ?? []).compactMap { raw in
            guard let question = raw["question"].string, !question.isEmpty else { return nil }
            let options = (raw["options"].array ?? []).compactMap { $0.string ?? $0["label"].string }
            return Question(question: question, options: options, multiSelect: raw["multiSelect"].bool ?? false)
        }
        detail = fields.lazy.compactMap { input[$0].string?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty } ?? ""
    }
}

/// Just enough JSON to read an ask's free-form `input`.
enum JSONValue: Decodable, Sendable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case array([JSONValue])
    case object([String: JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let value = try? container.decode(Bool.self) {
            self = .bool(value)
        } else if let value = try? container.decode(Double.self) {
            self = .number(value)
        } else if let value = try? container.decode(String.self) {
            self = .string(value)
        } else if let value = try? container.decode([JSONValue].self) {
            self = .array(value)
        } else {
            self = .object(try container.decode([String: JSONValue].self))
        }
    }

    subscript(key: String) -> JSONValue {
        if case .object(let object) = self, let value = object[key] { return value }
        return .null
    }

    var string: String? {
        if case .string(let value) = self { return value }
        return nil
    }

    var bool: Bool? {
        if case .bool(let value) = self { return value }
        return nil
    }

    var array: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }
}
